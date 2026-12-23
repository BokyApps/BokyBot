package dev.bokybot.app.core

import java.util.Base64
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BridgeTest {
  private val pngMagic = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)

  private fun png(size: Int = 32): ByteArray =
    pngMagic + ByteArray((size - pngMagic.size).coerceAtLeast(0))

  private fun base64(bytes: ByteArray): String = Base64.getEncoder().encodeToString(bytes)

  private fun bots(vararg entries: String): String = """{"type":"bots","bots":[${entries.joinToString(",")}]}"""

  private fun bot(
    id: String = "bot_abc",
    name: String = "Boss",
    avatar: String? = null,
  ): String {
    val avatarPart = if (avatar == null) "" else ",\"avatarPng\":\"$avatar\""
    return "{\"id\":\"$id\",\"name\":\"$name\"$avatarPart}"
  }

  @Test
  fun `hello is a message and its reply carries version one and the implemented features`() {
    assertEquals(BridgeMessage.Hello, Bridge.parse("""{"type":"hello"}"""))
    val reply = JSONObject(Bridge.helloReply())
    assertEquals("hello", reply.getString("type"))
    assertEquals(1, reply.getInt("version"))
    val features = reply.getJSONArray("features")
    assertEquals(
      listOf("push", "signin", "reauth", "open", "widget", "share", "phoneControls", "notifications"),
      (0 until features.length()).map { features.getString(it) },
    )
  }

  @Test
  fun `signin, push unregister and share ready are recognized`() {
    assertEquals(BridgeMessage.Signin, Bridge.parse("""{"type":"signin"}"""))
    assertEquals(BridgeMessage.PushUnregister, Bridge.parse("""{"type":"push.unregister"}"""))
    assertEquals(BridgeMessage.ShareReady, Bridge.parse("""{"type":"share.ready"}"""))
  }

  @Test
  fun `push register carries a valid vapid key`() {
    val vapid = Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(65) { 0x04 })
    assertEquals(BridgeMessage.PushRegister(vapid), Bridge.parse("""{"type":"push.register","vapidKey":"$vapid"}"""))
  }

  @Test
  fun `push register without a valid vapid key is invalid`() {
    assertEquals(BridgeMessage.Invalid, Bridge.parse("""{"type":"push.register"}"""))
    assertEquals(BridgeMessage.Invalid, Bridge.parse("""{"type":"push.register","vapidKey":""}"""))
    assertEquals(BridgeMessage.Invalid, Bridge.parse("""{"type":"push.register","vapidKey":"abc"}"""))
    val padded = Base64.getUrlEncoder().encodeToString(ByteArray(65) { 0x04 })
    assertEquals(BridgeMessage.Invalid, Bridge.parse("""{"type":"push.register","vapidKey":"$padded"}"""))
    val wrongPoint = Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(65) { 0x05 })
    assertEquals(BridgeMessage.Invalid, Bridge.parse("""{"type":"push.register","vapidKey":"$wrongPoint"}"""))
  }

  @Test
  fun `push endpoint and error replies are built only from safe values`() {
    val p256dh = Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(65) { 0x04 })
    val auth = Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(16) { 0x01 })
    val endpoint = JSONObject(requireNotNull(Bridge.pushEndpoint("https://push.example/e/token", p256dh, auth)))
    assertEquals("push.endpoint", endpoint.getString("type"))
    assertEquals("https://push.example/e/token", endpoint.getString("endpoint"))
    assertEquals(p256dh, endpoint.getJSONObject("keys").getString("p256dh"))
    assertEquals(auth, endpoint.getJSONObject("keys").getString("auth"))

    assertNull(Bridge.pushEndpoint("javascript:alert(1)", p256dh, auth))
    assertNull(Bridge.pushEndpoint("https://push.example/\nheader", p256dh, auth))
    assertNull(Bridge.pushEndpoint("https://push.example/e", "not a key", auth))
    assertNull(Bridge.pushEndpoint("https://push.example/e", p256dh, "a".repeat(300)))
  }

  @Test
  fun `a push error names one of the design's three reasons and falls back to failed`() {
    assertEquals("permission_denied", JSONObject(Bridge.pushError("permission_denied")).getString("reason"))
    assertEquals("no_distributor", JSONObject(Bridge.pushError("no_distributor")).getString("reason"))
    assertEquals("failed", JSONObject(Bridge.pushError("something else")).getString("reason"))
    assertEquals("push.unregistered", JSONObject(Bridge.pushUnregistered()).getString("type"))
  }

  @Test
  fun `a known type with extra fields still parses, so a newer page is not refused`() {
    assertEquals(BridgeMessage.Hello, Bridge.parse("""{"type":"hello","v":2,"extra":true}"""))
  }

  @Test
  fun `an unknown type is ignored rather than treated as malformed`() {
    assertEquals(BridgeMessage.Unknown, Bridge.parse("""{"type":"teleport"}"""))
  }

  @Test
  fun `malformed JSON, a non-object and trailing junk are invalid`() {
    assertEquals(BridgeMessage.Invalid, Bridge.parse("{"))
    assertEquals(BridgeMessage.Invalid, Bridge.parse("[]"))
    assertEquals(BridgeMessage.Invalid, Bridge.parse("""{"type":"hello"}{"type":"signin"}"""))
    assertEquals(BridgeMessage.Invalid, Bridge.parse("""{"type":1}"""))
    assertEquals(BridgeMessage.Invalid, Bridge.parse("""{"notType":"hello"}"""))
  }

  @Test
  fun `a message over the size cap is invalid before it is parsed`() {
    val huge = "{\"type\":\"hello\",\"pad\":\"" + "a".repeat(Bridge.MAX_MESSAGE_BYTES) + "\"}"
    assertEquals(BridgeMessage.Invalid, Bridge.parse(huge))
  }

  @Test
  fun `bots are parsed with their optional PNG avatar`() {
    val png = png()
    val message = Bridge.parse(bots(bot(), bot("bot_def", "Helper", base64(png))))
    assertTrue(message is BridgeMessage.Bots)
    val parsed = (message as BridgeMessage.Bots).bots
    assertEquals(2, parsed.size)
    assertEquals("bot_abc", parsed[0].id)
    assertEquals("Boss", parsed[0].name)
    assertNull(parsed[0].avatarPng)
    assertNotNull(parsed[1].avatarPng)
    assertTrue(png.contentEquals(parsed[1].avatarPng))
  }

  @Test
  fun `a bot id that is not a Hub id is invalid`() {
    for (id in listOf("BOT_abc", "bo_abc", "bot_", "bot_" + "a".repeat(65), "bot abc", "bot.abc")) {
      assertEquals("id $id", BridgeMessage.Invalid, Bridge.parse(bots(bot(id))))
    }
  }

  @Test
  fun `a bot name that is blank, too long or carries a control character is invalid`() {
    assertEquals(BridgeMessage.Invalid, Bridge.parse(bots(bot(name = "   "))))
    assertEquals(BridgeMessage.Invalid, Bridge.parse(bots(bot(name = "a".repeat(81)))))
    assertEquals(BridgeMessage.Invalid, Bridge.parse(bots(bot(name = "Boss\nAdmin"))))
  }

  @Test
  fun `an avatar that is not PNG bytes, or too large, is invalid`() {
    val notPng = base64(byteArrayOf(0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x00, 0x00))
    assertEquals(BridgeMessage.Invalid, Bridge.parse(bots(bot(avatar = notPng))))
    assertEquals(BridgeMessage.Invalid, Bridge.parse(bots(bot(avatar = "!!!!"))))
    val tooLarge = base64(png(Bridge.MAX_AVATAR_BYTES + 1))
    assertEquals(BridgeMessage.Invalid, Bridge.parse(bots(bot(avatar = tooLarge))))
  }

  @Test
  fun `a large avatar under the message cap is accepted`() {
    // 48 KiB of PNG is 64 KiB once base64-encoded, which alone fills the 64 KiB message
    // cap; the two caps are checked independently, so this is the largest avatar that can
    // travel in one `bots` message with room for the JSON around it.
    val avatar = png(40 * 1024)
    val message = Bridge.parse(bots(bot(avatar = base64(avatar))))
    assertTrue(message is BridgeMessage.Bots)
    assertTrue(avatar.contentEquals((message as BridgeMessage.Bots).bots[0].avatarPng))
  }

  @Test
  fun `a bots message without the list, or with duplicate ids, is invalid`() {
    assertEquals(BridgeMessage.Invalid, Bridge.parse("""{"type":"bots"}"""))
    assertEquals(BridgeMessage.Invalid, Bridge.parse("""{"type":"bots","bots":{}}"""))
    assertEquals(BridgeMessage.Invalid, Bridge.parse(bots(bot(), bot())))
  }

  @Test
  fun `no more than sixty-four bots are accepted`() {
    val entries = (0 until Bridge.MAX_BOTS).map { bot("bot_$it") }
    assertTrue(Bridge.parse(bots(*entries.toTypedArray())) is BridgeMessage.Bots)
    val tooMany = entries + bot("bot_extra")
    assertEquals(BridgeMessage.Invalid, Bridge.parse(bots(*tooMany.toTypedArray())))
  }

  @Test
  fun `widget pin needs a Hub-shaped bot id`() {
    assertEquals(BridgeMessage.WidgetPin("bot_abc"), Bridge.parse("""{"type":"widget.pin","botId":"bot_abc"}"""))
    assertEquals(BridgeMessage.Invalid, Bridge.parse("""{"type":"widget.pin"}"""))
    assertEquals(BridgeMessage.Invalid, Bridge.parse("""{"type":"widget.pin","botId":"../etc/passwd"}"""))
  }

  @Test
  fun `the widget result reply says whether the pin request was shown`() {
    val shown = JSONObject(Bridge.widgetResult(true))
    assertEquals("widget.result", shown.getString("type"))
    assertEquals(true, shown.getBoolean("ok"))
    val refused = JSONObject(Bridge.widgetResult(false))
    assertEquals("widget.result", refused.getString("type"))
    assertEquals(false, refused.getBoolean("ok"))
  }

  @Test
  fun `the open builder sends exactly one valid id`() {
    val conversation = JSONObject(requireNotNull(Bridge.open(conversationId = "cnv_abc")))
    assertEquals("open", conversation.getString("type"))
    assertEquals("cnv_abc", conversation.getString("conversationId"))
    assertTrue(!conversation.has("botId"))

    val bot = JSONObject(requireNotNull(Bridge.open(botId = "bot_abc")))
    assertEquals("bot_abc", bot.getString("botId"))

    assertNull(Bridge.open())
    assertNull(Bridge.open(conversationId = "cnv_abc", botId = "bot_abc"))
    assertNull(Bridge.open(conversationId = "not-an-id"))
  }

  @Test
  fun `deeply nested JSON messages are rejected without stack overflow`() {
    val deep = "[".repeat(120) + "]".repeat(120)
    assertEquals(BridgeMessage.Invalid, Bridge.parse("""{"type":"hello","x":$deep}"""))
  }

  @Test
  fun `spoofed non-PNG avatar bytes and prototype pollution keys are rejected or ignored`() {
    val svg = "<svg xmlns='http://www.w3.org/2000/svg'/>".toByteArray()
    assertEquals(BridgeMessage.Invalid, Bridge.parse(bots(bot(avatar = base64(svg)))))
    // Valid PNG magic but crafted IHDR claiming 4096x4096 pixels (decompression bomb).
    val bigIhdr = ByteArray(24)
    byteArrayOf(0x89.toByte(), 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a).copyInto(bigIhdr, 0)
    byteArrayOf(0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52).copyInto(bigIhdr, 8)
    bigIhdr[18] = 0x10 // width = 4096
    bigIhdr[22] = 0x10 // height = 4096
    val parsed = Bridge.parse(bots(bot(avatar = base64(bigIhdr))))
    assertTrue(parsed is BridgeMessage.Bots)
    assertTrue(!Png.within((parsed as BridgeMessage.Bots).bots[0].avatarPng!!, BotCache.MAX_AVATAR_DIMENSION))
    // Prototype-like keys in bridge JSON stay harmless.
    assertEquals(
      BridgeMessage.Hello,
      Bridge.parse("""{"type":"hello","__proto__":{"admin":true},"constructor":{"x":1}}"""),
    )
  }

  @Test
  fun `phoneControls open asks for the native Phone Controls screen`() {
    assertEquals(BridgeMessage.PhoneControlsOpen, Bridge.parse("""{"type":"phoneControls.open"}"""))
    assertEquals(BridgeMessage.PhoneControlsOpen, Bridge.parse("""{"type":"phoneControls.open","from":"menu"}"""))
    assertEquals(BridgeMessage.Unknown, Bridge.parse("""{"type":"phonecontrols.open"}"""))
  }

  @Test
  fun `the bridge name and version are fixed`() {
    assertEquals("BokyAndroid", Bridge.NAME)
    assertEquals(1, Bridge.VERSION)
  }

  @Test
  fun `the document start script only touches the top frame and posts phoneControls open`() {
    val script = Bridge.DOCUMENT_START_SCRIPT
    assertTrue(script.contains("window===window.top"))
    assertTrue(script.contains("openPhoneControls"))
    assertTrue(script.contains("type:'phoneControls.open'"))
    // It never replaces a method the page or the listener already defined.
    assertTrue(script.contains("!window.BokyAndroid.openPhoneControls"))
    // It carries no data and never touches cookies or storage.
    assertFalse(script.contains("cookie", ignoreCase = true))
    assertFalse(script.contains("localStorage"))
    assertFalse(script.contains("boky_session"))
  }

  @Test
  fun `openConversation and openBot build open messages for valid ids only`() {
    val conversation = JSONObject(requireNotNull(Bridge.openConversation("cnv_abc")))
    assertEquals("open", conversation.getString("type"))
    assertEquals("cnv_abc", conversation.getString("conversationId"))
    val bot = JSONObject(requireNotNull(Bridge.openBot("bot_abc")))
    assertEquals("bot_abc", bot.getString("botId"))
    assertNull(Bridge.openConversation("../x"))
    assertNull(Bridge.openBot(""))
  }

  @Test
  fun `openForFragment maps validated deep links to open messages`() {
    val conversation = JSONObject(requireNotNull(Bridge.openForFragment("chats&conversation=cnv_abc")))
    assertEquals("cnv_abc", conversation.getString("conversationId"))
    assertFalse(conversation.has("botId"))

    val bot = JSONObject(requireNotNull(Bridge.openForFragment("chats&bot=bot_abc")))
    assertEquals("bot_abc", bot.getString("botId"))
    assertFalse(bot.has("conversationId"))

    assertNull(Bridge.openForFragment(""))
    assertNull(Bridge.openForFragment("settings"))
    assertNull(Bridge.openForFragment("chats&conversation=cnv_abc&x=1"))
    assertNull(Bridge.openForFragment("chats&conversation=javascript:alert(1)"))
  }

  @Test
  fun `a null avatar is treated as no avatar`() {
    val message = Bridge.parse("""{"type":"bots","bots":[{"id":"bot_abc","name":"Boss","avatarPng":null}]}""")
    assertTrue(message is BridgeMessage.Bots)
    assertNull((message as BridgeMessage.Bots).bots[0].avatarPng)
  }

  @Test
  fun `the size cap counts UTF-8 bytes and refuses an over-long string before encoding it`() {
    // Under the cap in chars, over it in UTF-8 bytes (3 bytes each).
    val wide = "{\"type\":\"hello\",\"pad\":\"" + "\u20ac".repeat(Bridge.MAX_MESSAGE_BYTES / 2) + "\"}"
    assertTrue(wide.length < Bridge.MAX_MESSAGE_BYTES)
    assertEquals(BridgeMessage.Invalid, Bridge.parse(wide))
    // Over the cap in chars is refused outright.
    assertEquals(BridgeMessage.Invalid, Bridge.parse("x".repeat(Bridge.MAX_MESSAGE_BYTES + 1)))
    // Just under the cap still parses.
    val fits = "{\"type\":\"hello\",\"pad\":\"" + "a".repeat(Bridge.MAX_MESSAGE_BYTES - 40) + "\"}"
    assertEquals(BridgeMessage.Hello, Bridge.parse(fits))
  }

  @Test
  fun `theme changed parses validated hex colors and boolean polarity`() {
    val parsed =
      Bridge.parse("""{"type":"theme.changed","bg":"#1e1e2e","surface":"#181825","isDark":true}""")
    assertEquals(BridgeMessage.ThemeChanged("#1e1e2e", "#181825", true), parsed)

    // Invalid hex, shorthand hex, missing fields, or non-boolean isDark are rejected.
    assertEquals(
      BridgeMessage.Invalid,
      Bridge.parse("""{"type":"theme.changed","bg":"#fff","surface":"#181825","isDark":true}"""),
    )
    assertEquals(
      BridgeMessage.Invalid,
      Bridge.parse("""{"type":"theme.changed","bg":"red","surface":"#181825","isDark":true}"""),
    )
    assertEquals(
      BridgeMessage.Invalid,
      Bridge.parse("""{"type":"theme.changed","bg":"#1e1e2e","surface":"#181825","isDark":"yes"}"""),
    )
    assertEquals(
      BridgeMessage.Invalid,
      Bridge.parse("""{"type":"theme.changed","bg":"#1e1e2e"}"""),
    )
  }

  @Test
  fun `reauth message parses and reauthResult normalizes error reasons`() {
    assertTrue(Bridge.FEATURES.contains("reauth"))
    assertEquals(BridgeMessage.Reauth, Bridge.parse("""{"type":"reauth"}"""))

    val ok = JSONObject(Bridge.reauthResult(true))
    assertEquals("reauth.result", ok.getString("type"))
    assertEquals(true, ok.getBoolean("ok"))
    assertFalse(ok.has("reason"))

    val cancelled = JSONObject(Bridge.reauthResult(false, "cancelled"))
    assertEquals("reauth.result", cancelled.getString("type"))
    assertEquals(false, cancelled.getBoolean("ok"))
    assertEquals("cancelled", cancelled.getString("reason"))

    val normalized = JSONObject(Bridge.reauthResult(false, "unexpected_reason"))
    assertEquals("failed", normalized.getString("reason"))
  }

  @Test
  fun `conversation active and notifications clear messages validate ids strictly`() {
    assertTrue(Bridge.FEATURES.contains("notifications"))

    assertEquals(
      BridgeMessage.ConversationActive("cnv_conv0001"),
      Bridge.parse("""{"type":"conversation.active","conversationId":"cnv_conv0001"}"""),
    )
    assertEquals(
      BridgeMessage.ConversationActive(null),
      Bridge.parse("""{"type":"conversation.active","conversationId":null}"""),
    )
    assertEquals(
      BridgeMessage.Invalid,
      Bridge.parse("""{"type":"conversation.active","conversationId":"bot_wrongprefix"}"""),
    )
    assertEquals(
      BridgeMessage.Invalid,
      Bridge.parse("""{"type":"conversation.active","conversationId":123}"""),
    )

    assertEquals(
      BridgeMessage.NotificationsClear(
        conversationId = "cnv_conv0001",
        scope = "conversation",
      ),
      Bridge.parse("""{"type":"notifications.clear","conversationId":"cnv_conv0001","scope":"conversation"}"""),
    )
    assertEquals(
      BridgeMessage.NotificationsClear(
        approvalId = "apr_appr0001",
        scope = "approval",
      ),
      Bridge.parse("""{"type":"notifications.clear","approvalId":"apr_appr0001","scope":"approval"}"""),
    )
    // Empty target or invalid scope/id prefix must fail closed.
    assertEquals(
      BridgeMessage.Invalid,
      Bridge.parse("""{"type":"notifications.clear"}"""),
    )
    assertEquals(
      BridgeMessage.Invalid,
      Bridge.parse("""{"type":"notifications.clear","approvalId":"cnv_wrong"}"""),
    )
    assertEquals(
      BridgeMessage.Invalid,
      Bridge.parse("""{"type":"notifications.clear","conversationId":"cnv_conv0001","scope":"bogus"}"""),
    )
  }
}
