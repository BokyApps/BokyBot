package dev.bokybot.app.ui.settings

import dev.bokybot.app.core.KeyValue
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatFontScaleTest {
  private class MemoryKeyValue : KeyValue {
    val map = HashMap<String, String>()

    override fun get(key: String): String? = map[key]

    override fun put(key: String, value: String?) {
      if (value == null) map.remove(key) else map[key] = value
    }
  }

  @Test
  fun `steps match the web chat font control`() {
    assertEquals(listOf("xs", "sm", "md", "lg", "xl"), ChatFontScale.entries.map { it.key })
    assertEquals(listOf(12, 13, 14, 16, 18), ChatFontScale.entries.map { it.px })
    assertEquals(ChatFontScale.MEDIUM, ChatFontScale.DEFAULT)
    assertEquals(1f, ChatFontScale.MEDIUM.scale)
  }

  @Test
  fun `unknown stored values fall back to the default`() {
    assertEquals(ChatFontScale.DEFAULT, ChatFontScale.fromKey(null))
    assertEquals(ChatFontScale.DEFAULT, ChatFontScale.fromKey("huge"))
    assertEquals(ChatFontScale.LARGE, ChatFontScale.fromKey("lg"))
  }

  @Test
  fun `store round trips and clears the default`() {
    val kv = MemoryKeyValue()
    val store = ChatFontPreferenceStore(kv)
    assertEquals(ChatFontScale.DEFAULT, store.get())
    store.set(ChatFontScale.XLARGE)
    assertEquals("xl", kv.map[ChatFontPreferenceStore.KEY])
    assertEquals(ChatFontScale.XLARGE, store.get())
    store.set(ChatFontScale.DEFAULT)
    assertNull(kv.map[ChatFontPreferenceStore.KEY])
    assertFalse(kv.map.containsKey(ChatFontPreferenceStore.KEY))
  }

  @Test
  fun `owner-only sections are hidden from members`() {
    val member = SettingsSection.visibleFor(isOwner = false)
    assertFalse(member.contains(SettingsSection.BRAINS))
    assertFalse(member.contains(SettingsSection.ADVANCED))
    assertTrue(member.contains(SettingsSection.REGISTRY))
    assertEquals(SettingsSection.entries, SettingsSection.visibleFor(isOwner = true))
  }
}
