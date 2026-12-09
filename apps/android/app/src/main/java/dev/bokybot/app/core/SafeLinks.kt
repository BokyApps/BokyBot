package dev.bokybot.app.core

import java.net.URI
import java.util.Locale

/**
 * External link safety policy: markdown links and browser launches strictly permit `http`
 * and `https` schemes with a non-blank host, refusing `javascript:`, `intent:`, `file:`,
 * `content:`, `data:`, `mailto:`, `tel:`, and malformed URIs.
 */
object SafeLinks {
  fun parseSafeExternalUrl(raw: String): String? {
    if (raw.any { it.isISOControl() || it.code in 0x7f..0x9f }) return null
    val trimmed = raw.trim(' ')
    if (trimmed.isEmpty() || trimmed.length > 4096) return null
    if (trimmed.any { it.isWhitespace() }) return null
    val uri =
      try {
        URI(trimmed)
      } catch (_: Exception) {
        return null
      }
    val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
    if (scheme != "http" && scheme != "https") return null
    if (uri.userInfo != null) return null
    val host = uri.host?.trim()
    if (host.isNullOrEmpty()) return null
    return uri.toASCIIString()
  }

  fun isSafeExternalUrl(raw: String): Boolean = parseSafeExternalUrl(raw) != null
}
