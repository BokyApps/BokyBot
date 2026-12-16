package dev.bokybot.app.state

import dev.bokybot.app.protocol.Approval
import dev.bokybot.app.protocol.Bot
import dev.bokybot.app.protocol.BrowserHelp
import dev.bokybot.app.protocol.Conversation
import dev.bokybot.app.protocol.DesktopHelp
import dev.bokybot.app.protocol.Device
import dev.bokybot.app.protocol.Message
import dev.bokybot.app.protocol.Run
import dev.bokybot.app.protocol.SecretRequest
import dev.bokybot.app.protocol.Task
import dev.bokybot.app.protocol.TraceStep
import dev.bokybot.app.protocol.User

/**
 * Immutable local Hub state hydrated from [HubCache] on startup and kept up to date by
 * [HubStateReducer] over the `client.subscribe` event stream.
 */
data class HubState(
  val lastSeq: Long = 0L,
  val user: User? = null,
  val bots: List<Bot> = emptyList(),
  val primaryBotId: String? = null,
  val conversations: Map<String, Conversation> = emptyMap(),
  val messages: Map<String, List<Message>> = emptyMap(),
  val runs: Map<String, Run> = emptyMap(),
  val runIdsByConversation: Map<String, List<String>> = emptyMap(),
  val stepsByRun: Map<String, List<TraceStep>> = emptyMap(),
  val approvals: Map<String, Approval> = emptyMap(),
  val secretRequests: Map<String, SecretRequest> = emptyMap(),
  val browserHelps: Map<String, BrowserHelp> = emptyMap(),
  val desktopHelps: Map<String, DesktopHelp> = emptyMap(),
  val devices: Map<String, Device> = emptyMap(),
  val tasks: Map<String, Task> = emptyMap(),
  val deletedConversations: Set<String> = emptySet(),
  val botsVersion: Long = 0L,
  val lastReadAtByConversation: Map<String, Long> = emptyMap(),
  val hasMoreMessagesByConversation: Map<String, Boolean> = emptyMap(),
  val loadingOlderMessages: Set<String> = emptySet(),
  val loadingTraceRunIds: Set<String> = emptySet(),
  val loadedTraceRunIds: Set<String> = emptySet(),
)

/**
 * Where a card routed into a chat came from: a background task ([isTask], with [taskId] when
 * its record is known) or another thread. [conversationId] opens it.
 */
data class MirroredApprovalSource(
  val label: String,
  val conversationId: String,
  val botId: String,
  val isTask: Boolean,
  val taskId: String? = null,
)

/** Per-bot and per-conversation approval attention, from [HubSelectors.approvalBadgeIndex]. */
data class ApprovalBadgeIndex(
  val countByBot: Map<String, Int>,
  val latestAtByBot: Map<String, Long>,
  val countByConversation: Map<String, Int>,
) {
  fun countForBot(botId: String): Int = countByBot[botId] ?: 0

  fun latestAtForBot(botId: String): Long? = latestAtByBot[botId]

  fun countForConversation(conversationId: String): Int = countByConversation[conversationId] ?: 0

  companion object {
    val EMPTY = ApprovalBadgeIndex(emptyMap(), emptyMap(), emptyMap())
  }
}

data class BotChatGroup(
  val bot: Bot,
  val mainConversation: Conversation?,
  val topics: List<Conversation>,
  val lastActivityAt: Long,
)

object HubSelectors {
  // Use the same main chat for task routing, draft attachment and Chats list navigation.
  private val mainOrder = compareBy<Conversation> { it.createdAt }.thenBy { it.id }

  fun taskConversationIds(state: HubState): Set<String> =
    state.tasks.values.mapTo(HashSet()) { it.conversationId }

  fun activeConversations(state: HubState): List<Conversation> =
    state.conversations.values
      .filter { it.archivedAt == null }
      .sortedWith(
        compareByDescending<Conversation> { it.updatedAt }
          .thenByDescending { it.createdAt }
          .thenBy { it.id },
      )

  /**
   * Conversations that belong in the Chats tab: active `main` and user-created `topic`
   * conversations, excluding any conversation owned by a background [Task].
   */
  fun chatConversations(state: HubState): List<Conversation> {
    val taskConvIds = taskConversationIds(state)
    return activeConversations(state).filter { conv ->
      (conv.kind == "main" || conv.kind == "topic") && conv.id !in taskConvIds
    }
  }

  fun conversation(state: HubState, conversationId: String): Conversation? =
    state.conversations[conversationId]

  fun mainConversationForBot(state: HubState, botId: String): Conversation? {
    val taskConvIds = taskConversationIds(state)
    return state.conversations.values.asSequence()
      .filter { it.archivedAt == null && it.botId == botId && it.isMain && it.id !in taskConvIds }
      .minWithOrNull(mainOrder)
  }

  fun conversationsForBot(state: HubState, botId: String): List<Conversation> =
    chatConversations(state).filter { conv ->
      conv.botId == botId || botId in conv.participantBotIds
    }

  fun topicalConversationsForBot(
    state: HubState,
    botId: String,
    includeParticipating: Boolean = true,
  ): List<Conversation> =
    chatConversations(state).filter { conv ->
      conv.kind == "topic" &&
        (conv.botId == botId || (includeParticipating && botId in conv.participantBotIds))
    }

  /**
   * Groups each visible bot with its optional main chat and its user-created topical threads
   * (excluding background task threads).
   *
   * When [selectedBotId] is null ("All"), bots are ordered by most recent activity across their
   * main chat and topical threads, and multi-bot topics are attached only to their lead bot so
   * they are not duplicated. When [selectedBotId] is set, only that bot is returned and its
   * topics include group topics where it participates.
   */
  fun botChatGroups(
    state: HubState,
    selectedBotId: String? = null,
    badges: ApprovalBadgeIndex = approvalBadgeIndex(state),
  ): List<BotChatGroup> {
    val taskConvIds = taskConversationIds(state)
    val visibleBots =
      state.bots.filter { bot ->
        bot.archivedAt == null && (selectedBotId == null || bot.id == selectedBotId)
      }
    val allChatConvs =
      activeConversations(state).filter { conv ->
        (conv.kind == "main" || conv.kind == "topic") && conv.id !in taskConvIds
      }

    val groups =
      visibleBots.map { bot ->
        val mainConv = allChatConvs.asSequence().filter { it.botId == bot.id && it.isMain }.minWithOrNull(mainOrder)
        val topics =
          allChatConvs.filter { conv ->
            conv.kind == "topic" &&
              if (selectedBotId != null) {
                conv.botId == bot.id || bot.id in conv.participantBotIds
              } else {
                conv.botId == bot.id
              }
          }
        val mainActivity = mainConv?.let { conversationActivityAt(state, it) } ?: 0L
        val topicsActivity = topics.maxOfOrNull { conversationActivityAt(state, it) } ?: 0L
        // A bot whose background task just asked for an approval rises to the top.
        val approvalActivity = badges.latestAtForBot(bot.id) ?: 0L
        BotChatGroup(
          bot = bot,
          mainConversation = mainConv,
          topics = topics,
          lastActivityAt = maxOf(mainActivity, topicsActivity, approvalActivity),
        )
      }

    return groups.sortedWith(
      compareByDescending<BotChatGroup> { it.lastActivityAt }
        .thenBy { if (it.bot.primary || it.bot.id == state.primaryBotId) 0 else 1 }
        .thenBy { it.bot.name.lowercase() }
        .thenBy { it.bot.id },
    )
  }

  private fun conversationActivityAt(state: HubState, conversation: Conversation): Long {
    val lastMsgTs =
      state.messages[conversation.id]
        ?.lastOrNull { it.boundary == null }
        ?.createdAt ?: 0L
    return maxOf(lastMsgTs, conversation.updatedAt, conversation.createdAt)
  }

  fun messagesFor(state: HubState, conversationId: String): List<Message> =
    state.messages[conversationId].orEmpty()

  fun activeRun(state: HubState, conversationId: String): Run? {
    val ids = state.runIdsByConversation[conversationId] ?: return null
    for (i in ids.indices.reversed()) {
      val run = state.runs[ids[i]]
      if (run != null && run.isActive) return run
    }
    return null
  }

  fun latestRun(state: HubState, conversationId: String): Run? {
    val ids = state.runIdsByConversation[conversationId] ?: return null
    for (i in ids.indices.reversed()) {
      val run = state.runs[ids[i]]
      if (run != null) return run
    }
    return null
  }

  fun activeToolName(steps: List<TraceStep>): String? {
    if (steps.isEmpty()) return null
    val completedCallIds = HashSet<String>()
    for (step in steps) {
      if (step.kind == "tool_result" && step.callId != null) {
        completedCallIds.add(step.callId)
      }
    }
    for (i in steps.indices.reversed()) {
      val step = steps[i]
      if (step.kind == "tool_call" && (step.callId == null || step.callId !in completedCallIds)) {
        val tool = step.tool?.trim()
        if (!tool.isNullOrEmpty()) return tool
      }
    }
    return null
  }

  fun activeRunStatusLabel(run: Run, steps: List<TraceStep>): String {
    val tool = activeToolName(steps)
    return when {
      tool != null -> "Running $tool…"
      run.status == "awaiting_approval" -> "Waiting for approval…"
      run.status == "queued" -> "Queued…"
      else -> "Thinking…"
    }
  }

  fun shouldShowFailedRunCard(
    activeRun: Run?,
    latestRun: Run?,
    messages: List<Message>,
  ): Boolean {
    if (activeRun != null) return false
    if (latestRun == null || latestRun.status != "failed") return false
    val failTs = latestRun.finishedAt ?: latestRun.startedAt
    val newerAssistant =
      messages.any { msg ->
        msg.role == "assistant" &&
          msg.boundary == null &&
          msg.final &&
          msg.runId != latestRun.id &&
          msg.createdAt > failTs
      }
    return !newerAssistant
  }

  fun isBotRunning(state: HubState, botId: String): Boolean =
    state.runs.values.any { it.botId == botId && it.isActive }

  fun traceStepsForRun(state: HubState, runId: String): List<TraceStep> =
    state.stepsByRun[runId].orEmpty()

  fun pendingApprovals(state: HubState): List<Approval> =
    state.approvals.values
      .filter { it.status == "pending" }
      .sortedWith(compareBy<Approval> { it.createdAt }.thenBy { it.id })

  fun pendingApprovalsFor(state: HubState, conversationId: String): List<Approval> =
    pendingApprovals(state).filter { it.conversationId == conversationId }

  /** OQ-01: an ask on a shared device decided by its owner, never routed into another chat. */
  private fun isCrossUser(approval: Approval): Boolean =
    approval.deciderId != null && approval.deciderId != approval.userId

  /**
   * Where each background task's cards are routed, exactly as the Hub website routes them
   * (`selectTaskTargetConversationId` in `packages/client`):
   * 1. the task's live, unarchived, non-task source chat (`sourceConversationId`);
   * 2. otherwise its assigned bot's (`task.botId`) active main chat — the oldest live,
   *    non-task `main` conversation;
   * 3. otherwise nowhere yet: the task is "unattached" and shows in that bot's draft chat.
   */
  class TaskRouting(
    val targetByTaskId: Map<String, String>,
    val tasksByTarget: Map<String, List<Task>>,
    val unattachedByBot: Map<String, List<Task>>,
    val taskByConversation: Map<String, Task>,
  )

  fun taskRouting(state: HubState): TaskRouting {
    val taskByConv = state.tasks.values.associateBy { it.conversationId }
    val mainByBot = HashMap<String, Conversation>()
    for (c in state.conversations.values) {
      if (!c.isMain || c.archivedAt != null || c.id in taskByConv) continue
      val prev = mainByBot[c.botId]
      if (prev == null || mainOrder.compare(c, prev) < 0) {
        mainByBot[c.botId] = c
      }
    }
    val targetByTaskId = HashMap<String, String>()
    val tasksByTarget = HashMap<String, MutableList<Task>>()
    val unattachedByBot = HashMap<String, MutableList<Task>>()
    for (task in orderedTasks(state)) {
      var target: String? = null
      val source = task.sourceConversationId
      if (source != null && source != task.conversationId && source !in taskByConv) {
        val src = state.conversations[source]
        if (src != null && src.archivedAt == null) target = src.id
      }
      if (target == null) {
        val main = mainByBot[task.botId]
        if (main != null && main.id != task.conversationId) target = main.id
      }
      if (target != null) {
        targetByTaskId[task.id] = target
        tasksByTarget.getOrPut(target) { ArrayList() } += task
      } else {
        unattachedByBot.getOrPut(task.botId) { ArrayList() } += task
      }
    }
    return TaskRouting(targetByTaskId, tasksByTarget, unattachedByBot, taskByConv)
  }

  /** The chat a background task's cards are routed to, or null while it has none (draft). */
  fun taskTargetConversationId(state: HubState, taskId: String): String? =
    taskRouting(state).targetByTaskId[taskId]

  /**
   * The pending approvals a chat shows, oldest first (`createdAt`, then `id`), each once —
   * the Hub website's `selectChatApprovals`: the chat's own pending approvals plus the
   * pending, non-OQ-01 approvals of the background tasks routed to it ([taskRouting]). With
   * no [conversationId], the bot's draft chat ([fallbackBotId]) shows the approvals of its
   * unattached tasks. A task's own thread shows only its own approvals (no task routes into
   * a task thread). Resolving an approval drops it from every chat at once.
   */
  fun chatPendingApprovalsFor(
    state: HubState,
    conversationId: String?,
    fallbackBotId: String? = null,
  ): List<Approval> = chatPendingApprovalsFor(taskRouting(state), pendingApprovals(state), conversationId, fallbackBotId)

  private fun chatPendingApprovalsFor(
    routing: TaskRouting,
    pending: List<Approval>,
    conversationId: String?,
    fallbackBotId: String?,
  ): List<Approval> {
    val routedTasks =
      when {
        conversationId != null -> routing.tasksByTarget[conversationId].orEmpty()
        fallbackBotId != null -> routing.unattachedByBot[fallbackBotId].orEmpty()
        else -> return emptyList()
      }
    val routedConvIds = routedTasks.mapTo(HashSet()) { it.conversationId }
    if (conversationId != null && routedConvIds.isEmpty()) {
      return pending.filter { it.conversationId == conversationId }
    }
    return pending.filter { a ->
      (conversationId != null && a.conversationId == conversationId) ||
        (a.conversationId in routedConvIds && !isCrossUser(a))
    }
  }

  /**
   * The source banner for [approval] shown in [currentConversationId]; null when it is the
   * approval's own thread (a direct card).
   */
  fun mirroredApprovalSource(
    state: HubState,
    approval: Approval,
    currentConversationId: String?,
  ): MirroredApprovalSource? {
    if (approval.conversationId == currentConversationId) return null
    val task = state.tasks.values.firstOrNull { it.conversationId == approval.conversationId }
    if (task != null) {
      return MirroredApprovalSource(
        label = "From task: ${task.title.ifBlank { "Background task" }}",
        conversationId = task.conversationId,
        botId = task.botId,
        isTask = true,
        taskId = task.id,
      )
    }
    val conv = state.conversations[approval.conversationId]
    if (conv != null) {
      return MirroredApprovalSource(
        label = "From thread: ${conv.title.ifBlank { "Chat" }}",
        conversationId = conv.id,
        botId = conv.botId,
        isTask = false,
      )
    }
    return MirroredApprovalSource(
      label = "From background task",
      conversationId = approval.conversationId,
      botId = state.runs[approval.runId]?.botId.orEmpty(),
      isTask = true,
    )
  }

  /**
   * Approval attention for the chats list, built once per state from exactly the cards the
   * chats show ([chatPendingApprovalsFor]): per chat, its cards; per bot, the distinct cards
   * across its main chat and topics (or its draft when it has no main chat), so a bot whose
   * task asks in one of its chats is highlighted, as the website's bot list does.
   */
  fun approvalBadgeIndex(state: HubState): ApprovalBadgeIndex {
    val pending = pendingApprovals(state)
    if (pending.isEmpty()) return ApprovalBadgeIndex.EMPTY
    val routing = taskRouting(state)
    val countByConversation = HashMap<String, Int>()
    val byBot = HashMap<String, MutableMap<String, Approval>>()
    for (conv in chatConversations(state)) {
      val cards = chatPendingApprovalsFor(routing, pending, conv.id, null)
      if (cards.isEmpty()) continue
      countByConversation[conv.id] = cards.size
      val forBot = byBot.getOrPut(conv.botId) { LinkedHashMap() }
      cards.forEach { forBot[it.id] = it }
    }
    for (botId in routing.unattachedByBot.keys) {
      val cards = chatPendingApprovalsFor(routing, pending, null, botId)
      if (cards.isNotEmpty()) {
        val forBot = byBot.getOrPut(botId) { LinkedHashMap() }
        cards.forEach { forBot[it.id] = it }
      }
    }
    return ApprovalBadgeIndex(
      countByBot = byBot.mapValues { it.value.size },
      latestAtByBot = byBot.mapValues { (_, cards) -> cards.values.maxOf { it.createdAt } },
      countByConversation = countByConversation,
    )
  }

  /** How many approval cards wait across [botId]'s chats (main chat and topics, or its draft). */
  fun pendingApprovalCountForBot(state: HubState, botId: String): Int =
    approvalBadgeIndex(state).countForBot(botId)

  /** How many approval cards [conversationId]'s chat shows (its own plus routed task ones). */
  fun pendingApprovalCountForConversation(state: HubState, conversationId: String): Int =
    chatPendingApprovalsFor(state, conversationId).size

  fun activeSecretRequestsFor(state: HubState, conversationId: String): List<SecretRequest> =
    state.secretRequests.values
      .filter { req ->
        req.conversationId == conversationId &&
          (req.status == "pending" || req.delivery == "submitting" ||
            (req.use.kind == "terminal" && (req.delivery == "unknown" || req.delivery == "not_entered")) ||
            (req.use.kind == "sudo" && req.delivery == "not_entered"))
      }
      .sortedWith(compareBy<SecretRequest> { it.createdAt }.thenBy { it.id })

  fun activeBrowserHelpsFor(
    state: HubState,
    conversationId: String,
    nowMs: Long = System.currentTimeMillis(),
  ): List<BrowserHelp> =
    state.browserHelps.values
      .filter {
        it.conversationId == conversationId &&
          (it.status == "waiting" || it.status == "watching") &&
          it.expiresAt > nowMs
      }
      .sortedWith(compareBy<BrowserHelp> { it.createdAt }.thenBy { it.id })

  fun activeDesktopHelpsFor(
    state: HubState,
    conversationId: String,
    nowMs: Long = System.currentTimeMillis(),
  ): List<DesktopHelp> =
    state.desktopHelps.values
      .filter {
        it.conversationId == conversationId &&
          it.status == "waiting" &&
          it.expiresAt > nowMs
      }
      .sortedWith(compareBy<DesktopHelp> { it.createdAt }.thenBy { it.id })

  fun orderedTasks(state: HubState): List<Task> =
    state.tasks.values.sortedWith(
      compareBy<Task> { if (it.state == "working") 0 else 1 }
        .thenByDescending { it.updatedAt }
        .thenBy { it.id },
    )

  fun workingTaskCount(state: HubState): Int =
    state.tasks.values.count { it.state == "working" }

  fun unreadCountFor(state: HubState, conversationId: String): Int {
    val lastRead = state.lastReadAtByConversation[conversationId] ?: return 0
    val msgs = state.messages[conversationId] ?: return 0
    return msgs.count { it.role == "assistant" && it.final && it.createdAt > lastRead }
  }
}
