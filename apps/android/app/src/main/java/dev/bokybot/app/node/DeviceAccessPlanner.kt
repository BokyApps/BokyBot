package dev.bokybot.app.node

data class AccessPlanInput(
  val selectedLevel: DeviceAccessLevel,
  val fgsRunning: Boolean,
  val shizukuReady: Boolean,
  val accessibilityReady: Boolean,
  val rootDetected: Boolean,
)

data class AccessPlan(
  val effectiveLevel: DeviceAccessLevel,
  val grantedTiers: List<AndroidTier>,
  val activeCapabilities: Set<AndroidCapability>,
  val activeTools: List<String>,
  val shizukuNeedsReconnect: Boolean,
)

/**
 * Pure planner computing active tiers, capabilities, and advertised tool names for the
 * Android node. Enforces `AndroidTierPolicy` non-chaining and graceful Shizuku downgrade.
 */
object DeviceAccessPlanner {
  val LEVEL_2_TOOLS: List<String> =
    listOf(
      "files_read",
      "files_write",
      "files_edit",
      "files_list",
      "files_glob",
      "files_grep",
      "files_stat",
      "app_open",
      "device_diagnostics",
    )

  val LEVEL_4_GUI_TOOLS: List<String> =
    listOf(
      "gui_windows",
      "gui_screenshot",
      "gui_mouse",
      "gui_keyboard",
    )

  fun plan(input: AccessPlanInput): AccessPlan {
    if (input.selectedLevel == DeviceAccessLevel.LEVEL_1_NONE) {
      return AccessPlan(
        effectiveLevel = DeviceAccessLevel.LEVEL_1_NONE,
        grantedTiers = emptyList(),
        activeCapabilities =
          AndroidTierPolicy.activeCapabilities(
            AndroidAccessRequest(granted = emptyList(), foregroundService = false),
          ),
        activeTools = emptyList(),
        shizukuNeedsReconnect = false,
      )
    }

    val granted = ArrayList<AndroidTier>()
    var shizukuNeedsReconnect = false

    val effectiveLevel =
      when (input.selectedLevel) {
        DeviceAccessLevel.LEVEL_1_NONE -> DeviceAccessLevel.LEVEL_1_NONE
        DeviceAccessLevel.LEVEL_2_BASIC -> DeviceAccessLevel.LEVEL_2_BASIC
        DeviceAccessLevel.LEVEL_3_SHIZUKU -> {
          if (input.shizukuReady) {
            granted.add(AndroidTier.SHIZUKU)
            DeviceAccessLevel.LEVEL_3_SHIZUKU
          } else {
            shizukuNeedsReconnect = true
            DeviceAccessLevel.LEVEL_2_BASIC
          }
        }
        DeviceAccessLevel.LEVEL_4_FULL_ROOT -> {
          if (!input.rootDetected) {
            if (input.shizukuReady) {
              granted.add(AndroidTier.SHIZUKU)
              DeviceAccessLevel.LEVEL_3_SHIZUKU
            } else {
              shizukuNeedsReconnect = true
              DeviceAccessLevel.LEVEL_2_BASIC
            }
          } else {
            granted.add(AndroidTier.ROOT)
            if (input.shizukuReady) {
              granted.add(AndroidTier.SHIZUKU)
            }
            if (input.accessibilityReady) {
              granted.add(AndroidTier.ACCESSIBILITY)
            }
            DeviceAccessLevel.LEVEL_4_FULL_ROOT
          }
        }
      }

    val activeCaps =
      AndroidTierPolicy.activeCapabilities(
        AndroidAccessRequest(granted = granted, foregroundService = input.fgsRunning),
      )

    if (!input.fgsRunning) {
      // Elevated capabilities are immediately suspended when FGS is off; Level >= 2 node
      // itself also stays stopped without its visible FGS notification.
      return AccessPlan(
        effectiveLevel = DeviceAccessLevel.LEVEL_1_NONE,
        grantedTiers = granted,
        activeCapabilities = activeCaps,
        activeTools = emptyList(),
        shizukuNeedsReconnect = shizukuNeedsReconnect,
      )
    }

    val tools = LinkedHashSet<String>()
    tools.addAll(LEVEL_2_TOOLS)
    if (AndroidCapability.ADB_SHELL in activeCaps || AndroidCapability.FULL_SHELL in activeCaps) {
      tools.add("shell")
    }
    if (AndroidCapability.UI_CONTROL in activeCaps) {
      tools.addAll(LEVEL_4_GUI_TOOLS)
    }

    return AccessPlan(
      effectiveLevel = effectiveLevel,
      grantedTiers = granted,
      activeCapabilities = activeCaps,
      activeTools = tools.toList(),
      shizukuNeedsReconnect = shizukuNeedsReconnect,
    )
  }
}
