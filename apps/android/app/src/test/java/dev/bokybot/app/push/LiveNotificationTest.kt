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

  @Test fun `one clean reply on completion not intermediate message events`() {
    assertNull(LiveNotification.preview(HubEvent.MessageCreated(1, 100, answer), state))
    val payload = LiveNotification.preview(HubEvent.RunFinished(2, 200, run), state)!!
    assertEquals("Reply ready", payload.body)
    assertEquals("run:run_1", payload.notificationId)
    assertEquals("cnv_chat", payload.conversationId)
    assertNull(LiveNotification.preview(HubEvent.MessageCreated(3, 300, answer.copy(role = "user", runId = null)), state))
    assertNull(LiveNotification.preview(HubEvent.MessageCreated(4, 400, answer.copy(final = false, runId = null)), state))
  }

  @Test fun `task completion and failure without answer still notify`() {
    val task = Task("tsk_1", botId = run.botId, conversationId = run.conversationId, title = "Check disk", state = "done")
    val state = HubState(tasks = mapOf(task.id to task))
    val complete = LiveNotification.preview(HubEvent.RunFinished(1, 100, run), state)!!
    assertEquals("Task completed: Check disk", complete.body)
    assertEquals(PushPayload.Kind.NOTE, complete.kind)
    val failed = LiveNotification.preview(HubEvent.RunFinished(2, 200, run.copy(status = "failed")), state)!!
    assertEquals("Task failed: Check disk", failed.body)
    assertNull(LiveNotification.preview(HubEvent.RunFinished(3, 300, run), HubState()))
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
    val routine = LiveNotification.preview(HubEvent.RunFinished(2, 200, run.copy(trigger = "routine")), state)!!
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
}
