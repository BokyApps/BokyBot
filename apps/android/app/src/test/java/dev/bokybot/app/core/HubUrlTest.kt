package dev.bokybot.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class HubUrlTest {
  private fun origin(input: String, allowLoopbackHttp: Boolean = false): String? =
    (HubUrl.parseHubOrigin(input, allowLoopbackHttp) as? HubUrl.Result.Valid)?.origin

  private fun refused(input: String, allowLoopbackHttp: Boolean = false): HubUrl.Problem? =
    (HubUrl.parseHubOrigin(input, allowLoopbackHttp) as? HubUrl.Result.Invalid)?.problem

  @Test
  fun `a bare host becomes an https origin`() {
    assertEquals("https://bokybot.example.com", origin("bokybot.example.com"))
  }

  @Test
  fun `a pasted page address is reduced to its origin`() {
    assertEquals(
      "https://hub.example.com",
      origin("https://hub.example.com/app/login?state=abc#top"),
    )
  }

  @Test
  fun `an uppercase host is normalized to lowercase`() {
    assertEquals("https://hub.example.com", origin("https://HUB.Example.COM"))
  }

  @Test
  fun `a non-default port is kept and a default port is dropped`() {
    assertEquals("https://hub.example.com:8443", origin("https://hub.example.com:8443"))
    assertEquals("https://hub.example.com", origin("https://hub.example.com:443/"))
    assertEquals("http://localhost:8080", origin("http://localhost:8080", allowLoopbackHttp = true))
    assertEquals("http://localhost", origin("http://localhost:80", allowLoopbackHttp = true))
  }

  @Test
  fun `cleartext is refused unless this is a debug build and the host is loopback`() {
    assertEquals(HubUrl.Problem.NOT_HTTPS, refused("http://hub.example.com"))
    assertEquals(HubUrl.Problem.NOT_HTTPS, refused("http://hub.example.com", allowLoopbackHttp = true))
    assertEquals(HubUrl.Problem.NOT_HTTPS, refused("http://192.168.1.10:8080", allowLoopbackHttp = true))
    assertEquals("http://127.0.0.1:8086", origin("http://127.0.0.1:8086", allowLoopbackHttp = true))
    assertEquals("http://10.0.2.2", origin("http://10.0.2.2:80", allowLoopbackHttp = true))
  }

  @Test
  fun `an address with userinfo is refused, so it cannot smuggle a different host`() {
    assertEquals(HubUrl.Problem.USERINFO, refused("https://hub.example.com@evil.com"))
    assertEquals(HubUrl.Problem.USERINFO, refused("https://user:pass@hub.example.com"))
  }

  @Test
  fun `an empty, blank, oversized or non-ASCII address is refused`() {
    assertEquals(HubUrl.Problem.EMPTY, refused("   "))
    assertEquals(HubUrl.Problem.BAD_HOST, refused("hub example.com"))
    assertEquals(HubUrl.Problem.BAD_HOST, refused("hub.example.com\u0000"))
    assertEquals(HubUrl.Problem.BAD_HOST, refused("hub.exämple.com"))
    assertEquals(HubUrl.Problem.TOO_LONG, refused("h".repeat(HubUrl.MAX_INPUT + 1) + ".example.com"))
  }

  @Test
  fun `a non-https scheme is refused, including the app's own callback`() {
    assertEquals(HubUrl.Problem.BAD_SCHEME, refused("ftp://hub.example.com"))
    assertEquals(HubUrl.Problem.BAD_SCHEME, refused("bokybot://auth"))
    // Without slashes these are not addresses at all; the point is that they are refused.
    assertTrue(refused("javascript:alert(1)") != null)
    assertTrue(refused("mailto:someone@example.com") != null)
  }

  @Test
  fun `a bad port or a malformed host label is refused`() {
    assertEquals(HubUrl.Problem.BAD_PORT, refused("https://hub.example.com:0"))
    assertEquals(HubUrl.Problem.BAD_PORT, refused("https://hub.example.com:70000"))
    assertEquals(HubUrl.Problem.BAD_PORT, refused("https://hub.example.com:abc"))
    assertEquals(HubUrl.Problem.BAD_HOST, refused("https://-hub.example.com"))
    assertEquals(HubUrl.Problem.BAD_HOST, refused("https://hub..example.com"))
    assertEquals(HubUrl.Problem.BAD_HOST, refused("https://hub.example.com."))
  }

  @Test
  fun `every IPv4 alias Chromium canonicalizes is refused`() {
    for (alias in listOf("3232235777", "0xc0a80101", "192.168.1.01", "192.168.257", "1.2.3")) {
      assertEquals(alias, HubUrl.Problem.BAD_HOST, refused("https://$alias"))
      assertFalse(alias, HubUrl.isSameOrigin("https://$alias/", "https://192.168.1.1"))
    }
  }

  @Test
  fun `a canonical dotted quad is accepted but a numeric-looking name is not`() {
    assertEquals("https://192.168.1.1", origin("https://192.168.1.1"))
    assertEquals("https://10.0.2.2", origin("https://10.0.2.2"))
    assertEquals("https://foo.example", origin("https://foo.example"))
    assertEquals("https://1example.com", origin("https://1example.com"))
    assertEquals(HubUrl.Problem.BAD_HOST, refused("https://foo.123"))
    assertEquals(HubUrl.Problem.BAD_HOST, refused("https://192.168.1.256"))
    assertEquals(HubUrl.Problem.BAD_HOST, refused("https://192.168.1"))
  }

  @Test
  fun `the same origin matches with a path, a query, uppercase or the default port`() {
    val origin = "https://hub.example.com"
    assertTrue(HubUrl.isSameOrigin("https://hub.example.com/chats/1", origin))
    assertTrue(HubUrl.isSameOrigin("https://hub.example.com?x=1#y", origin))
    assertTrue(HubUrl.isSameOrigin("https://HUB.example.com/", origin))
    assertTrue(HubUrl.isSameOrigin("https://hub.example.com:443/", origin))
    assertTrue(
      HubUrl.isSameOrigin("http://localhost:8086/", "http://localhost:8086"),
    )
  }

  @Test
  fun `a lookalike host, another port or a cleartext downgrade is a different origin`() {
    val origin = "https://hub.example.com"
    assertFalse(HubUrl.isSameOrigin("https://hub.example.com.evil.com/", origin))
    assertFalse(HubUrl.isSameOrigin("https://evilhub.example.com/", origin))
    assertFalse(HubUrl.isSameOrigin("https://hub.example.com:444/", origin))
    assertFalse(HubUrl.isSameOrigin("http://hub.example.com/", origin))
    assertFalse(HubUrl.isSameOrigin("https://hub.example.com@evil.com/", origin))
    assertFalse(HubUrl.isSameOrigin("https://hub.example.com/", "https://hub.example.com:8443"))
  }

  @Test
  fun `a URL that is not http(s) is never the same origin`() {
    val origin = "https://hub.example.com"
    assertFalse(HubUrl.isSameOrigin("about:blank", origin))
    assertFalse(HubUrl.isSameOrigin("javascript:alert(1)", origin))
    assertFalse(HubUrl.isSameOrigin("intent://scan/#Intent;scheme=zxing;end", origin))
    assertFalse(HubUrl.isSameOrigin("data:text/html,hi", origin))
    assertFalse(HubUrl.isSameOrigin("", origin))
  }

  @Test
  fun `a schemeless host or WebView opaque null origin never matches`() {
    assertFalse(HubUrl.isSameOrigin("hub.example.com", "https://hub.example.com"))
    assertFalse(HubUrl.isSameOrigin("hub.example.com/evil", "https://hub.example.com"))
    assertFalse(HubUrl.isSameOrigin("https://hub.example.com/", "hub.example.com"))
    assertFalse(HubUrl.isSameOrigin("null", "https://null"))
    assertFalse(HubUrl.isSameOrigin("null", "null"))
  }
}
