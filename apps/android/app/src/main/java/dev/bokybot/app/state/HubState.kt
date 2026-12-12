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

object HubSelectors {
  fun activeConversations(state: HubState): List<Conversation> =
    state.conversations.values
      .filter { it.archivedAt == null }
      .sortedWith(
        compareByDescending<Conversation> { it.updatedAt }
          .thenByDescending { it.createdAt }
          .thenBy { it.id },
      )

  fun conversation(state: HubState, conversationId: String): Conversation? =
    state.conversations[conversationId]

  fun mainConversationForBot(state: HubState, botId: String): Conversation? =
    state.conversations.values.firstOrNull {
      it.archivedAt == null && it.botId == botId && it.isMain
    }

  fun conversationsForBot(state: HubState, botId: String): List<Conversation> =
    activeConversations(state).filter { conv ->
      conv.botId == botId || botId in conv.participantBotIds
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
