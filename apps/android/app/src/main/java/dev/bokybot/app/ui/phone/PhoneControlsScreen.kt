package dev.bokybot.app.ui.phone

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import dev.bokybot.app.BuildConfig
import dev.bokybot.app.R
import dev.bokybot.app.background.BackgroundConnectionState
import dev.bokybot.app.core.Hub
import dev.bokybot.app.node.DeviceAccessSnapshot
import dev.bokybot.app.push.PushRegistry
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.ui.settings.DeviceAccessActions
import dev.bokybot.app.ui.settings.DeviceAccessSection
import dev.bokybot.app.update.AppUpdateState
import dev.bokybot.app.web.HubWebViewHost

/** What the Phone Controls screen shows. */
data class PhoneControlsState(
  val hubs: List<Hub>,
  val activeHub: Hub?,
  val signedIn: Boolean,
  val pageStatus: HubWebViewHost.PageStatus,
  val connectionState: ConnectionState,
  val background: BackgroundConnectionState,
  val notificationsEnabled: Boolean,
  val distributor: PushRegistry.DistributorStatus,
  val updateState: AppUpdateState,
  val autoDownloadOnWifi: Boolean,
  /** The WebView's load gate found a changed Hub key (also when signed out). */
  val pageKeyChange: HubWebViewHost.KeyChange? = null,
)

/** What the Phone Controls screen can do. */
data class PhoneControlsActions(
  val onBack: () -> Unit,
  val onReloadHub: () -> Unit,
  val onReconnect: () -> Unit,
  val onTrustNewHubKey: (String?) -> Unit,
  val onSwitchHub: (String) -> Unit,
  val onAddHub: (url: String, label: String) -> String?,
  val onRemoveHub: (Hub) -> Unit,
  val onSignOut: () -> Unit,
  val onSignInWithPasskey: () -> Unit,
  val onToggleNotifications: (Boolean) -> Unit,
  val onToggleBackground: (Boolean) -> Unit,
  val onRequestBatteryExemption: () -> Unit,
  val onOpenNotificationSettings: () -> Unit,
  val onCheckForUpdates: () -> Unit,
  val onInstallOrDownloadUpdate: () -> Unit,
  val onSetAutoDownloadOnWifi: (Boolean) -> Unit,
)

/**
 * The only native settings left in the app: the Hub connection, phone notifications, phone
 * device control (all four levels) and the APK updater. Everything else — bots, chats, tasks,
 * notification categories, account — is managed in the Hub's own web UI.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PhoneControlsScreen(
  state: PhoneControlsState,
  actions: PhoneControlsActions,
  deviceAccess: DeviceAccessSnapshot,
  deviceAccessActions: DeviceAccessActions,
  modifier: Modifier = Modifier,
) {
  Scaffold(
    modifier = modifier.fillMaxSize(),
    topBar = {
      TopAppBar(
        title = { Text(stringResource(R.string.phone_controls_title)) },
        navigationIcon = {
          IconButton(onClick = actions.onBack) {
            Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = stringResource(R.string.phone_controls_back))
          }
        },
      )
    },
  ) { padding ->
    Column(
      modifier =
        Modifier
          .fillMaxSize()
          .padding(padding)
          .verticalScroll(rememberScrollState())
          .padding(horizontal = 16.dp, vertical = 12.dp),
      verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
      HubConnectionCard(state, actions)
      PhoneNotificationsCard(state, actions)
      Section(title = "Phone device control") {
        Hint(
          "Let your Hub's bots use this phone as a device node. Pick a level, then pair; " +
            "you can stop or unpair at any time.",
        )
      }
      DeviceAccessSection(snapshot = deviceAccess, actions = deviceAccessActions)
      UpdatesCard(state, actions)
    }
  }
}

@Composable
private fun HubConnectionCard(state: PhoneControlsState, actions: PhoneControlsActions) {
  var showSwitcher by remember { mutableStateOf(false) }
  var confirmSignOut by remember { mutableStateOf(false) }
  val hub = state.activeHub
  Section(title = "Hub connection") {
    if (hub == null) {
      Hint("No Hub selected.")
    } else {
      Text(hub.name, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
      Text(hub.origin, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
      StatusRow("Hub page", pageLabel(state.pageStatus))
      StatusRow("Background connection", connectionLabel(state.connectionState))
      StatusRow("Session", if (state.signedIn) "Signed in" else "Signed out — sign in on the Hub page")
    }
    val offeredKey: String? =
      (state.connectionState as? ConnectionState.HubKeyChanged)?.offeredKeyId ?: state.pageKeyChange?.offeredKeyId
    if (state.connectionState is ConnectionState.HubKeyChanged || state.pageKeyChange != null) {
      Text(
        "This Hub presented a different identity key than the one this phone trusts. " +
          "Only trust it if you reinstalled or moved your Hub.",
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.error,
      )
      OutlinedButton(onClick = { actions.onTrustNewHubKey(offeredKey) }) { Text("Trust new Hub key") }
    }
    @OptIn(ExperimentalLayoutApi::class)
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
      Button(onClick = actions.onReloadHub, enabled = hub != null) { Text("Reload Hub") }
      OutlinedButton(onClick = actions.onReconnect, enabled = hub != null) { Text("Reconnect") }
      OutlinedButton(onClick = { showSwitcher = true }) { Text(if (state.hubs.size > 1) "Switch Hub" else "Change Hub") }
      if (hub != null && state.signedIn) {
        OutlinedButton(
          onClick = { confirmSignOut = true },
          colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error),
        ) { Text("Sign out") }
      } else if (hub != null) {
        OutlinedButton(onClick = actions.onSignInWithPasskey) { Text("Sign in in browser") }
      }
    }
  }
  if (showSwitcher) {
    HubSwitcherDialog(state = state, actions = actions, onDismiss = { showSwitcher = false })
  }
  if (confirmSignOut && hub != null) {
    AlertDialog(
      onDismissRequest = { confirmSignOut = false },
      title = { Text("Sign out of ${hub.name}?") },
      text = { Text("Signs this phone out of the Hub page, notifications and phone control.") },
      confirmButton = {
        TextButton(onClick = {
          confirmSignOut = false
          actions.onSignOut()
        }) { Text("Sign out") }
      },
      dismissButton = { TextButton(onClick = { confirmSignOut = false }) { Text("Cancel") } },
    )
  }
}

@Composable
private fun HubSwitcherDialog(state: PhoneControlsState, actions: PhoneControlsActions, onDismiss: () -> Unit) {
  var address by remember { mutableStateOf("") }
  var label by remember { mutableStateOf("") }
  var error by remember { mutableStateOf<String?>(null) }
  var confirmRemove by remember { mutableStateOf<Hub?>(null) }
  AlertDialog(
    onDismissRequest = onDismiss,
    title = { Text("Hubs") },
    text = {
      Column(
        modifier = Modifier.verticalScroll(rememberScrollState()),
        verticalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        state.hubs.forEach { hub ->
          Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
            RadioButton(
              selected = hub.id == state.activeHub?.id,
              onClick = {
                actions.onSwitchHub(hub.id)
                onDismiss()
              },
            )
            Column(modifier = Modifier.weight(1f)) {
              Text(hub.name, style = MaterialTheme.typography.bodyLarge)
              Text(hub.origin, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            TextButton(onClick = { confirmRemove = hub }) { Text("Remove") }
          }
        }
        HorizontalDivider()
        Text("Add a Hub", style = MaterialTheme.typography.labelLarge)
        OutlinedTextField(
          value = address,
          onValueChange = {
            address = it
            error = null
          },
          label = { Text("Hub address") },
          placeholder = { Text("https://bokybot.example.com") },
          singleLine = true,
          isError = error != null,
          supportingText = error?.let { message -> { Text(message) } },
          keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Next),
          modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
          value = label,
          onValueChange = { label = it },
          label = { Text("Name (optional)") },
          singleLine = true,
          modifier = Modifier.fillMaxWidth(),
        )
      }
    },
    confirmButton = {
      TextButton(
        enabled = address.isNotBlank(),
        onClick = {
          val result = actions.onAddHub(address, label)
          if (result == null) onDismiss() else error = result
        },
      ) { Text("Add & open") }
    },
    dismissButton = { TextButton(onClick = onDismiss) { Text("Close") } },
  )
  confirmRemove?.let { hub ->
    AlertDialog(
      onDismissRequest = { confirmRemove = null },
      title = { Text("Remove ${hub.name}?") },
      text = { Text("This clears the Hub's sign-in, notifications and phone pairing on this phone. The Hub itself is unchanged.") },
      confirmButton = {
        TextButton(onClick = {
          confirmRemove = null
          actions.onRemoveHub(hub)
          onDismiss()
        }) { Text("Remove") }
      },
      dismissButton = { TextButton(onClick = { confirmRemove = null }) { Text("Cancel") } },
    )
  }
}

@Composable
private fun PhoneNotificationsCard(state: PhoneControlsState, actions: PhoneControlsActions) {
  Section(title = "Phone notifications") {
    ToggleRow(
      title = "Notifications on this phone",
      subtitle = "Replies, approvals, errors and routine results from your Hub.",
      checked = state.notificationsEnabled,
      onChange = actions.onToggleNotifications,
    )
    if (state.background.supported) {
      ToggleRow(
        title = "Persistent background connection",
        subtitle =
          state.background.statusSummary.ifBlank {
            "Keeps a connection to your Hub open for instant notifications, without Google services."
          },
        checked = state.background.enabled,
        onChange = actions.onToggleBackground,
      )
      if (state.background.enabled && !state.background.batteryOptimizationIgnored) {
        Hint("Android may pause the connection to save battery. Allow unrestricted battery use so notifications stay instant.")
        OutlinedButton(onClick = actions.onRequestBatteryExemption) { Text("Allow background use") }
      }
    }
    val push =
      when {
        state.distributor.activeLabel != null -> "Push distributor: ${state.distributor.activeLabel}"
        state.distributor.available -> "A UnifiedPush distributor is available."
        else -> "No UnifiedPush distributor; the background connection delivers notifications."
      }
    Hint(push)
    Hint("Which kinds of notifications you get (messages, approvals, tasks …) is set in the Hub's Settings → Notifications.")
    OutlinedButton(onClick = actions.onOpenNotificationSettings) { Text("Android notification settings") }
  }
}

@Composable
private fun UpdatesCard(state: PhoneControlsState, actions: PhoneControlsActions) {
  val update = state.updateState
  Section(title = "App updates & about") {
    Text("BokyBot Android ${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})", style = MaterialTheme.typography.bodyMedium)
    val status =
      when (update) {
        AppUpdateState.Idle -> "Updates are checked automatically from your active Hub."
        AppUpdateState.Checking -> "Checking your Hub for updates…"
        is AppUpdateState.UpToDate -> "You're on the latest version your Hub offers."
        is AppUpdateState.Available ->
          if (update.isOptionalMaintenance) {
            "Optional maintenance update available: v${update.release.versionName}. It will also be included in the next regular update."
          } else {
            "Update available: v${update.release.versionName}"
          }
        is AppUpdateState.Downloading -> {
          val pct =
            if (update.totalBytes > 0L) ((update.bytesDownloaded * 100L) / update.totalBytes).toInt().coerceIn(0, 100) else 0
          "Downloading v${update.release.versionName} ($pct%)…"
        }
        is AppUpdateState.ReadyToInstall ->
          if (update.isOptionalMaintenance) {
            "Optional maintenance update ready to install: v${update.release.versionName}"
          } else {
            "Ready to install: v${update.release.versionName}"
          }
        is AppUpdateState.PermissionRequired ->
          "Allow installs from BokyBot in Android settings to finish updating to v${update.release.versionName}."
        is AppUpdateState.Error -> update.message
      }
    Text(
      status,
      style = MaterialTheme.typography.bodySmall,
      color = if (update is AppUpdateState.Error) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
    )
    when (update) {
      AppUpdateState.Checking -> LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
      is AppUpdateState.Downloading -> {
        val fraction =
          if (update.totalBytes > 0L) (update.bytesDownloaded.toFloat() / update.totalBytes.toFloat()).coerceIn(0f, 1f) else 0f
        LinearProgressIndicator(progress = { fraction }, modifier = Modifier.fillMaxWidth())
      }
      else -> Unit
    }
    val primary =
      when (update) {
        is AppUpdateState.Available -> "Download & install"
        is AppUpdateState.ReadyToInstall -> "Install update"
        is AppUpdateState.PermissionRequired -> "Allow installs"
        is AppUpdateState.Error -> if (update.release != null) "Retry update" else null
        else -> null
      }
    @OptIn(ExperimentalLayoutApi::class)
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
      if (primary != null) Button(onClick = actions.onInstallOrDownloadUpdate) { Text(primary) }
      OutlinedButton(
        onClick = actions.onCheckForUpdates,
        enabled = state.activeHub != null && update !is AppUpdateState.Checking && update !is AppUpdateState.Downloading,
      ) { Text("Check for updates") }
    }
    ToggleRow(
      title = "Auto-download updates on Wi-Fi",
      subtitle = "Pre-downloads verified updates from your Hub on unmetered networks.",
      checked = state.autoDownloadOnWifi,
      onChange = actions.onSetAutoDownloadOnWifi,
    )
  }
}

// ── Small building blocks ───────────────────────────────────────────────────────────

@Composable
private fun Section(title: String, content: @Composable () -> Unit) {
  Surface(
    shape = RoundedCornerShape(16.dp),
    color = MaterialTheme.colorScheme.surfaceContainerLow,
    modifier = Modifier.fillMaxWidth(),
  ) {
    Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
      Text(title, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary)
      content()
    }
  }
}

@Composable
private fun Hint(text: String) {
  Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
private fun StatusRow(label: String, value: String) {
  Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
    Text(label, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
    Text(
      value,
      style = MaterialTheme.typography.labelMedium,
      color = MaterialTheme.colorScheme.onSecondaryContainer,
      modifier =
        Modifier
          .background(MaterialTheme.colorScheme.secondaryContainer, RoundedCornerShape(8.dp))
          .padding(horizontal = 8.dp, vertical = 2.dp),
    )
  }
}

@Composable
private fun ToggleRow(title: String, subtitle: String, checked: Boolean, onChange: (Boolean) -> Unit) {
  Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
    Column(modifier = Modifier.weight(1f).padding(end = 12.dp)) {
      Text(title, style = MaterialTheme.typography.bodyMedium)
      Text(subtitle, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
    Switch(checked = checked, onCheckedChange = onChange)
  }
}

private fun pageLabel(status: HubWebViewHost.PageStatus): String =
  when (status) {
    HubWebViewHost.PageStatus.IDLE -> "Not loaded"
    HubWebViewHost.PageStatus.LOADING -> "Loading"
    HubWebViewHost.PageStatus.READY -> "Loaded"
    HubWebViewHost.PageStatus.ERROR -> "Unreachable"
  }

private fun connectionLabel(state: ConnectionState): String =
  when (state) {
    ConnectionState.Live -> "Connected"
    ConnectionState.Connecting, ConnectionState.Authenticating -> "Connecting"
    is ConnectionState.Syncing -> "Syncing"
    is ConnectionState.Reconnecting -> "Reconnecting"
    is ConnectionState.AuthRequired -> "Sign-in needed"
    is ConnectionState.HubKeyChanged -> "Hub key changed"
    is ConnectionState.UnsupportedProtocol -> "Hub version not supported"
    ConnectionState.Disconnected, ConnectionState.Closed -> "Disconnected"
  }
