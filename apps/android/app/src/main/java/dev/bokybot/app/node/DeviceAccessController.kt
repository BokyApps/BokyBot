package dev.bokybot.app.node

import android.net.Uri
import dev.bokybot.app.core.Hub
import dev.bokybot.app.rpc.HubRpcClient
import kotlinx.coroutines.flow.StateFlow

/**
 * Flavor-isolated boundary for the 4-level Android Device Access control node.
 *
 * `play` binds a stub locked to Level 1 with zero elevated permissions/services.
 * `foss` binds the full 4-level node, SAF/Shizuku/Accessibility/Root bridges, and FGS.
 */
interface DeviceAccessController {
  val state: StateFlow<DeviceAccessSnapshot>

  fun onActiveHubChanged(hub: Hub?, client: HubRpcClient?)

  fun onHubSignedOut(hubId: String)

  fun onHubRemoved(hubId: String)

  fun refreshReadiness()

  fun selectLevel(level: DeviceAccessLevel): String?

  fun pairNow()

  fun onPairingReauthenticated(hubId: String, userCode: String) = Unit

  fun onApprovalPageOpened(url: String) = Unit

  fun onAppResumed() = Unit

  fun reconnectNode()

  fun stopNode()

  fun unpairDevice()

  fun addSafFolder(uri: Uri)

  fun removeSafFolder(uriString: String)

  fun setAllFilesToggle(enabled: Boolean)

  fun requestShizukuPermission()

  fun reconnectShizuku()

  fun openManageAllFilesSettings()

  fun openUsageAccessSettings()

  fun openNotificationListenerSettings()

  fun openAccessibilitySettings()

  fun openAppDetailsSettings()

  fun clearAuditLog()
}
