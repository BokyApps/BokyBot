package dev.bokybot.app.widget

import dev.bokybot.app.core.KeyValue
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WidgetTranscriptStoreTest {
  private class MemoryKeyValue : KeyValue {
    val values = LinkedHashMap<String, String>()

    override fun get(key: String): String? = values[key]

    override fun put(key: String, value: String?) {
      if (value == null) values.remove(key) else values[key] = value
    }
  }

  private val hubId = "0123456789abcdef"
  private val otherHub = "fedcba9876543210"

  private fun lines(count: Int): List<StoredLine> =
    (0 until count).map { index ->
      StoredLine("msg_$index", if (index % 2 == 0) "user" else "assistant", "line $index", index.toLong())
    }

  private fun transcript(
    messages: List<StoredLine> = emptyList(),
    signedOut: Boolean = false,
    running: Boolean = false,
  ) = BotTranscript("Boss", "cnv_1", signedOut, running, messages)

  @Test
  fun `a saved transcript reads back unchanged`() {
    val store = WidgetTranscriptStore(MemoryKeyValue())
    store.save(hubId, "bot_boss", transcript(lines(3), running = true))
    val read = store.transcript(hubId, "bot_boss")
    assertEquals("Boss", read?.botName)
    assertEquals("cnv_1", read?.conversationId)
    assertEquals(false, read?.signedOut)
    assertEquals(true, read?.running)
    assertEquals(listOf("line 0", "line 1", "line 2"), read?.messages?.map { it.text })
  }

  @Test
  fun `the same bot on another Hub is another transcript, and a second save replaces`() {
    val store = WidgetTranscriptStore(MemoryKeyValue())
    store.save(hubId, "bot_boss", transcript(lines(1)))
    store.save(otherHub, "bot_boss", transcript(lines(2)))
    assertEquals(1, store.transcript(hubId, "bot_boss")?.messages?.size)
    assertEquals(2, store.transcript(otherHub, "bot_boss")?.messages?.size)
    store.save(hubId, "bot_boss", transcript(lines(5), signedOut = true))
    val read = store.transcript(hubId, "bot_boss")
    assertEquals(true, read?.signedOut)
    assertEquals(5, read?.messages?.size)
  }

  @Test
  fun `more lines than the cap keep only the newest`() {
    val store = WidgetTranscriptStore(MemoryKeyValue())
    val many = (0 until 40).map { index ->
      StoredLine("msg_$index", "user", "text $index", index.toLong())
    }
    store.save(hubId, "bot_boss", transcript(many))
    val kept = store.transcript(hubId, "bot_boss")?.messages ?: emptyList()
    assertTrue(kept.size <= WidgetTranscriptStore.MAX_MESSAGES)
    // The newest survive: the last stored line is still the last kept one.
    assertEquals("text 39", kept.last().text)
  }

  @Test
  fun `a line longer than the cap is truncated on the way in, and back out again`() {
    val store = WidgetTranscriptStore(MemoryKeyValue())
    val long = StoredLine("msg_1", "user", "a".repeat(5_000), 1L)
    store.save(hubId, "bot_boss", transcript(listOf(long)))
    assertEquals(
      WidgetTranscriptStore.MAX_TEXT_CHARS,
      store.transcript(hubId, "bot_boss")?.messages?.first()?.text?.length,
    )
  }

  @Test
  fun `a corrupt document reads as nothing, never as a crash or a stale bot`() {
    val keyValue = MemoryKeyValue()
    val store = WidgetTranscriptStore(keyValue)
    keyValue.values["widget.transcripts"] = "{not json"
    assertNull(store.transcript(hubId, "bot_boss"))
    keyValue.values["widget.transcripts"] =
      """{"version":99,"transcripts":[{"hubId":"0123456789abcdef","botId":"bot_boss"}]}"""
    assertNull(store.transcript(hubId, "bot_boss"))
    // A wrong version is a rewrite, not a merge: the next save works.
    store.save(hubId, "bot_boss", transcript(lines(1)))
    assertEquals(1, store.transcript(hubId, "bot_boss")?.messages?.size)
  }

  @Test
  fun `ids that are not a Hub's or a bot's are refused, so no other file or bot is touched`() {
    val store = WidgetTranscriptStore(MemoryKeyValue())
    store.save("../etc", "bot_boss", transcript())
    store.save(hubId, "../../etc", transcript())
    assertNull(store.transcript("../etc", "bot_boss"))
    assertNull(store.transcript(hubId, "../../etc"))
    assertNull(store.transcript(hubId, "bot_boss"))
  }

  @Test
  fun `forgetting a Hub drops exactly its transcripts`() {
    val store = WidgetTranscriptStore(MemoryKeyValue())
    store.save(hubId, "bot_boss", transcript(lines(1)))
    store.save(otherHub, "bot_boss", transcript(lines(1)))
    store.forgetHub(hubId)
    assertNull(store.transcript(hubId, "bot_boss"))
    assertEquals(1, store.transcript(otherHub, "bot_boss")?.messages?.size)
    // Forgetting an unknown Hub keeps everything.
    store.forgetHub("aaaaaaaaaaaaaaaa")
    assertEquals(1, store.transcript(otherHub, "bot_boss")?.messages?.size)
  }

  @Test
  fun `a signed-out save wipes the stored messages, so a lapsed session shows nothing`() {
    val store = WidgetTranscriptStore(MemoryKeyValue())
    store.save(hubId, "bot_boss", transcript(lines(4), running = true))
    assertEquals(4, store.transcript(hubId, "bot_boss")?.messages?.size)
    // The 401 answer (review round 1): the words were readable only with the session that
    // just lapsed, so what replaces them is the sign-in state and no messages at all.
    store.save(
      hubId,
      "bot_boss",
      BotTranscript(
        botName = null,
        conversationId = null,
        signedOut = true,
        running = false,
        messages = emptyList(),
      ),
    )
    val read = store.transcript(hubId, "bot_boss")
    assertEquals(true, read?.signedOut)
    assertEquals(false, read?.running)
    assertEquals(emptyList<StoredLine>(), read?.messages)
  }

  @Test
  fun `marking a Hub signed out wipes every bot on that Hub and spares other Hubs`() {
    val store = WidgetTranscriptStore(MemoryKeyValue())
    store.save(hubId, "bot_alpha", transcript(lines(3), running = true))
    store.save(hubId, "bot_beta", transcript(lines(2)))
    store.save(otherHub, "bot_alpha", transcript(lines(4)))

    assertTrue(store.markHubSignedOut(hubId, "bot_alpha"))
    // Idempotent second call reports no further change.
    assertTrue(!store.markHubSignedOut(hubId, "bot_alpha"))

    for (bot in listOf("bot_alpha", "bot_beta")) {
      val read = store.transcript(hubId, bot)
      assertEquals(true, read?.signedOut)
      assertEquals(false, read?.running)
      assertNull(read?.botName)
      assertNull(read?.conversationId)
      assertEquals(emptyList<StoredLine>(), read?.messages)
    }
    assertEquals(4, store.transcript(otherHub, "bot_alpha")?.messages?.size)
  }

  @Test
  fun `write truncates oversized line text before serializing to KeyValue`() {
    val keyValue = MemoryKeyValue()
    val store = WidgetTranscriptStore(keyValue)
    val huge = StoredLine("msg_1", "user", "x".repeat(50_000), 1L)
    store.save(hubId, "bot_boss", transcript(listOf(huge)))
    val serialized = keyValue.values["widget.transcripts"] ?: ""
    assertTrue("serialized document was not capped on write", serialized.length < 4_000)
  }

  @Test
  fun `delayed 200 arriving after markHubSignedOut cannot restore wiped transcripts`() {
    val keyValue = MemoryKeyValue()
    val worker = WidgetTranscriptStore(keyValue)
    val signOutStore = WidgetTranscriptStore(keyValue)
    worker.save(hubId, "bot_alpha", transcript(lines(2)))
    worker.save(otherHub, "bot_alpha", transcript(lines(1)))

    // Worker captures the Hub's epoch BEFORE starting its network request.
    val preFetchEpoch = worker.epoch(hubId)
    val otherHubEpoch = worker.epoch(otherHub)

    // While the fetch is in flight, a 401 or user sign-out wipes the Hub across all bots.
    assertTrue(signOutStore.markHubSignedOut(hubId, "bot_alpha"))

    // Delayed HTTP 200 arrives for both an existing bot and another bot on the same Hub:
    // both writes must be rejected and leave the wiped state intact.
    assertFalse(
      worker.saveIfCurrent(hubId, "bot_alpha", preFetchEpoch, transcript(lines(5), running = true)),
    )
    assertFalse(
      worker.saveIfCurrent(hubId, "bot_beta", preFetchEpoch, transcript(lines(3))),
    )
    val wiped = worker.transcript(hubId, "bot_alpha")
    assertEquals(true, wiped?.signedOut)
    assertEquals(emptyList<StoredLine>(), wiped?.messages)
    assertNull(worker.transcript(hubId, "bot_beta"))

    // An unrelated Hub's epoch did not advance, so its in-flight fetch still lands.
    assertTrue(worker.saveIfCurrent(otherHub, "bot_alpha", otherHubEpoch, transcript(lines(4))))
    assertEquals(4, worker.transcript(otherHub, "bot_alpha")?.messages?.size)

    // After signing back in, a fresh fetch reads the new epoch and succeeds.
    val postSignInEpoch = worker.epoch(hubId)
    assertTrue(postSignInEpoch > preFetchEpoch)
    assertTrue(worker.saveIfCurrent(hubId, "bot_alpha", postSignInEpoch, transcript(lines(2))))
    assertEquals(false, worker.transcript(hubId, "bot_alpha")?.signedOut)
    assertEquals(2, worker.transcript(hubId, "bot_alpha")?.messages?.size)
  }

  @Test
  fun `delayed 200 arriving after forgetHub cannot recreate deleted cache entries`() {
    val keyValue = MemoryKeyValue()
    val worker = WidgetTranscriptStore(keyValue)
    val remover = WidgetTranscriptStore(keyValue)
    worker.save(hubId, "bot_alpha", transcript(lines(2)))
    worker.save(otherHub, "bot_alpha", transcript(lines(1)))

    // Worker captures the Hub's epoch BEFORE starting its network request.
    val preFetchEpoch = worker.epoch(hubId)
    val otherHubEpoch = worker.epoch(otherHub)

    // Hub is removed while the fetch is in flight.
    remover.forgetHub(hubId)
    assertNull(worker.transcript(hubId, "bot_alpha"))

    // Delayed HTTP 200 arrives: must be rejected and must not recreate the deleted entry.
    assertFalse(worker.saveIfCurrent(hubId, "bot_alpha", preFetchEpoch, transcript(lines(4))))
    assertNull(worker.transcript(hubId, "bot_alpha"))

    // Even a Hub removed before any transcript was ever cached still rejects delayed 200s.
    val emptyHub = "0011223344556677"
    val emptyHubEpoch = worker.epoch(emptyHub)
    remover.forgetHub(emptyHub)
    assertFalse(worker.saveIfCurrent(emptyHub, "bot_alpha", emptyHubEpoch, transcript(lines(1))))
    assertNull(worker.transcript(emptyHub, "bot_alpha"))

    // Other Hubs remain unaffected.
    assertTrue(worker.saveIfCurrent(otherHub, "bot_alpha", otherHubEpoch, transcript(lines(3))))
    assertEquals(3, worker.transcript(otherHub, "bot_alpha")?.messages?.size)
  }
}
