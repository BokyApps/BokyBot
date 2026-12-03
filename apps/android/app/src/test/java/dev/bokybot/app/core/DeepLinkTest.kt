package dev.bokybot.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DeepLinkTest {
  @Test
  fun `the two fragments the design defines are accepted`() {
    assertTrue(DeepLink.valid("chats&bot=bot_abc"))
    assertTrue(DeepLink.valid("chats&conversation=cnv_abc"))
  }

  @Test
  fun `a bot fragment whose id is a path is refused`() {
    assertFalse(DeepLink.valid("chats&bot=../x"))
    assertFalse(DeepLink.valid("chats&bot=/etc/passwd"))
    assertFalse(DeepLink.valid("chats&bot=bot_a/../bot_b"))
  }

  @Test
  fun `extra parameters or a second fragment are refused`() {
    assertFalse(DeepLink.valid("chats&bot=bot_a&conversation=cnv_b"))
    assertFalse(DeepLink.valid("chats&bot=bot_a&foo=1"))
    assertFalse(DeepLink.valid("chats&bot=bot_a#bot_b"))
    assertFalse(DeepLink.valid("chats&bot=bot_a "))
  }

  @Test
  fun `another tab is refused, because the shell only opens the chat deep links`() {
    assertFalse(DeepLink.valid("settings"))
    assertFalse(DeepLink.valid("chats"))
    assertFalse(DeepLink.valid(""))
  }

  @Test
  fun `the builders produce fragments the validator accepts`() {
    assertEquals("chats&bot=bot_abc", DeepLink.bot("bot_abc"))
    assertEquals("chats&conversation=cnv_abc", DeepLink.conversation("cnv_abc"))
    assertTrue(DeepLink.valid(requireNotNull(DeepLink.bot("bot_abc"))))
    assertTrue(DeepLink.valid(requireNotNull(DeepLink.conversation("cnv_abc"))))
  }

  @Test
  fun `the builders refuse an id that is not Hub-shaped`() {
    assertNull(DeepLink.bot("../escape"))
    assertNull(DeepLink.bot("bot_"))
    assertNull(DeepLink.conversation("cnv_" + "a".repeat(65)))
  }
}
