package dev.bokybot.app.push

import dev.bokybot.app.core.PushPayload
import dev.bokybot.app.core.KeyValue
import dev.bokybot.app.core.NotificationDeduplicator
import dev.bokybot.app.protocol.HubEvent
import dev.bokybot.app.protocol.Message
import dev.bokybot.app.protocol.Run
import dev.bokybot.app.protocol.Task
import dev.bokybot.app.protocol.Approval
import dev.bokybot.app.protocol.BrowserHelp
import dev.bokybot.app.protocol.DesktopHelp
import dev.bokybot.app.protocol.SecretRequest
import dev.bokybot.app.protocol.SecretUse
import dev.bokybot.app.protocol.Bot
import dev.bokybot.app.protocol.Conversation
import dev.bokybot.app.protocol.ConversationExternalApp
import dev.bokybot.app.protocol.NotificationPreferences
import dev.bokybot.app.state.HubState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LiveNotificationTest {
  private val run = Run("run_1", conversationId = "cnv_chat", botId = "bot_boss", status = "succeeded")
  private val answer = Message("msg_1", conversationId = "cnv_chat", role = "assistant", text = "Reply\nready\u202E", runId = run.id)
  private val state = HubState(messages = mapOf("cnv_chat" to listOf(answer)))
  private val tasksOn = NotificationPreferences(tasks = true)
  private val allOn = NotificationPreferences(messages = true, approvals = true, errors = true, routines = true, tasks = true)

  @Test fun `one clean reply on completion not intermediate message events`() {
    assertNull(LiveNotification.preview(HubEvent.MessageCreated(1, 100, answer), state))
    val payload = LiveNotification.preview(HubEvent.RunFinished(2, 200, run), state)!!
    assertEquals("Reply ready", payload.body)
    assertEquals("run:run_1", payload.notificationId)
    assertEquals("cnv_chat", payload.conversationId)
    assertNull(LiveNotification.preview(HubEvent.MessageCreated(3, 300, answer.copy(role = "user", runId = null)), state))
    assertNull(LiveNotification.preview(HubEvent.MessageCreated(4, 400, answer.copy(final = false, runId = null)), state))
  }

  @Test fun `task completion notifies only with tasks on, and a failure without answer is an error`() {
    val task = Task("tsk_1", botId = run.botId, conversationId = run.conversationId, title = "Check disk", state = "done")
    val state = HubState(tasks = mapOf(task.id to task), messages = mapOf(run.conversationId to listOf(answer)))
    // Defaults (the Hub's): completed tasks are off.
    assertNull(LiveNotification.preview(HubEvent.RunFinished(1, 100, run), state))
    val complete = LiveNotification.preview(HubEvent.RunFinished(1, 100, run), state, tasksOn)!!
    assertEquals("Task completed: Check disk", complete.body)
    assertEquals(PushPayload.Kind.NOTE, complete.kind)
    val noAnswer = HubState(tasks = mapOf(task.id to task))
    val failed = LiveNotification.preview(HubEvent.RunFinished(2, 200, run.copy(status = "failed")), noAnswer)!!
    assertEquals("Task failed: Check disk", failed.body)
    assertNull(LiveNotification.preview(HubEvent.RunFinished(3, 300, run), HubState()))
  }

  @Test fun `a task turn with no answer of its own never announces Task completed`() {
    // A check-in, handoff or tool turn: Hub `wakeFor` stays quiet (`!answered`), so does this.
    val task = Task("tsk_1", botId = run.botId, conversationId = run.conversationId, title = "Check disk", state = "working")
    val state = HubState(tasks = mapOf(task.id to task))
    assertNull(LiveNotification.preview(HubEvent.RunFinished(1, 100, run.copy(trigger = "task")), state, allOn))
  }

  @Test fun `the reported symptom - Task completed stays quiet with default categories`() {
    val taskRun = run.copy(id = "run_task", conversationId = "cnv_task", trigger = "task")
    val task = Task("tsk_wiki", botId = run.botId, conversationId = "cnv_task", sourceConversationId = "cnv_main",
      title = "Add first-class Wiki", state = "settled")
    val taskAnswer = answer.copy(id = "msg_task", conversationId = "cnv_task", text = "Wiki shipped.", runId = taskRun.id)
    // The report the Hub posts back to the main chat carries the task run's id.
    val report = answer.copy(id = "msg_report", conversationId = "cnv_main",
      text = "**Task completed:** Add first-class Wiki\n\nWiki shipped.", runId = taskRun.id)
    val state = HubState(
      tasks = mapOf(task.id to task),
      bots = listOf(Bot(run.botId, name = "Terry")),
      conversations = mapOf("cnv_main" to Conversation("cnv_main", botId = run.botId, kind = "main")),
      messages = mapOf("cnv_task" to listOf(taskAnswer), "cnv_main" to listOf(report)),
    )
    val events = listOf(
      HubEvent.MessageCreated(1, 100, taskAnswer),
      HubEvent.RunFinished(2, 101, taskRun),
      HubEvent.MessageCreated(3, 102, report),
    )
    val defaults = NotificationPreferences()
    assertFalse(defaults.tasks)
    assertTrue(events.all { LiveNotification.preview(it, state, defaults) == null })
    // Turning tasks on resumes exactly one notification: the run, not the report.
    val shown = events.mapNotNull { LiveNotification.preview(it, state, tasksOn) }
    assertEquals(listOf("run:run_task"), shown.map { it.notificationId })
    assertEquals("Task completed: Add first-class Wiki", shown.single().body)
    assertEquals("Terry", shown.single().title)
    // A report that somehow lost its run id is still task news, never an error notice.
    val orphan = HubEvent.MessageCreated(4, 103, report.copy(id = "msg_orphan", runId = null))
    assertNull(LiveNotification.preview(orphan, state, defaults))
    assertNull(LiveNotification.preview(orphan, state, allOn.copy(tasks = false)))
    assertEquals(PushPayload.Kind.NOTE, LiveNotification.preview(orphan, state, tasksOn)!!.kind)
    val orphanFailed = HubEvent.MessageCreated(5, 104,
      report.copy(id = "msg_orphan_failed", runId = null, text = "**Task failed:** Add first-class Wiki\n\nboom"))
    assertNull(LiveNotification.preview(orphanFailed, state, allOn.copy(errors = false)))
    assertTrue(LiveNotification.preview(orphanFailed, state, defaults) != null)
    val orphanNotCompleted = HubEvent.MessageCreated(6, 105,
      report.copy(id = "msg_orphan_nc", runId = null,
        text = "**Task could not be completed:** Add first-class Wiki\n\nMissing permission."))
    assertNull(LiveNotification.preview(orphanNotCompleted, state, defaults))
    assertEquals(PushPayload.Kind.NOTE, LiveNotification.preview(orphanNotCompleted, state, tasksOn)!!.kind)
    val ncState = state.copy(tasks = mapOf(task.id to task.copy(outcome = "not_completed")))
    val ncRun = LiveNotification.preview(HubEvent.RunFinished(7, 106, taskRun), ncState, tasksOn)!!
    assertEquals("Task could not be completed: Add first-class Wiki", ncRun.body)
  }

  @Test fun `every category gates exactly its own live events`() {
    val task = Task("tsk_1", botId = run.botId, conversationId = "cnv_task", title = "Check disk", state = "settled")
    val taskRun = run.copy(id = "run_task", conversationId = "cnv_task", trigger = "task")
    val routineRun = run.copy(id = "run_routine", conversationId = "cnv_routine", trigger = "routine")
    val failedRun = run.copy(id = "run_failed", status = "failed")
    val notice = answer.copy(id = "msg_notice", runId = null, text = "The next bot in this handoff could not start.")
    val state = HubState(
      tasks = mapOf(task.id to task),
      messages = mapOf(
        "cnv_chat" to listOf(answer),
        "cnv_task" to listOf(answer.copy(id = "msg_t", conversationId = "cnv_task", runId = taskRun.id)),
        "cnv_routine" to listOf(answer.copy(id = "msg_r", conversationId = "cnv_routine", runId = routineRun.id)),
      ),
    )
    val approval = Approval("apr_1", runId = run.id, conversationId = run.conversationId,
      callId = "call_1", tool = "shell", risk = "high", summary = "s", argsHash = "hash", status = "pending")
    val secret = SecretRequest("sec_1", botId = run.botId, runId = run.id, conversationId = run.conversationId,
      callId = "call_1", label = "token", use = SecretUse.Vault, status = "pending")
    val browser = BrowserHelp(id = "bhp_1", runId = run.id, conversationId = run.conversationId, botId = run.botId,
      deviceId = "dev_1", host = "h", reason = "r", status = "waiting")
    val desktop = DesktopHelp(id = "dhp_1", runId = run.id, conversationId = run.conversationId, botId = run.botId,
      deviceId = "dev_1", boxId = "box_1", reason = "r", status = "waiting")
    val byCategory: Map<String, List<HubEvent>> = mapOf(
      "messages" to listOf(HubEvent.RunFinished(1, 100, run), HubEvent.RunFinished(2, 100, run.copy(trigger = "proactive"))),
      "approvals" to listOf(
        HubEvent.ApprovalRequested(3, 100, approval),
        HubEvent.SecretRequested(4, 100, secret),
        HubEvent.BrowserHelpChanged(5, 100, browser),
        HubEvent.DesktopHelpChanged(6, 100, desktop),
      ),
      "errors" to listOf(HubEvent.RunFinished(7, 100, failedRun), HubEvent.MessageCreated(8, 100, notice)),
      "routines" to listOf(HubEvent.RunFinished(9, 100, routineRun)),
      "tasks" to listOf(HubEvent.RunFinished(10, 100, taskRun)),
    )
    fun only(category: String) = NotificationPreferences(
      messages = category == "messages", approvals = category == "approvals", errors = category == "errors",
      routines = category == "routines", tasks = category == "tasks",
    )
    for ((enabled, _) in byCategory) {
      for ((category, events) in byCategory) {
        for (event in events) {
          val shown = LiveNotification.preview(event, state, only(enabled)) != null
          assertEquals("${event.type}#${event.seq} under only($enabled)", category == enabled, shown)
          // Everything else on, this category off: still quiet.
          val allBut = LiveNotification.preview(event, state, allOn.let {
            when (category) {
              "messages" -> it.copy(messages = false)
              "approvals" -> it.copy(approvals = false)
              "errors" -> it.copy(errors = false)
              "routines" -> it.copy(routines = false)
              else -> it.copy(tasks = false)
            }
          })
          assertNull("${event.type}#${event.seq} with $category off", allBut)
        }
      }
    }
    // Defaults: everything but tasks notifies.
    for ((category, events) in byCategory) {
      for (event in events) {
        assertEquals("${event.type}#${event.seq} defaults", category != "tasks",
          LiveNotification.preview(event, state, NotificationPreferences()) != null)
      }
    }
  }

  @Test fun `a bridge thread's copy of an outbound app message is never an error notification`() {
    val thread = Conversation("cnv_app", botId = run.botId,
      externalApp = ConversationExternalApp("app_1", "Ops", "ops"))
    val copy = answer.copy(id = "msg_out", conversationId = thread.id, runId = null, text = "Deploy finished")
    val state = HubState(conversations = mapOf(thread.id to thread))
    assertNull(LiveNotification.preview(HubEvent.MessageCreated(1, 100, copy), state, allOn))
    // The same shape outside a bridge thread is the Hub's own notice.
    assertTrue(LiveNotification.preview(HubEvent.MessageCreated(2, 100, copy.copy(conversationId = "cnv_chat")),
      HubState(), allOn) != null)
  }

  @Test fun `delegated helper without answer stays quiet`() {
    assertNull(LiveNotification.preview(HubEvent.RunFinished(1, 100, run.copy(trigger = "delegation", status = "failed")), HubState()))
  }

  @Test fun `pending approvals and secrets notify without sensitive metadata`() {
    val approval = Approval("apr_1", runId = run.id, conversationId = run.conversationId,
      callId = "call_1", tool = "shell", risk = "high", summary = "private arguments", argsHash = "hash", status = "pending")
    val event = HubEvent.ApprovalRequested(1, 100, approval)
    val payload = LiveNotification.preview(event, HubState())!!
    assertEquals(PushPayload.Kind.APPROVAL, payload.kind)
    assertEquals("approval:apr_1", payload.notificationId)
    assertFalse(payload.body.contains("private"))
    assertNull(LiveNotification.preview(event, HubState(approvals = mapOf(approval.id to approval.copy(status = "approved")))))
    val request = SecretRequest("sec_1", botId = run.botId, runId = run.id,
      conversationId = run.conversationId, callId = "call_1", label = "private token", use = SecretUse.Vault,
      status = "pending")
    val secret = LiveNotification.preview(HubEvent.SecretRequested(2, 200, request), HubState())!!
    assertEquals("secret:sec_1", secret.notificationId)
    assertFalse(secret.body.contains("private"))
    assertEquals(PushPayload.Kind.APPROVAL, secret.kind)
  }

  @Test fun `foreground suppresses only the visible conversation and resets on pause`() {
    ForegroundHub.clearAll()
    ForegroundHub.enter("hub", "cnv_chat")
    assertTrue(ForegroundHub.isForeground("hub"))
    assertEquals("cnv_chat", ForegroundHub.activeConversation("hub"))
    ForegroundHub.enter("hub", "cnv_other")
    assertEquals("cnv_other", ForegroundHub.activeConversation("hub"))
    ForegroundHub.clearAll()
    assertFalse(ForegroundHub.isForeground("hub"))
    assertNull(ForegroundHub.activeConversation("hub"))
  }

  @Test fun `task routing and routine kind match old Hub push in either delivery order`() {
    val task = Task("tsk_1", botId = run.botId, conversationId = run.conversationId,
      sourceConversationId = "cnv_source", title = "Check disk", state = "working")
    val source = Conversation("cnv_source", botId = run.botId)
    val main = Conversation("cnv_main", botId = run.botId, kind = "main")
    val state = HubState(tasks = mapOf(task.id to task), bots = listOf(Bot(run.botId, name = "Boss")),
      conversations = mapOf(source.id to source, main.id to main))
    val approval = Approval("apr_1", runId = run.id, conversationId = run.conversationId,
      callId = "call_1", tool = "shell", risk = "high", summary = "private", argsHash = "hash", status = "pending")
    val event = HubEvent.ApprovalRequested(1, 100, approval)
    val local = LiveNotification.preview(event, state)!!
    assertEquals(source.id, local.conversationId)
    val fallback = LiveNotification.preview(event, state.copy(conversations = mapOf(main.id to main)))!!
    assertEquals(main.id, fallback.conversationId)
    val routineState = state.copy(messages = mapOf(run.conversationId to listOf(answer)))
    val routine = LiveNotification.preview(HubEvent.RunFinished(2, 200, run.copy(trigger = "routine")), routineState, tasksOn)!!
    assertEquals(PushPayload.Kind.NOTE, routine.kind)
    for (preview in listOf(local, fallback, routine)) {
      for (localFirst in listOf(true, false)) {
        val values = mutableMapOf<String, String>()
        val dedup = NotificationDeduplicator(object : KeyValue {
          override fun get(key: String) = values[key]
          override fun put(key: String, value: String?) { if (value == null) values.remove(key) else values[key] = value }
        })
        val oldPush = preview.copy(notificationId = null, body = "Old Hub preview")
        assertTrue(dedup.claim("hub", if (localFirst) preview else oldPush))
        assertFalse(dedup.claim("hub", if (localFirst) oldPush else preview))
      }
    }
  }

  @Test fun `proactive runs notify only when succeeded and answered`() {
    val answered = LiveNotification.preview(
      HubEvent.RunFinished(10, 500, run.copy(trigger = "proactive")),
      state,
    )!!
    assertEquals(PushPayload.Kind.MESSAGE, answered.kind)
    assertEquals("Reply ready", answered.body)

    assertNull(
      LiveNotification.preview(
        HubEvent.RunFinished(11, 501, run.copy(trigger = "proactive", status = "succeeded")),
        HubState(),
      ),
    )
    assertNull(
      LiveNotification.preview(
        HubEvent.RunFinished(12, 502, run.copy(trigger = "proactive", status = "failed")),
        HubState(),
      ),
    )
    assertNull(
      LiveNotification.preview(
        HubEvent.RunFinished(13, 503, run.copy(trigger = "routine", status = "succeeded")),
        HubState(),
      ),
    )
  }

  @Test fun `waiting browser and desktop help requests notify without exposing reason or host`() {
    val browser = BrowserHelp(
      id = "bhp_1",
      runId = run.id,
      conversationId = run.conversationId,
      botId = run.botId,
      deviceId = "dev_1",
      host = "internal.example",
      reason = "secret login prompt",
      status = "waiting",
    )
    val browserPreview = LiveNotification.preview(HubEvent.BrowserHelpChanged(14, 600, browser), HubState())!!
    assertEquals(PushPayload.Kind.APPROVAL, browserPreview.kind)
    assertEquals("browser_help:bhp_1", browserPreview.notificationId)
    assertFalse(browserPreview.body.contains("internal.example"))
    assertFalse(browserPreview.body.contains("secret"))
    assertNull(
      LiveNotification.preview(
        HubEvent.BrowserHelpChanged(15, 601, browser.copy(status = "done")),
        HubState(),
      ),
    )

    val desktop = DesktopHelp(
      id = "dhp_1",
      runId = run.id,
      conversationId = run.conversationId,
      botId = run.botId,
      deviceId = "dev_1",
      boxId = "box_1",
      reason = "sensitive window",
      status = "waiting",
    )
    val desktopPreview = LiveNotification.preview(HubEvent.DesktopHelpChanged(16, 602, desktop), HubState())!!
    assertEquals(PushPayload.Kind.APPROVAL, desktopPreview.kind)
    assertEquals("desktop_help:dhp_1", desktopPreview.notificationId)
    assertFalse(desktopPreview.body.contains("sensitive"))
    assertNull(
      LiveNotification.preview(
        HubEvent.DesktopHelpChanged(17, 603, desktop.copy(status = "done")),
        HubState(desktopHelps = mapOf(desktop.id to desktop.copy(status = "done"))),
      ),
    )
  }

  @Test fun `task-triggered run is still gated by tasks even before state tasks finishes loading`() {
    val taskRun = run.copy(id = "run_uncached_task", trigger = "task", status = "succeeded")
    val state = HubState(
      bots = listOf(Bot(id = "bot_boss", name = "Boss")),
      messages = mapOf(taskRun.conversationId to listOf(answer.copy(id = "msg_uncached", runId = taskRun.id))),
    )
    // Default preferences (tasks = false) must NOT fall through to messages.
    assertNull(LiveNotification.preview(HubEvent.RunFinished(20, 700, taskRun), state))
    // When tasks = true, it notifies as a task completion (NOTE).
    val shown = LiveNotification.preview(
      HubEvent.RunFinished(20, 700, taskRun),
      state,
      NotificationPreferences(tasks = true),
    )!!
    assertEquals(PushPayload.Kind.NOTE, shown.kind)
    assertEquals("Task completed", shown.body)
  }

  @Test fun `clearActions maps NotificationsCleared, approval, secret, help resolutions, and deletions`() {
    val task = Task(id = "tsk_1", conversationId = "cnv_task1", botId = "bot_boss", title = "Audit", state = "working")
    val prevState = HubState(tasks = mapOf(task.id to task))
    val nextState = HubState()

    assertEquals(
      listOf(LiveNotification.ClearAction.Conversation("cnv_1", includeApprovals = false)),
      LiveNotification.clearActions(
        HubEvent.NotificationsCleared(30, 800, conversationId = "cnv_1", scope = "conversation"),
        nextState,
      ),
    )

    assertEquals(
      listOf(LiveNotification.ClearAction.Approval("approval:apr_9")),
      LiveNotification.clearActions(
        HubEvent.ApprovalResolved(
          31,
          801,
          Approval(
            id = "apr_9",
            runId = run.id,
            conversationId = run.conversationId,
            callId = "call_9",
            tool = "shell",
            risk = "high",
            summary = "run shell",
            argsHash = "hash9",
            status = "approved",
          ),
        ),
        nextState,
      ),
    )

    assertEquals(
      listOf(LiveNotification.ClearAction.Approval("secret:srq_4")),
      LiveNotification.clearActions(
        HubEvent.SecretResolved(
          32,
          802,
          SecretRequest(
            id = "srq_4",
            runId = run.id,
            conversationId = run.conversationId,
            botId = run.botId,
            callId = "call_4",
            label = "API key",
            use = SecretUse.Vault,
            status = "submitted",
          ),
        ),
        nextState,
      ),
    )

    assertEquals(
      listOf(LiveNotification.ClearAction.Conversation("cnv_task1", includeApprovals = true)),
      LiveNotification.clearActions(
        HubEvent.TaskDeleted(33, 803, taskId = "tsk_1"),
        nextState,
        prevState,
      ),
    )
  }

  @Test fun `planBatch suppresses conversation previews superseded by a later NotificationsCleared in the same batch`() {
    val state = HubState(
      bots = listOf(Bot(id = "bot_boss", name = "Boss")),
      messages = mapOf(run.conversationId to listOf(answer)),
    )
    val runEvent = HubEvent.RunFinished(seq = 50, ts = 1000, run = run)
    val clearEvent = HubEvent.NotificationsCleared(seq = 51, ts = 1001, conversationId = run.conversationId, scope = "conversation")

    val plan = LiveNotification.planBatch(
      showEvents = listOf(runEvent),
      clearEvents = listOf(clearEvent),
      state = state,
      previousState = state,
    )
    assertTrue(plan.previews.isEmpty())
    assertEquals(
      listOf(LiveNotification.ClearAction.Conversation(run.conversationId, includeApprovals = false)),
      plan.clears,
    )
  }
}
