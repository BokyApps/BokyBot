package dev.bokybot.app.core

import java.util.Base64
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PushPayloadTest {
  @Test fun `optional notification identity survives encrypted payload parsing`() {
    val parsed = PushPayload.parse(payload(extra = { put("notificationId", "run:run_123") })) as PushPayload.Preview
    assertEquals("run:run_123", parsed.notificationId)
    assertNull((PushPayload.parse(payload()) as PushPayload.Preview).notificationId)
    assertEquals(PushPayload.Wake, PushPayload.parse(payload(extra = { put("notificationId", "x".repeat(161)) })))
  }
  private fun payload(
    v: Int = 1,
    kind: String = "message",
    conversationId: String? = "cnv_abc",
    botId: String? = "bot_abc",
    botName: String? = "Boss",
    title: String = "Boss",
    body: String = "Done",
    at: Long? = 1_762_750_000_000,
    extra: JSONObject.() -> Unit = {},
  ): String {
    val message = JSONObject().put("v", v).put("kind", kind).put("title", title).put("body", body)
    at?.let { message.put("at", it) }
    conversationId?.let { message.put("conversationId", it) }
    botId?.let { message.put("botId", it) }
    botName?.let { message.put("botName", it) }
    message.extra()
    return message.toString()
  }

  private fun preview(raw: String): PushPayload.Preview {
    val parsed = PushPayload.parse(raw)
    assertTrue("expected a preview, got $parsed", parsed is PushPayload.Preview)
    return parsed as PushPayload.Preview
  }

  @Test
  fun `a message preview keeps every field`() {
    val parsed = preview(payload(body = "Hello there"))
    assertEquals(PushPayload.Kind.MESSAGE, parsed.kind)
    assertEquals("cnv_abc", parsed.conversationId)
    assertEquals("bot_abc", parsed.botId)
    assertEquals("Boss", parsed.botName)
    assertEquals("Boss", parsed.title)
    assertEquals("Hello there", parsed.body)
    assertEquals(1_762_750_000_000, parsed.at)
  }

  @Test
  fun `all four kinds the design names are previews`() {
    for (kind in listOf("message", "approval", "routine", "note")) {
      assertEquals(kind, PushPayload.Kind.fromWire(kind)?.wire, kind)
      assertEquals(kind, preview(payload(kind = kind)).kind.wire, kind)
    }
  }

  @Test
  fun `a preview without the optional ids or bot name is still usable`() {
    val parsed = preview(payload(conversationId = null, botId = null, botName = null))
    assertNull(parsed.conversationId)
    assertNull(parsed.botId)
    assertNull(parsed.botName)
  }

  @Test
  fun `a version or timestamp that is not a plain integer is content-free`() {
    assertEquals(PushPayload.Wake, PushPayload.parse(payload { put("v", "1") }))
    assertEquals(PushPayload.Wake, PushPayload.parse(payload { put("v", 1.5) }))
    assertEquals(PushPayload.Wake, PushPayload.parse(payload { put("at", 1.5) }))
    assertEquals(PushPayload.Wake, PushPayload.parse(payload { put("at", "1762750000000") }))
  }

  @Test
  fun `the version zero wake-up is content-free`() {
    assertEquals(PushPayload.Wake, PushPayload.parse("""{"v":0,"t":"wake"}"""))
  }

  @Test
  fun `garbage, empty text and trailing JSON are content-free`() {
    assertEquals(PushPayload.Wake, PushPayload.parse(""))
    assertEquals(PushPayload.Wake, PushPayload.parse("not json"))
    assertEquals(PushPayload.Wake, PushPayload.parse("[]"))
    assertEquals(PushPayload.Wake, PushPayload.parse("""{"v":1,"kind":"message","title":"Boss","body":"x","at":1}{}"""))
  }

  @Test
  fun `a missing or unknown version, kind or timestamp is content-free`() {
    assertEquals(PushPayload.Wake, PushPayload.parse(payload(v = 2)))
    assertEquals(PushPayload.Wake, PushPayload.parse(payload(kind = "alert")))
    assertEquals(PushPayload.Wake, PushPayload.parse(payload(at = null)))
    assertEquals(PushPayload.Wake, PushPayload.parse(payload(at = -1)))
  }

  @Test
  fun `a bad id is content-free`() {
    for (id in listOf("BOT_abc", "bo_abc", "bot_", "bot_" + "a".repeat(65), "../etc/passwd", "cnv_a b")) {
      assertEquals("id $id", PushPayload.Wake, PushPayload.parse(payload(conversationId = id)))
      assertEquals("id $id", PushPayload.Wake, PushPayload.parse(payload(botId = id)))
    }
  }

  @Test
  fun `a payload over two kibibytes is content-free before it is parsed`() {
    val huge = payload(body = "a".repeat(PushPayload.MAX_BYTES))
    assertTrue(huge.toByteArray(Charsets.UTF_8).size > PushPayload.MAX_BYTES)
    assertEquals(PushPayload.Wake, PushPayload.parse(huge))
  }

  @Test
  fun `deeply nested JSON is content-free before org json recurses`() {
    val deep =
      """{"v":1,"kind":"message","title":"Boss","body":"x","at":1,"x":${"[".repeat(JsonDepth.MAX + 4)}${"]".repeat(JsonDepth.MAX + 4)}}"""
    assertEquals(PushPayload.Wake, PushPayload.parse(deep))
  }

  @Test
  fun `controls, bidi and zero-width characters are stripped again on the device`() {
    val parsed = preview(payload(body = "Bo\u200Bss\u202E!\u202C\u0007"))
    assertEquals("Boss!", parsed.body)
  }

  @Test
  fun `whitespace runs collapse to one space`() {
    val parsed = preview(payload(body = "line\nbreak\tand   spaces"))
    assertEquals("line break and spaces", parsed.body)
  }

  @Test
  fun `a lone presentation selector stays but a variation-selector run is stripped`() {
    assertEquals("❤\uFE0F", preview(payload(body = "❤\uFE0F")).body)
    assertEquals("❤", preview(payload(body = "❤\uFE0F\uFE0F")).body)
  }

  @Test
  fun `a body over one hundred and sixty code points is cut with an ellipsis`() {
    val parsed = preview(payload(body = "é".repeat(200)))
    assertEquals(PushPayload.MAX_BODY, parsed.body.codePointCount(0, parsed.body.length))
    assertTrue(parsed.body.endsWith(PushPayload.CUT))
    assertEquals("é".repeat(PushPayload.MAX_BODY - 1), parsed.body.removeSuffix(PushPayload.CUT))
  }

  @Test
  fun `a cut never splits a surrogate pair`() {
    val parsed = preview(payload(body = "\uD83D\uDE00".repeat(200)))
    val body = parsed.body
    assertEquals(PushPayload.MAX_BODY, body.codePointCount(0, body.length))
    assertTrue(body.endsWith(PushPayload.CUT))
    assertEquals(159 * 2 + 1, body.length)
  }

  @Test
  fun `a title or bot name over eighty code points is content-free`() {
    assertEquals(PushPayload.Wake, PushPayload.parse(payload(title = "a".repeat(81))))
    assertEquals(PushPayload.Wake, PushPayload.parse(payload(botName = "a".repeat(81))))
  }

  @Test
  fun `a blank title or body is content-free`() {
    assertEquals(PushPayload.Wake, PushPayload.parse(payload(title = "   ")))
    assertEquals(PushPayload.Wake, PushPayload.parse(payload(body = "\u200B\u202E")))
  }

  @Test
  fun `the byte parser refuses invalid utf eight and accepts a valid payload`() {
    val valid = payload().toByteArray(Charsets.UTF_8)
    assertTrue(PushPayload.parse(valid) is PushPayload.Preview)
    assertEquals(PushPayload.Wake, PushPayload.parse(byteArrayOf(0xC3.toByte(), 0x28)))
    assertEquals(PushPayload.Wake, PushPayload.parse(ByteArray(PushPayload.MAX_BYTES + 1) { 'a'.code.toByte() }))
  }

  @Test
  fun `the cleaned body is never more than one hundred and sixty code points`() {
    val parsed = preview(payload(body = "a".repeat(160) + "\u200B".repeat(40) + "b"))
    assertEquals(PushPayload.MAX_BODY, parsed.body.codePointCount(0, parsed.body.length))
    assertTrue(parsed.body.endsWith(PushPayload.CUT))
  }

  @Test
  fun `a vapid-like base64 blob is not an id`() {
    val base64 = Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(65) { 0x04 })
    assertNull(DeepLink.conversationFragment(base64))
  }
}
