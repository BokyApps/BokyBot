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
 *   load, clears the native token too. Never before a load, and never when the jar could not
 *   be read or held something that is not a valid session (that is not "absent").
 * - **Hub hand-off**: the jar is one per app and shares cookies across ports of a host
 *   (RFC 6265 §8.5), so the outgoing Hub's cookie is removed before another Hub loads.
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

  /** What the jar says about `boky_session`. Only [Absent] can ever mean "signed out". */
  sealed interface CookieRead {
    /** No `boky_session` (or only an emptied one): the page has no session. */
    data object Absent : CookieRead

    /** A well-formed session token. */
    class Present(val token: String) : CookieRead {
      override fun toString(): String = "Present(<redacted>)"
    }

    /** Oversized, malformed, or the jar could not be read: unknown, so nothing changes. */
    data object Unreadable : CookieRead
  }

  /**
   * Reads `boky_session` from a `Cookie`-style header (`a=1; boky_session=t; b=2`), as
   * `CookieManager.getCookie` returns it.
   */
  fun readSessionCookie(header: String?): CookieRead {
    if (header.isNullOrEmpty()) return CookieRead.Absent
    if (header.length > MAX_COOKIE_HEADER) return CookieRead.Unreadable
    var malformed = false
    for (part in header.split(';')) {
      val eq = part.indexOf('=')
      if (eq <= 0) continue
      if (part.substring(0, eq).trim() != COOKIE_NAME) continue
      val value = part.substring(eq + 1).trim()
      if (value.isEmpty()) continue
      if (Login.isValidToken(value)) return CookieRead.Present(value)
      malformed = true
    }
    return if (malformed) CookieRead.Unreadable else CookieRead.Absent
  }

  /** The valid `boky_session` token in [header], or `null` (absent, empty or malformed). */
  fun parseSessionCookie(header: String?): String? = (readSessionCookie(header) as? CookieRead.Present)?.token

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
   * @param cookie what the WebView jar holds for this Hub.
   * @param storedToken the token in the encrypted secret store, if any.
   * @param cookieSeen whether this Hub's cookie was observed in the jar since it was last
   *   cleared (persisted, so a sign-out the process missed is still recognised).
   * @param cleanLoad for [Phase.PAGE_SETTLED]: the Hub's own main-frame page finished without a
   *   network, TLS or HTTP error. A failed load never clears a session.
   */
  fun decide(
    phase: Phase,
    cookie: CookieRead,
    storedToken: String?,
    cookieSeen: Boolean,
    cleanLoad: Boolean = true,
  ): Decision {
    val stored = storedToken?.takeIf { Login.isValidToken(it) }
    when (cookie) {
      // Unknown is not absent: an unreadable jar or a malformed value never signs anyone out.
      CookieRead.Unreadable -> return Decision(Action.None, cookieSeen)
      is CookieRead.Present -> {
        // The page's session is the one the person sees; a fresh sign-in or a Hub-rotated
        // cookie replaces whatever the app held.
        return if (cookie.token != stored) {
          Decision(Action.StoreToken(cookie.token), cookieSeen = true)
        } else {
          Decision(Action.None, cookieSeen = true)
        }
      }
      CookieRead.Absent -> Unit
    }
    if (stored == null) return Decision(Action.None, cookieSeen = false)
    return when (phase) {
      Phase.BEFORE_LOAD ->
        if (cookieSeen) {
          // The page had the cookie and it is gone, maybe a sign-out the process missed. That
          // is only decided after a clean load (PAGE_SETTLED); before a load nothing is
          // cleared, and the stale native token is not pushed back into the page either.
          Decision(Action.None, cookieSeen = true)
        } else {
          // Never seen in this WebView: an upgrade from the native build, a Custom Tab
          // sign-in, or a Hub hand-off. Hand the token to the page so it does not ask again.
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
    val cookie =
      try {
        readSessionCookie(jar.get(origin))
      } catch (_: Exception) {
        // A WebView provider that is mid-update can throw; a failed read is not a sign-out.
        CookieRead.Unreadable
      }
    val decision = decide(phase, cookie, storedToken, seen.cookieSeen(hubId), cleanLoad)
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

  /**
   * Removes the session cookie from the jar (native Sign out, Hub removal, Hub hand-off) and
   * reads it back: `true` only when the jar then holds no `boky_session` for [origin].
   */
  fun clearCookie(origin: String, jar: CookieJar): Boolean {
    val header = clearedSetCookie(origin) ?: return false
    return try {
      jar.set(origin, header)
      jar.flush()
      readSessionCookie(jar.get(origin)) == CookieRead.Absent
    } catch (_: Exception) {
      false
    }
  }

  /**
   * Before another Hub is shown: drops [outgoingOrigin]'s cookie (so a Hub on the same host can
   * never read or overwrite it) and forgets that it was seen, so its next load re-injects the
   * native token instead of reading the missing cookie as a sign-out. `true` when verified.
   */
  fun handOff(outgoingHubId: String, outgoingOrigin: String, jar: CookieJar, seen: SeenStore): Boolean {
    val cleared = clearCookie(outgoingOrigin, jar)
    seen.setCookieSeen(outgoingHubId, false)
    return cleared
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
