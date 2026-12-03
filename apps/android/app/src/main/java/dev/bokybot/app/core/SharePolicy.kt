package dev.bokybot.app.core

import java.util.Base64
import java.util.Locale
import org.json.JSONObject

/**
 * The rules for a share another app sends us (AA-06), kept out of `ShareActivity` so the JVM
 * tests can check them without Android.
 *
 * A share target is a confused-deputy hole unless every URI is checked: this app reads with
 * its own authority, so a sender must not be able to point us at `file://` or at one of this
 * app's own content providers. Only `content://` URIs from another app are read. The caps
 * bound the staged bytes, and therefore the base64 `share` message.
 */
object SharePolicy {
  /** At most this many files: `docs/design/android-app.md`, "Page ↔ native bridge". */
  const val MAX_FILES = 10

  /** 20 MiB: the largest single file a share carries. */
  const val MAX_FILE_BYTES = 20L * 1024 * 1024

  /** 24 MiB in total, so the base64 `share` message stays under the bridge's 32 MiB. */
  const val MAX_TOTAL_BYTES = 24L * 1024 * 1024

  /** The design's `text` cap, in UTF-16 code units. */
  const val MAX_TEXT = 8000

  /** The design's `mime` cap. */
  const val MAX_MIME = 127

  /** What a file without a usable type is called; the design names the same type. */
  const val FALLBACK_MIME = "application/octet-stream"

  /** Why a shared URI must not be read. */
  enum class Refusal {
    /** A scheme other than `content`: most importantly `file://`, but every other is out too. */
    NOT_CONTENT,

    /** `content://` with no authority names no provider. */
    NO_AUTHORITY,

    /** One of this app's own providers, e.g. the download FileProvider. */
    OWN_PROVIDER,
  }

  /** Whether a file still fits within the per-file and total caps. */
  enum class SizeDecision { KEEP, SKIP }

  /** One file's bytes, ready for the `share` message. */
  class OutFile(val name: String, val mime: String, val bytes: ByteArray)

  private val MIME = Regex("^[a-z0-9.+-]+/[a-z0-9.+-]+$")

  /**
   * The decision for one URI, from its parts rather than an Android [android.net.Uri] so the
   * test runs on the JVM. [ownAuthorities] is `PackageManager`'s list for this package.
   */
  fun uriRefusal(scheme: String?, authority: String?, ownAuthorities: Set<String>): Refusal? {
    if (scheme == null || !scheme.equals("content", ignoreCase = true)) return Refusal.NOT_CONTENT
    val host = authority?.trim()?.lowercase(Locale.ROOT).orEmpty()
    if (host.isEmpty()) return Refusal.NO_AUTHORITY
    // Android strips a numeric user prefix (`0@dev.bokybot.app.downloads`) before it resolves
    // the provider, so an authority with userinfo could name our own provider and slip past
    // the comparison below (Sol, AA-06 review). No real share needs one.
    if (host.contains('@')) return Refusal.OWN_PROVIDER
    // Provider authorities are case-insensitive, and Android lowercases them. A match is
    // refused even when another provider could answer: no share may read our own files.
    if (ownAuthorities.any { it.equals(host, ignoreCase = true) }) return Refusal.OWN_PROVIDER
    return null
  }

  /**
   * How many of the offered files are read: the first [MAX_FILES]. A sender offering more
   * is told that only the first ten were shared.
   */
  fun filesToTake(offered: Int): Int = offered.coerceIn(0, MAX_FILES)

  fun tooManyFiles(offered: Int): Boolean = offered > MAX_FILES

  /**
   * Whether a file of [declaredBytes] still fits after [acceptedBytes] were accepted. An
   * unknown size is attempted: the copy calls this again with the bytes it has counted, so a
   * provider that lies (or reports nothing) is still bounded by the caps.
   */
  fun sizeDecision(declaredBytes: Long?, acceptedBytes: Long): SizeDecision {
    if (acceptedBytes < 0) return SizeDecision.SKIP
    if (declaredBytes == null) return SizeDecision.KEEP
    if (declaredBytes < 0) return SizeDecision.SKIP
    if (acceptedBytes > MAX_TOTAL_BYTES) return SizeDecision.SKIP
    if (declaredBytes > MAX_FILE_BYTES) return SizeDecision.SKIP
    if (declaredBytes > MAX_TOTAL_BYTES - acceptedBytes) return SizeDecision.SKIP
    return SizeDecision.KEEP
  }

  /**
   * The text a share carries: [body] cleaned, with [subject] before it as a title line when
   * the two differ. `null` when there is nothing left to put in the composer.
   */
  fun text(body: String?, subject: String?): String? {
    val cleanedBody = cleanText(body)
    val cleanedSubject = cleanText(subject)
    if (cleanedSubject == null) return cleanedBody
    if (cleanedBody == null || cleanedBody == cleanedSubject) return cleanedSubject
    return cleanText("$cleanedSubject\n$cleanedBody")
  }

  /**
   * Strips controls (newline and tab stay), format characters and the always-invisible
   * bidi marks, trims, and caps the result at [MAX_TEXT] without splitting a surrogate pair.
   * `null` when only whitespace is left.
   */
  fun cleanText(raw: String?): String? {
    if (raw == null) return null
    val out = StringBuilder(minOf(raw.length, MAX_TEXT + 2))
    for (char in raw) {
      when {
        char == '\n' || char == '\t' -> out.append(char)
        char.isISOControl() || char.code in 0x7f..0x9f -> Unit
        Character.getType(char) == Character.FORMAT.toInt() -> Unit
        else -> out.append(char)
      }
    }
    val text = out.toString().trim()
    if (text.isEmpty()) return null
    if (text.length <= MAX_TEXT) return text
    var end = MAX_TEXT
    if (Character.isHighSurrogate(text[end - 1])) end--
    return text.substring(0, end).trimEnd()
  }

  /**
   * A file name for the page. The provider's display name is untrusted text and never a
   * path: [FileNames.sanitize] removes every separator and control, and a name that is
   * missing entirely becomes `shared-<n>` (1-based), never the staged file's index on disk.
   */
  fun fileName(displayName: String?, index: Int): String {
    val fallback = "shared-${index + 1}"
    val raw = displayName?.trim().orEmpty()
    if (raw.isEmpty()) return fallback
    return FileNames.sanitize(raw)
  }

  /** A MIME type the page can trust to be one, lowercased and capped; else the fallback. */
  fun mimeType(raw: String?): String {
    val value = raw?.trim()?.lowercase(Locale.ROOT) ?: return FALLBACK_MIME
    return if (value.length in 3..MAX_MIME && MIME.matches(value)) value else FALLBACK_MIME
  }

  /**
   * The `share` message. `text` is omitted when empty and `files` is always present (the
   * design's shape), with names, types and base64 re-checked here so no caller can put a
   * path or a bad type on the wire. At most [MAX_FILES] files are sent.
   */
  fun message(text: String?, files: List<OutFile>): String {
    val message = JSONObject().put("type", "share")
    val cleaned = cleanText(text)
    if (cleaned != null) message.put("text", cleaned)
    // Built by hand around the base64 (Sol, AA-06 review): Android's JSON encoder escapes
    // every `/` as `\/`, which can double a base64 string and push a valid share past the
    // page's incoming cap, so the page drops all of it. Base64 needs no escaping in JSON;
    // names and types still go through JSONObject.quote.
    val out = StringBuilder(message.toString().dropLast(1))
    out.append(",\"files\":[")
    files.take(MAX_FILES).forEachIndexed { index, file ->
      if (index > 0) out.append(',')
      out.append("{\"name\":").append(JSONObject.quote(fileName(file.name, index)))
      out.append(",\"mime\":").append(JSONObject.quote(mimeType(file.mime)))
      out.append(",\"dataBase64\":\"").append(Base64.getEncoder().encodeToString(file.bytes))
      out.append("\"}")
    }
    return out.append("]}").toString()
  }
}
