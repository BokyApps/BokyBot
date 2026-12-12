package dev.bokybot.app.state

import dev.bokybot.app.protocol.Bot
import dev.bokybot.app.protocol.ClientBootstrapResponse
import dev.bokybot.app.protocol.Conversation
import dev.bokybot.app.protocol.HubEvent
import dev.bokybot.app.protocol.Message
import dev.bokybot.app.protocol.Run
import dev.bokybot.app.protocol.TraceStep
import dev.bokybot.app.protocol.User
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class HubStateReducerBatchTest {
  @Test
  fun applyBatchReducesManyEventsInOnePassAndProducesMinimalDelta() {
    val conv = Conversation(id = "cnv_1", botId = "bot_1", title = "Chat", updatedAt = 100L)
    val events = ArrayList<HubEvent>()
    events.add(HubEvent.ConversationCreated(seq = 1L, ts = 100L, conversation = conv))
    for (i in 1..150) {
      events.add(
        HubEvent.MessageCreated(
          seq = (i + 1).toLong(),
          ts = 100L + i,
          message =
            Message(
              id = "msg_$i",
              conversationId = "cnv_1",
              role = if (i % 2 == 0) "assistant" else "user",
              text = "line $i",
              createdAt = 1000L + i,
            ),
        ),
      )
    }

    val result = HubStateReducer.applyBatch(HubState(), events)
    assertTrue(result.changed)
    assertEquals(151L, result.state.lastSeq)
    assertEquals(150, result.state.messages["cnv_1"]?.size)
    assertEquals(1, result.delta.upsertedConversations.size)
    assertEquals(150, result.delta.upsertedMessages.size)
    assertTrue(result.delta.metaChanged)
  }

  @Test
  fun applyBootstrapHydratesStatePreservingReadTimestampsAndOmittingTraces() {
    val prev =
      HubState(
        lastSeq = 0L,
        lastReadAtByConversation = mapOf("cnv_1" to 500L, "cnv_old" to 200L),
      )
    val conv = Conversation(id = "cnv_1", botId = "bot_1", title = "Main", kind = "main", updatedAt = 900L)
    val msg = Message(id = "msg_10", conversationId = "cnv_1", role = "assistant", text = "latest", runId = "run_done", createdAt = 900L)
    val activeRun = Run(id = "run_live", conversationId = "cnv_1", botId = "bot_1", status = "running", startedAt = 950L)
    val recentRun = Run(id = "run_done", conversationId = "cnv_1", botId = "bot_1", status = "succeeded", startedAt = 850L)

    val payload =
      ClientBootstrapResponse(
        headSeq = 999L,
        user = User(id = "usr_1", displayName = "Sarel", role = "owner"),
        bots = listOf(Bot(id = "bot_1", name = "Boss")),
        primaryBotId = "bot_1",
        activeRuns = listOf(activeRun),
        recentRuns = listOf(recentRun),
        conversations = listOf(conv),
        recentMessages = mapOf("cnv_1" to listOf(msg)),
        hasMoreMessages = mapOf("cnv_1" to true),
      )

    val next = HubStateReducer.applyBootstrap(prev, payload)
    assertEquals(999L, next.lastSeq)
    assertEquals(1, next.conversations.size)
    assertEquals(2, next.runs.size)
    assertTrue(next.stepsByRun.isEmpty())
    assertEquals(true, next.hasMoreMessagesByConversation["cnv_1"])
    assertEquals(mapOf("cnv_1" to 500L), next.lastReadAtByConversation)
  }

  @Test
  fun prependMessagesDeduplicatesAndClearsHasMoreAtBeginning() {
    val existing =
      listOf(
        Message(id = "msg_3", conversationId = "cnv_1", role = "user", text = "3", createdAt = 300L),
        Message(id = "msg_4", conversationId = "cnv_1", role = "assistant", text = "4", createdAt = 400L),
      )
    val initial =
      HubState(
        messages = mapOf("cnv_1" to existing),
        hasMoreMessagesByConversation = mapOf("cnv_1" to true),
        loadingOlderMessages = setOf("cnv_1"),
      )
    val older =
      listOf(
        Message(id = "msg_1", conversationId = "cnv_1", role = "user", text = "1", createdAt = 100L),
        Message(id = "msg_2", conversationId = "cnv_1", role = "assistant", text = "2", createdAt = 200L),
        // Duplicate overlap should be ignored.
        Message(id = "msg_3", conversationId = "cnv_1", role = "user", text = "3", createdAt = 300L),
      )

    val updated = HubStateReducer.prependMessages(initial, "cnv_1", older, hasMore = false)
    assertEquals(listOf("msg_1", "msg_2", "msg_3", "msg_4"), updated.messages["cnv_1"]?.map { it.id })
    assertFalse(updated.hasMoreMessagesByConversation["cnv_1"] == true)
    assertFalse("cnv_1" in updated.loadingOlderMessages)
  }

  @Test
  fun traceLruEvictsOldestFinishedRunsWhileRetainingActiveRuns() {
    val activeRun = Run(id = "run_active", conversationId = "cnv_1", botId = "bot_1", status = "running", startedAt = 1L)
    val finishedRuns =
      (1..5).map { i ->
        Run(id = "run_fin_$i", conversationId = "cnv_1", botId = "bot_1", status = "succeeded", startedAt = 10L + i)
      }
    var state =
      HubState(
        runs = (listOf(activeRun) + finishedRuns).associateBy { it.id },
      )

    fun step(runId: String, idx: Int) =
      TraceStep(id = "stp_${runId}_$idx", runId = runId, conversationId = "cnv_1", index = idx, kind = "note", text = "ok")

    state = HubStateReducer.setRunTraceSteps(state, "run_active", listOf(step("run_active", 0)), maxFinishedTraceRuns = 2)
    for (r in finishedRuns) {
      state = HubStateReducer.setRunTraceSteps(state, r.id, listOf(step(r.id, 0)), maxFinishedTraceRuns = 2)
    }

    // Active run MUST stay, plus only the 2 most recently loaded finished runs (4 and 5).
    assertTrue("run_active" in state.stepsByRun)
    assertTrue("run_fin_4" in state.stepsByRun)
    assertTrue("run_fin_5" in state.stepsByRun)
    assertFalse("run_fin_1" in state.stepsByRun)
    assertFalse("run_fin_2" in state.stepsByRun)
    assertFalse("run_fin_3" in state.stepsByRun)
  }
}
