package dev.bokybot.app.core

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NotificationDeduplicatorTest {
  private class Store : KeyValue {
    val values = mutableMapOf<String, String>()
    override fun get(key: String) = values[key]
    override fun put(key: String, value: String?) { if (value == null) values.remove(key) else values[key] = value }
  }

  private fun preview(id: String? = "run:run_1", at: Long = 123) = PushPayload.Preview(
    PushPayload.Kind.MESSAGE, "cnv_chat", "bot_boss", "Boss", "Boss", "Reply ready", at, id,
  )

  @Test fun `local first and push first deduplicate across process restarts and hubs`() {
    val store = Store()
    assertTrue(NotificationDeduplicator(store).claim("hub1", preview()))
    assertFalse(NotificationDeduplicator(store).claim("hub1", preview().copy(body = "Full remote text")))
    assertTrue(NotificationDeduplicator(store).claim("hub2", preview()))
  }

  @Test fun `old Hub pushes deduplicate in either order`() {
    val dedup = NotificationDeduplicator(Store())
    assertTrue(dedup.claim("localFirst", preview()))
    assertFalse(dedup.claim("localFirst", preview(null)))
    assertTrue(dedup.claim("pushFirst", preview(null)))
    assertFalse(dedup.claim("pushFirst", preview()))
  }

  @Test fun `distinct IDs in same millisecond are delivered and receipts stay bounded`() {
    val dedup = NotificationDeduplicator(Store())
    assertTrue(dedup.claim("hub", preview("approval:a")))
    assertTrue(dedup.claim("hub", preview("approval:b")))
    repeat(600) { assertTrue(dedup.claim("hub", preview("run:$it", it.toLong()))) }
    assertTrue(dedup.claim("hub", preview("approval:a")))
  }
}
