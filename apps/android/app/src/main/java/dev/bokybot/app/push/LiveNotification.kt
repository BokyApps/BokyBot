package dev.bokybot.app.push

import dev.bokybot.app.core.PushPayload
import dev.bokybot.app.protocol.HubEvent
import dev.bokybot.app.protocol.Message
import dev.bokybot.app.protocol.NotificationPreferences
import dev.bokybot.app.protocol.Run
import dev.bokybot.app.state.HubState

/**
 * Converts live committed events, never a cached snapshot, into safe notification text.
 *
 * Every event maps to the same [NotificationCategory] the Hub's push `wakeFor` gives it, and
 * nothing is shown unless the user's [NotificationPreferences] for this Hub allow that
 * category, so the background connection never announces what Hub push would keep quiet
 * (completed tasks are off by default).
 */
object LiveNotification {
  /** The report `projects/service.ts` posts to the main chat when a task ends. */
  private val TASK_REPORT = Regex("""^\*\*Task (completed|could not be completed|update|failed)\b""")

  fun preview(
    event: HubEvent,
    state: HubState,
    preferences: NotificationPreferences = NotificationPreferences(),
  ): PushPayload.Preview? {
    var botId: String? = null
    val conversationId: String
    val kind: PushPayload.Kind
    val body: String
    val id: String
    val category: NotificationCategory
    when (event) {
      is HubEvent.MessageCreated -> {
        val message = event.message
        // Replies with a run are announced once at run.finished, like Hub push. This also
        // avoids announcing intermediate final messages from tool/handoff turns, and a
        // task's report in the main chat (it carries the task run's id).
        if (!message.isReply() || message.runId != null) return null
        // A bridge thread's copy of a bot's outbound app message: the run that sent it is
        // the news, under its own category (Hub `isHubNotice`).
        if (state.conversations[message.conversationId]?.externalApp != null) return null
        conversationId = message.conversationId
        id = "message:${message.id}"
        val report = TASK_REPORT.find(message.text)?.groupValues?.get(1)
        if (report != null) {
          // Defense in depth: a task report that somehow lacks its run id is still task
          // news, never an error notice that would bypass the tasks switch.
          category = if (report == "failed") NotificationCategory.ERRORS else NotificationCategory.TASKS
          kind = PushPayload.Kind.NOTE
          body = message.text.removePrefix("**").replaceFirst("**", "")
        } else {
          // The Hub's own notice (a handoff that could not start).
          category = NotificationCategory.ERRORS
          kind = PushPayload.Kind.MESSAGE
          body = message.text.ifBlank { "Reply ready" }
        }
      }
      is HubEvent.RunFinished -> {
        val run = event.run
        // Android stays quiet about cancelled runs (someone stopped them on purpose).
        if (run.status != "succeeded" && run.status != "failed") return null
        val answer = state.messages[run.conversationId].orEmpty()
          .lastOrNull { it.runId == run.id && it.isReply() }
        val task = state.tasks.values.firstOrNull { it.conversationId == run.conversationId }
        val isTaskRun = task != null || run.trigger == "task"
        category = categoryOf(run, answer != null, isTaskRun, state) ?: return null
        conversationId = run.conversationId
        botId = run.botId
        kind = when {
          isTaskRun && run.status == "succeeded" -> PushPayload.Kind.NOTE
          run.trigger == "routine" -> PushPayload.Kind.ROUTINE
          else -> PushPayload.Kind.MESSAGE
        }
        body = when {
          isTaskRun -> {
            val title = task?.title?.ifBlank { null }
            if (run.status == "failed") {
              if (title != null) "Task failed: $title" else "Task failed"
            } else if (task?.outcome == "not_completed") {
              if (title != null) "Task could not be completed: $title" else "Task could not be completed"
            } else {
              if (title != null) "Task completed: $title" else "Task completed"
            }
          }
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
        category = NotificationCategory.APPROVALS
        // Never put tool arguments or a potentially sensitive approval summary on lockscreen.
        body = "Action requested"
        id = "approval:${event.approval.id}"
      }
      is HubEvent.SecretRequested -> {
        if ((state.secretRequests[event.request.id] ?: event.request).status != "pending") return null
        conversationId = event.request.conversationId
        botId = event.request.botId
        kind = PushPayload.Kind.APPROVAL
        category = NotificationCategory.APPROVALS
        body = "Secret requested — open the conversation to respond"
        id = "secret:${event.request.id}"
      }
      is HubEvent.BrowserHelpChanged -> {
        val current = state.browserHelps[event.help.id] ?: event.help
        if (current.status != "waiting") return null
        conversationId = current.conversationId
        botId = current.botId
        kind = PushPayload.Kind.APPROVAL
        category = NotificationCategory.APPROVALS
        body = "Browser help needed — open the conversation"
        id = "browser_help:${event.help.id}"
      }
      is HubEvent.DesktopHelpChanged -> {
        val current = state.desktopHelps[event.help.id] ?: event.help
        if (current.status != "waiting") return null
        conversationId = current.conversationId
        botId = current.botId
        kind = PushPayload.Kind.APPROVAL
        category = NotificationCategory.APPROVALS
        body = "Desktop help needed — open the conversation"
        id = "desktop_help:${event.help.id}"
      }
      else -> return null
    }
    if (!preferences.allows(category)) return null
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

  /**
   * The Hub's `wakeFor` for `run.finished`, in the same order: null when the run is not
   * news (no answer of its own: a handoff, a check-in or tool turn, a delegated helper).
   */
  private fun categoryOf(run: Run, answered: Boolean, isTaskRun: Boolean, state: HubState): NotificationCategory? {
    if (run.trigger == "proactive") {
      return if (run.status == "succeeded" && answered) NotificationCategory.MESSAGES else null
    }
    if (!answered && (run.status == "succeeded" ||
        (run.trigger == "delegation" && state.runs[run.parentRunId]?.status != "succeeded"))) {
      return null
    }
    return when {
      run.status == "failed" -> NotificationCategory.ERRORS
      isTaskRun -> NotificationCategory.TASKS
      run.trigger == "routine" -> NotificationCategory.ROUTINES
      else -> NotificationCategory.MESSAGES
    }
  }

  private fun Message.isReply() = role == "assistant" && final && boundary == null
}
