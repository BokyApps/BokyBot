package dev.bokybot.app.ui.settings

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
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
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.imePadding
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.Devices
import androidx.compose.material.icons.outlined.Extension
import androidx.compose.material.icons.outlined.GridView
import androidx.compose.material.icons.outlined.Group
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Psychology
import androidx.compose.material.icons.outlined.SmartToy
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import dev.bokybot.app.ui.settings.sections.AdvancedHubSection
import dev.bokybot.app.ui.settings.sections.BotsSettingsSection
import dev.bokybot.app.ui.settings.sections.BrainsSettingsSection
import dev.bokybot.app.ui.settings.sections.SecurityApprovalsSection
import androidx.compose.material.icons.outlined.Security
import dev.bokybot.app.ui.settings.sections.ConnectorsSettingsSection
import dev.bokybot.app.ui.settings.sections.DevicesFullSection
import dev.bokybot.app.ui.settings.sections.MemorySettingsSection
import dev.bokybot.app.ui.settings.sections.PeopleAndAccountSection
import dev.bokybot.app.ui.settings.sections.RegistrySettingsSection
import dev.bokybot.app.ui.settings.sections.VaultAndQuarantineSection
import okhttp3.OkHttpClient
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
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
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
import dev.bokybot.app.push.PushRegistry
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.state.HubState
import dev.bokybot.app.ui.components.AddHubDialog
import dev.bokybot.app.ui.components.RenameHubDialog
import dev.bokybot.app.ui.theme.ThemeMode
import dev.bokybot.app.ui.usage.SubscriptionUsageSettingsCard
import dev.bokybot.app.ui.usage.SubscriptionUsageUiState
import dev.bokybot.app.update.AppUpdateState

@Composable
fun SettingsScreen(
  settings: SettingsController,
  isOwner: Boolean,
  authenticatedClient: OkHttpClient,
  chatFontScale: ChatFontScale,
  onSetChatFontScale: (ChatFontScale) -> Unit,
  onOpenExternalUrl: (String) -> Unit,
  onRefreshBots: () -> Unit,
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
  pushDistributorStatus: PushRegistry.DistributorStatus,
  backgroundConnection: BackgroundConnectionState,
  updateState: AppUpdateState,
  autoDownloadOnWifi: Boolean,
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
  onCheckForUpdates: () -> Unit,
  onInstallOrDownloadUpdate: () -> Unit,
  onSetAutoDownloadOnWifi: (Boolean) -> Unit,
  onSetThemeMode: (ThemeMode) -> Unit,
  onShowToast: (String) -> Unit,
  onOpenWiki: (() -> Unit)? = null,
  modifier: Modifier = Modifier,
  usageState: SubscriptionUsageUiState = SubscriptionUsageUiState(),
  onRefreshUsage: () -> Unit = {},
) {
  var showAddHub by remember { mutableStateOf(false) }
  var renameTarget by remember { mutableStateOf<Hub?>(null) }
  var removeTarget by remember { mutableStateOf<Hub?>(null) }
  var resetPinTarget by remember { mutableStateOf<Hub?>(null) }

  @Suppress("DEPRECATION")
  val clipboard = LocalClipboardManager.current

  var openApprovalBrain by rememberSaveable(activeHub?.id) { mutableStateOf(false) }
  var selectedId by rememberSaveable(activeHub?.id) { mutableStateOf<String?>(null) }
  val section = SettingsSection.fromId(selectedId)?.takeIf { isOwner || !it.ownerOnly }
  val online = activeHub != null && hasSessionToken && connectionState == ConnectionState.Live
  val signedOut = !hasSessionToken || connectionState is ConnectionState.AuthRequired
  val listScroll = rememberScrollState()
  BackHandler(enabled = section != null) { selectedId = null }

  Column(modifier.fillMaxSize().imePadding()) {
    if (section != null) {
      var revision by remember(section) { mutableIntStateOf(0) }
      Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        IconButton(onClick = { selectedId = null }) {
          Icon(Icons.AutoMirrored.Outlined.ArrowBack, contentDescription = "Back to settings")
        }
        Text(section.label, Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
        IconButton(onClick = {
          if (section == SettingsSection.BOTS && online) onRefreshBots()
          revision++
        }) { Icon(Icons.Outlined.Refresh, contentDescription = "Refresh") }
      }
      key(activeHub?.id, hubState.user?.id, section, revision) {
        Column(
          Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
          verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
          if (!online) {
            Hint("Connect to change Hub settings. Phone settings are still available.")
            if (activeHub != null) {
              if (signedOut) Button(onClick = { onSignIn(activeHub) }) { Text("Sign in") }
              else OutlinedButton(onClick = onReconnect) { Text("Reconnect") }
            }
          }
          if (online || section == SettingsSection.PEOPLE || section == SettingsSection.DEVICES) {
            when (section) {
              SettingsSection.BOTS -> BotsSettingsSection(
                settings = settings,
                hubState = hubState,
                isOwner = isOwner,
                onShowToast = onShowToast,
                onRefreshBots = onRefreshBots,
              )
              SettingsSection.SECURITY -> hubState.user?.let { user ->
                SecurityApprovalsSection(settings, user, isOwner, onShowToast) {
                  openApprovalBrain = true
                  selectedId = SettingsSection.BRAINS.id
                }
              }
              SettingsSection.BRAINS -> BrainsSettingsSection(
                openApprovalBrain = openApprovalBrain,
                settings = settings,
                onShowToast = onShowToast,
                usageState = usageState,
                usageOnline = online,
                onRefreshUsage = onRefreshUsage,
              )
              SettingsSection.CONNECTORS -> ConnectorsSettingsSection(
                settings = settings,
                bots = hubState.bots,
                hubOrigin = activeHub?.origin,
                onOpenExternalUrl = onOpenExternalUrl,
                onShowToast = onShowToast,
              )
              SettingsSection.MEMORY -> MemorySettingsSection(
                settings = settings,
                onShowToast = onShowToast,
                onOpenWiki = onOpenWiki,
              )
              SettingsSection.REGISTRY -> RegistrySettingsSection(settings = settings, onShowToast = onShowToast)
              SettingsSection.ADVANCED -> if (isOwner) AdvancedHubSection(settings, onShowToast)
              SettingsSection.VAULT -> VaultAndQuarantineSection(settings, hubState, onShowToast)
              SettingsSection.DEVICES -> DevicesFullSection(
                settings, hubState, isOwner, activeHub?.origin?.takeIf { online }, authenticatedClient,
                deviceAccess, deviceAccessActions, onShowToast,
              )
              SettingsSection.PEOPLE -> PeopleAndAccountSection(
                settings = settings,
                hubState = hubState,
                isOwner = isOwner,
                online = online,
                hubOrigin = activeHub?.origin,
                themeMode = themeMode,
                onSetThemeMode = onSetThemeMode,
                chatFontScale = chatFontScale,
                onSetChatFontScale = onSetChatFontScale,
                onOpenExternalUrl = onOpenExternalUrl,
                onSignOut = if (activeHub != null && !signedOut) ({ onSignOut(activeHub) }) else null,
                onShowToast = onShowToast,
              ) {
                PhoneNotifications(
                  appNotificationsEnabled, onToggleAppNotifications, onOpenNotificationSettings,
                  backgroundConnection, onToggleBackgroundConnection, onRequestBatteryOptimizationExemption,
                  pushDistributorStatus, pushDistributorAvailable, pushEndpoint, pushBusy, connectionState, onTogglePush,
                )
              }
            }
          }
        }
      }
    } else {
      Column(
        Modifier.fillMaxSize().verticalScroll(listScroll).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
      ) {
        Text("Settings", style = MaterialTheme.typography.headlineSmall)
        if (activeHub != null) {
          Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(activeHub.name, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
            StatusPill(if (signedOut) "Signed out" else connectionLabel(connectionState))
          }
          if (signedOut) Button(onClick = { onSignIn(activeHub) }) { Text("Sign in") }
          else if (!online) OutlinedButton(onClick = onReconnect) { Text("Reconnect") }
        }
        // Owner only: shows the first read and any failure, and hides once the Hub reports no account.
        if (isOwner && !signedOut) SubscriptionUsageSettingsCard(usageState, online = online, onRefresh = onRefreshUsage)
        SettingsSection.visibleFor(isOwner).forEach { entry ->
          SectionCard(entry) { openApprovalBrain = false; selectedId = entry.id }
        }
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

        if (activeHub != null) {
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

        }
        // About & Updates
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
              text = "About & Updates",
              style = MaterialTheme.typography.labelLarge,
              color = MaterialTheme.colorScheme.primary,
            )
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
              Text("BokyBot Android", style = MaterialTheme.typography.bodyMedium)
              Text(
                text = "Version ${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
              )
            }

            val statusText =
              when (val s = updateState) {
                AppUpdateState.Idle -> "Updates are checked automatically from your active Hub."
                AppUpdateState.Checking -> "Checking Hub for updates…"
                is AppUpdateState.UpToDate -> "You're on the latest version hosted on this Hub."
                is AppUpdateState.Available -> "Update available: v${s.release.versionName}"
                is AppUpdateState.Downloading -> {
                  val pct =
                    if (s.totalBytes > 0L) ((s.bytesDownloaded * 100L) / s.totalBytes).toInt().coerceIn(0, 100)
                    else 0
                  "Downloading v${s.release.versionName} ($pct%)…"
                }
                is AppUpdateState.ReadyToInstall -> "Ready to install: v${s.release.versionName}"
                is AppUpdateState.PermissionRequired ->
                  "Allow installs from BokyBot in Android settings to finish updating to v${s.release.versionName}."
                is AppUpdateState.Error -> s.message
              }

            Text(
              text = statusText,
              style = MaterialTheme.typography.bodySmall,
              color =
                if (updateState is AppUpdateState.Error) MaterialTheme.colorScheme.error
                else MaterialTheme.colorScheme.onSurfaceVariant,
            )

            when (val s = updateState) {
              AppUpdateState.Checking -> {
                LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
              }
              is AppUpdateState.Downloading -> {
                val fraction =
                  if (s.totalBytes > 0L) (s.bytesDownloaded.toFloat() / s.totalBytes.toFloat()).coerceIn(0f, 1f)
                  else 0f
                LinearProgressIndicator(
                  progress = { fraction },
                  modifier = Modifier.fillMaxWidth(),
                )
              }
              else -> Unit
            }

            @OptIn(ExperimentalLayoutApi::class)
            FlowRow(
              horizontalArrangement = Arrangement.spacedBy(8.dp),
              verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
              val primaryLabel =
                when (val s = updateState) {
                  is AppUpdateState.Available -> "Download & install"
                  is AppUpdateState.ReadyToInstall -> "Install update"
                  is AppUpdateState.PermissionRequired -> "Allow installs"
                  is AppUpdateState.Error -> if (s.release != null) "Retry update" else null
                  else -> null
                }
              if (primaryLabel != null) {
                Button(onClick = onInstallOrDownloadUpdate) {
                  Text(primaryLabel)
                }
              }
              val canCheck =
                activeHub != null &&
                  updateState !is AppUpdateState.Checking &&
                  updateState !is AppUpdateState.Downloading
              OutlinedButton(
                onClick = onCheckForUpdates,
                enabled = canCheck,
              ) {
                Text("Check for updates")
              }
            }

            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))

            Row(
              modifier = Modifier.fillMaxWidth(),
              verticalAlignment = Alignment.CenterVertically,
            ) {
              Column(modifier = Modifier.weight(1f)) {
                Text("Auto-download updates on Wi-Fi", style = MaterialTheme.typography.bodyMedium)
                Text(
                  text = "Pre-downloads verified updates from your Hub on unmetered networks.",
                  style = MaterialTheme.typography.bodySmall,
                  color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
              }
              Switch(
                checked = autoDownloadOnWifi,
                onCheckedChange = onSetAutoDownloadOnWifi,
              )
            }
          }
        }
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

private fun connectionLabel(state: ConnectionState): String =
  when (state) {
    ConnectionState.Live -> "Connected"
    ConnectionState.Connecting, ConnectionState.Authenticating -> "Connecting…"
    is ConnectionState.Syncing -> "Syncing…"
    is ConnectionState.Reconnecting -> "Reconnecting…"
    is ConnectionState.AuthRequired -> "Signed out"
    is ConnectionState.HubKeyChanged -> "Hub key changed"
    is ConnectionState.UnsupportedProtocol -> "Update needed"
    ConnectionState.Disconnected, ConnectionState.Closed -> "Disconnected"
  }

@Composable
private fun SectionCard(section: SettingsSection, onClick: () -> Unit) {
  val (icon, summary) = when (section) {
    SettingsSection.BOTS -> Icons.Outlined.SmartToy to "Names, behavior and tools"
    SettingsSection.SECURITY -> Icons.Outlined.Security to "Approval mode and Approval brain"
    SettingsSection.BRAINS -> Icons.Outlined.Psychology to "Models and subscriptions"
    SettingsSection.CONNECTORS -> Icons.Outlined.Extension to "Mail, calendars and apps"
    SettingsSection.MEMORY -> Icons.Outlined.AutoAwesome to "What your bots remember"
    SettingsSection.DEVICES -> Icons.Outlined.Devices to "Pair devices and set access"
    SettingsSection.REGISTRY -> Icons.Outlined.GridView to "Find and install skills"
    SettingsSection.VAULT -> Icons.Outlined.Lock to "Keys, logins and cards"
    SettingsSection.PEOPLE -> Icons.Outlined.Group to "Profile, appearance and alerts"
    SettingsSection.ADVANCED -> Icons.Outlined.Tune to "Hub updates, skills and activity"
  }
  Surface(
    onClick = onClick,
    shape = RoundedCornerShape(16.dp),
    color = MaterialTheme.colorScheme.surfaceContainerLow,
    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.6f)),
  ) {
    Row(Modifier.fillMaxWidth().padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
      Icon(icon, contentDescription = null, tint = MaterialTheme.colorScheme.primary)
      Spacer(Modifier.width(14.dp))
      Column(Modifier.weight(1f)) {
        Text(section.label, style = MaterialTheme.typography.titleMedium)
        Text(summary, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
      }
      Icon(Icons.Outlined.ChevronRight, contentDescription = null)
    }
  }
}


@Composable
private fun PhoneNotifications(
  appNotificationsEnabled: Boolean,
  onToggleAppNotifications: (Boolean) -> Unit,
  onOpenNotificationSettings: () -> Unit,
  backgroundConnection: BackgroundConnectionState,
  onToggleBackgroundConnection: (Boolean) -> Unit,
  onRequestBatteryOptimizationExemption: () -> Unit,
  pushDistributorStatus: PushRegistry.DistributorStatus,
  pushDistributorAvailable: Boolean,
  pushEndpoint: PushEndpointInfo?,
  pushBusy: Boolean,
  connectionState: ConnectionState,
  onTogglePush: (Boolean) -> Unit,
) {
  SettingsPanel("Notifications on this phone") {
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

    if (backgroundConnection.supported) {
      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Column(modifier = Modifier.weight(1f)) {
          Text("Built-in background notifications", style = MaterialTheme.typography.bodyMedium)
          Text(
            text =
              if (!backgroundConnection.enabled) {
                "Disabled. Closing the app disconnects real-time notifications unless push wake-ups are enabled."
              } else {
                val status =
                  backgroundConnection.statusSummary.ifBlank { "Waiting for connection…" }
                "Keeps a direct connection to this Hub in the background for instant notifications — works without Google or extra apps.\n$status"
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

    // Optional battery-friendly wake-ups via built-in Google push (FCM) or an external UnifiedPush app.
    val pushAvailable = pushDistributorStatus.available || pushDistributorAvailable
    val pushDescription =
      when {
        pushEndpoint != null && pushDistributorStatus.activeLabel != null ->
          "${pushDistributorStatus.activeLabel} active · end-to-end encrypted"
        pushEndpoint != null ->
          "Push wake-ups active for this Hub · end-to-end encrypted"
        pushDistributorStatus.builtInFcm ->
          "Built-in Google push available for battery-friendly wake-ups while asleep."
        pushDistributorStatus.externalAvailable ->
          "External UnifiedPush distributor detected. Enable for battery-friendly wake-ups."
        else ->
          "Optional: install a UnifiedPush app (such as ntfy) if you prefer push wake-ups over the built-in connection."
      }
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
        Text("Instant push wake-ups (FCM / UnifiedPush)", style = MaterialTheme.typography.bodyMedium)
        Text(
          text = pushDescription,
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
      }
      Switch(
        checked = pushEndpoint != null,
        enabled = !pushBusy && (pushEndpoint != null ||
          (pushAvailable && appNotificationsEnabled && connectionState == ConnectionState.Live)),
        onCheckedChange = onTogglePush,
      )
    }
  }
}
