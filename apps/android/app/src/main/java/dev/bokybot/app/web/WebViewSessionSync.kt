package dev.bokybot.app.web

import dev.bokybot.app.core.Login
import java.util.Locale

/**
 * One Hub session, two carriers (sign in once, never twice).
 *
 * The Hub accepts the same session token as the `boky_session` cookie (the WebView page) and
 * as `Authorization: Bearer` / `client.auth { method: "session" }` (the native background
 * connection, the phone node and the updater). This helper keeps the two in step:
 *
 * - **Native → WebView**: a token the app already holds (an upgrade from the native build, or a
 *   PKCE Custom Tab sign-in) is written into the WebView's cookie jar before the page loads.
 * - **WebView → native**: a sign-in inside the page sets the cookie; once the page settles the
 *   token is copied into the encrypted secret store so the background connection can start.
 * - **Sign-out inside the page**: a cookie seen earlier and now gone, on a clean same-origin
 *   load, clears the native token too.
 *
 * Everything here is pure JVM so it is unit-tested; [CookieJar] is the Android seam. Nothing
 * here, and nothing that calls it, may log a cookie value or a token.
 */
object WebViewSessionSync {
  const val COOKIE_NAME = "boky_session"

  /** The Hub refuses a cookie header over 8 KiB; a jar string longer than that is not trusted. */
  private const val MAX_COOKIE_HEADER = 8192

  /** When the sync runs. */
  enum class Phase {
    /** Right before the WebView loads the Hub (first load, reload, Hub switch). */
    BEFORE_LOAD,

    /** After a main-frame page of the Hub finished loading, or the app resumed/paused. */
    PAGE_SETTLED,
  }

  /** What the caller must do. Tokens travel only inside these values, never in `toString()`. */
  sealed interface Action {
    data object None : Action

    /** Write [token] into the WebView cookie jar (native → WebView). */
    class InjectCookie(val token: String) : Action {
      override fun toString(): String = "InjectCookie(<redacted>)"
    }

    /** Save [token] as this Hub's native session and (re)connect native services. */
    class StoreToken(val token: String) : Action {
      override fun toString(): String = "StoreToken(<redacted>)"
    }

    /** The person signed out inside the page: forget the native token and stop services. */
    data object ClearToken : Action
  }

  /** [action] plus whether the cookie is now known to be present in the WebView jar. */
  data class Decision(val action: Action, val cookieSeen: Boolean)

  /**
   * The `boky_session` value in a `Cookie`-style header (`a=1; boky_session=t; b=2`), as
   * `CookieManager.getCookie` returns it, or `null` when it is absent, empty or malformed.
   */
  fun parseSessionCookie(header: String?): String? {
    if (header.isNullOrEmpty() || header.length > MAX_COOKIE_HEADER) return null
    for (part in header.split(';')) {
      val eq = part.indexOf('=')
      if (eq <= 0) continue
      if (part.substring(0, eq).trim() != COOKIE_NAME) continue
      val value = part.substring(eq + 1).trim()
      return value.takeIf { Login.isValidToken(it) }
    }
    return null
  }

  /** Whether the jar holds a well-formed `boky_session` value. */
  fun hasSessionCookie(header: String?): Boolean = parseSessionCookie(header) != null

  /**
   * The `Set-Cookie` string that mirrors the Hub's own (`accounts/cookie.ts`): `Path=/`,
   * `HttpOnly`, `SameSite=Strict`, and `Secure` whenever [origin] is `https`. A loopback
   * `http://` debug Hub gets no `Secure`, or the jar would never send it back. `null` when
   * the token is malformed or the origin is neither http nor https.
   */
  fun sessionSetCookie(token: String, origin: String): String? {
    if (!Login.isValidToken(token)) return null
    val secure = isSecureOrigin(origin) ?: return null
    return buildString {
      append(COOKIE_NAME).append('=').append(token)
      append("; Path=/; HttpOnly; SameSite=Strict")
      if (secure) append("; Secure")
    }
  }

  /** The `Set-Cookie` that deletes the session cookie for [origin] (`Max-Age=0`). */
  fun clearedSetCookie(origin: String): String? {
    val secure = isSecureOrigin(origin) ?: return null
    return buildString {
      append(COOKIE_NAME).append("=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT")
      append("; HttpOnly; SameSite=Strict")
      if (secure) append("; Secure")
    }
  }

  /** `true` for https, `false` for http, `null` for anything else. */
  private fun isSecureOrigin(origin: String): Boolean? {
    val lower = origin.lowercase(Locale.ROOT)
    return when {
      lower.startsWith("https://") -> true
      lower.startsWith("http://") -> false
      else -> null
    }
  }

  /**
   * Decides the one sync step for [phase].
   *
   * @param cookieToken the valid `boky_session` value in the WebView jar, if any.
   * @param storedToken the token in the encrypted secret store, if any.
   * @param cookieSeen whether this Hub's cookie was observed in the jar since it was last
   *   cleared (persisted, so a sign-out the process missed is still recognised).
   * @param cleanLoad for [Phase.PAGE_SETTLED]: the Hub's own main-frame page finished without a
   *   network, TLS or HTTP error. A failed load never clears a session.
   */
  fun decide(
    phase: Phase,
    cookieToken: String?,
    storedToken: String?,
    cookieSeen: Boolean,
    cleanLoad: Boolean = true,
  ): Decision {
    val cookie = cookieToken?.takeIf { Login.isValidToken(it) }
    val stored = storedToken?.takeIf { Login.isValidToken(it) }
    if (cookie != null) {
      // The page's session is the one the person sees; a fresh sign-in or a Hub-rotated
      // cookie replaces whatever the app held.
      return if (cookie != stored) Decision(Action.StoreToken(cookie), cookieSeen = true) else Decision(Action.None, cookieSeen = true)
    }
    if (stored == null) return Decision(Action.None, cookieSeen = false)
    return when (phase) {
      Phase.BEFORE_LOAD ->
        if (cookieSeen) {
          // The page had the cookie and it is gone: a sign-out (or a Hub-expired session)
          // the process did not live to sync. The native token is no longer the page's.
          Decision(Action.ClearToken, cookieSeen = false)
        } else {
          // Never seen in this WebView: an upgrade from the native build or a Custom Tab
          // sign-in. Hand the token to the page so it does not ask again.
          Decision(Action.InjectCookie(stored), cookieSeen = false)
        }
      Phase.PAGE_SETTLED ->
        if (cookieSeen && cleanLoad) {
          Decision(Action.ClearToken, cookieSeen = false)
        } else {
          // A failed load, or a cookie we have not seen yet: leave both sides alone.
          Decision(Action.None, cookieSeen = cookieSeen)
        }
    }
  }

  /** The WebView cookie jar, as far as this sync needs it. */
  interface CookieJar {
    fun get(origin: String): String?

    fun set(origin: String, setCookie: String)

    fun flush()
  }

  /** Persists [cookieSeen] per Hub. */
  interface SeenStore {
    fun cookieSeen(hubId: String): Boolean

    fun setCookieSeen(hubId: String, seen: Boolean)
  }

  /** Native side effects of a [Decision]; tokens never leave these calls. */
  interface Effects {
    fun storeToken(hubId: String, token: String): Boolean

    fun clearToken(hubId: String)
  }

  /**
   * Runs one sync step against real collaborators and returns the action taken (for tests
   * and for the caller to decide whether to reload).
   */
  fun sync(
    phase: Phase,
    hubId: String,
    origin: String,
    storedToken: String?,
    jar: CookieJar,
    seen: SeenStore,
    effects: Effects,
    cleanLoad: Boolean = true,
  ): Action {
    val cookieToken =
      try {
        parseSessionCookie(jar.get(origin))
      } catch (_: Exception) {
        // A WebView provider that is mid-update can throw; a failed read is not a sign-out.
        return Action.None
      }
    val decision = decide(phase, cookieToken, storedToken, seen.cookieSeen(hubId), cleanLoad)
    when (val action = decision.action) {
      Action.None -> Unit
      is Action.InjectCookie -> {
        val header = sessionSetCookie(action.token, origin) ?: return Action.None
        try {
          jar.set(origin, header)
          jar.flush()
        } catch (_: Exception) {
          return Action.None
        }
      }
      is Action.StoreToken -> if (!effects.storeToken(hubId, action.token)) return Action.None
      Action.ClearToken -> effects.clearToken(hubId)
    }
    seen.setCookieSeen(hubId, decision.cookieSeen)
    return decision.action
  }

  /** Removes the session cookie from the jar (native Sign out, Hub removal). */
  fun clearCookie(origin: String, jar: CookieJar) {
    val header = clearedSetCookie(origin) ?: return
    try {
      jar.set(origin, header)
      jar.flush()
    } catch (_: Exception) {
      // Nothing to clear when the WebView provider is unavailable.
    }
  }

  /** Writes [token] into the jar right away (after a PKCE exchange). */
  fun injectCookie(token: String, origin: String, jar: CookieJar): Boolean {
    val header = sessionSetCookie(token, origin) ?: return false
    return try {
      jar.set(origin, header)
      jar.flush()
      true
    } catch (_: Exception) {
      false
    }
  }
}
