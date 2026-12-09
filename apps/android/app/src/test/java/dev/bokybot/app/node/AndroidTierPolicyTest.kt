package dev.bokybot.app.node

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AndroidTierPolicyTest {
  @Test
  fun `fresh Android node unlocks only base sandbox capabilities`() {
    val caps = AndroidTierPolicy.capabilitiesFor(emptyList())
    assertEquals(
      setOf(
        AndroidCapability.NOTIFICATIONS,
        AndroidCapability.SHARED_FILES,
        AndroidCapability.INTENTS,
      ),
      caps,
    )
    assertFalse(AndroidCapability.UI_CONTROL in caps)
    assertFalse(AndroidCapability.ADB_SHELL in caps)
    assertFalse(AndroidCapability.FULL_SHELL in caps)
  }

  @Test
  fun `tier grants are strictly independent and never chain`() {
    val a11yOnly = AndroidTierPolicy.capabilitiesFor(listOf(AndroidTier.ACCESSIBILITY))
    assertTrue(AndroidCapability.UI_CONTROL in a11yOnly)
    assertFalse(AndroidCapability.ADB_SHELL in a11yOnly)
    assertFalse(AndroidCapability.FULL_SHELL in a11yOnly)

    val shizukuOnly = AndroidTierPolicy.capabilitiesFor(listOf(AndroidTier.SHIZUKU))
    assertTrue(AndroidCapability.ADB_SHELL in shizukuOnly)
    assertFalse(AndroidCapability.UI_CONTROL in shizukuOnly)
    assertFalse(AndroidCapability.FULL_SHELL in shizukuOnly)

    val rootOnly = AndroidTierPolicy.capabilitiesFor(listOf(AndroidTier.ROOT))
    assertTrue(AndroidCapability.FULL_SHELL in rootOnly)
    assertFalse(AndroidCapability.ADB_SHELL in rootOnly)
    assertFalse(AndroidCapability.UI_CONTROL in rootOnly)
  }

  @Test
  fun `untrusted tier list rejects unknown values, non-collections, and none`() {
    assertEquals(
      listOf(AndroidTier.ROOT),
      AndroidTierPolicy.parseAndroidTierList(listOf("root", "sudo", "root ", "", 123, "none")),
    )
    assertEquals(emptyList<AndroidTier>(), AndroidTierPolicy.parseAndroidTierList("root"))
    assertEquals(emptyList<AndroidTier>(), AndroidTierPolicy.parseAndroidTierList(listOf("none")))
    assertEquals(
      listOf(AndroidTier.SHIZUKU),
      AndroidTierPolicy.parseAndroidTierList(listOf("shizuku", "shizuku", "none")),
    )
  }

  @Test
  fun `foregroundService false immediately suspends all elevated capabilities`() {
    val bg =
      AndroidTierPolicy.activeCapabilities(
        AndroidAccessRequest(
          granted = listOf(AndroidTier.ACCESSIBILITY, AndroidTier.SHIZUKU, AndroidTier.ROOT),
          foregroundService = false,
        ),
      )
    assertFalse(AndroidCapability.UI_CONTROL in bg)
    assertFalse(AndroidCapability.ADB_SHELL in bg)
    assertFalse(AndroidCapability.FULL_SHELL in bg)
    assertTrue(AndroidCapability.NOTIFICATIONS in bg)
    assertTrue(AndroidCapability.SHARED_FILES in bg)
    assertTrue(AndroidCapability.INTENTS in bg)

    val fg =
      AndroidTierPolicy.activeCapabilities(
        AndroidAccessRequest(
          granted = listOf(AndroidTier.ACCESSIBILITY, AndroidTier.SHIZUKU, AndroidTier.ROOT),
          foregroundService = true,
        ),
      )
    assertTrue(AndroidCapability.UI_CONTROL in fg)
    assertTrue(AndroidCapability.ADB_SHELL in fg)
    assertTrue(AndroidCapability.FULL_SHELL in fg)
  }

  @Test
  fun `every capability maps to exact expected tier`() {
    assertEquals(AndroidTier.NONE, AndroidTierPolicy.requiredTier(AndroidCapability.NOTIFICATIONS))
    assertEquals(AndroidTier.NONE, AndroidTierPolicy.requiredTier(AndroidCapability.SHARED_FILES))
    assertEquals(AndroidTier.NONE, AndroidTierPolicy.requiredTier(AndroidCapability.INTENTS))
    assertEquals(AndroidTier.ACCESSIBILITY, AndroidTierPolicy.requiredTier(AndroidCapability.UI_CONTROL))
    assertEquals(AndroidTier.SHIZUKU, AndroidTierPolicy.requiredTier(AndroidCapability.ADB_SHELL))
    assertEquals(AndroidTier.ROOT, AndroidTierPolicy.requiredTier(AndroidCapability.FULL_SHELL))
    assertTrue(AndroidTierPolicy.isAndroidTier("root"))
    assertTrue(AndroidTierPolicy.isAndroidTier("accessibility"))
    assertFalse(AndroidTierPolicy.isAndroidTier("rooted"))
    assertFalse(AndroidTierPolicy.isAndroidTier(""))
  }
}
