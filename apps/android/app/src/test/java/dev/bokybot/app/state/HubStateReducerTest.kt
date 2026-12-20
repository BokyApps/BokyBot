package dev.bokybot.app.state

import dev.bokybot.app.protocol.Approval
import dev.bokybot.app.protocol.Bot
import dev.bokybot.app.protocol.BrowserHelp
import dev.bokybot.app.protocol.Conversation
import dev.bokybot.app.protocol.DesktopHelp
import dev.bokybot.app.protocol.Device
import dev.bokybot.app.protocol.HubEvent
import dev.bokybot.app.protocol.Message
import dev.bokybot.app.protocol.Run
import dev.bokybot.app.protocol.SecretRequest
import dev.bokybot.app.protocol.SecretUse
import dev.bokybot.app.protocol.Task
import dev.bokybot.app.protocol.TraceStep
import dev.bokybot.app.protocol.HubEventParser
import dev.bokybot.app.protocol.User
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class HubStateReducerTest {
  private val conv = Conversation(id = "cnv_123456", botId = "bot_123456", title = "Main", kind = "main", createdAt = 100L, updatedAt = 100L)

  @Test
  fun `Hub approval mode changes update the signed-in user in sequence`() {
    val initial = HubState(user = User("usr_me", "Sam", approvalMode = "auto"))
    val event = HubEventParser.parse(buildJsonObject {
      put("seq", 7)
      put("ts", 100)
      put("type", "user.approvalMode.changed")
      putJsonObject("data") { put("mode", "paranoid") }
    }) as HubEvent.ApprovalModeChanged
    val updated = HubStateReducer.apply(initial, event)
    assertEquals(initial.user?.copy(approvalMode = "paranoid"), updated.user)
    assertSame(updated, HubStateReducer.apply(updated, event.copy(seq = 6, mode = "yolo")))
  }

  @Test
  fun `skips duplicate and out-of-order seqs and advances on unknown events`() {
    val s1 = HubStateReducer.apply(HubState(), HubEvent.ConversationCreated(seq = 5L, ts = 500L, conversation = conv))
    assertEquals(5L, s1.lastSeq)
    val s2 = HubStateReducer.apply(s1, HubEvent.ConversationCreated(seq = 5L, ts = 500L, conversation = conv.copy(title = "Dup")))
    assertSame(s1, s2)
    val s3 = HubStateReducer.apply(s1, HubEvent.ConversationCreated(seq = 3L, ts = 400L, conversation = conv.copy(title = "Old")))
    assertSame(s1, s3)
    val s4 = HubStateReducer.apply(s1, HubEvent.Unknown(seq = 9L, ts = 900L, type = "future.event"))
    assertEquals(9L, s4.lastSeq)
  }

  @Test
  fun `upserts streaming assistant message and trace steps in order`() {
    var state = HubStateReducer.apply(HubState(), HubEvent.ConversationCreated(1L, 100L, conv))
    val run = Run(id = "run_123456", conversationId = conv.id, botId = conv.botId, status = "running", startedAt = 100L)
    state = HubStateReducer.apply(state, HubEvent.RunStarted(2L, 105L, run))
    assertEquals(run, HubSelectors.activeRun(state, conv.id))

    val streaming = Message(id = "msg_a", conversationId = conv.id, role = "assistant", text = "Hel", final = false, runId = run.id, createdAt = 200L)
    state = HubStateReducer.apply(state, HubEvent.MessageCreated(3L, 200L, streaming))
    assertEquals("Hel", HubSelectors.messagesFor(state, conv.id).single().text)
    assertEquals(false, HubSelectors.messagesFor(state, conv.id).single().final)

    val step2 = TraceStep(id = "stp_2", runId = run.id, conversationId = conv.id, index = 2, kind = "tool_call", callId = "call_1", tool = "bash")
    val step0 = TraceStep(id = "stp_0", runId = run.id, conversationId = conv.id, index = 0, kind = "reasoning", text = "Thinking...")
    state = HubStateReducer.applyAll(
      state,
      listOf(
        HubEvent.TraceStepUpdated(4L, 210L, step2),
        HubEvent.TraceStepUpdated(5L, 215L, step0),
        HubEvent.MessageUpdated(6L, 250L, streaming.copy(text = "Hello world!", final = true)),
        HubEvent.RunFinished(7L, 260L, run.copy(status = "succeeded", finishedAt = 260L)),
      ),
    )

    val msgs = HubSelectors.messagesFor(state, conv.id)
    assertEquals(1, msgs.size)
    assertEquals("Hello world!", msgs[0].text)
    assertTrue(msgs[0].final)
    assertEquals(listOf("stp_0", "stp_2"), HubSelectors.traceStepsForRun(state, run.id).map { it.id })
    assertNull(HubSelectors.activeRun(state, conv.id))
  }

  @Test
  fun `conversation deleted cascades child state and tombstones against late events`() {
    val run = Run(id = "run_1", conversationId = conv.id, botId = conv.botId, status = "running", startedAt = 100L)
    val approval = Approval(
      id = "apr_1",
      runId = run.id,
      conversationId = conv.id,
      callId = "call_1",
      tool = "bash",
      risk = "exec",
      summary = "Run ls",
      argsHash = "sha256:" + "a".repeat(64),
      status = "pending",
      createdAt = 100L,
      expiresAt = 200L,
    )
    val secret = SecretRequest(
      id = "srq_1",
      botId = conv.botId,
      runId = run.id,
      conversationId = conv.id,
      callId = "call_2",
      label = "Sudo password",
      use = SecretUse.Sudo("dev_1"),
      status = "pending",
      createdAt = 100L,
      expiresAt = 200L,
    )
    val bHelp = BrowserHelp(id = "bhp_1", runId = run.id, conversationId = conv.id, botId = conv.botId, deviceId = "dev_1", host = "example.com", reason = "Captcha", status = "waiting", createdAt = 100L, expiresAt = 900L)
    val dHelp = DesktopHelp(id = "dhf_1", runId = run.id, conversationId = conv.id, botId = conv.botId, deviceId = "dev_1", boxId = "dsb_1", reason = "2FA", status = "waiting", createdAt = 100L, expiresAt = 900L)

    var state = HubStateReducer.applyAll(
      HubState(),
      listOf(
        HubEvent.ConversationCreated(1L, 100L, conv),
        HubEvent.RunStarted(2L, 100L, run),
        HubEvent.MessageCreated(3L, 100L, Message(id = "msg_1", conversationId = conv.id, role = "user", text = "hi", final = true, createdAt = 100L)),
        HubEvent.TraceStepUpdated(4L, 100L, TraceStep(id = "stp_1", runId = run.id, conversationId = conv.id, index = 0, kind = "note", text = "n")),
        HubEvent.ApprovalRequested(5L, 100L, approval),
        HubEvent.SecretRequested(6L, 100L, secret),
        HubEvent.BrowserHelpChanged(7L, 100L, bHelp),
        HubEvent.DesktopHelpChanged(8L, 100L, dHelp),
      ),
    )
    assertEquals(1, HubSelectors.pendingApprovalsFor(state, conv.id).size)
    assertEquals(1, HubSelectors.activeSecretRequestsFor(state, conv.id).size)
    assertEquals(1, HubSelectors.activeBrowserHelpsFor(state, conv.id, nowMs = 500L).size)
    assertEquals(1, HubSelectors.activeDesktopHelpsFor(state, conv.id, nowMs = 500L).size)

    state = HubStateReducer.apply(state, HubEvent.ConversationDeleted(9L, 200L, conv.id))
    assertTrue(state.conversations.isEmpty())
    assertTrue(state.messages.isEmpty())
    assertTrue(state.runs.isEmpty())
    assertTrue(state.stepsByRun.isEmpty())
    assertTrue(state.approvals.isEmpty())
    assertTrue(state.secretRequests.isEmpty())
    assertTrue(state.browserHelps.isEmpty())
    assertTrue(state.desktopHelps.isEmpty())

    // Late message or conversation upsert must be ignored due to tombstone.
    state = HubStateReducer.apply(state, HubEvent.MessageCreated(10L, 250L, Message(id = "msg_late", conversationId = conv.id, role = "assistant", text = "late", final = true, createdAt = 250L)))
    assertTrue(state.messages.isEmpty())
  }

  @Test
  fun `handles tasks, devices, bots, and unread counters`() {
    val task1 = Task(id = "tsk_1", botId = "bot_1", conversationId = "cnv_t1", title = "Work", state = "working", updatedAt = 10L)
    val task2 = Task(id = "tsk_2", botId = "bot_1", conversationId = "cnv_t2", title = "Done", state = "settled", updatedAt = 99L)
    val device = Device(id = "dev_1", name = "Workstation", status = "offline")
    val bot = Bot(id = "bot_1", name = "Boss")

    var state = HubStateReducer.applyAll(
      HubState(),
      listOf(
        HubEvent.TaskUpdated(1L, 10L, task2),
        HubEvent.TaskUpdated(2L, 10L, task1),
        HubEvent.DeviceStatusChanged(3L, 10L, "dev_1", "online"), // ignored until DeviceUpdated
        HubEvent.DeviceUpdated(4L, 10L, device),
        HubEvent.DeviceStatusChanged(5L, 15L, "dev_1", "online", lastSeenAt = 15L),
        HubEvent.BotChanged(6L, 20L, bot),
        HubEvent.ConversationCreated(7L, 20L, conv),
        HubEvent.MessageCreated(8L, 25L, Message(id = "m1", conversationId = conv.id, role = "assistant", text = "hi", final = true, createdAt = 25L)),
      ),
    )

    assertEquals(listOf("tsk_1", "tsk_2"), HubSelectors.orderedTasks(state).map { it.id })
    assertEquals(1, HubSelectors.workingTaskCount(state))
    assertEquals("online", state.devices["dev_1"]?.status)
    assertEquals(1L, state.botsVersion)
    assertEquals(1, state.bots.size)

    state = HubStateReducer.markConversationRead(state, conv.id, 10L)
    assertEquals(1, HubSelectors.unreadCountFor(state, conv.id))
    state = HubStateReducer.markConversationRead(state, conv.id, 25L)
    assertEquals(0, HubSelectors.unreadCountFor(state, conv.id))

    state = HubStateReducer.apply(state, HubEvent.TaskDeleted(9L, 30L, "tsk_1"))
    assertEquals(0, HubSelectors.workingTaskCount(state))
    state = HubStateReducer.apply(state, HubEvent.BotDeleted(10L, 31L, "bot_1"))
    assertTrue(state.bots.isEmpty())
    assertEquals(2L, state.botsVersion)
  }
}
