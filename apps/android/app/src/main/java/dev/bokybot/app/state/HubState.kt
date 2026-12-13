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

data class BotChatGroup(
  val bot: Bot,
  val mainConversation: Conversation?,
  val topics: List<Conversation>,
  val lastActivityAt: Long,
)

object HubSelectors {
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
    return state.conversations.values.firstOrNull {
      it.archivedAt == null && it.botId == botId && it.isMain && it.id !in taskConvIds
    }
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
        val mainConv = allChatConvs.firstOrNull { it.botId == bot.id && it.isMain }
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
        BotChatGroup(
          bot = bot,
          mainConversation = mainConv,
          topics = topics,
          lastActivityAt = maxOf(mainActivity, topicsActivity),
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
