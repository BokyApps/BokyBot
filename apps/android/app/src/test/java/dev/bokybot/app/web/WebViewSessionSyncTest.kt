package dev.bokybot.app.web

import dev.bokybot.app.web.WebViewSessionSync.Action
import dev.bokybot.app.web.WebViewSessionSync.CookieRead
import dev.bokybot.app.web.WebViewSessionSync.Phase
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WebViewSessionSyncTest {
  // Shape-valid placeholders only (Login.isValidToken: 16–512 of [A-Za-z0-9_-]); never real.
  private val tokenA = "test_token_aaaaaaaaaaaaaaaa"
  private val tokenB = "test_token_bbbbbbbbbbbbbbbb"
  private val https = "https://hub.example.com"
  private val http = "http://localhost:8086"

  // ── Cookie strings ─────────────────────────────────────────────────────────────

  @Test
  fun `the session cookie is found among other cookies`() {
    assertEquals(tokenA, WebViewSessionSync.parseSessionCookie("a=1; boky_session=$tokenA; b=2"))
    assertEquals(tokenA, WebViewSessionSync.parseSessionCookie("boky_session=$tokenA"))
    assertEquals(tokenA, WebViewSessionSync.parseSessionCookie("  boky_session = $tokenA  "))
    assertTrue(WebViewSessionSync.hasSessionCookie("x=y;boky_session=$tokenA"))
  }

  @Test
  fun `a missing, empty, look-alike or malformed session cookie is no session`() {
    assertNull(WebViewSessionSync.parseSessionCookie(null))
    assertNull(WebViewSessionSync.parseSessionCookie(""))
    assertNull(WebViewSessionSync.parseSessionCookie("a=1; b=2"))
    assertNull(WebViewSessionSync.parseSessionCookie("boky_session="))
    assertNull(WebViewSessionSync.parseSessionCookie("xboky_session=$tokenA"))
    assertNull(WebViewSessionSync.parseSessionCookie("boky_session_old=$tokenA"))
    assertNull(WebViewSessionSync.parseSessionCookie("boky_session=short"))
    assertNull(WebViewSessionSync.parseSessionCookie("boky_session=has space in it here"))
    assertNull(WebViewSessionSync.parseSessionCookie("boky_session=\"$tokenA\""))
    assertNull(WebViewSessionSync.parseSessionCookie("boky_session=" + "a".repeat(9000)))
    assertFalse(WebViewSessionSync.hasSessionCookie("boky_session="))
  }

  @Test
  fun `the injected cookie mirrors the Hub's own attributes and is Secure on https`() {
    assertEquals(
      "boky_session=$tokenA; Path=/; HttpOnly; SameSite=Strict; Secure",
      WebViewSessionSync.sessionSetCookie(tokenA, https),
    )
    assertEquals(
      "boky_session=$tokenA; Path=/; HttpOnly; SameSite=Strict",
      WebViewSessionSync.sessionSetCookie(tokenA, http),
    )
  }

  @Test
  fun `no cookie is built for a malformed token or a non-web origin`() {
    assertNull(WebViewSessionSync.sessionSetCookie("bad token; Path=/evil", https))
    assertNull(WebViewSessionSync.sessionSetCookie("short", https))
    assertNull(WebViewSessionSync.sessionSetCookie(tokenA, "file:///data"))
    assertNull(WebViewSessionSync.clearedSetCookie("javascript:alert(1)"))
  }

  @Test
  fun `the clearing cookie expires the session immediately`() {
    val cleared = requireNotNull(WebViewSessionSync.clearedSetCookie(https))
    assertTrue(cleared.startsWith("boky_session=;"))
    assertTrue(cleared.contains("Max-Age=0"))
    assertTrue(cleared.contains("Path=/"))
    assertTrue(cleared.contains("HttpOnly"))
    assertTrue(cleared.contains("SameSite=Strict"))
    assertTrue(cleared.endsWith("; Secure"))
    assertFalse(requireNotNull(WebViewSessionSync.clearedSetCookie(http)).contains("Secure"))
  }

  @Test
  fun `actions never print the token`() {
    assertFalse(Action.InjectCookie(tokenA).toString().contains(tokenA))
    assertFalse(Action.StoreToken(tokenA).toString().contains(tokenA))
  }

  // ── Decisions ──────────────────────────────────────────────────────────────────

  @Test
  fun `native token and no cookie before load injects the cookie (upgrade or PKCE)`() {
    val decision = WebViewSessionSync.decide(Phase.BEFORE_LOAD, cookie = CookieRead.Absent, storedToken = tokenA, cookieSeen = false)
    val action = decision.action
    assertTrue(action is Action.InjectCookie)
    assertEquals(tokenA, (action as Action.InjectCookie).token)
    assertFalse(decision.cookieSeen)
  }

  @Test
  fun `a cookie from a sign-in inside the page is copied to the native store`() {
    for (phase in Phase.entries) {
      val decision = WebViewSessionSync.decide(phase, cookie = CookieRead.Present(tokenA), storedToken = null, cookieSeen = false)
      assertTrue(decision.action is Action.StoreToken)
      assertEquals(tokenA, (decision.action as Action.StoreToken).token)
      assertTrue(decision.cookieSeen)
    }
  }

  @Test
  fun `a rotated cookie replaces the native token, an equal one changes nothing`() {
    val rotated = WebViewSessionSync.decide(Phase.PAGE_SETTLED, cookie = CookieRead.Present(tokenB), storedToken = tokenA, cookieSeen = true)
    assertEquals(tokenB, (rotated.action as Action.StoreToken).token)

    val same = WebViewSessionSync.decide(Phase.PAGE_SETTLED, cookie = CookieRead.Present(tokenA), storedToken = tokenA, cookieSeen = false)
    assertEquals(Action.None, same.action)
    assertTrue(same.cookieSeen)
  }

  @Test
  fun `a seen cookie that is gone after a clean load is a sign-out inside the page`() {
    val decision = WebViewSessionSync.decide(Phase.PAGE_SETTLED, cookie = CookieRead.Absent, storedToken = tokenA, cookieSeen = true, cleanLoad = true)
    assertEquals(Action.ClearToken, decision.action)
    assertFalse(decision.cookieSeen)
  }

  @Test
  fun `a failed load never signs out`() {
    val decision = WebViewSessionSync.decide(Phase.PAGE_SETTLED, cookie = CookieRead.Absent, storedToken = tokenA, cookieSeen = true, cleanLoad = false)
    assertEquals(Action.None, decision.action)
    assertTrue(decision.cookieSeen)
  }

  @Test
  fun `a cookie never seen in the page is not a sign-out after load`() {
    val decision = WebViewSessionSync.decide(Phase.PAGE_SETTLED, cookie = CookieRead.Absent, storedToken = tokenA, cookieSeen = false)
    assertEquals(Action.None, decision.action)
    assertFalse(decision.cookieSeen)
  }

  @Test
  fun `a seen cookie gone before the next load never clears anything before the load`() {
    val decision = WebViewSessionSync.decide(Phase.BEFORE_LOAD, cookie = CookieRead.Absent, storedToken = tokenA, cookieSeen = true)
    // Neither cleared nor pushed back into the page; the clean load that follows decides.
    assertEquals(Action.None, decision.action)
    assertTrue(decision.cookieSeen)
    val after = WebViewSessionSync.decide(Phase.PAGE_SETTLED, cookie = CookieRead.Absent, storedToken = tokenA, cookieSeen = decision.cookieSeen)
    assertEquals(Action.ClearToken, after.action)
  }

  @Test
  fun `no phase ever clears the native token before a load`() {
    for (seen in listOf(true, false)) {
      for (cookie in listOf(CookieRead.Absent, CookieRead.Unreadable)) {
        val decision = WebViewSessionSync.decide(Phase.BEFORE_LOAD, cookie, storedToken = tokenA, cookieSeen = seen)
        assertFalse("$cookie seen=$seen", decision.action == Action.ClearToken)
      }
    }
  }

  @Test
  fun `an unreadable or malformed cookie is unknown, never a sign-out`() {
    for (phase in Phase.entries) {
      val decision = WebViewSessionSync.decide(phase, cookie = CookieRead.Unreadable, storedToken = tokenA, cookieSeen = true, cleanLoad = true)
      assertEquals(Action.None, decision.action)
      assertTrue(decision.cookieSeen)
    }
  }

  @Test
  fun `the jar reading tells absent from malformed and oversized`() {
    assertEquals(CookieRead.Absent, WebViewSessionSync.readSessionCookie(null))
    assertEquals(CookieRead.Absent, WebViewSessionSync.readSessionCookie(""))
    assertEquals(CookieRead.Absent, WebViewSessionSync.readSessionCookie("a=1; b=2"))
    assertEquals(CookieRead.Absent, WebViewSessionSync.readSessionCookie("boky_session="))
    assertEquals(CookieRead.Unreadable, WebViewSessionSync.readSessionCookie("boky_session=short"))
    assertEquals(CookieRead.Unreadable, WebViewSessionSync.readSessionCookie("a=" + "x".repeat(9000)))
    val present = WebViewSessionSync.readSessionCookie("a=1; boky_session=$tokenA")
    assertTrue(present is CookieRead.Present)
    assertEquals(tokenA, (present as CookieRead.Present).token)
    assertFalse(present.toString().contains(tokenA))
  }

  @Test
  fun `signed out on both sides does nothing`() {
    for (phase in Phase.entries) {
      val decision = WebViewSessionSync.decide(phase, cookie = CookieRead.Absent, storedToken = null, cookieSeen = true)
      assertEquals(Action.None, decision.action)
      assertFalse(decision.cookieSeen)
    }
  }

  @Test
  fun `malformed tokens on either side are ignored`() {
    val decision = WebViewSessionSync.decide(Phase.BEFORE_LOAD, cookie = WebViewSessionSync.readSessionCookie("boky_session=bad token"), storedToken = "x", cookieSeen = false)
    assertEquals(Action.None, decision.action)
  }

  // ── sync() against fakes ───────────────────────────────────────────────────────

  /** A jar that, like CookieManager, drops `boky_session` when given its expiring cookie. */
  private class FakeJar(
    var header: String? = null,
    var failRead: Boolean = false,
    var failWrite: Boolean = false,
    var ignoreDeletes: Boolean = false,
  ) : WebViewSessionSync.CookieJar {
    val writes = mutableListOf<Pair<String, String>>()
    var flushes = 0

    override fun get(origin: String): String? {
      if (failRead) throw IllegalStateException("provider updating")
      return header
    }

    override fun set(origin: String, setCookie: String) {
      if (failWrite) throw IllegalStateException("provider updating")
      writes += origin to setCookie
      if (setCookie.contains("Max-Age=0") && !ignoreDeletes) {
        header = header?.split(';')?.map { it.trim() }?.filterNot { it.startsWith("boky_session=") }?.joinToString("; ")
      }
    }

    override fun flush() {
      flushes++
    }
  }

  private class FakeSeen(var value: Boolean = false) : WebViewSessionSync.SeenStore {
    override fun cookieSeen(hubId: String): Boolean = value

    override fun setCookieSeen(hubId: String, seen: Boolean) {
      value = seen
    }
  }

  private class FakeEffects(var accept: Boolean = true) : WebViewSessionSync.Effects {
    val stored = mutableListOf<String>()
    var cleared = 0

    override fun storeToken(hubId: String, token: String): Boolean {
      if (accept) stored += token
      return accept
    }

    override fun clearToken(hubId: String) {
      cleared++
    }
  }

  @Test
  fun `sync injects and flushes the cookie before the first load`() {
    val jar = FakeJar()
    val seen = FakeSeen()
    val action = WebViewSessionSync.sync(Phase.BEFORE_LOAD, "hub1", https, tokenA, jar, seen, FakeEffects())
    assertTrue(action is Action.InjectCookie)
    assertEquals(listOf(https to "boky_session=$tokenA; Path=/; HttpOnly; SameSite=Strict; Secure"), jar.writes)
    assertEquals(1, jar.flushes)
    assertFalse(seen.value)
  }

  @Test
  fun `sync stores a page sign-in and remembers the cookie was seen`() {
    val effects = FakeEffects()
    val seen = FakeSeen()
    val action = WebViewSessionSync.sync(Phase.PAGE_SETTLED, "hub1", https, null, FakeJar("boky_session=$tokenA"), seen, effects)
    assertTrue(action is Action.StoreToken)
    assertEquals(listOf(tokenA), effects.stored)
    assertTrue(seen.value)
  }

  @Test
  fun `a refused store is reported as no action and the cookie is not marked seen`() {
    val effects = FakeEffects(accept = false)
    val seen = FakeSeen()
    val action = WebViewSessionSync.sync(Phase.PAGE_SETTLED, "hub1", https, null, FakeJar("boky_session=$tokenA"), seen, effects)
    assertEquals(Action.None, action)
    assertFalse(seen.value)
  }

  @Test
  fun `sync clears the native token after a sign-out inside the page`() {
    val effects = FakeEffects()
    val seen = FakeSeen(value = true)
    val action = WebViewSessionSync.sync(Phase.PAGE_SETTLED, "hub1", https, tokenA, FakeJar("other=1"), seen, effects, cleanLoad = true)
    assertEquals(Action.ClearToken, action)
    assertEquals(1, effects.cleared)
    assertFalse(seen.value)
  }

  @Test
  fun `a jar that cannot be read is never taken as a sign-out`() {
    val effects = FakeEffects()
    val seen = FakeSeen(value = true)
    val action = WebViewSessionSync.sync(Phase.PAGE_SETTLED, "hub1", https, tokenA, FakeJar(failRead = true), seen, effects)
    assertEquals(Action.None, action)
    assertEquals(0, effects.cleared)
    assertTrue(seen.value)
  }

  @Test
  fun `a failed injection is reported as no action`() {
    val action = WebViewSessionSync.sync(Phase.BEFORE_LOAD, "hub1", https, tokenA, FakeJar(failWrite = true), FakeSeen(), FakeEffects())
    assertEquals(Action.None, action)
  }

  @Test
  fun `clearCookie writes the expiring cookie, flushes and verifies it is gone`() {
    val jar = FakeJar("a=1; boky_session=$tokenA")
    assertTrue(WebViewSessionSync.clearCookie(https, jar))
    assertEquals(1, jar.writes.size)
    assertTrue(jar.writes[0].second.contains("Max-Age=0"))
    assertEquals(1, jar.flushes)
    assertNull(WebViewSessionSync.parseSessionCookie(jar.header))
  }

  @Test
  fun `a deletion the jar did not apply, or could not read back, is reported`() {
    assertFalse(WebViewSessionSync.clearCookie(https, FakeJar("boky_session=$tokenA", ignoreDeletes = true)))
    assertFalse(WebViewSessionSync.clearCookie(https, FakeJar("boky_session=$tokenA", failWrite = true)))
    assertFalse(WebViewSessionSync.clearCookie(https, FakeJar("boky_session=$tokenA", failRead = true)))
    assertFalse(WebViewSessionSync.clearCookie("ftp://hub", FakeJar()))
  }

  @Test
  fun `a Hub hand-off removes the outgoing cookie and makes its next load inject again`() {
    // Two Hubs on one host share the jar's cookies (RFC 6265 §8.5, ports are ignored).
    val jar = FakeJar("boky_session=$tokenA")
    val seenA = FakeSeen(value = true)
    assertTrue(WebViewSessionSync.handOff("hubA", "https://hub.example.com:8443", jar, seenA))
    assertFalse(seenA.value)

    // Hub B on the same host reads no session of A's; it gets its own token injected.
    val effectsB = FakeEffects()
    val actionB = WebViewSessionSync.sync(Phase.BEFORE_LOAD, "hubB", "https://hub.example.com:9443", tokenB, jar, FakeSeen(), effectsB)
    assertTrue(actionB is Action.InjectCookie)
    assertTrue(effectsB.stored.isEmpty())

    // Back on A (after B's hand-off), A's native token is injected, not cleared.
    WebViewSessionSync.handOff("hubB", "https://hub.example.com:9443", jar, FakeSeen(value = true))
    val effectsA = FakeEffects()
    val actionA = WebViewSessionSync.sync(Phase.BEFORE_LOAD, "hubA", "https://hub.example.com:8443", tokenA, jar, seenA, effectsA)
    assertTrue(actionA is Action.InjectCookie)
    assertEquals(0, effectsA.cleared)
  }

  @Test
  fun `a jar read failure before a load neither injects nor clears`() {
    val effects = FakeEffects()
    val jar = FakeJar(failRead = true)
    val action = WebViewSessionSync.sync(Phase.BEFORE_LOAD, "hub1", https, tokenA, jar, FakeSeen(value = true), effects)
    assertEquals(Action.None, action)
    assertTrue(jar.writes.isEmpty())
    assertEquals(0, effects.cleared)
  }

  @Test
  fun `injectCookie refuses a malformed token and survives a broken jar`() {
    assertTrue(WebViewSessionSync.injectCookie(tokenA, https, FakeJar()))
    assertFalse(WebViewSessionSync.injectCookie("bad token", https, FakeJar()))
    assertFalse(WebViewSessionSync.injectCookie(tokenA, https, FakeJar(failWrite = true)))
  }
}
