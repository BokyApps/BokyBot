package dev.bokybot.app.node

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SensitiveAppGuardTest {
  @Test
  fun `every single DEFAULT_DENY_APPS entry is present and denied`() {
    val expected =
      listOf(
        "1password",
        "onepassword",
        "bitwarden",
        "dashlane",
        "enpass",
        "keepass",
        "keeper",
        "lastpass",
        "nordpass",
        "protonpass",
        "roboform",
        "passwordmanager",
        "keychain",
        "authenticator",
        "bank",
        "paypal",
        "venmo",
        "cash app",
        "revolut",
        "monzo",
        "coinbase",
        "binance",
        "kraken",
      )
    assertEquals(expected, SensitiveAppGuard.DEFAULT_DENY_APPS)
    for (entry in expected) {
      assertTrue("entry '$entry' should be denied", SensitiveAppGuard.appIsDenied(entry))
      assertTrue(
        "package variant for '$entry' should be denied",
        SensitiveAppGuard.appIsDenied("com.example.$entry.android"),
      )
    }
  }

  @Test
  fun `normalization catches spaced, dotted, and suffixed app names`() {
    assertTrue(SensitiveAppGuard.appIsDenied("1 Password"))
    assertTrue(SensitiveAppGuard.appIsDenied("com.agilebits.onepassword"))
    assertTrue(SensitiveAppGuard.appIsDenied("com.x8bit.bitwarden"))
    assertTrue(SensitiveAppGuard.appIsDenied("KeePassDX.app"))
    assertTrue(SensitiveAppGuard.appIsDenied("Cash App"))
    assertTrue(SensitiveAppGuard.appIsDenied("Google Authenticator"))
    assertTrue(SensitiveAppGuard.appIsDenied("Bank of America"))
  }

  @Test
  fun `protonpass is denied while Proton Mail, Drive, and VPN remain controllable`() {
    assertTrue(SensitiveAppGuard.appIsDenied("Proton Pass"))
    assertTrue(SensitiveAppGuard.appIsDenied("proton.android.pass"))
    assertFalse(SensitiveAppGuard.appIsDenied("Proton Mail"))
    assertFalse(SensitiveAppGuard.appIsDenied("ch.protonmail.android"))
    assertFalse(SensitiveAppGuard.appIsDenied("Proton Drive"))
    assertFalse(SensitiveAppGuard.appIsDenied("Proton VPN"))
  }

  @Test
  fun `empty or punctuation-only app name fails closed`() {
    assertTrue(SensitiveAppGuard.appIsDenied(""))
    assertTrue(SensitiveAppGuard.appIsDenied("   "))
    assertTrue(SensitiveAppGuard.appIsDenied("...---..."))
  }

  @Test
  fun `extraDenyApps can only add denials and never remove defaults`() {
    assertTrue(SensitiveAppGuard.appIsDenied("com.custom.secret", listOf("customsecret")))
    assertTrue(SensitiveAppGuard.appIsDenied("1Password", listOf("customsecret")))
    assertTrue(SensitiveAppGuard.appIsDenied("Bitwarden", emptyList()))
  }

  @Test
  fun `windowIsProtected enforces FLAG_SECURE, isAccessibilityDataSensitive, app, and title`() {
    assertTrue(
      SensitiveAppGuard.windowIsProtected(
        WindowGuardInfo(app = "com.android.chrome", title = "Bitwarden Web Vault"),
      ),
    )
    assertTrue(
      SensitiveAppGuard.windowIsProtected(
        WindowGuardInfo(app = "com.android.chrome", title = "Online Banking Login"),
      ),
    )
    assertTrue(
      SensitiveAppGuard.windowIsProtected(
        WindowGuardInfo(app = "com.example.notes", title = "Notes", isSecureFlag = true),
      ),
    )
    assertTrue(
      SensitiveAppGuard.windowIsProtected(
        WindowGuardInfo(
          app = "com.example.notes",
          title = "Notes",
          isAccessibilityDataSensitive = true,
        ),
      ),
    )
    assertFalse(
      SensitiveAppGuard.windowIsProtected(
        WindowGuardInfo(app = "com.example.notes", title = "Grocery list"),
      ),
    )
  }

  @Test
  fun `refusal error message is fixed and never leaks app name or title`() {
    val msg = SensitiveAppGuard.REFUSAL_PROTECTED_WINDOW
    assertFalse(msg.contains("1password", ignoreCase = true))
    assertFalse(msg.contains("bitwarden", ignoreCase = true))
    assertFalse(msg.contains("chase", ignoreCase = true))
  }
}
