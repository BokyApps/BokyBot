package dev.bokybot.app.widget

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStream
import java.nio.charset.StandardCharsets

class WidgetChatClientTest {
  private class FakeHttp : WidgetHttp {
    val requests = ArrayList<WidgetHttpRequest>()

    var answer: (WidgetHttpRequest) -> WidgetHttpResponse = {
      WidgetHttpResponse(404, null)
    }

    override fun exchange(request: WidgetHttpRequest): WidgetHttpResponse {
      requests.add(request)
      return answer(request)
    }
  }

  private val token = "session-token-0123456789"

  private fun client(
    http: FakeHttp,
    origin: String = "https://hub.example.com",
    bearerToken: String? = token,
  ) = WidgetChatClient(origin, bearerToken, http)

  private fun body(text: String): ByteArrayInputStream =
    ByteArrayInputStream(text.toByteArray(StandardCharsets.UTF_8))

  private val chatJson =
    """
    {
      "bot": {"id": "bot_boss", "name": "Boss"},
      "conversationId": "cnv_abc123",
      "running": true,
      "messages": [
        {"id": "msg_1", "role": "user", "text": "hello", "createdAt": "2026-11-20T10:00:00.000Z"},
        {"id": "msg_2", "role": "assistant", "text": "hi there", "createdAt": "2026-11-20T10:00:02.000Z"},
        {"id": "msg_3", "role": "system", "text": "a divider is not a line", "createdAt": "2026-11-20T10:00:03.000Z"}
      ]
    }
    """.trimIndent()

  @Test
  fun `a GET builds the Hub's own URL and carries only Bearer auth and accept`() {
    val http = FakeHttp()
    http.answer = { WidgetHttpResponse(200, body(chatJson)) }
    val state = client(http).fetch("bot_boss") as WidgetChatClient.ChatState.Chat
    assertEquals(1, http.requests.size)
    val request = http.requests[0]
    assertEquals("GET", request.method)
    assertEquals("https://hub.example.com/api/widget/chat?botId=bot_boss", request.url)
    assertEquals("application/json", request.headers["Accept"])
    assertEquals("Bearer $token", request.headers["Authorization"])
    assertNull(request.headers["Cookie"])
    assertNull(request.body)
    // Only the user and assistant lines are drawn, oldest first, with their timestamps.
    assertEquals("Boss", state.botName)
    assertEquals("cnv_abc123", state.conversationId)
    assertTrue(state.running)
    assertEquals(listOf("user", "assistant"), state.messages.map { it.role })
    assertEquals(listOf("hello", "hi there"), state.messages.map { it.text })
    assertEquals(
      java.time.Instant.parse("2026-11-20T10:00:00.000Z").toEpochMilli(),
      state.messages[0].at,
    )
  }

  @Test
  fun `a signed-out or missing bot answers as its own state`() {
    val http = FakeHttp()
    http.answer = { WidgetHttpResponse(401, body("""{"error":"signed_out"}""")) }
    assertEquals(WidgetChatClient.ChatState.SignedOut, client(http).fetch("bot_boss"))
    http.answer = { WidgetHttpResponse(404, body("""{"error":"not_found"}""")) }
    assertEquals(WidgetChatClient.ChatState.Missing, client(http).fetch("bot_other"))
  }

  @Test
  fun `a malformed answer is unusable rather than half a transcript`() {
    val http = FakeHttp()
    http.answer = { WidgetHttpResponse(200, body("not json at all")) }
    assertEquals(WidgetChatClient.ChatState.Unusable, client(http).fetch("bot_boss"))
    // A 200 whose shape is wrong is just as unusable: no name, no chat.
    http.answer = { WidgetHttpResponse(200, body("""{"bot": {"id": "bot_boss"}}""")) }
    assertEquals(WidgetChatClient.ChatState.Unusable, client(http).fetch("bot_boss"))
  }

  @Test
  fun `a body over the cap is refused before it is parsed`() {
    val http = FakeHttp()
    val big = ByteArray(WidgetChatClient.MAX_BODY_BYTES + 1) { ' '.code.toByte() }
    http.answer = { WidgetHttpResponse(200, ByteArrayInputStream(big)) }
    assertEquals(WidgetChatClient.ChatState.Unusable, client(http).fetch("bot_boss"))
  }

  @Test
  fun `an origin the address rules refuse fails closed, with no request made`() {
    val http = FakeHttp()
    val refused = client(http, origin = "http://hub.example.com")
    assertFalse(refused.valid)
    assertEquals(WidgetChatClient.ChatState.Unusable, refused.fetch("bot_boss"))
    assertEquals(WidgetChatClient.SendResult.Network, refused.send("bot_boss", "hi", "abcd1234"))
    assertEquals(0, http.requests.size)
  }

  @Test
  fun `a network failure is unusable, never a crash`() {
    val http = FakeHttp()
    http.answer = { throw IOException("unreachable") }
    assertEquals(WidgetChatClient.ChatState.Unusable, client(http).fetch("bot_boss"))
    assertEquals(WidgetChatClient.SendResult.Network, client(http).send("bot_boss", "hi", "abcd1234"))
  }

  @Test
  fun `a POST carries Bearer auth, the widget header and the JSON body`() {
    val http = FakeHttp()
    http.answer = {
      WidgetHttpResponse(
        200,
        body("""{"conversationId":"cnv_1","messageId":"msg_9","runId":"run_1"}"""),
      )
    }
    val result =
      client(http).send("bot_boss", "  please answer  ", "widget-12345678") as
        WidgetChatClient.SendResult.Sent
    assertEquals(1, http.requests.size)
    val request = http.requests[0]
    assertEquals("POST", request.method)
    assertEquals("https://hub.example.com/api/widget/chat", request.url)
    assertEquals("1", request.headers[WidgetChatClient.WIDGET_HEADER])
    assertEquals("application/json", request.headers["Content-Type"])
    assertEquals("Bearer $token", request.headers["Authorization"])
    assertNull(request.headers["Cookie"])
    assertNull(request.headers["Origin"])
    val sent = String(request.body ?: ByteArray(0), StandardCharsets.UTF_8)
    assertTrue(sent.contains("\"botId\":\"bot_boss\""))
    // The text is trimmed before it leaves the phone.
    assertTrue(sent.contains("\"text\":\"please answer\""))
    assertTrue(sent.contains("\"clientMessageId\":\"widget-12345678\""))
    assertEquals("cnv_1", result.conversationId)
    assertEquals("msg_9", result.messageId)
    assertEquals("run_1", result.runId)
  }

  @Test
  fun `a POST without a session sends no Authorization, and one without a client id sends none`() {
    val http = FakeHttp()
    http.answer = { WidgetHttpResponse(200, body("{}")) }
    client(http, bearerToken = null).send("bot_boss", "hi", null)
    val request = http.requests[0]
    assertNull(request.headers["Authorization"])
    assertNull(request.headers["Cookie"])
    val sent = String(request.body ?: ByteArray(0), StandardCharsets.UTF_8)
    assertFalse(sent.contains("clientMessageId"))
  }

  @Test
  fun `blank or oversized text, or a bad client id, is refused without a request`() {
    val http = FakeHttp()
    val c = client(http)
    assertEquals(WidgetChatClient.SendResult.Invalid, c.send("bot_boss", "   ", "abcd1234"))
    assertEquals(
      WidgetChatClient.SendResult.Invalid,
      c.send("bot_boss", "a".repeat(WidgetChatClient.MAX_TEXT_CHARS + 1), "abcd1234"),
    )
    assertEquals(WidgetChatClient.SendResult.Invalid, c.send("bot_boss", "hi", "short"))
    assertEquals(0, http.requests.size)
  }

  @Test
  fun `the Hub's refusals arrive as their own results`() {
    val http = FakeHttp()
    val c = client(http)
    val say: (Int, String) -> Unit = { status, json ->
      http.answer = { WidgetHttpResponse(status, body(json)) }
    }
    say(401, """{"error":"signed_out"}""")
    assertEquals(WidgetChatClient.SendResult.SignedOut, c.send("bot_boss", "hi", "abcd1234"))
    say(403, """{"error":"forbidden"}""")
    assertEquals(WidgetChatClient.SendResult.Forbidden, c.send("bot_boss", "hi", "abcd1234"))
    say(404, """{"error":"not_found"}""")
    assertEquals(WidgetChatClient.SendResult.Missing, c.send("bot_boss", "hi", "abcd1234"))
    say(400, """{"error":"invalid"}""")
    assertEquals(WidgetChatClient.SendResult.Invalid, c.send("bot_boss", "hi", "abcd1234"))
    say(429, """{"error":"busy"}""")
    assertEquals(WidgetChatClient.SendResult.Busy, c.send("bot_boss", "hi", "abcd1234"))
    say(500, """{"error":"internal_error"}""")
    assertEquals(WidgetChatClient.SendResult.Network, c.send("bot_boss", "hi", "abcd1234"))
  }

  /**
   * A hostile Hub's answer: one byte per bulk read, forever, and no EOF in sight. The
   * single-byte `read` is overridden too, in case a transport ever reads that way.
   */
  private class TrickleInputStream : InputStream() {
    var reads = 0

    override fun read(): Int {
      reads++
      return 'x'.code
    }

    override fun read(b: ByteArray, off: Int, len: Int): Int {
      if (len <= 0 || off >= b.size) return 0
      reads++
      b[off] = 'x'.code.toByte()
      return 1
    }
  }

  @Test
  fun `a slow trickle is cut off by the overall deadline, not waited out to its EOF`() {
    val http = FakeHttp()
    val trickle = TrickleInputStream()
    http.answer = { WidgetHttpResponse(200, trickle) }
    // The clock advances one second per call (review round 3): the deadline is checked
    // between reads, so the loop must stop after a handful of bytes, with no wall-clock
    // wait in the test.
    var clock = 0L
    val client =
      WidgetChatClient(
        "https://hub.example.com",
        token,
        http,
        overallTimeoutMs = 6_000,
        nowNs = { clock += 1_000_000_000L; clock },
      )
    assertEquals(WidgetChatClient.ChatState.Unusable, client.fetch("bot_boss"))
    // The trickle never ends; only the deadline can have stopped it, and early — far
    // short of the 256 KiB cap an undisciplined loop would have had to read through.
    assertTrue("the loop never read", trickle.reads >= 1)
    assertTrue("the deadline did not bite", trickle.reads <= 8)
  }

  @Test
  fun `origin is canonicalized before building request URLs`() {
    val http = FakeHttp()
    http.answer = {
      WidgetHttpResponse(
        200,
        body("""{"conversationId":"cnv_1","messageId":"msg_1","runId":"run_1"}"""),
      )
    }
    val client = WidgetChatClient("HTTPS://Hub.Example.Com:443/evil?x=1#frag", token, http)
    assertTrue(client.valid)
    client.send("bot_boss", "hi", "abcd1234")
    val req = http.requests.single()
    assertEquals("https://hub.example.com/api/widget/chat", req.url)
  }

  @Test
  fun `token values containing CR, LF, or spaces are dropped before touching the wire`() {
    val http = FakeHttp()
    http.answer = { WidgetHttpResponse(401, body("""{"error":"signed_out"}""")) }
    val injected = "abc1234567890123\r\nX-Injected: evil"
    val client = WidgetChatClient("https://hub.example.com", injected, http)
    assertEquals(WidgetChatClient.ChatState.SignedOut, client.fetch("bot_boss"))
    assertNull(http.requests.single().headers["Authorization"])
  }

  @Test
  fun `redirect status codes fail closed without following or leaking bearer tokens`() {
    val http = FakeHttp()
    http.answer = { WidgetHttpResponse(302, body("")) }
    val client = WidgetChatClient("https://hub.example.com", token, http)
    assertEquals(WidgetChatClient.ChatState.Unusable, client.fetch("bot_boss"))
    assertEquals(WidgetChatClient.SendResult.Network, client.send("bot_boss", "hi", "abcd1234"))
  }
}
