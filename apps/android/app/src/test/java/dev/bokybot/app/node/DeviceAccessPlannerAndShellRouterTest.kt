package dev.bokybot.app.node

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DeviceAccessPlannerAndShellRouterTest {
  @Test
  fun `level 1 advertises zero tools and suspends elevated capabilities`() {
    val plan =
      DeviceAccessPlanner.plan(
        AccessPlanInput(
          selectedLevel = DeviceAccessLevel.LEVEL_1_NONE,
          fgsRunning = false,
          shizukuReady = true,
          accessibilityReady = true,
          rootDetected = true,
        ),
      )
    assertEquals(DeviceAccessLevel.LEVEL_1_NONE, plan.effectiveLevel)
    assertTrue(plan.activeTools.isEmpty())
    assertFalse(AndroidCapability.UI_CONTROL in plan.activeCapabilities)
    assertFalse(AndroidCapability.ADB_SHELL in plan.activeCapabilities)
    assertFalse(AndroidCapability.FULL_SHELL in plan.activeCapabilities)
  }

  @Test
  fun `level 2 advertises only SAF files, app_open, and device_diagnostics`() {
    val plan =
      DeviceAccessPlanner.plan(
        AccessPlanInput(
          selectedLevel = DeviceAccessLevel.LEVEL_2_BASIC,
          fgsRunning = true,
          shizukuReady = true,
          accessibilityReady = true,
          rootDetected = true,
        ),
      )
    assertEquals(DeviceAccessLevel.LEVEL_2_BASIC, plan.effectiveLevel)
    assertEquals(DeviceAccessPlanner.LEVEL_2_TOOLS, plan.activeTools)
    assertFalse("shell" in plan.activeTools)
    assertFalse("gui_screenshot" in plan.activeTools)
  }

  @Test
  fun `level 3 dynamically downgrades to level 2 when Shizuku disconnects`() {
    val readyPlan =
      DeviceAccessPlanner.plan(
        AccessPlanInput(
          selectedLevel = DeviceAccessLevel.LEVEL_3_SHIZUKU,
          fgsRunning = true,
          shizukuReady = true,
          accessibilityReady = false,
          rootDetected = false,
        ),
      )
    assertEquals(DeviceAccessLevel.LEVEL_3_SHIZUKU, readyPlan.effectiveLevel)
    assertTrue("shell" in readyPlan.activeTools)
    assertFalse(readyPlan.shizukuNeedsReconnect)

    val disconnectedPlan =
      DeviceAccessPlanner.plan(
        AccessPlanInput(
          selectedLevel = DeviceAccessLevel.LEVEL_3_SHIZUKU,
          fgsRunning = true,
          shizukuReady = false,
          accessibilityReady = false,
          rootDetected = false,
        ),
      )
    assertEquals(DeviceAccessLevel.LEVEL_2_BASIC, disconnectedPlan.effectiveLevel)
    assertFalse("shell" in disconnectedPlan.activeTools)
    assertTrue(disconnectedPlan.shizukuNeedsReconnect)
  }

  @Test
  fun `level 4 gates root on rootDetected and never chains Accessibility from root`() {
    val noRoot =
      DeviceAccessPlanner.plan(
        AccessPlanInput(
          selectedLevel = DeviceAccessLevel.LEVEL_4_FULL_ROOT,
          fgsRunning = true,
          shizukuReady = true,
          accessibilityReady = true,
          rootDetected = false,
        ),
      )
    assertEquals(DeviceAccessLevel.LEVEL_3_SHIZUKU, noRoot.effectiveLevel)
    assertFalse("gui_screenshot" in noRoot.activeTools)
    assertFalse(AndroidCapability.FULL_SHELL in noRoot.activeCapabilities)

    val rootWithoutA11y =
      DeviceAccessPlanner.plan(
        AccessPlanInput(
          selectedLevel = DeviceAccessLevel.LEVEL_4_FULL_ROOT,
          fgsRunning = true,
          shizukuReady = false,
          accessibilityReady = false,
          rootDetected = true,
        ),
      )
    assertEquals(DeviceAccessLevel.LEVEL_4_FULL_ROOT, rootWithoutA11y.effectiveLevel)
    assertTrue("shell" in rootWithoutA11y.activeTools)
    assertFalse("gui_screenshot" in rootWithoutA11y.activeTools)
    assertFalse(AndroidCapability.UI_CONTROL in rootWithoutA11y.activeCapabilities)
    assertFalse(AndroidCapability.ADB_SHELL in rootWithoutA11y.activeCapabilities)

    val full =
      DeviceAccessPlanner.plan(
        AccessPlanInput(
          selectedLevel = DeviceAccessLevel.LEVEL_4_FULL_ROOT,
          fgsRunning = true,
          shizukuReady = true,
          accessibilityReady = true,
          rootDetected = true,
        ),
      )
    assertTrue("shell" in full.activeTools)
    assertTrue(full.activeTools.containsAll(DeviceAccessPlanner.LEVEL_4_GUI_TOOLS))
  }

  @Test
  fun `AndroidShellRouter never silently wraps ordinary commands in su even at Level 4`() {
    val level4ShizukuAndRoot =
      setOf(AndroidCapability.ADB_SHELL, AndroidCapability.FULL_SHELL)
    val ordinary = AndroidShellRouter.route("getprop ro.build.version.release", level4ShizukuAndRoot)
    assertTrue(ordinary is ShellRouteDecision.Allow)
    assertEquals(ShellExecutionTarget.SHIZUKU_UID_2000, (ordinary as ShellRouteDecision.Allow).target)
    assertFalse(ordinary.usesRoot)

    val level4RootOnly = setOf(AndroidCapability.FULL_SHELL)
    val ordinaryNoShizuku = AndroidShellRouter.route("ls /sdcard", level4RootOnly)
    assertTrue(ordinaryNoShizuku is ShellRouteDecision.Allow)
    assertEquals(
      ShellExecutionTarget.APP_SANDBOX_SH,
      (ordinaryNoShizuku as ShellRouteDecision.Allow).target,
    )
    assertFalse(ordinaryNoShizuku.usesRoot)

    // Root commands succeed ONLY when FULL_SHELL is active and refused at Level 3
    val rootExplicit = AndroidShellRouter.route("su -c id", level4RootOnly)
    assertTrue(rootExplicit is ShellRouteDecision.Allow)
    assertEquals(ShellExecutionTarget.ROOT_SU, (rootExplicit as ShellRouteDecision.Allow).target)
    assertTrue(rootExplicit.usesRoot)

    val rootAtLevel3 = AndroidShellRouter.route("su -c id", setOf(AndroidCapability.ADB_SHELL))
    assertTrue(rootAtLevel3 is ShellRouteDecision.Refuse)
    assertEquals("root_not_enabled", (rootAtLevel3 as ShellRouteDecision.Refuse).code)
  }
}
