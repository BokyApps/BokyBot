package dev.bokybot.app.ui.settings

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Logout
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.NotificationsActive
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.bokybot.app.BuildConfig
import dev.bokybot.app.background.BackgroundConnectionPolicy
import dev.bokybot.app.background.BackgroundConnectionState
import dev.bokybot.app.core.Hub
import dev.bokybot.app.node.DeviceAccessSnapshot
import dev.bokybot.app.push.PushEndpointInfo
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.state.HubState
import dev.bokybot.app.ui.components.AddHubDialog
import dev.bokybot.app.ui.components.RenameHubDialog
import dev.bokybot.app.ui.theme.ThemeMode

@Composable
fun SettingsScreen(
  hubs: List<Hub>,
  activeHub: Hub?,
  hubState: HubState,
  connectionState: ConnectionState,
  pinnedKeyFingerprint: String?,
  hasSessionToken: Boolean,
  pushEndpoint: PushEndpointInfo?,
  pushBusy: Boolean,
  appNotificationsEnabled: Boolean,
  pushDistributorAvailable: Boolean,
  backgroundConnection: BackgroundConnectionState,
  themeMode: ThemeMode,
  deviceAccess: DeviceAccessSnapshot,
  deviceAccessActions: DeviceAccessActions,
  onSelectHub: (String) -> Unit,
  onAddHub: (url: String, name: String, onError: (String?) -> Unit) -> Unit,
  onRenameHub: (hubId: String, name: String) -> Boolean,
  onRemoveHub: (Hub) -> Unit,
  onSignIn: (Hub) -> Unit,
  onSignOut: (Hub) -> Unit,
  onReconnect: () -> Unit,
  onResetKeyPin: (String) -> Unit,
  onTogglePush: (enable: Boolean) -> Unit,
  onToggleAppNotifications: (Boolean) -> Unit,
  onOpenNotificationSettings: () -> Unit,
  onToggleBackgroundConnection: (Boolean) -> Unit,
  onRequestBatteryOptimizationExemption: () -> Unit,
  onSetThemeMode: (ThemeMode) -> Unit,
  onShowToast: (String) -> Unit,
  modifier: Modifier = Modifier,
) {
  var showAddHub by remember { mutableStateOf(false) }
  var renameTarget by remember { mutableStateOf<Hub?>(null) }
  var removeTarget by remember { mutableStateOf<Hub?>(null) }
  var resetPinTarget by remember { mutableStateOf<Hub?>(null) }

  @Suppress("DEPRECATION")
  val clipboard = LocalClipboardManager.current

  Column(
    modifier =
      modifier
        .fillMaxSize()
        .verticalScroll(rememberScrollState())
        .padding(16.dp),
    verticalArrangement = Arrangement.spacedBy(16.dp),
  ) {
    // Active Hub Status & Security
    if (activeHub != null) {
      Surface(
        shape = RoundedCornerShape(16.dp),
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        modifier = Modifier.fillMaxWidth(),
      ) {
        Column(
          modifier = Modifier.padding(16.dp),
          verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
          Text(
            text = "Current Hub",
            style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.primary,
          )
          Text(
            text = activeHub.name,
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.Bold,
          )
          Text(
            text = activeHub.origin,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
          )
          val user = hubState.user
          if (user != null) {
            Text(
              text = "Signed in as ${user.displayName} (${user.role})",
              style = MaterialTheme.typography.bodySmall,
            )
          }
          val statusLabel =
            when (connectionState) {
              ConnectionState.Live -> "Connected (live)"
              ConnectionState.Connecting -> "Connecting…"
              ConnectionState.Authenticating -> "Authenticating…"
              is ConnectionState.Syncing -> "Syncing…"
              is ConnectionState.Reconnecting -> "Reconnecting (attempt ${connectionState.attempt})…"
              is ConnectionState.AuthRequired -> "Signed out"
              is ConnectionState.HubKeyChanged -> "Security key mismatch"
              is ConnectionState.UnsupportedProtocol -> connectionState.message
              ConnectionState.Disconnected -> "Disconnected"
              ConnectionState.Closed -> "Closed"
            }
          Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
            modifier = Modifier.fillMaxWidth(),
          ) {
            Text(
              text = "Status: $statusLabel",
              style = MaterialTheme.typography.bodySmall,
              fontWeight = FontWeight.Medium,
            )
            IconButton(onClick = onReconnect, modifier = Modifier.size(32.dp)) {
              Icon(Icons.Outlined.Refresh, contentDescription = "Reconnect", modifier = Modifier.size(18.dp))
            }
          }

          HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))

          // Key Pin Fingerprint
          Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text("Pinned Hub key fingerprint", style = MaterialTheme.typography.labelMedium)
            Row(verticalAlignment = Alignment.CenterVertically) {
              Text(
                text = pinnedKeyFingerprint ?: "Not pinned yet",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
              )
              if (pinnedKeyFingerprint != null) {
                IconButton(
                  onClick = {
                    clipboard.setText(AnnotatedString(pinnedKeyFingerprint))
                    onShowToast("Fingerprint copied")
                  },
                  modifier = Modifier.size(32.dp),
                ) {
                  Icon(Icons.Outlined.ContentCopy, contentDescription = "Copy fingerprint", modifier = Modifier.size(16.dp))
                }
                TextButton(onClick = { resetPinTarget = activeHub }) {
                  Text("Reset")
                }
              }
            }
          }

          HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))

          Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            Column(modifier = Modifier.weight(1f)) {
              Text("App notifications", style = MaterialTheme.typography.bodyMedium)
              Text(
                "Replies, approvals, secret requests and task results outside the open conversation. Works while connected to this Hub.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
              )
            }
            Switch(checked = appNotificationsEnabled, onCheckedChange = onToggleAppNotifications)
          }
          TextButton(onClick = onOpenNotificationSettings) { Text("Android notification settings") }

          // Push supplements local events when Android suspends or closes the app.
          Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            Icon(
              Icons.Outlined.NotificationsActive,
              contentDescription = null,
              tint = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Spacer(Modifier.width(12.dp))
            Column(modifier = Modifier.weight(1f)) {
              Text("Background push via UnifiedPush", style = MaterialTheme.typography.bodyMedium)
              Text(
                text =
                  if (!pushDistributorAvailable) "No distributor detected. Install ntfy or another UnifiedPush distributor for delivery when the app is disconnected."
                  else if (pushEndpoint != null) "Distributor detected · registered for this Hub"
                  else "Distributor detected. Enable delivery when the app is disconnected.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
              )
            }
            Switch(
              checked = pushEndpoint != null,
              enabled = !pushBusy && (pushEndpoint != null ||
                (pushDistributorAvailable && appNotificationsEnabled && connectionState == ConnectionState.Live)),
              onCheckedChange = onTogglePush,
            )
          }

          if (backgroundConnection.supported) {
            Row(
              modifier = Modifier.fillMaxWidth(),
              verticalAlignment = Alignment.CenterVertically,
            ) {
              Column(modifier = Modifier.weight(1f)) {
                Text("Keep connected in background", style = MaterialTheme.typography.bodyMedium)
                Text(
                  text =
                    if (!backgroundConnection.enabled) {
                      "Disabled. Closing the app disconnects real-time notifications unless UnifiedPush is enabled."
                    } else {
                      backgroundConnection.statusSummary.ifBlank {
                        "Keeps the Hub connection alive in the background for instant notifications."
                      }
                    },
                  style = MaterialTheme.typography.bodySmall,
                  color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
              }
              Switch(
                checked = backgroundConnection.enabled,
                onCheckedChange = onToggleBackgroundConnection,
              )
            }
            if (
              BackgroundConnectionPolicy.shouldPromptBatteryOptimization(
                supported = backgroundConnection.supported,
                enabled = backgroundConnection.enabled,
                batteryOptimizationIgnored = backgroundConnection.batteryOptimizationIgnored,
              )
            ) {
              Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                  text = "Android battery optimization can stop the background connection while your phone sleeps.",
                  style = MaterialTheme.typography.bodySmall,
                  color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                OutlinedButton(
                  onClick = onRequestBatteryOptimizationExemption,
                  modifier = Modifier.fillMaxWidth(),
                ) {
                  Text("Disable battery optimization")
                }
              }
            }
          }

          // Sign in / Sign out
          Row(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier.fillMaxWidth(),
          ) {
            if (!hasSessionToken || connectionState is ConnectionState.AuthRequired) {
              Button(
                onClick = { onSignIn(activeHub) },
                modifier = Modifier.weight(1f),
              ) {
                Text("Sign in with passkey")
              }
            } else {
              OutlinedButton(
                onClick = { onSignOut(activeHub) },
                modifier = Modifier.weight(1f),
              ) {
                Icon(Icons.Outlined.Logout, contentDescription = null, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text("Sign out")
              }
            }
          }
        }
      }
    }

    // Device Access Node
    DeviceAccessSection(
      snapshot = deviceAccess,
      actions = deviceAccessActions,
    )

    // Hubs Management
    Surface(
      shape = RoundedCornerShape(16.dp),
      color = MaterialTheme.colorScheme.surfaceContainerLow,
      modifier = Modifier.fillMaxWidth(),
    ) {
      Column(
        modifier = Modifier.padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        Row(
          modifier = Modifier.fillMaxWidth(),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.SpaceBetween,
        ) {
          Text(
            text = "Hubs",
            style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.primary,
          )
          TextButton(onClick = { showAddHub = true }) {
            Icon(Icons.Outlined.Add, contentDescription = null, modifier = Modifier.size(16.dp))
            Spacer(Modifier.width(4.dp))
            Text("Add Hub")
          }
        }

        hubs.forEach { hub ->
          val isActive = hub.id == activeHub?.id
          var menuOpen by remember { mutableStateOf(false) }
          Row(
            modifier =
              Modifier
                .fillMaxWidth()
                .clickable { onSelectHub(hub.id) }
                .padding(vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            if (isActive) {
              Icon(
                Icons.Outlined.CheckCircle,
                contentDescription = "Active Hub",
                tint = MaterialTheme.colorScheme.primary,
                modifier = Modifier.size(20.dp),
              )
            } else {
              Spacer(Modifier.size(20.dp))
            }
            Spacer(Modifier.width(12.dp))
            Column(modifier = Modifier.weight(1f)) {
              Text(
                text = hub.name,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = if (isActive) FontWeight.Bold else FontWeight.Medium,
              )
              Text(
                text = hub.origin,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
              )
            }
            Box {
              IconButton(onClick = { menuOpen = true }) {
                Icon(Icons.Outlined.MoreVert, contentDescription = "Hub options")
              }
              DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                DropdownMenuItem(
                  text = { Text("Rename") },
                  onClick = {
                    menuOpen = false
                    renameTarget = hub
                  },
                )
                DropdownMenuItem(
                  text = { Text("Sign in with passkey") },
                  onClick = {
                    menuOpen = false
                    onSignIn(hub)
                  },
                )
                DropdownMenuItem(
                  text = { Text("Remove", color = MaterialTheme.colorScheme.error) },
                  onClick = {
                    menuOpen = false
                    removeTarget = hub
                  },
                )
              }
            }
          }
        }
      }
    }

    // Appearance
    Surface(
      shape = RoundedCornerShape(16.dp),
      color = MaterialTheme.colorScheme.surfaceContainerLow,
      modifier = Modifier.fillMaxWidth(),
    ) {
      Column(
        modifier = Modifier.padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
      ) {
        Text(
          text = "Appearance",
          style = MaterialTheme.typography.labelLarge,
          color = MaterialTheme.colorScheme.primary,
        )
        SingleChoiceSegmentedButtonRow(modifier = Modifier.fillMaxWidth()) {
          ThemeMode.entries.forEachIndexed { index, mode ->
            SegmentedButton(
              shape = SegmentedButtonDefaults.itemShape(index = index, count = ThemeMode.entries.size),
              selected = themeMode == mode,
              onClick = { onSetThemeMode(mode) },
            ) {
              Text(
                text =
                  when (mode) {
                    ThemeMode.SYSTEM -> "System"
                    ThemeMode.LIGHT -> "Light"
                    ThemeMode.DARK -> "Dark"
                  },
                maxLines = 1,
              )
            }
          }
        }
      }
    }

    // About
    Surface(
      shape = RoundedCornerShape(16.dp),
      color = MaterialTheme.colorScheme.surfaceContainerLow,
      modifier = Modifier.fillMaxWidth(),
    ) {
      Column(
        modifier = Modifier.padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
      ) {
        Text(
          text = "About",
          style = MaterialTheme.typography.labelLarge,
          color = MaterialTheme.colorScheme.primary,
        )
        Text("BokyBot Native (${BuildConfig.FLAVOR})", style = MaterialTheme.typography.bodyMedium)
        Text(
          text = "Version ${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})",
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
      }
    }
  }

  if (showAddHub) {
    AddHubDialog(
      onDismiss = { showAddHub = false },
      onAdd = onAddHub,
    )
  }

  renameTarget?.let { hub ->
    RenameHubDialog(
      hub = hub,
      onDismiss = { renameTarget = null },
      onRename = { newName -> onRenameHub(hub.id, newName) },
    )
  }

  removeTarget?.let { hub ->
    AlertDialog(
      onDismissRequest = { removeTarget = null },
      title = { Text("Remove ${hub.name}?") },
      text = { Text("This clears this Hub's encrypted session token, cached messages, and push registration on this phone. The Hub itself is unchanged.") },
      confirmButton = {
        Button(
          colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error),
          onClick = {
            onRemoveHub(hub)
            removeTarget = null
          },
        ) {
          Text("Remove")
        }
      },
      dismissButton = {
        TextButton(onClick = { removeTarget = null }) { Text("Cancel") }
      },
    )
  }

  resetPinTarget?.let { hub ->
    AlertDialog(
      onDismissRequest = { resetPinTarget = null },
      title = { Text("Reset Hub key pin?") },
      text = { Text("BokyBot will pin whichever identity key ${hub.name} presents on the next handshake.") },
      confirmButton = {
        Button(
          onClick = {
            onResetKeyPin(hub.id)
            resetPinTarget = null
          },
        ) {
          Text("Reset pin")
        }
      },
      dismissButton = {
        TextButton(onClick = { resetPinTarget = null }) { Text("Cancel") }
      },
    )
  }
}
