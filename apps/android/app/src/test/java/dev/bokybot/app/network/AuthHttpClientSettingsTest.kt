package dev.bokybot.app.network

import kotlinx.coroutines.test.runTest
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AuthHttpClientSettingsTest {
  private val origin = "https://hub.example.com"
  private val token = "session_token_0123456789abcdef"

  private data class Seen(val method: String, val url: String, val authorization: String?, val cookie: String?, val body: String)

  private fun client(
    status: Int = 200,
    body: String = "{}",
    headers: Map<String, String> = emptyMap(),
    allowLoopbackHttp: Boolean = false,
    seen: MutableList<Seen> = mutableListOf(),
  ): AuthHttpClient {
    val ok =
      OkHttpClient.Builder()
        .addInterceptor { chain ->
          val req: Request = chain.request()
          val buf = Buffer()
          req.body?.writeTo(buf)
          seen += Seen(req.method, req.url.toString(), req.header("Authorization"), req.header("Cookie"), buf.readUtf8())
          Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(status)
            .message("x")
            .apply { headers.forEach { (k, v) -> header(k, v) } }
            .body(body.toResponseBody("application/json".toMediaType()))
            .build()
        }
        .build()
    return AuthHttpClient(ok, allowLoopbackHttp)
  }

  @Test
  fun `state sends bearer, no cookie, and decodes the auth state`() = runTest {
    val seen = mutableListOf<Seen>()
    val http =
      client(
        body = """{"claimed":true,"signedIn":true,"loginName":"sarel","totp":true,"role":"owner","recent":false,"extra":1}""",
        seen = seen,
      )
    val state = http.authState(origin, token).valueOrNull()!!
    assertTrue(state.isOwner)
    assertEquals(true, state.totp)
    assertEquals(false, state.recent)
    assertEquals("GET", seen.single().method)
    assertEquals("$origin/api/auth/state", seen.single().url)
    assertEquals("Bearer $token", seen.single().authorization)
    assertNull(seen.single().cookie)
  }

  @Test
  fun `reauth posts password and trimmed totp only when given`() = runTest {
    val seen = mutableListOf<Seen>()
    val http = client(body = """{"ok":true}""", seen = seen)
    assertTrue(http.reauth(origin, token, "pw", " 123456 ").isOk)
    assertEquals("$origin/api/auth/reauth", seen.last().url)
    assertEquals("""{"password":"pw","totp":"123456"}""", seen.last().body)
    http.reauth(origin, token, "pw", "  ")
    assertEquals("""{"password":"pw"}""", seen.last().body)
  }

  @Test
  fun `reauth_required maps to the typed code and throws for step-up`() = runTest {
    val http = client(status = 403, body = """{"error":"reauth_required","message":"confirm it's you: sign in again first"}""")
    val r = http.totpBegin(origin, token) as AuthApiResult.Failure
    assertEquals(AuthErrorCode.REAUTH_REQUIRED, r.code)
    assertEquals(403, r.httpStatus)
    try {
      r.getOrThrow()
    } catch (e: AuthApiException) {
      assertTrue(e.isReauthRequired)
    }
  }

  @Test
  fun `hub message is bounded and never contains the token`() = runTest {
    val leaky = "bad token " + token + " " + "x".repeat(500)
    val http = client(status = 400, body = """{"error":"invalid","message":"$leaky"}""")
    val r = http.changePassword(origin, token, "old", "new") as AuthApiResult.Failure
    assertEquals(AuthErrorCode.INVALID, r.code)
    assertFalse(r.message!!.contains(token))
    assertTrue(r.message!!.length <= 200)
  }

  @Test
  fun `unknown codes and bodiless failures stay typed`() = runTest {
    val unknown = client(status = 409, body = """{"error":"brand_new_code"}""").logoutEverywhere(origin, token) as AuthApiResult.Failure
    assertEquals(AuthErrorCode.OTHER, unknown.code)
    assertEquals("brand_new_code", unknown.wireCode)

    val bare = client(status = 500, body = "").members(origin, token) as AuthApiResult.Failure
    assertEquals(AuthErrorCode.HTTP, bare.code)
    assertEquals("http_500", bare.wireCode)

    val notFound = client(status = 404, body = """{"error":"unknown"}""").removePasskey(origin, token, "pk_1") as AuthApiResult.Failure
    assertEquals(AuthErrorCode.NOT_FOUND, notFound.code)
  }

  @Test
  fun `redirects are never followed`() = runTest {
    val seen = mutableListOf<Seen>()
    val http = client(status = 302, body = "", headers = mapOf("Location" to "https://evil.example/steal"), seen = seen)
    val r = http.passkeys(origin, token) as AuthApiResult.Failure
    assertEquals(AuthErrorCode.HTTP, r.code)
    assertEquals(1, seen.size)
  }

  @Test
  fun `oversized success body is refused`() = runTest {
    val huge = """{"members":[""" + (1..20_000).joinToString(",") { """{"userId":"usr_$it","loginName":"member$it","role":"member","disabled":false,"createdAt":1}""" } + "]}"
    val r = client(body = huge).members(origin, token) as AuthApiResult.Failure
    assertEquals(AuthErrorCode.BAD_RESPONSE, r.code)
  }

  @Test
  fun `missing token and bad origin fail before any request`() = runTest {
    val seen = mutableListOf<Seen>()
    val http = client(seen = seen)
    assertEquals(AuthErrorCode.SIGNED_OUT, (http.invites(origin, null) as AuthApiResult.Failure).code)
    assertEquals(AuthErrorCode.SIGNED_OUT, (http.invites(origin, "has space") as AuthApiResult.Failure).code)
    assertEquals(AuthErrorCode.BAD_ORIGIN, (http.invites("http://hub.example.com", token) as AuthApiResult.Failure).code)
    assertTrue(seen.isEmpty())
  }

  @Test
  fun `loopback http is allowed only when configured`() = runTest {
    val strict = client(body = """{"passkeys":[]}""")
    assertEquals(AuthErrorCode.BAD_ORIGIN, (strict.passkeys("http://127.0.0.1:8080", token) as AuthApiResult.Failure).code)
    val dev = client(body = """{"passkeys":[{"id":"pk_1","label":null,"createdAt":1,"lastUsedAt":null}]}""", allowLoopbackHttp = true)
    val list = dev.passkeys("http://127.0.0.1:8080", token).valueOrNull()!!
    assertEquals("pk_1", list.single().id)
    assertNull(list.single().label)
  }

  @Test
  fun `people endpoints decode their envelopes`() = runTest {
    val invites =
      client(body = """{"invites":[{"inviteId":"inv_1","createdAt":1,"expiresAt":2,"status":"open","usedBy":null}]}""")
        .invites(origin, token).valueOrNull()!!
    assertEquals("open", invites.single().status)

    val seen = mutableListOf<Seen>()
    val disabled = client(body = """{"ok":true}""", seen = seen).setMemberDisabled(origin, token, "usr_2", true)
    assertTrue(disabled.isOk)
    assertEquals("$origin/api/auth/members/disable", seen.single().url)
    assertEquals("""{"userId":"usr_2","disabled":true}""", seen.single().body)
  }

  @Test
  fun `create invite makes a relative link absolute and never prints it`() = runTest {
    val created =
      client(status = 201, body = """{"inviteId":"inv_1","link":"/invite#token=SECRET_INVITE_TOKEN_123","expiresAt":9}""")
        .createInvite(origin, token).valueOrNull()!!
    assertEquals("$origin/invite#token=SECRET_INVITE_TOKEN_123", created.link)
    assertFalse(created.toString().contains("SECRET_INVITE_TOKEN"))
  }

  @Test
  fun `totp seed decodes and never prints`() = runTest {
    val begun = client(body = """{"secret":"JBSWY3DPEHPK3PXP","uri":"otpauth://totp/Boky:me?secret=JBSWY3DPEHPK3PXP"}""")
      .totpBegin(origin, token).valueOrNull()!!
    assertEquals("JBSWY3DPEHPK3PXP", begun.secret)
    assertFalse(begun.toString().contains("JBSWY3DPEHPK3PXP"))
  }

  @Test
  fun `success with an unreadable body is a bad response, not a crash`() = runTest {
    val r = client(body = "not json").authState(origin, token) as AuthApiResult.Failure
    assertEquals(AuthErrorCode.BAD_RESPONSE, r.code)
  }

  @Test
  fun `error code mapping covers the web AUTH_ERROR table`() {
    listOf(
      "invalid", "claimed", "totp_required", "rate_limited", "reauth_required", "signed_out", "no_passkeys",
      "no_webauthn", "cancelled", "limit", "bad_invite", "taken", "owner_only", "origin",
    ).forEach { wire ->
      val code = AuthErrorCode.fromWire(wire)
      assertEquals(wire, code.wire)
      assertTrue(code != AuthErrorCode.OTHER)
    }
    assertEquals(AuthErrorCode.HTTP, AuthErrorCode.fromWire("http_502"))
    assertEquals(AuthErrorCode.OTHER, AuthErrorCode.fromWire(null))
  }
}
