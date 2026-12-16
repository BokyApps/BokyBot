package dev.bokybot.app.web

import dev.bokybot.app.core.HubUrl
import dev.bokybot.app.core.SafeLinks
import java.util.Locale

/**
 * Which URLs the Hub WebView may load, and which page messages and permission requests the
 * shell answers (AA-01 origin pinning). Pure JVM, so every rule is unit-tested.
 *
 * - The Hub's own origin stays in the WebView.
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
          HubUrl.isSameOrigin(url, hubOrigin) -> Decision.STAY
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

  /** `bokybot://auth` with or without a query, nothing else. */
  fun isAuthCallback(url: String): Boolean {
    val lower = url.lowercase(Locale.ROOT)
    return lower == "bokybot://auth" || lower.startsWith("bokybot://auth?") || lower.startsWith("bokybot://auth/?")
  }

  /**
   * Whether a `BokyAndroid` message may be answered: only from the Hub's own top frame. The
   * listener is already pinned to the Hub origin by Chromium; this is the second, local check
   * (a subframe or an opaque `"null"` origin never reaches the bridge).
   */
  fun bridgeMessageAllowed(sourceOrigin: String?, hubOrigin: String, isMainFrame: Boolean): Boolean {
    if (!isMainFrame) return false
    if (sourceOrigin.isNullOrBlank()) return false
    return HubUrl.isSameOrigin(sourceOrigin, hubOrigin)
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
