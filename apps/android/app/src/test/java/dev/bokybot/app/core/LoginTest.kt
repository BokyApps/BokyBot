package dev.bokybot.app.core

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class LoginTest {
  private val state = "S".repeat(43)
  private val code = "c".repeat(32)
  private val verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"

  @Test
  fun `the PKCE challenge matches the RFC 7636 appendix B vector`() {
    assertEquals("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", Login.challenge(verifier))
  }

  @Test
  fun `a new state and verifier are 32 random bytes as unpadded base64url`() {
    for (value in listOf(Login.newState(), Login.newVerifier())) {
      assertEquals(43, value.length)
      assertNull(value.firstOrNull { !(it.isLetterOrDigit() || it == '-' || it == '_') })
    }
    assertEquals(43, Login.newVerifier().length)
    // Fresh per call: two attempts must not share a state, or a stale callback would match.
    assertNotNull(Login.newState())
    assertEquals(false, Login.newState() == Login.newState())
  }

  @Test
  fun `the login URL is the Hub page with the callback, state and challenge`() {
    val challenge = Login.challenge(verifier)
    assertEquals(
      "https://hub.example.com/app/login?state=$state&challenge=$challenge&redirect=bokybot%3A%2F%2Fauth",
      Login.loginUrl("https://hub.example.com", state, challenge),
    )
  }

  @Test
  fun `the login URL refuses a bad state, challenge or origin`() {
    val challenge = Login.challenge(verifier)
    assertNull(Login.loginUrl("https://hub.example.com", "short", challenge))
    assertNull(Login.loginUrl("https://hub.example.com", state, "short"))
    assertNull(Login.loginUrl("http://hub.example.com", state, challenge))
    assertNull(Login.loginUrl("javascript:alert(1)", state, challenge))
  }

  @Test
  fun `the callback is read only for the state this attempt generated`() {
    val result = Login.parseCallback("bokybot://auth?code=$code&state=$state", state)
    assertEquals(Login.CallbackResult.Code(code), result)
    assertEquals(
      Login.CallbackResult.Ignored,
      Login.parseCallback("bokybot://auth?code=$code&state=${"T".repeat(43)}", state),
    )
    assertEquals(Login.CallbackResult.Ignored, Login.parseCallback("bokybot://auth?code=$code", state))
  }

  @Test
  fun `a callback that is not this app's scheme, host or path is ignored`() {
    for (uri in
      listOf(
        "https://evil.example.com/auth?code=$code&state=$state",
        "bokybot://evil?code=$code&state=$state",
        "bokybot://auth/other?code=$code&state=$state",
        "bokybot://user@auth?code=$code&state=$state",
        "not a uri",
        "",
      )) {
      assertEquals(uri, Login.CallbackResult.Ignored, Login.parseCallback(uri, state))
    }
  }

  @Test
  fun `the Hub's error comes back sanitized to its lowercase code`() {
    assertEquals(
      Login.CallbackResult.HubError("access_denied"),
      Login.parseCallback("bokybot://auth?error=access_denied%21&state=$state", state),
    )
  }

  @Test
  fun `a malformed code is ignored`() {
    for (bad in listOf("", "short", "c".repeat(513), "code with spaces")) {
      assertEquals(
        bad,
        Login.CallbackResult.Ignored,
        Login.parseCallback("bokybot://auth?code=$bad&state=$state", state),
      )
    }
  }

  @Test
  fun `the exchange body carries the code and the verifier`() {
    val body = JSONObject(requireNotNull(Login.exchangeBody(code, verifier)))
    assertEquals(code, body.getString("code"))
    assertEquals(verifier, body.getString("verifier"))
    assertNull(Login.exchangeBody("bad", verifier))
    assertNull(Login.exchangeBody(code, "bad"))
  }

  @Test
  fun `the exchange reply's token is read and validated`() {
    assertEquals("token_0123456789", Login.parseToken("{\"token\":\"token_0123456789\"}"))
    assertNull(Login.parseToken("{\"token\":\"short\"}"))
    assertNull(Login.parseToken("{\"token\":42}"))
    assertNull(Login.parseToken("{\"nope\":\"token_0123456789\"}"))
    assertNull(Login.parseToken("not json"))
    assertNull(Login.parseToken("{\"token\":\"" + "a".repeat(16 * 1024) + "\"}"))
  }

  @Test
  fun `the session cookie is written exactly as the Hub writes it`() {
    assertEquals(
      "boky_session=token_0123456789; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=2592000",
      Login.sessionCookie("token_0123456789"),
    )
    assertNotNull(Login.sessionCookie("a".repeat(512)))
  }

  @Test
  fun `a token that is not base64url-ish is refused before it reaches the cookie jar`() {
    for (bad in listOf("", "short", "a".repeat(513), "token with space", "token;Path=/evil")) {
      assertNull(bad, Login.sessionCookie(bad))
    }
  }

  @Test
  fun `release loginUrl refuses cleartext loopback origins`() {
    val challenge = Login.challenge(verifier)
    assertNull(Login.loginUrl("http://localhost:8086", state, challenge, allowLoopbackHttp = false))
    assertNull(Login.loginUrl("http://127.0.0.1:8086", state, challenge, allowLoopbackHttp = false))
    assertNotNull(Login.loginUrl("https://hub.example.com", state, challenge, allowLoopbackHttp = false))
  }

  @Test
  fun `hasSessionCookie requires a non-empty exact boky_session cookie`() {
    assertEquals(false, Login.hasSessionCookie(null))
    assertEquals(false, Login.hasSessionCookie(""))
    assertEquals(false, Login.hasSessionCookie("   "))
    assertEquals(false, Login.hasSessionCookie("boky_session="))
    assertEquals(false, Login.hasSessionCookie("boky_session=   ; theme=dark"))
    assertEquals(false, Login.hasSessionCookie("other_boky_session=secret1234567890"))
    assertEquals(false, Login.hasSessionCookie("theme=dark; lang=en"))
    assertEquals(true, Login.hasSessionCookie("boky_session=token_0123456789"))
    assertEquals(true, Login.hasSessionCookie("theme=dark; boky_session=token_0123456789; x=1"))
  }
}
