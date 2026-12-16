package dev.bokybot.app.web

import android.webkit.CookieManager

/** [WebViewSessionSync.CookieJar] over the process-wide WebView [CookieManager]. */
object AndroidCookieJar : WebViewSessionSync.CookieJar {
  override fun get(origin: String): String? = CookieManager.getInstance().getCookie(origin)

  override fun set(origin: String, setCookie: String) {
    CookieManager.getInstance().setCookie(origin, setCookie)
  }

  override fun flush() {
    CookieManager.getInstance().flush()
  }

  /** The WebView session token for [origin], when the jar holds a valid one. */
  fun sessionToken(origin: String): String? =
    try {
      WebViewSessionSync.parseSessionCookie(get(origin))
    } catch (_: Exception) {
      null
    }
}
