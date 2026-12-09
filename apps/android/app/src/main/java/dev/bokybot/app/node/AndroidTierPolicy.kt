package dev.bokybot.app.node

/**
 * Android node access tiers (`packages/node/src/android/tiers.ts`; SEC-50, N-30).
 *
 * Every elevated capability requires its own explicit tier grant and stays independent:
 * grants never chain (root never implies Shizuku or Accessibility, and Shizuku never
 * implies Accessibility), and all elevated capabilities are immediately suspended whenever
 * the visible foreground service notification is not running.
 */
enum class AndroidTier(val wireName: String) {
  NONE("none"),
  ACCESSIBILITY("accessibility"),
  SHIZUKU("shizuku"),
  ROOT("root"),
  ;

  companion object {
    fun fromWire(value: String): AndroidTier? = entries.firstOrNull { it.wireName == value }
  }
}

enum class AndroidCapability(val wireName: String) {
  NOTIFICATIONS("notifications"),
  SHARED_FILES("shared_files"),
  INTENTS("intents"),
  UI_CONTROL("ui_control"),
  ADB_SHELL("adb_shell"),
  FULL_SHELL("full_shell"),
}

data class AndroidAccessRequest(
  val granted: List<AndroidTier>,
  val foregroundService: Boolean,
)

object AndroidTierPolicy {
  private val requiredTierMap: Map<AndroidCapability, AndroidTier> =
    mapOf(
      AndroidCapability.NOTIFICATIONS to AndroidTier.NONE,
      AndroidCapability.SHARED_FILES to AndroidTier.NONE,
      AndroidCapability.INTENTS to AndroidTier.NONE,
      AndroidCapability.UI_CONTROL to AndroidTier.ACCESSIBILITY,
      AndroidCapability.ADB_SHELL to AndroidTier.SHIZUKU,
      AndroidCapability.FULL_SHELL to AndroidTier.ROOT,
    )

  fun isAndroidTier(value: String): Boolean = AndroidTier.fromWire(value) != null

  /**
   * Turns an untrusted list (stored settings, intent extras) into the valid elevated tiers it
   * names. Only accepts a [Collection] or [Array]; non-collections (e.g. a single string)
   * yield an empty list. Unknown strings and `"none"` are dropped.
   */
  fun parseAndroidTierList(value: Any?): List<AndroidTier> {
    val entries: Iterable<*> =
      when (value) {
        is Collection<*> -> value
        is Array<*> -> value.asList()
        else -> return emptyList()
      }
    val out = ArrayList<AndroidTier>()
    for (entry in entries) {
      if (entry !is String) continue
      val tier = AndroidTier.fromWire(entry) ?: continue
      if (tier != AndroidTier.NONE && tier !in out) {
        out.add(tier)
      }
    }
    return out
  }

  fun requiredTier(capability: AndroidCapability): AndroidTier =
    requiredTierMap.getValue(capability)

  /**
   * Every capability unlocked by [granted]. Base capabilities need [AndroidTier.NONE];
   * elevated capabilities unlock only when their own tier is present. Grants never chain.
   */
  fun capabilitiesFor(granted: Collection<AndroidTier>): Set<AndroidCapability> {
    val tiers = granted.toSet()
    val unlocked = LinkedHashSet<AndroidCapability>()
    for (capability in AndroidCapability.entries) {
      val required = requiredTier(capability)
      if (required == AndroidTier.NONE || required in tiers) {
        unlocked.add(capability)
      }
    }
    return unlocked
  }

  /**
   * Capabilities usable right now. Elevated capabilities are immediately withheld while
   * `foregroundService` is false so UI control or shells never run silently in the background.
   */
  fun activeCapabilities(request: AndroidAccessRequest): Set<AndroidCapability> {
    val unlocked = capabilitiesFor(request.granted)
    if (request.foregroundService) return unlocked
    return unlocked.filterTo(LinkedHashSet()) { requiredTier(it) == AndroidTier.NONE }
  }
}
