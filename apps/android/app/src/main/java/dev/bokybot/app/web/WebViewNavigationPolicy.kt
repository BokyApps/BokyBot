package dev.bokybot.app.web

import dev.bokybot.app.core.HubUrl
import dev.bokybot.app.core.SafeLinks
import java.util.Locale

/**
 * Which URLs the Hub WebView may load, and which page messages and permission requests the
 * shell answers (AA-01 origin pinning). Pure JVM, so every rule is unit-tested.
 *
 * - The Hub's own origin stays in the WebView, except `/desktop` and `/desktop/…`: the Hub
 *   proxies desktop boxes there under a relaxed CSP, so that content must never run as the
 *   privileged top frame that owns `window.BokyAndroid`. It opens in a Custom Tab instead.
 * - Any other `http(s)` URL that [SafeLinks] accepts opens in a Custom Tab / the browser and
 *   is never navigated inside the WebView.
 * - `bokybot://auth` is the PKCE callback and is handed to the sign-in flow.
 * - Everything else (`javascript:`, `file:`, `intent:`, `content:`, `data:`, malformed …)
 *   is blocked.
 */
object WebViewNavigationPolicy {
  enum class Decision {
    /** Let the WebView load it. */
    STAY,

    /** Open it outside the app (Custom Tab, or the system browser as a fallback). */
    EXTERNAL,

    /** The PKCE sign-in callback (`bokybot://auth?…`). */
    AUTH_CALLBACK,

    /** Refuse silently. */
    BLOCK,
  }

  /**
   * Decides a navigation to [url] while the WebView shows the Hub at [hubOrigin].
   * [isMainFrame] is false for a subframe navigation: a frame may only be the Hub itself,
   * and a cross-origin frame is refused without opening a browser behind the person.
   */
  fun decide(url: String?, hubOrigin: String, isMainFrame: Boolean = true): Decision {
    if (url.isNullOrBlank()) return Decision.BLOCK
    if (url.any { it.isISOControl() }) return Decision.BLOCK
    val scheme = url.substringBefore(':', missingDelimiterValue = "").trim().lowercase(Locale.ROOT)
    if (scheme.isEmpty()) return Decision.BLOCK
    return when (scheme) {
      "http", "https" -> {
        when {
          HubUrl.isSameOrigin(url, hubOrigin) && !isDesktopPath(url) -> Decision.STAY
          // A Hub page may frame its own desktop proxy; frames never reach the bridge.
          HubUrl.isSameOrigin(url, hubOrigin) && !isMainFrame -> Decision.STAY
          !isMainFrame -> Decision.BLOCK
          SafeLinks.isSafeExternalUrl(url) -> Decision.EXTERNAL
          else -> Decision.BLOCK
        }
      }
      "bokybot" -> if (isMainFrame && isAuthCallback(url)) Decision.AUTH_CALLBACK else Decision.BLOCK
      // A WebView's own blank page during setup; never anything a page can use to escape.
      "about" -> if (url.equals("about:blank", ignoreCase = true)) Decision.STAY else Decision.BLOCK
      else -> Decision.BLOCK
    }
  }

  /**
   * Whether [url]'s path is the Hub's desktop proxy (`/desktop` or below), after percent
   * decoding, dot-segment removal, `\\`→`/` and slash collapsing, case-insensitively. A URL that
   * cannot be parsed counts as desktop (fail closed).
   */
  fun isDesktopPath(url: String): Boolean {
    val afterScheme = url.substringAfter("://", missingDelimiterValue = "")
    val pathStart = afterScheme.indexOfFirst { it == '/' || it == '\\' || it == '?' || it == '#' }
    if (pathStart < 0) return false
    val rawPath = afterScheme.substring(pathStart).substringBefore('?').substringBefore('#')
    val decoded = percentDecode(rawPath.replace('\\', '/')) ?: return true
    val segments = ArrayList<String>()
    for (segment in decoded.replace('\\', '/').split('/')) {
      when (segment) {
        "", "." -> Unit
        ".." -> if (segments.isNotEmpty()) segments.removeAt(segments.size - 1)
        else -> segments.add(segment)
      }
    }
    return segments.firstOrNull()?.lowercase(Locale.ROOT) == "desktop"
  }

  /** `%XX` decoding as UTF-8; `null` for a malformed escape (the caller fails closed). */
  private fun percentDecode(text: String): String? {
    if ('%' !in text) return text
    val out = java.io.ByteArrayOutputStream(text.length)
    var i = 0
    while (i < text.length) {
      val c = text[i]
      if (c == '%') {
        if (i + 2 >= text.length) return null
        val hex = text.substring(i + 1, i + 3)
        if (!hex.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }) return null
        val value = hex.toInt(16)
        out.write(value)
        i += 3
      } else {
        out.write(c.toString().toByteArray(Charsets.UTF_8))
        i++
      }
    }
    return out.toString(Charsets.UTF_8.name())
  }

  /** `bokybot://auth` with or without a query, nothing else. */
  fun isAuthCallback(url: String): Boolean {
    val lower = url.lowercase(Locale.ROOT)
    return lower == "bokybot://auth" || lower.startsWith("bokybot://auth?") || lower.startsWith("bokybot://auth/?")
  }

  /**
   * Whether a `BokyAndroid` message may be answered: only from the Hub's own top frame. The
   * listener is already pinned to the Hub origin by Chromium; this is the second, local check
   * (a subframe or an opaque `"null"` origin never reaches the bridge). [currentUrl] is the
   * WebView's current URL: a message is refused while it is the `/desktop` proxy.
   */
  fun bridgeMessageAllowed(
    sourceOrigin: String?,
    hubOrigin: String,
    isMainFrame: Boolean,
    currentUrl: String? = null,
  ): Boolean {
    if (!isMainFrame) return false
    if (sourceOrigin.isNullOrBlank()) return false
    if (!HubUrl.isSameOrigin(sourceOrigin, hubOrigin)) return false
    // The top frame showing the desktop proxy (however it got there) is not the Hub UI.
    if (currentUrl != null && isDesktopPath(currentUrl)) return false
    return true
  }

  /**
   * Whether a WebView permission request may be granted: only microphone capture, only for
   * the Hub's own origin, and only when Android already granted `RECORD_AUDIO` (or will be
   * asked; see [needsRuntimePrompt]). Camera, MIDI, protected media and anything else are
   * denied.
   */
  fun audioCaptureAllowed(requestOrigin: String?, hubOrigin: String, resources: List<String>): Boolean {
    if (requestOrigin.isNullOrBlank()) return false
    if (resources.isEmpty() || resources.any { it != RESOURCE_AUDIO_CAPTURE }) return false
    return HubUrl.isSameOrigin(requestOrigin, hubOrigin)
  }

  /** Mirrors `android.webkit.PermissionRequest.RESOURCE_AUDIO_CAPTURE` so this stays pure JVM. */
  const val RESOURCE_AUDIO_CAPTURE = "android.webkit.resource.AUDIO_CAPTURE"

  /** A download the WebView offers may only come from the Hub itself. */
  fun downloadAllowed(url: String?, hubOrigin: String): Boolean =
    !url.isNullOrBlank() && HubUrl.isSameOrigin(url, hubOrigin)

  /**
   * The URL the shell loads for [hubOrigin], with a validated deep-link [fragment]
   * (`chats&conversation=…`) when there is one.
   */
  fun hubUrl(hubOrigin: String, fragment: String? = null): String {
    val base = hubOrigin.trimEnd('/') + "/"
    return if (fragment.isNullOrEmpty()) base else "$base#$fragment"
  }
}
