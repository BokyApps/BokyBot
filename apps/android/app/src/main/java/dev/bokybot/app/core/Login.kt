package dev.bokybot.app.core

import java.net.URI
import java.net.URLDecoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import org.json.JSONException
import org.json.JSONObject

/**
 * The passkey sign-in's native half (AA-01): state, PKCE S256, the `/app/login` URL and the
 * one-time code exchange the Hub serves (`packages/hub/src/accounts/app.ts`).
 *
 * The callback is untrusted input — any app can fire `bokybot://auth?...` — so only a
 * callback whose `state` is the one this attempt generated is accepted. The token never
 * goes to the page, only into the WebView's cookie jar.
 */
object Login {
  const val CALLBACK_URL = "bokybot://auth"
  const val EXCHANGE_PATH = "/api/auth/app/exchange"
  const val SESSION_COOKIE = "boky_session"
  const val MAX_AGE_SECONDS = 2592000

  private val STATE = Regex("^[A-Za-z0-9_-]{16,128}$")
  private val CODE = Regex("^[A-Za-z0-9_-]{16,512}$")
  private val VERIFIER = Regex("^[A-Za-z0-9._~-]{43,128}$")
  private val TOKEN = Regex("^[A-Za-z0-9_-]{16,512}$")
  private val CHALLENGE = Regex("^[A-Za-z0-9_-]{43}$")

  sealed interface CallbackResult {
    data class Code(val code: String) : CallbackResult

    /** The Hub refused the sign-in before the code; `code` is its sanitized error code. */
    data class HubError(val code: String) : CallbackResult

    /** Not this app's callback, or not this attempt's. Ignored without a word. */
    data object Ignored : CallbackResult
  }

  /** 32 random bytes as unpadded base64url: a fresh `state` per attempt. */
  fun newState(random: SecureRandom = SecureRandom()): String = randomToken(random)

  /** The PKCE verifier: 32 random bytes as unpadded base64url, 43 characters. */
  fun newVerifier(random: SecureRandom = SecureRandom()): String = randomToken(random)

  private fun randomToken(random: SecureRandom): String {
    val bytes = ByteArray(32)
    random.nextBytes(bytes)
    return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
  }

  /** PKCE S256: base64url(SHA-256(verifier)), no padding (RFC 7636 §4.2). */
  fun challenge(verifier: String): String {
    require(VERIFIER.matches(verifier)) { "the PKCE verifier is malformed" }
    val digest = MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray(Charsets.US_ASCII))
    return Base64.getUrlEncoder().withoutPadding().encodeToString(digest)
  }

  /**
   * The Hub's sign-in page, with the callback and `state` it reads and the challenge it
   * binds the code to. `null` when the origin, state or challenge is malformed.
   */
  fun loginUrl(
    origin: String,
    state: String,
    challenge: String,
    allowLoopbackHttp: Boolean = true,
  ): String? {
    if (!STATE.matches(state) || !CHALLENGE.matches(challenge)) return null
    val base =
      when (val parsed = HubUrl.parseHubOrigin(origin, allowLoopbackHttp = allowLoopbackHttp)) {
        is HubUrl.Result.Invalid -> return null
        is HubUrl.Result.Valid -> parsed.origin
      }
    return "$base/app/login?state=$state&challenge=$challenge&redirect=bokybot%3A%2F%2Fauth"
  }

  /** Reads `bokybot://auth?code=…&state=…`, accepting it only for [expectedState]. */
  fun parseCallback(uri: String, expectedState: String): CallbackResult {
    if (uri.length > 4096 || !STATE.matches(expectedState)) return CallbackResult.Ignored
    val parsed =
      try {
        URI(uri)
      } catch (_: Exception) {
        return CallbackResult.Ignored
      }
    if (parsed.scheme != "bokybot" || parsed.host != "auth") return CallbackResult.Ignored
    if (parsed.userInfo != null || parsed.rawAuthority != "auth") return CallbackResult.Ignored
    val path = parsed.path
    if (path != null && path.isNotEmpty() && path != "/") return CallbackResult.Ignored
    val params =
      try {
        query(parsed.rawQuery)
      } catch (_: IllegalArgumentException) {
        return CallbackResult.Ignored
      }
    if (params["state"] != expectedState) return CallbackResult.Ignored
    val error = params["error"]
    if (error != null) {
      val code = error.filter { it in 'a'..'z' || it == '_' }.take(64)
      return CallbackResult.HubError(code)
    }
    val code = params["code"]?.trim() ?: return CallbackResult.Ignored
    if (!CODE.matches(code)) return CallbackResult.Ignored
    return CallbackResult.Code(code)
  }

  /** The exchange request body: the one-time code and the PKCE verifier. */
  fun exchangeBody(code: String, verifier: String): String? {
    if (!CODE.matches(code) || !VERIFIER.matches(verifier)) return null
    return JSONObject().put("code", code).put("verifier", verifier).toString()
  }

  /** The `{ "token": … }` reply's token, or `null` when it is missing or malformed. */
  fun parseToken(body: String): String? {
    if (body.length > 16 * 1024) return null
    if (!JsonDepth.within(body)) return null
    val token =
      try {
        JSONObject(body).opt("token")
      } catch (_: JSONException) {
        return null
      } catch (_: StackOverflowError) {
        return null
      }
    return (token as? String)?.takeIf { TOKEN.matches(it) }
  }

  /**
   * The cookie the WebView receives, byte for byte as the Hub writes it
   * (`accounts/cookie.ts`): the token as the value, `HttpOnly`, `SameSite=Strict`, `Secure`.
   */
  fun sessionCookie(token: String): String? {
    if (!TOKEN.matches(token)) return null
    return "$SESSION_COOKIE=$token; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=$MAX_AGE_SECONDS"
  }

  /**
   * Whether a `Cookie` header (such as `CookieManager.getCookie(origin)`) carries a non-empty
   * Hub session cookie. Used to clear cached widget transcripts whenever the session is gone,
   * including offline.
   */
  fun hasSessionCookie(cookieHeader: String?): Boolean {
    if (cookieHeader.isNullOrBlank()) return false
    for (part in cookieHeader.split(';')) {
      val eq = part.indexOf('=')
      if (eq <= 0) continue
      if (part.substring(0, eq).trim() != SESSION_COOKIE) continue
      if (part.substring(eq + 1).trim().isNotEmpty()) return true
    }
    return false
  }

  private fun query(raw: String?): Map<String, String> {
    if (raw.isNullOrEmpty()) return emptyMap()
    val params = LinkedHashMap<String, String>()
    for (part in raw.split('&')) {
      val eq = part.indexOf('=')
      if (eq <= 0) continue
      val name = URLDecoder.decode(part.substring(0, eq), "UTF-8")
      val value = URLDecoder.decode(part.substring(eq + 1), "UTF-8")
      params.putIfAbsent(name, value)
    }
    return params
  }
}
