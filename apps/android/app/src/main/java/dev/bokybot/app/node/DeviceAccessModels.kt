package dev.bokybot.app.node

import kotlinx.serialization.Serializable

enum class DeviceAccessLevel(
  val levelNumber: Int,
  val title: String,
  val subtitle: String,
) {
  LEVEL_1_NONE(
    levelNumber = 1,
    title = "Level 1 — No access",
    subtitle = "Client only. Node service stopped; zero device tools exposed.",
  ),
  LEVEL_2_BASIC(
    levelNumber = 2,
    title = "Level 2 — Basic (no root, no ADB)",
    subtitle = "SAF folder files, app launcher, and device diagnostics.",
  ),
  LEVEL_3_SHIZUKU(
    levelNumber = 3,
    title = "Level 3 — Enhanced / Shizuku",
    subtitle = "Level 2 plus UID 2000 ADB shell, logcat, dumpsys, and screencap.",
  ),
  LEVEL_4_FULL_ROOT(
    levelNumber = 4,
    title = "Level 4 — Full Control + Root",
    subtitle = "Levels 2–3 plus Accessibility UI control and explicit approval-gated su root.",
  ),
  ;

  companion object {
    fun fromNumber(n: Int): DeviceAccessLevel =
      entries.firstOrNull { it.levelNumber == n } ?: LEVEL_1_NONE
  }
}

sealed interface NodeConnectionStatus {
  data object Stopped : NodeConnectionStatus

  data object Unpaired : NodeConnectionStatus

  data object Pairing : NodeConnectionStatus

  data class PairingNeedsReauth(
    val userCode: String,
    val checkCode: String,
    val verificationUri: String,
  ) : NodeConnectionStatus

  data object Connecting : NodeConnectionStatus

  data object Connected : NodeConnectionStatus

  data class Reconnecting(val attempt: Int, val message: String? = null) : NodeConnectionStatus

  data class Error(val message: String) : NodeConnectionStatus
}

@Serializable
data class SafFolderGrant(
  val uriString: String,
  val displayName: String,
  val slug: String,
  val addedAtMs: Long = 0L,
)

@Serializable
data class ToolAuditEntry(
  val timestampMs: Long,
  val tool: String,
  val status: String,
  val durationMs: Long,
  val summary: String,
)

data class ShizukuStatus(
  val installed: Boolean = false,
  val binderAlive: Boolean = false,
  val permissionGranted: Boolean = false,
  val serviceBound: Boolean = false,
) {
  val isReady: Boolean get() = binderAlive && permissionGranted && serviceBound
}

data class RootStatus(
  val checked: Boolean = false,
  val detected: Boolean = false,
  val suPath: String? = null,
  val detail: String = "Not checked",
)

data class DeviceAccessSnapshot(
  val isSupportedFlavor: Boolean = false,
  val activeHubId: String? = null,
  val activeHubName: String? = null,
  val hasSessionToken: Boolean = false,
  val selectedLevel: DeviceAccessLevel = DeviceAccessLevel.LEVEL_1_NONE,
  val effectiveLevel: DeviceAccessLevel = DeviceAccessLevel.LEVEL_1_NONE,
  val activeTiers: Set<AndroidTier> = emptySet(),
  val activeCapabilities: Set<AndroidCapability> = setOf(
    AndroidCapability.NOTIFICATIONS,
    AndroidCapability.SHARED_FILES,
    AndroidCapability.INTENTS,
  ),
  val connectionStatus: NodeConnectionStatus = NodeConnectionStatus.Stopped,
  val pairedDeviceId: String? = null,
  val pairedDeviceName: String? = null,
  val fgsRunning: Boolean = false,
  val activeToolCall: String? = null,
  val activeTools: List<String> = emptyList(),
  val safFolders: List<SafFolderGrant> = emptyList(),
  val allFilesToggleEnabled: Boolean = false,
  val allFilesPermissionGranted: Boolean = false,
  val usageStatsGranted: Boolean = false,
  val notificationListenerEnabled: Boolean = false,
  val shizukuStatus: ShizukuStatus = ShizukuStatus(),
  val shizukuNeedsReconnect: Boolean = false,
  val accessibilityEnabled: Boolean = false,
  val rootStatus: RootStatus = RootStatus(),
  val auditLog: List<ToolAuditEntry> = emptyList(),
  val lastActionError: String? = null,
)
