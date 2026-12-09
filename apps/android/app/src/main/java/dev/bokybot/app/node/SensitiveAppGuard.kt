package dev.bokybot.app.node

import java.util.Locale

data class WindowGuardInfo(
  val app: String,
  val title: String = "",
  val isSecureFlag: Boolean = false,
  val isAccessibilityDataSensitive: Boolean = false,
)

/**
 * SEC-40: code-resident deny-list for GUI control (`packages/node/src/gui/guard.ts`).
 *
 * Kept strictly in code (never Hub-overridable) so a compromised Hub cannot remove a
 * password manager, authenticator, or banking app from protection. Error messages are fixed
 * and never echo the app name or window title.
 */
object SensitiveAppGuard {
  const val REFUSAL_PROTECTED_WINDOW =
    "gui: a password manager, banking app, or secure window is active; switch away from it first"

  val DEFAULT_DENY_APPS: List<String> =
    listOf(
      // Password managers and credential stores.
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
      // Banking and payment apps.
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

  /** Android package IDs whose segments split a deny-list word (e.g. `proton.android.pass`). */
  private val ANDROID_DENIED_PACKAGES: List<String> = listOf("protonandroidpass")

  private val NON_ALNUM = Regex("[^a-z0-9]+")

  fun normalizeApp(app: String): String =
    app.lowercase(Locale.ROOT).replace(NON_ALNUM, "")

  /**
   * True if [app] must not be controlled. Fails closed on blank/punctuation-only names.
   * [extraDenyApps] can only add denials; [DEFAULT_DENY_APPS] is always enforced.
   */
  fun appIsDenied(app: String, extraDenyApps: List<String> = emptyList()): Boolean {
    val normalized = normalizeApp(app)
    if (normalized.isEmpty()) return true
    return matchesList(normalized, extraDenyApps)
  }

  /**
   * True if [window] must not be captured or driven: `FLAG_SECURE`, Android 14+
   * `isAccessibilityDataSensitive`, denied app/package, or denied window title.
   */
  fun windowIsProtected(
    window: WindowGuardInfo,
    extraDenyApps: List<String> = emptyList(),
  ): Boolean {
    if (window.isSecureFlag || window.isAccessibilityDataSensitive) return true
    if (appIsDenied(window.app, extraDenyApps)) return true
    val title = normalizeApp(window.title)
    return title.isNotEmpty() && matchesList(title, extraDenyApps)
  }

  private fun matchesList(normalizedName: String, extraDenyApps: List<String>): Boolean {
    for (entry in DEFAULT_DENY_APPS) {
      val needle = normalizeApp(entry)
      if (needle.isNotEmpty() && normalizedName.contains(needle)) return true
    }
    for (pkg in ANDROID_DENIED_PACKAGES) {
      if (normalizedName.contains(pkg)) return true
    }
    for (entry in extraDenyApps) {
      val needle = normalizeApp(entry)
      if (needle.isNotEmpty() && normalizedName.contains(needle)) return true
    }
    return false
  }
}
