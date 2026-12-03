package dev.bokybot.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ShortcutSpecTest {
  private val hub = "0123456789abcdef"

  @Test
  fun `a shortcut id is the Hub id and the bot id joined by a colon`() {
    assertEquals("$hub:bot_boss", ShortcutSpec.id(hub, "bot_boss"))
    assertEquals(hub, ShortcutSpec.hubOf("$hub:bot_boss"))
    assertNull(ShortcutSpec.hubOf("bot_boss"))
    assertNull(ShortcutSpec.hubOf("not-a-hub:bot_boss"))
  }

  @Test
  fun `a short label of ten characters or fewer is kept as it is`() {
    assertEquals("Boss", ShortcutSpec.shortLabel("Boss"))
    assertEquals("0123456789", ShortcutSpec.shortLabel("0123456789"))
  }

  @Test
  fun `a long label is cut to nine characters and an ellipsis`() {
    val label = ShortcutSpec.shortLabel("ServerGuy the builder")
    assertEquals(10, label.length)
    assertEquals("ServerGuy…", label)
  }

  @Test
  fun `a short label never splits a surrogate pair`() {
    val name = "😀".repeat(8)
    val label = ShortcutSpec.shortLabel(name)
    // Nine code units end in the middle of the fifth emoji; the half is dropped instead.
    assertEquals("😀😀😀😀…", label)
    assertEquals(9, label.length)
  }

  @Test
  fun `whitespace runs collapse to one space and other controls are dropped`() {
    assertEquals("Boss Admin", ShortcutSpec.shortLabel("  Boss\n\tAdmin  "))
    assertEquals("BossAdmin", ShortcutSpec.shortLabel("Boss\u0007Admin"))
  }

  @Test
  fun `a blank name becomes a label rather than an empty shortcut`() {
    assertEquals("Bot", ShortcutSpec.shortLabel("   "))
    assertEquals("Bot", ShortcutSpec.shortLabel(""))
  }
}
