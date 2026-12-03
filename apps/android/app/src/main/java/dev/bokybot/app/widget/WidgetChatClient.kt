package dev.bokybot.app.widget

import dev.bokybot.app.core.HubUrl
import dev.bokybot.app.core.MiniJson
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.time.Instant
import java.time.format.DateTimeParseException

/** One HTTP request, as the client sends it; the tests inspect these. */
data class WidgetHttpRequest(
  val method: String,
  val url: String,
  val headers: Map<String, String>,
  val body: ByteArray?,
)

/** One HTTP response: the status and a body stream the caller must cap itself. */
class WidgetHttpResponse(val status: Int, val body: InputStream?)

/** One answered request: the status and the body, already capped, or null when unusable. */
class WidgetAnswer(val status: Int, val text: String?)

/**
 * The transport the client runs on. The real one is [WidgetHttpConnection]; a test can
 * answer from a fixture instead. Nothing here touches Android, so it is all JVM-testable.
 */
fun interface WidgetHttp {
  @Throws(IOException::class)
  fun exchange(request: WidgetHttpRequest): WidgetHttpResponse
}

/**
 * The transport over `java.net.HttpURLConnection`: no OkHttp, no new dependency (FOSS).
 * A widget refresh passes its own tight timeouts (review round 2): a broadcast's
 * `PendingResult` must be finished inside Android's ~10s window, so the refresh fetch
 * gives up long before that instead of holding the broadcast open on a slow Hub.
 */
class WidgetHttpConnection(
  private val connectTimeoutMs: Int = 10_000,
  private val readTimeoutMs: Int = 20_000,
  /**
   * When set, no single blocking operation may outlive the whole budget (review round
   * 3): each socket timeout is clamped to it, and the client separately stops reading
   * the moment the budget is spent. Zero (the default) is no budget.
   */
  private val overallTimeoutMs: Int = 0,
) : WidgetHttp {
  @Throws(IOException::class)
  override fun exchange(request: WidgetHttpRequest): WidgetHttpResponse {
    // The client has already validated the origin; the URL builder only ever writes
    // this Hub's own path onto it. No redirects: an API answer is 200/4xx, and a
    // redirect that would carry the cookie elsewhere is exactly what must not be followed.
    val connection = URL(request.url).openConnection() as HttpURLConnection
    try {
      connection.instanceFollowRedirects = false
      connection.connectTimeout =
        if (overallTimeoutMs > 0) minOf(connectTimeoutMs, overallTimeoutMs) else connectTimeoutMs
      connection.readTimeout =
        if (overallTimeoutMs > 0) minOf(readTimeoutMs, overallTimeoutMs) else readTimeoutMs
      connection.requestMethod = request.method
      for ((name, value) in request.headers) connection.setRequestProperty(name, value)
      val body = request.body
      if (body != null) {
        connection.doOutput = true
        connection.setFixedLengthStreamingMode(body.size)
        connection.outputStream.use { it.write(body) }
      }
      val status = connection.responseCode
      // `getInputStream` itself throws on 4xx/5xx; the error body is the one to read.
      val stream = if (status in 200..399) connection.inputStream else connection.errorStream
      return WidgetHttpResponse(status, stream)
    } catch (e: IOException) {
      connection.disconnect()
      throw e
    }
  }
}

/**
 * The widget's client for the Hub's `/api/widget/chat` endpoints (AA-09).
 *
 * Pure Kotlin over an injectable [WidgetHttp], so the URL, the headers, the parsing and
 * the body cap are all JVM-testable. Nothing here logs: the requests carry the session
 * cookie and the words a person sends a bot.
 */
class WidgetChatClient(
  /** The Hub's canonical origin, exactly as `HubStore` keeps it. */
  val origin: String,
  /** The session cookie header value from `CookieManager`, or null when signed out. */
  private val cookie: String?,
  private val http: WidgetHttp,
  allowLoopbackHttp: Boolean = false,
  /**
   * The whole request's budget in milliseconds, checked between reads (review round 3):
   * a `readTimeout` only bounds one blocking read, so a Hub that trickles a byte at a
   * time could otherwise hold a widget refresh's broadcast open far past its window.
   * Zero (the default) is no deadline.
   */
  private val overallTimeoutMs: Int = 0,
  /** Injectable so the deadline test advances time itself, never the wall clock. */
  private val nowNs: () -> Long = { System.nanoTime() },
) {
  companion object {
    /** The CSRF header the Hub's POST requires; no hostile page can set it. */
    const val WIDGET_HEADER = "X-Boky-Widget"

    /** A body larger than this is refused before it is parsed. */
    const val MAX_BODY_BYTES = 256 * 1024

    /** The Hub's bound on a widget message (WIDGET_MAX_TEXT_CHARS). */
    const val MAX_TEXT_CHARS = 8_000

    /** The Hub's `ClientMessageId` shape, so a retry dedupes instead of resending. */
    private val CLIENT_MESSAGE_ID = Regex("^[A-Za-z0-9_-]{8,64}$")
  }

  private val canonicalOrigin: String? =
    (HubUrl.parseHubOrigin(origin, allowLoopbackHttp) as? HubUrl.Result.Valid)?.origin

  /** Whether the origin is a Hub address at all; every call on an invalid one fails closed. */
  val valid: Boolean = canonicalOrigin != null

  /** Drops header-injection attempts (CR/LF) or oversized values before touching the wire. */
  private val safeCookie: String? =
    cookie?.takeIf { it.length <= 8_192 && it.none { c -> c == '\r' || c == '\n' } }

  /** One drawn message line, `at` in epoch milliseconds. */
  data class Message(val id: String, val role: String, val text: String, val at: Long)

  /** What a GET says; every refusal names the rule, never the value that tripped it. */
  sealed interface ChatState {
    data class Chat(
      val botName: String,
      val conversationId: String?,
      val running: Boolean,
      val messages: List<Message>,
    ) : ChatState

    data object SignedOut : ChatState

    data object Missing : ChatState

    /** The Hub answered something the client cannot use; the cached transcript stays. */
    data object Unusable : ChatState
  }

  /** What a POST says. */
  sealed interface SendResult {
    data class Sent(val conversationId: String, val messageId: String, val runId: String) :
      SendResult

    data object SignedOut : SendResult

    data object Missing : SendResult

    data object Forbidden : SendResult

    data object Invalid : SendResult

    data object Busy : SendResult

    data object Network : SendResult
  }

  fun fetch(botId: String): ChatState {
    val base = canonicalOrigin ?: return ChatState.Unusable
    val answer =
      call(
        WidgetHttpRequest(
          "GET",
          "$base/api/widget/chat?botId=${encode(botId)}",
          baseHeaders(),
          null,
        ),
      ) ?: return ChatState.Unusable
    return when (answer.status) {
      200 -> parseChat(answer.text) ?: ChatState.Unusable
      401 -> ChatState.SignedOut
      404 -> ChatState.Missing
      else -> ChatState.Unusable
    }
  }

  fun send(botId: String, text: String, clientMessageId: String?): SendResult {
    val base = canonicalOrigin ?: return SendResult.Network
    // The Hub checks all of this too; refusing here keeps the request off the wire and the
    // composer's own bounds honest.
    val cleaned = text.trim()
    if (cleaned.isEmpty() || cleaned.length > MAX_TEXT_CHARS) return SendResult.Invalid
    if (clientMessageId != null && !CLIENT_MESSAGE_ID.matches(clientMessageId)) {
      return SendResult.Invalid
    }
    val document = LinkedHashMap<String, Any?>()
    document["botId"] = botId
    document["text"] = cleaned
    if (clientMessageId != null) document["clientMessageId"] = clientMessageId
    val body = MiniJson.encode(document).toByteArray(Charsets.UTF_8)
    val answer =
      call(
        WidgetHttpRequest("POST", "$base/api/widget/chat", sendHeaders(base), body),
      ) ?: return SendResult.Network
    return when (answer.status) {
      200 -> parseSent(answer.text) ?: SendResult.Network
      401 -> SendResult.SignedOut
      404 -> SendResult.Missing
      403 -> SendResult.Forbidden
      400 -> SendResult.Invalid
      429 -> SendResult.Busy
      else -> SendResult.Network
    }
  }

  private fun baseHeaders(): Map<String, String> =
    if (safeCookie == null) {
      mapOf("Accept" to "application/json")
    } else {
      mapOf("Accept" to "application/json", "Cookie" to safeCookie)
    }

  /** The POST's own proofs: the cookie, the Hub's own Origin and the widget header. */
  private fun sendHeaders(baseOrigin: String): Map<String, String> {
    val headers =
      mutableMapOf(
        "Accept" to "application/json",
        "Content-Type" to "application/json",
        "Origin" to baseOrigin,
        WIDGET_HEADER to "1",
      )
    if (safeCookie != null) headers["Cookie"] = safeCookie
    return headers.toMap()
  }

  /** Runs one request and caps the body; null on a network failure or an unusable body. */
  private fun call(request: WidgetHttpRequest): WidgetAnswer? {
    // The whole request has one budget, set before the first byte is read.
    val deadlineNs =
      if (overallTimeoutMs > 0) nowNs() + overallTimeoutMs * 1_000_000L else 0L
    val response =
      try {
        http.exchange(request)
      } catch (_: IOException) {
        return null
      }
    try {
      return WidgetAnswer(response.status, readCapped(response.body, deadlineNs))
    } finally {
      response.body?.close()
    }
  }

  private fun encode(value: String): String = URLEncoder.encode(value, Charsets.UTF_8.name())

  /**
   * The body as text, or null when there is none, it breaks, it is over the cap, or the
   * request's overall deadline passed — a trickle that never reaches EOF is refused the
   * moment its budget is spent, not at its 256 KiB cap (review round 3).
   */
  private fun readCapped(input: InputStream?, deadlineNs: Long): String? {
    if (input == null) return null
    input.use { stream ->
      val out = ByteArrayOutputStream()
      val buffer = ByteArray(8 * 1024)
      while (true) {
        // Between reads: one slow byte at a time must not stretch a bounded request.
        if (deadlineNs != 0L && nowNs() >= deadlineNs) return null
        val read =
          try {
            stream.read(buffer)
          } catch (_: IOException) {
            return null
          }
        if (read < 0) break
        if (out.size() + read > MAX_BODY_BYTES) return null
        out.write(buffer, 0, read)
      }
      return out.toString("UTF-8")
    }
  }

  private fun parseChat(text: String?): ChatState.Chat? {
    if (text == null) return null
    val document = MiniJson.decode(text) as? Map<*, *> ?: return null
    val bot = document["bot"] as? Map<*, *> ?: return null
    val botName = bot["name"] as? String ?: return null
    val rawConversation = document["conversationId"]
    if (rawConversation != null && rawConversation !is String) return null
    val running = document["running"]
    if (running !is Boolean) return null
    val rows = document["messages"] as? List<*> ?: return null
    val messages = ArrayList<Message>(rows.size)
    for (row in rows) {
      val map = row as? Map<*, *> ?: continue
      val id = map["id"] as? String ?: continue
      val role = map["role"] as? String ?: continue
      if (role != "user" && role != "assistant") continue
      val content = map["text"] as? String ?: continue
      val at = instantOf(map["createdAt"] as? String) ?: continue
      messages.add(Message(id, role, content, at))
    }
    return ChatState.Chat(botName, rawConversation as String?, running, messages)
  }

  private fun parseSent(text: String?): SendResult.Sent? {
    if (text == null) return null
    val document = MiniJson.decode(text) as? Map<*, *> ?: return null
    val conversationId = document["conversationId"] as? String ?: return null
    val messageId = document["messageId"] as? String ?: return null
    val runId = document["runId"] as? String ?: return null
    return SendResult.Sent(conversationId, messageId, runId)
  }

  private fun instantOf(iso: String?): Long? {
    if (iso == null) return null
    return try {
      Instant.parse(iso).toEpochMilli()
    } catch (_: DateTimeParseException) {
      null
    }
  }
}
