package dev.bokybot.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SafeLinksTest {
  @Test
  fun `allows http and https urls`() {
    assertTrue(SafeLinks.isSafeExternalUrl("https://example.com/docs?q=1#top"))
    assertTrue(SafeLinks.isSafeExternalUrl("http://localhost:8086/path"))
    assertEquals(
      "https://example.com/a",
      SafeLinks.parseSafeExternalUrl("  https://example.com/a  "),
    )
  }

  @Test
  fun `rejects non-http schemes, userinfo, control chars, and malformed uris`() {
    val bad = listOf(
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "intent://scan/#Intent;scheme=zxing;end",
      "file:///etc/passwd",
      "content://dev.bokybot.app.downloads/secret",
      "data:text/html,<script>alert(1)</script>",
      "mailto:user@example.com",
      "tel:+123456789",
      "https://user:pass@example.com/",
      "https://",
      "relative/path",
      "https://example.com/\n",
      "",
    )
    for (url in bad) {
      assertFalse("Expected unsafe: $url", SafeLinks.isSafeExternalUrl(url))
      assertNull("Expected null: $url", SafeLinks.parseSafeExternalUrl(url))
    }
  }
}
