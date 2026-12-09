package dev.bokybot.app.core

import java.net.URI
import java.net.URLDecoder
import java.util.Locale

/**
 * A safe file name for a download (AA-01). Names from the URL or `Content-Disposition` are
 * untrusted, so a name must not escape the Downloads directory, hide itself, or carry control
 * characters into the system UI.
 */
object FileNames {
  const val MAX_LENGTH = 120

  /** Characters Windows and FAT reject; Android's external storage is happier without them. */
  private const val ILLEGAL = "<>:\"/\\|?*"

  private val EXT_FILENAME = Regex("""(?i)filename\*\s*=\s*(?:utf-8''|[^']*''?)([^;\r\n]+)""")
  private val PLAIN_FILENAME = Regex("""(?i)(?:^|;)\s*filename\s*=\s*(?:"([^"\r\n]+)"|([^;\r\n]+))""")

  /** Guesses and sanitizes a download file name from HTTP metadata without WebView's URLUtil. */
  fun guessFromHttp(url: String, contentDisposition: String?, mimeType: String?): String {
    val fromDisposition = parseContentDisposition(contentDisposition)
    val raw =
      if (!fromDisposition.isNullOrBlank()) {
        fromDisposition
      } else {
        val segment =
          try {
            URI(url).path?.substringAfterLast('/')?.trim()?.takeIf { it.isNotEmpty() }
          } catch (_: Exception) {
            null
          }
        val base = segment ?: "download"
        val ext = extensionForMime(mimeType)
        if (ext != null && !base.contains('.')) "$base.$ext" else base
      }
    val sanitized = sanitize(raw)
    val ext = extensionForMime(mimeType)
    return if (ext != null && !sanitized.contains('.')) "$sanitized.$ext".take(MAX_LENGTH) else sanitized
  }

  private fun parseContentDisposition(header: String?): String? {
    if (header.isNullOrBlank()) return null
    EXT_FILENAME.find(header)?.groupValues?.getOrNull(1)?.trim()?.let { encoded ->
      val decoded =
        try {
          URLDecoder.decode(encoded, "UTF-8")
        } catch (_: Exception) {
          encoded
        }
      return decoded.substringAfterLast('/').substringAfterLast('\\')
    }
    PLAIN_FILENAME.find(header)?.let { match ->
      val quoted = match.groupValues[1].takeIf { it.isNotEmpty() }
      val unquoted = match.groupValues[2].takeIf { it.isNotEmpty() }
      val name = (quoted ?: unquoted)?.trim() ?: return null
      return name.substringAfterLast('/').substringAfterLast('\\')
    }
    return null
  }

  private fun extensionForMime(mimeType: String?): String? {
    val mime = mimeType?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT) ?: return null
    return when (mime) {
      "image/png" -> "png"
      "image/jpeg" -> "jpg"
      "image/webp" -> "webp"
      "image/gif" -> "gif"
      "audio/mpeg" -> "mp3"
      "audio/wav" -> "wav"
      "audio/ogg" -> "ogg"
      "audio/webm" -> "webm"
      "video/mp4" -> "mp4"
      "video/webm" -> "webm"
      "application/pdf" -> "pdf"
      "application/zip" -> "zip"
      "text/plain" -> "txt"
      "application/json" -> "json"
      else -> null
    }
  }

  fun sanitize(raw: String): String {
    val out = StringBuilder(raw.length)
    for (char in raw) {
      when {
        char.isISOControl() || char.code in 0x7f..0x9f -> Unit
        char in ILLEGAL -> out.append('_')
        isFormat(char) -> Unit
        else -> out.append(char)
      }
    }
    // No leading dot: a hidden file in Downloads is a surprise, and a name of only dots is
    // no name at all.
    var name = out.toString().trim().trimStart('.').trimEnd('.', ' ')
    if (name.length > MAX_LENGTH) name = name.substring(0, MAX_LENGTH).trimEnd('.', ' ')
    return name.ifEmpty { "download" }
  }

  // Bidi controls and zero-width characters can make "exe.txt" read as "txt.exe" in a file
  // manager. They have no place in a download name.
  private fun isFormat(char: Char): Boolean = Character.getType(char) == Character.FORMAT.toInt()
}
