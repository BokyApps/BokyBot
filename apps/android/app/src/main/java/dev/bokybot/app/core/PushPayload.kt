package dev.bokybot.app.core

import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import org.json.JSONException
import org.json.JSONObject
import org.json.JSONTokener

/**
 * The plaintext of a push for a `content: "preview"` subscription, version 1 (AA-04;
 * `docs/design/android-app.md` "Push payload (Hub → device, version 1)").
 *
 * The Hub is trusted to have cleaned its text, but this is still text off a network: the
 * size and JSON depth are checked before parsing, every id and length again afterwards, and
 * controls, `Cf`/bidi characters and variation-selector runs are stripped a second time. A
 * payload that is not a valid v1 preview — a v0 wake-up, garbage, an unknown kind, an
 * oversize message — is [Wake], the content-free notice, so nothing hostile can reach a
 * notification.
 */
sealed interface PushPayload {
  data class Preview(
    val kind: Kind,
    val conversationId: String?,
    val botId: String?,
    val botName: String?,
    val title: String,
    val body: String,
    val at: Long,
    val notificationId: String? = null,
  ) : PushPayload

  /** Content-free: a wake-up, or a payload this build cannot use. */
  data object Wake : PushPayload

  enum class Kind(val wire: String) {
    MESSAGE("message"),
    APPROVAL("approval"),
    ROUTINE("routine"),
    NOTE("note");

    companion object {
      fun fromWire(value: String): Kind? = entries.firstOrNull { it.wire == value }
    }
  }

  companion object {
    /** The design's cap on the UTF-8 plaintext, checked before the JSON parser sees it. */
    const val MAX_BYTES = 2048

    const val MAX_TITLE = 80
    const val MAX_BOT_NAME = 80

    /**
     * The design's body cap. A longer body is cut-and-cleaned rather than dropped: a preview
     * with a shortened line is more useful than a content-free notice, and the cut adds at
     * most one `…`, so the result is never over [MAX_BODY] code points.
     */
    const val MAX_BODY = 160

    const val CUT = "…"

    /** A missing or malformed v1 preview. The caller never sees a half-valid [Preview]. */
    private class Bad : Exception()

    /** Parses the connector's decrypted bytes. Invalid UTF-8 is [Wake]. */
    fun parse(content: ByteArray): PushPayload {
      if (content.isEmpty() || content.size > MAX_BYTES) return Wake
      val text = decodeUtf8(content) ?: return Wake
      return parse(text)
    }

    /** Parses the plaintext. `org.json` needs its depth checked first, as in [Bridge]. */
    fun parse(raw: String): PushPayload {
      if (raw.isEmpty() || raw.toByteArray(Charsets.UTF_8).size > MAX_BYTES) return Wake
      if (!JsonDepth.within(raw)) return Wake
      val message =
        try {
          val tokener = JSONTokener(raw)
          val parsed = JSONObject(tokener)
          if (tokener.nextClean() != '\u0000') return Wake
          parsed
        } catch (_: JSONException) {
          return Wake
        } catch (_: StackOverflowError) {
          return Wake
        }
      return try {
        decode(message)
      } catch (_: Bad) {
        null
      } ?: Wake
    }

    private fun decode(message: JSONObject): Preview? {
      // Exactly the integer 1: optInt would accept "1" and 1.5 (Sol, AA-04 review).
      val version = message.opt("v")
      if (!(version is Int || version is Long) || (version as Number).toLong() != 1L) return null
      val kind = (message.opt("kind") as? String)?.let { wire -> Kind.fromWire(wire) } ?: return null
      val conversationId = optionalId(message, "conversationId")
      val botId = optionalId(message, "botId")
      val botName = optionalText(message, "botName", MAX_BOT_NAME)
      val title = requiredText(message, "title", MAX_TITLE)
      val body = requiredBody(message)
      val at =
        when (val value = message.opt("at")) {
          is Int, is Long -> (value as Number).toLong()
          else -> return null
        }
      if (at < 0) return null
      val notificationId = optionalText(message, "notificationId", 160)
      return Preview(kind, conversationId, botId, botName, title, body, at, notificationId)
    }

    /** An id, when the field is present; a present field of the wrong shape is [Bad]. */
    private fun optionalId(message: JSONObject, name: String): String? {
      if (!message.has(name) || message.isNull(name)) return null
      val value = message.opt(name) as? String ?: throw Bad()
      if (!Ids.valid(value)) throw Bad()
      return value
    }

    private fun optionalText(message: JSONObject, name: String, max: Int): String? {
      if (!message.has(name) || message.isNull(name)) return null
      val value = message.opt(name) as? String ?: throw Bad()
      val cleaned = clean(value)
      if (cleaned.isEmpty()) return null
      if (codePoints(cleaned) > max) throw Bad()
      return cleaned
    }

    private fun requiredText(message: JSONObject, name: String, max: Int): String {
      val value = message.opt(name) as? String ?: throw Bad()
      val cleaned = clean(value)
      if (cleaned.isEmpty()) throw Bad()
      if (codePoints(cleaned) > max) throw Bad()
      return cleaned
    }

    private fun requiredBody(message: JSONObject): String {
      val value = message.opt("body") as? String ?: throw Bad()
      val cleaned = clean(value)
      if (cleaned.isEmpty()) throw Bad()
      return cut(cleaned, MAX_BODY)
    }

    /**
     * The design's cleaning, done again on the device: controls, `Cf` (bidi controls, zero
     * widths, tags), a variation-selector run and lone surrogates are dropped, and
     * whitespace runs collapse to one space. A lone U+FE0E/U+FE0F is an ordinary
     * presentation selector and stays, as `modelText` allows.
     */
    internal fun clean(raw: String): String {
      val out = StringBuilder(raw.length)
      var pendingSpace = false
      var index = 0
      while (index < raw.length) {
        val code = raw.codePointAt(index)
        index += Character.charCount(code)
        when {
          // Whitespace is checked first: a newline or tab is an ISO control too, and it must
          // become the one space between words rather than joining them.
          Character.isWhitespace(code) || Character.isSpaceChar(code) -> {
            if (out.isNotEmpty()) pendingSpace = true
          }
          Character.isISOControl(code) -> Unit
          Character.getType(code) == Character.FORMAT.toInt() -> Unit
          code in 0xFE00..0xFE0D || code in 0xE0100..0xE01EF -> Unit
          code in 0xD800..0xDFFF -> Unit
          code == 0xFE0E || code == 0xFE0F -> {
            // A lone presentation selector is ordinary text; a run of two or more smuggles
            // bytes (the same rule as modelText), so the whole run goes.
            var run = 1
            var next = index
            while (next < raw.length) {
              val following = raw.codePointAt(next)
              if (following != 0xFE0E && following != 0xFE0F) break
              run++
              next += Character.charCount(following)
            }
            if (run == 1) {
              if (pendingSpace) out.append(' ')
              pendingSpace = false
              out.appendCodePoint(code)
            }
            index = next
          }
          else -> {
            if (pendingSpace) out.append(' ')
            pendingSpace = false
            out.appendCodePoint(code)
          }
        }
      }
      return out.toString().trim()
    }

    /** Cuts [text] to [max] code points with a `…`, never splitting a surrogate pair. */
    internal fun cut(text: String, max: Int): String {
      if (max <= 0) return ""
      if (codePoints(text) <= max) return text
      val end = text.offsetByCodePoints(0, max - 1)
      return text.substring(0, end).trimEnd() + CUT
    }

    private fun codePoints(text: String): Int = text.codePointCount(0, text.length)

    private fun decodeUtf8(bytes: ByteArray): String? =
      try {
        Charsets.UTF_8.newDecoder()
          .onMalformedInput(CodingErrorAction.REPORT)
          .onUnmappableCharacter(CodingErrorAction.REPORT)
          .decode(ByteBuffer.wrap(bytes))
          .toString()
      } catch (_: CharacterCodingException) {
        null
      }
  }
}
