package dev.bokybot.app.web

import dev.bokybot.app.web.WebViewNavigationPolicy.Decision
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WebViewNavigationPolicyTest {
  private val hub = "https://hub.example.com"
  private val audio = listOf(WebViewNavigationPolicy.RESOURCE_AUDIO_CAPTURE)

  @Test
  fun `the Hub's own pages stay in the WebView`() {
    for (url in listOf("https://hub.example.com/", "https://hub.example.com/#chats", "https://HUB.example.com:443/x?y=1")) {
      assertEquals(url, Decision.STAY, WebViewNavigationPolicy.decide(url, hub))
    }
    assertEquals(Decision.STAY, WebViewNavigationPolicy.decide("about:blank", hub))
  }

  @Test
  fun `other web links open outside the app`() {
    for (url in listOf("https://example.org/", "http://example.org/page", "https://hub.example.com.evil.com/")) {
      assertEquals(url, Decision.EXTERNAL, WebViewNavigationPolicy.decide(url, hub))
    }
    // A different scheme or port is another origin.
    assertEquals(Decision.EXTERNAL, WebViewNavigationPolicy.decide("http://hub.example.com/", hub))
    assertEquals(Decision.EXTERNAL, WebViewNavigationPolicy.decide("https://hub.example.com:8443/", hub))
  }

  @Test
  fun `a cross-origin subframe is blocked, not opened in a browser`() {
    assertEquals(Decision.BLOCK, WebViewNavigationPolicy.decide("https://example.org/", hub, isMainFrame = false))
    assertEquals(Decision.STAY, WebViewNavigationPolicy.decide("https://hub.example.com/embed", hub, isMainFrame = false))
  }

  @Test
  fun `unsafe schemes and malformed URLs are blocked`() {
    val blocked =
      listOf(
        "javascript:alert(1)",
        "JavaScript:alert(1)",
        "file:///data/data/dev.bokybot.app/shared_prefs/x.xml",
        "content://dev.bokybot.app.downloads/x",
        "intent://scan/#Intent;scheme=zxing;end",
        "data:text/html,<script>1</script>",
        "about:srcdoc",
        "mailto:a@example.org",
        "tel:123",
        "https://user:pass@example.org/",
        "https://hub.example.com\n.evil.com/",
        "https://exa mple.org/",
        "no-scheme",
        "",
        "   ",
        null,
      )
    for (url in blocked) {
      assertEquals("$url", Decision.BLOCK, WebViewNavigationPolicy.decide(url, hub))
    }
  }

  @Test
  fun `the PKCE callback is recognised only in the main frame`() {
    assertEquals(Decision.AUTH_CALLBACK, WebViewNavigationPolicy.decide("bokybot://auth?code=x&state=y", hub))
    assertEquals(Decision.AUTH_CALLBACK, WebViewNavigationPolicy.decide("bokybot://auth", hub))
    assertEquals(Decision.BLOCK, WebViewNavigationPolicy.decide("bokybot://auth?code=x", hub, isMainFrame = false))
    assertEquals(Decision.BLOCK, WebViewNavigationPolicy.decide("bokybot://authx", hub))
    assertEquals(Decision.BLOCK, WebViewNavigationPolicy.decide("bokybot://other", hub))
  }

  @Test
  fun `bridge messages are answered only from the Hub's top frame`() {
    assertTrue(WebViewNavigationPolicy.bridgeMessageAllowed("https://hub.example.com", hub, isMainFrame = true))
    assertFalse(WebViewNavigationPolicy.bridgeMessageAllowed("https://hub.example.com", hub, isMainFrame = false))
    assertFalse(WebViewNavigationPolicy.bridgeMessageAllowed("https://evil.example.org", hub, isMainFrame = true))
    assertFalse(WebViewNavigationPolicy.bridgeMessageAllowed("http://hub.example.com", hub, isMainFrame = true))
    assertFalse(WebViewNavigationPolicy.bridgeMessageAllowed("null", hub, isMainFrame = true))
    assertFalse(WebViewNavigationPolicy.bridgeMessageAllowed("", hub, isMainFrame = true))
    assertFalse(WebViewNavigationPolicy.bridgeMessageAllowed(null, hub, isMainFrame = true))
  }

  @Test
  fun `only microphone capture for the Hub origin may be granted`() {
    assertTrue(WebViewNavigationPolicy.audioCaptureAllowed("https://hub.example.com/", hub, audio))
    assertFalse(WebViewNavigationPolicy.audioCaptureAllowed("https://evil.example.org/", hub, audio))
    assertFalse(WebViewNavigationPolicy.audioCaptureAllowed(null, hub, audio))
    assertFalse(WebViewNavigationPolicy.audioCaptureAllowed("https://hub.example.com/", hub, emptyList()))
    assertFalse(
      WebViewNavigationPolicy.audioCaptureAllowed(
        "https://hub.example.com/",
        hub,
        audio + "android.webkit.resource.VIDEO_CAPTURE",
      ),
    )
    assertFalse(
      WebViewNavigationPolicy.audioCaptureAllowed("https://hub.example.com/", hub, listOf("android.webkit.resource.MIDI_SYSEX")),
    )
  }

  @Test
  fun `the resource name matches the platform constant`() {
    assertEquals("android.webkit.resource.AUDIO_CAPTURE", WebViewNavigationPolicy.RESOURCE_AUDIO_CAPTURE)
  }

  @Test
  fun `downloads are accepted only from the Hub`() {
    assertTrue(WebViewNavigationPolicy.downloadAllowed("https://hub.example.com/files/a.pdf", hub))
    assertFalse(WebViewNavigationPolicy.downloadAllowed("https://cdn.example.org/a.pdf", hub))
    assertFalse(WebViewNavigationPolicy.downloadAllowed("blob:https://hub.example.com/uuid", hub))
    assertFalse(WebViewNavigationPolicy.downloadAllowed(null, hub))
  }

  @Test
  fun `the Hub URL carries the deep link as a hash`() {
    assertEquals("https://hub.example.com/", WebViewNavigationPolicy.hubUrl(hub))
    assertEquals("https://hub.example.com/", WebViewNavigationPolicy.hubUrl("$hub/"))
    assertEquals(
      "https://hub.example.com/#chats&conversation=cnv_abc",
      WebViewNavigationPolicy.hubUrl(hub, "chats&conversation=cnv_abc"),
    )
    assertEquals("https://hub.example.com/", WebViewNavigationPolicy.hubUrl(hub, ""))
  }

  @Test
  fun `isAuthCallback accepts only the exact callback path`() {
    assertTrue(WebViewNavigationPolicy.isAuthCallback("bokybot://auth?code=1"))
    assertTrue(WebViewNavigationPolicy.isAuthCallback("BOKYBOT://AUTH/?code=1"))
    assertFalse(WebViewNavigationPolicy.isAuthCallback("bokybot://auth.evil?code=1"))
    assertFalse(WebViewNavigationPolicy.isAuthCallback("https://auth"))
  }

  @Test
  fun `the desktop proxy never loads in the privileged WebView`() {
    for (
      url in listOf(
        "https://hub.example.com/desktop",
        "https://hub.example.com/desktop/",
        "https://hub.example.com/desktop/box1/index.html?x=1#y",
        "https://hub.example.com/Desktop/box1",
        "https://hub.example.com//desktop/box1",
        "https://hub.example.com/app/../desktop/box1",
        "https://hub.example.com/./desktop",
        "https://hub.example.com/%64esktop/box1",
        "https://hub.example.com/%2e%2e/desktop/",
        "https://hub.example.com/desktop%2Fbox1",
      )
    ) {
      assertTrue(url, WebViewNavigationPolicy.isDesktopPath(url))
      assertEquals(url, Decision.EXTERNAL, WebViewNavigationPolicy.decide(url, hub))
    }
  }

  @Test
  fun `a backslash desktop path is desktop and never stays`() {
    val url = "https://hub.example.com\\desktop\\box1"
    assertTrue(WebViewNavigationPolicy.isDesktopPath(url))
    assertFalse(WebViewNavigationPolicy.decide(url, hub) == Decision.STAY)
  }

  @Test
  fun `paths that only look like desktop stay`() {
    for (
      url in listOf(
        "https://hub.example.com/",
        "https://hub.example.com/desktops",
        "https://hub.example.com/desktop-help",
        "https://hub.example.com/app/desktop",
        "https://hub.example.com/?next=/desktop/",
        "https://hub.example.com/#desktop/box1",
      )
    ) {
      assertFalse(url, WebViewNavigationPolicy.isDesktopPath(url))
      assertEquals(url, Decision.STAY, WebViewNavigationPolicy.decide(url, hub))
    }
  }

  @Test
  fun `a malformed escape in the path fails closed`() {
    assertTrue(WebViewNavigationPolicy.isDesktopPath("https://hub.example.com/%zz"))
    assertTrue(WebViewNavigationPolicy.isDesktopPath("https://hub.example.com/abc%4"))
    assertTrue(WebViewNavigationPolicy.isDesktopPath("https://hub.example.com/%-1"))
    assertEquals(Decision.BLOCK, WebViewNavigationPolicy.decide("https://hub.example.com/%zz", hub))
  }

  @Test
  fun `the Hub may frame its desktop proxy, which never reaches the bridge`() {
    assertEquals(Decision.STAY, WebViewNavigationPolicy.decide("https://hub.example.com/desktop/box1", hub, isMainFrame = false))
    assertFalse(WebViewNavigationPolicy.bridgeMessageAllowed("https://hub.example.com", hub, isMainFrame = false))
  }

  @Test
  fun `bridge messages are refused while the top frame shows the desktop proxy`() {
    assertFalse(
      WebViewNavigationPolicy.bridgeMessageAllowed("https://hub.example.com", hub, true, "https://hub.example.com/desktop/box1"),
    )
    assertFalse(WebViewNavigationPolicy.bridgeMessageAllowed("https://hub.example.com", hub, true, "https://hub.example.com/desktop"))
    assertTrue(
      WebViewNavigationPolicy.bridgeMessageAllowed("https://hub.example.com", hub, true, "https://hub.example.com/#chats"),
    )
    assertTrue(WebViewNavigationPolicy.bridgeMessageAllowed("https://hub.example.com", hub, true, null))
  }
}
