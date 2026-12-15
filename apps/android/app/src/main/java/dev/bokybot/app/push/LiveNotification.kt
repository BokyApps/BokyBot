package dev.bokybot.app.push

import dev.bokybot.app.core.PushPayload
import dev.bokybot.app.protocol.HubEvent
import dev.bokybot.app.protocol.Message
import dev.bokybot.app.state.HubState

/** Converts live committed events, never a cached snapshot, into safe notification text. */
object LiveNotification {
  fun preview(event: HubEvent, state: HubState): PushPayload.Preview? {
    var botId: String? = null
    val conversationId: String
    val kind: PushPayload.Kind
    val body: String
    val id: String
    when (event) {
      is HubEvent.MessageCreated -> {
        val message = event.message
        // Replies with a run are announced once at run.finished, like Hub push. This also
        // avoids announcing intermediate final messages from tool/handoff turns.
        if (!message.isReply() || message.runId != null) return null
        conversationId = message.conversationId
        kind = PushPayload.Kind.MESSAGE
        body = message.text.ifBlank { "Reply ready" }
        id = "message:${message.id}"
      }
      is HubEvent.RunFinished -> {
        val run = event.run
        if (run.status != "succeeded" && run.status != "failed") return null
        val answer = state.messages[run.conversationId].orEmpty()
          .lastOrNull { it.runId == run.id && it.isReply() }
        val task = state.tasks.values.firstOrNull { it.conversationId == run.conversationId }
        // A delegated helper reports through its parent; a handoff hop's parent succeeded.
        if (answer == null && run.trigger == "delegation" &&
          state.runs[run.parentRunId]?.status != "succeeded") return null
        if (run.trigger == "proactive" && (run.status != "succeeded" || answer == null)) return null
        if (answer == null && task == null && run.status == "succeeded") return null
        conversationId = run.conversationId
        botId = run.botId
        kind = when {
          task != null && run.status == "succeeded" -> PushPayload.Kind.NOTE
          run.trigger == "routine" -> PushPayload.Kind.ROUTINE
          else -> PushPayload.Kind.MESSAGE
        }
        body = when {
          task != null -> if (run.status == "failed") "Task failed: ${task.title}" else "Task completed: ${task.title}"
          run.status == "failed" -> "Run failed"
          else -> answer?.text?.ifBlank { "Reply ready" } ?: "Reply ready"
        }
        id = "run:${run.id}"
      }
      is HubEvent.ApprovalRequested -> {
        if ((state.approvals[event.approval.id] ?: event.approval).status != "pending") return null
        // Match Hub preview routing so old Hubs without notificationId deduplicate too.
        val task = state.tasks.values.firstOrNull { it.conversationId == event.approval.conversationId }
        val source = task?.sourceConversationId?.let { state.conversations[it] }
          ?.takeIf { candidate -> candidate.archivedAt == null &&
            state.tasks.values.none { it.conversationId == candidate.id } }
        val main = task?.let { task ->
          state.conversations.values.firstOrNull { it.botId == task.botId && it.isMain &&
            it.archivedAt == null && it.id != task.conversationId &&
            state.bots.any { bot -> bot.id == task.botId && bot.archivedAt == null } }
        }
        conversationId = source?.id ?: main?.id ?: event.approval.conversationId
        kind = PushPayload.Kind.APPROVAL
        // Never put tool arguments or a potentially sensitive approval summary on lockscreen.
        body = "Action requested"
        id = "approval:${event.approval.id}"
      }
      is HubEvent.SecretRequested -> {
        if ((state.secretRequests[event.request.id] ?: event.request).status != "pending") return null
        conversationId = event.request.conversationId
        botId = event.request.botId
        kind = PushPayload.Kind.APPROVAL
        body = "Secret requested — open the conversation to respond"
        id = "secret:${event.request.id}"
      }
      is HubEvent.BrowserHelpChanged -> {
        val current = state.browserHelps[event.help.id] ?: event.help
        if (current.status != "waiting") return null
        conversationId = current.conversationId
        botId = current.botId
        kind = PushPayload.Kind.APPROVAL
        body = "Browser help needed — open the conversation"
        id = "browser_help:${event.help.id}"
      }
      is HubEvent.DesktopHelpChanged -> {
        val current = state.desktopHelps[event.help.id] ?: event.help
        if (current.status != "waiting") return null
        conversationId = current.conversationId
        botId = current.botId
        kind = PushPayload.Kind.APPROVAL
        body = "Desktop help needed — open the conversation"
        id = "desktop_help:${event.help.id}"
      }
      else -> return null
    }
    botId = botId ?: state.conversations[conversationId]?.botId
    val name = state.bots.firstOrNull { it.id == botId }?.name
      ?.let { PushPayload.cut(PushPayload.clean(it), PushPayload.MAX_BOT_NAME) }
      ?.ifBlank { null }
    return PushPayload.Preview(
      kind, conversationId, botId, name, name ?: "BokyBot",
      PushPayload.cut(PushPayload.clean(body), PushPayload.MAX_BODY).ifBlank { "New activity" },
      event.ts, id,
    )
  }

  private fun Message.isReply() = role == "assistant" && final && boundary == null
}
