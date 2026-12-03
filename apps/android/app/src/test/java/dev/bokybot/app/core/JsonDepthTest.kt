package dev.bokybot.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class JsonDepthTest {
  @Test
  fun `a message of thirty thousand nested arrays is invalid instead of a stack overflow`() {
    val nested = "[".repeat(30_000) + "]".repeat(30_000)
    val message = """{"type":"hello","x":$nested}"""
    assertTrue(message.length < Bridge.MAX_MESSAGE_BYTES)
    assertFalse(JsonDepth.within(message))
    assertEquals(BridgeMessage.Invalid, Bridge.parse(message))
  }

  @Test
  fun `sixteen nested containers pass and seventeen are refused`() {
    assertTrue(JsonDepth.within("[".repeat(16) + "]".repeat(16)))
    assertFalse(JsonDepth.within("[".repeat(17) + "]".repeat(17)))
    // The bridge's outermost object counts too: an object with fifteen arrays is depth 16.
    assertTrue(JsonDepth.within("""{"type":"hello","x":${"[".repeat(15)}${"]".repeat(15)}}"""))
  }

  @Test
  fun `brackets inside a string do not count toward the depth`() {
    val text = """{"a":"${"[".repeat(100)}"}"""
    assertTrue(JsonDepth.within(text))
  }

  @Test
  fun `an escaped quote keeps the string open so its brackets stay text`() {
    // The `\"` does not end the literal, so all of these brackets are string content.
    val text = """{"a":"x\"${"[".repeat(100)}"}"""
    assertTrue(JsonDepth.within(text))
  }

  @Test
  fun `a message at the depth limit still parses as its type`() {
    val message = """{"type":"hello","x":${"[".repeat(15)}${"]".repeat(15)}}"""
    assertEquals(BridgeMessage.Hello, Bridge.parse(message))
  }
}
