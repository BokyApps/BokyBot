package dev.bokybot.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WidgetStoreTest {
  private val hubId = "0123456789abcdef"
  private val otherHub = "fedcba9876543210"

  private class MemoryKeyValue : KeyValue {
    val values = LinkedHashMap<String, String>()

    override fun get(key: String): String? = values[key]

    override fun put(key: String, value: String?) {
      if (value == null) values.remove(key) else values[key] = value
    }
  }

  private object NoAvatars : AvatarFiles {
    override fun existing(hubId: String, botId: String): String? = null

    override fun write(hubId: String, botId: String, png: ByteArray): Boolean = false

    override fun delete(hubId: String, botId: String) = Unit

    override fun deleteHub(hubId: String) = Unit
  }

  private fun cache(store: KeyValue = MemoryKeyValue()): BotCache = BotCache(store, NoAvatars, now = { 0L })

  private fun hub(id: String = hubId, name: String = "Home") = Hub(id, "https://hub.example.com", name)

  @Test
  fun `a widget keeps the Hub and bot it was configured with`() {
    val store = WidgetStore(MemoryKeyValue())
    assertTrue(store.save(7, hubId, "bot_boss"))
    assertEquals(WidgetState(hubId, "bot_boss"), store.load(7))
  }

  @Test
  fun `forgetting a widget removes it, so a reused widget id starts unset`() {
    val store = WidgetStore(MemoryKeyValue())
    store.save(7, hubId, "bot_boss")
    store.forget(7)
    assertNull(store.load(7))
  }

  @Test
  fun `forgetting every widget of a Hub leaves the other Hub's widgets alone`() {
    val store = WidgetStore(MemoryKeyValue())
    store.save(1, hubId, "bot_a")
    store.save(2, hubId, "bot_b")
    store.save(3, otherHub, "bot_c")
    store.forgetHub(hubId)
    assertEquals(setOf(3), store.widgets().keys)
    assertEquals(setOf(3), store.widgetsFor(otherHub))
  }

  @Test
  fun `a widget whose Hub was removed is not found`() {
    val store = WidgetStore(MemoryKeyValue())
    store.save(7, hubId, "bot_boss")
    assertEquals(WidgetTarget.Gone, store.resolve(7, emptyList(), cache()))
  }

  @Test
  fun `a widget whose bot left the cache is not found`() {
    val cacheStore = MemoryKeyValue()
    val cache = cache(cacheStore)
    cache.replace(hubId, listOf(BotInfo("bot_boss", "Boss", null)))
    val store = WidgetStore(MemoryKeyValue())
    store.save(7, hubId, "bot_boss")
    assertTrue(store.resolve(7, listOf(hub()), cache) is WidgetTarget.Bot)

    // The Hub's page sent a list without that bot; the widget must not keep its name.
    cache.replace(hubId, listOf(BotInfo("bot_other", "Other", null)))
    assertEquals(WidgetTarget.Gone, store.resolve(7, listOf(hub()), cache))
  }

  @Test
  fun `a widget that was never configured is unset`() {
    assertEquals(WidgetTarget.Unset, WidgetStore(MemoryKeyValue()).resolve(7, listOf(hub()), cache()))
  }

  @Test
  fun `a resolved widget carries the current name, avatar and Hub name`() {
    val cacheStore = MemoryKeyValue()
    val cache = cache(cacheStore)
    cache.replace(hubId, listOf(BotInfo("bot_boss", "Boss", null)))
    val store = WidgetStore(MemoryKeyValue())
    store.save(7, hubId, "bot_boss")
    val target = store.resolve(7, listOf(hub(name = "Renamed")), cache)
    assertTrue(target is WidgetTarget.Bot)
    assertEquals("Renamed", (target as WidgetTarget.Bot).hub.name)
    assertEquals("Boss", target.bot.name)
  }

  @Test
  fun `a malformed widget id or Hub id is refused and nothing is stored`() {
    val store = WidgetStore(MemoryKeyValue())
    assertFalse(store.save(0, hubId, "bot_boss"))
    assertFalse(store.save(-3, hubId, "bot_boss"))
    assertFalse(store.save(7, "../escape", "bot_boss"))
    assertFalse(store.save(7, hubId, "../bot"))
    assertTrue(store.widgets().isEmpty())
  }

  @Test
  fun `a corrupt widget document is read as no widgets`() {
    val kv = MemoryKeyValue()
    kv.put("widget.targets", "[]")
    assertTrue(WidgetStore(kv).widgets().isEmpty())
  }
}
