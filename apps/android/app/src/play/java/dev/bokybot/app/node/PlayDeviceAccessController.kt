package dev.bokybot.app.node

import android.net.Uri
import dev.bokybot.app.core.Hub
import dev.bokybot.app.rpc.HubRpcClient
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

/**
 * Play-safe stub locked to Level 1 (No access). Ships zero elevated permissions, services,
 * Shizuku, Accessibility, or embedded node code (`guardFoss` & Play policy compliance).
 */
class PlayDeviceAccessController : DeviceAccessController {
  private val _state =
    MutableStateFlow(
      DeviceAccessSnapshot(
        isSupportedFlavor = false,
        selectedLevel = DeviceAccessLevel.LEVEL_1_NONE,
        effectiveLevel = DeviceAccessLevel.LEVEL_1_NONE,
        activeTools = emptyList(),
        fgsRunning = false,
        connectionStatus = NodeConnectionStatus.Stopped,
      ),
    )
  override val state: StateFlow<DeviceAccessSnapshot> = _state.asStateFlow()

  override fun onActiveHubChanged(hub: Hub?, client: HubRpcClient?) {
    _state.update {
      it.copy(
        activeHubId = hub?.id,
        activeHubName = hub?.name,
        hasSessionToken = false,
      )
    }
  }

  override fun onHubSignedOut(hubId: String) {
    _state.update { current ->
      if (current.activeHubId == hubId) current.copy(hasSessionToken = false) else current
    }
  }

  override fun onHubRemoved(hubId: String) {
    _state.update { current ->
      if (current.activeHubId == hubId) current.copy(activeHubId = null, activeHubName = null) else current
    }
  }

  override fun refreshReadiness() = Unit

  override fun selectLevel(level: DeviceAccessLevel): String? {
    if (level == DeviceAccessLevel.LEVEL_1_NONE) return null
    return "Device Access Levels 2–4 are available in the direct-download FOSS APK (bokybot-foss.apk)."
  }

  override fun pairNow() = Unit

  override fun reconnectNode() = Unit

  override fun stopNode() = Unit

  override fun unpairDevice() = Unit

  override fun addSafFolder(uri: Uri) = Unit

  override fun removeSafFolder(uriString: String) = Unit

  override fun setAllFilesToggle(enabled: Boolean) = Unit

  override fun requestShizukuPermission() = Unit

  override fun reconnectShizuku() = Unit

  override fun openManageAllFilesSettings() = Unit

  override fun openUsageAccessSettings() = Unit

  override fun openNotificationListenerSettings() = Unit

  override fun openAccessibilitySettings() = Unit

  override fun openAppDetailsSettings() = Unit

  override fun clearAuditLog() = Unit
}
