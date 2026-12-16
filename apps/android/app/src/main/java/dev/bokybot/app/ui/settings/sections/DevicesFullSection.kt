package dev.bokybot.app.ui.settings.sections

import androidx.compose.material3.*
import androidx.compose.runtime.*
import dev.bokybot.app.network.HubBootstrapClient
import dev.bokybot.app.node.DeviceAccessSnapshot
import dev.bokybot.app.protocol.ApprovalModeValues
import dev.bokybot.app.protocol.DesktopResult
import dev.bokybot.app.protocol.Device
import dev.bokybot.app.protocol.DeviceLookupRequest
import dev.bokybot.app.protocol.DevicePolicy
import dev.bokybot.app.protocol.DeviceResult
import dev.bokybot.app.protocol.HubDevice
import dev.bokybot.app.protocol.PolicyModeValues
import dev.bokybot.app.protocol.RpcFrameCodec
import dev.bokybot.app.state.HubState
import dev.bokybot.app.ui.settings.*
import java.io.IOException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import okhttp3.OkHttpClient
import okhttp3.Request

internal fun pairingCode(raw: String, check: Boolean = false): String? {
  if (raw.length > 32) return null
  val bare = raw.uppercase().filterNot { it.isWhitespace() || it == '-' }
  val code = if (check) bare.replace('O', '0').replace('I', '1').replace('L', '1') else bare
  val pattern = if (check) "[0-9A-HJKMNP-TV-Z]{8}" else "[BCDFGHJKLMNPQRSTVWXZ]{8}"
  return if (code.matches(Regex(pattern))) code.take(4) + "-" + code.takeLast(4) else null
}

internal fun sortedDevices(devices: Collection<Device>) =
  devices.sortedWith(compareByDescending<Device> { it.status == "online" }.thenBy { it.name.lowercase() }.thenBy { it.id })

internal fun folderRoots(text: String) = text.lines().map { it.trim() }.filter { it.isNotEmpty() }.distinct()

// HubState keeps only the chat projection of each device. Read full policy and sharing
// from the same authenticated, no-redirect bootstrap endpoint before enabling edits.
@Serializable
private data class DeviceSnapshot(val devices: List<HubDevice>)

private suspend fun deviceDetails(client: OkHttpClient, origin: String) = withContext(Dispatchers.IO) {
  val request = Request.Builder()
    .url(origin.trimEnd('/') + HubBootstrapClient.BOOTSTRAP_PATH + "?messagesPerConversation=1")
    .build()
  client.newCall(request).execute().use { response ->
    if (!response.isSuccessful) throw IOException()
    val source = response.body?.source() ?: throw IOException()
    if (source.request(16L * 1024L * 1024L + 1)) throw IOException()
    try {
      RpcFrameCodec.JsonFormat.decodeFromString(DeviceSnapshot.serializer(), source.buffer.readUtf8())
        .devices.associateBy { it.id }
    } catch (_: SerializationException) {
      throw IOException()
    }
  }
}

@Composable
fun DevicesFullSection(
  settings: SettingsController,
  hubState: HubState,
  isOwner: Boolean,
  hubOrigin: String?,
  authenticatedClient: OkHttpClient,
  deviceAccess: DeviceAccessSnapshot,
  deviceAccessActions: DeviceAccessActions,
  onShowToast: (String) -> Unit,
) {
  DeviceAccessSection(snapshot = deviceAccess, actions = deviceAccessActions)
  if (hubOrigin == null) return
  val details = rememberPanel(hubState.devices.keys) { deviceDetails(authenticatedClient, hubOrigin) }
  PairDevice(settings, onShowToast, details::reload)
  var expanded by remember { mutableStateOf<String?>(null) }
  SettingsPanel("Paired devices") {
    if (hubState.devices.isEmpty()) Hint("No paired devices yet.")
    sortedDevices(hubState.devices.values).forEach { device ->
      key(device.id) {
        HorizontalDivider()
        Text(device.name, style = MaterialTheme.typography.titleMedium)
        val full = details.state.valueOrNull()?.get(device.id)
        Actions {
          StatusPill(if (full?.revokedAt != null) "Revoked" else device.status)
          StatusPill(full?.info?.os ?: device.platform)
        }
        if (device.userId != hubState.user?.id) {
          Hint("Shared with you")
        } else {
          val open = expanded == device.id
          TextButton(onClick = { expanded = if (open) null else device.id }) {
            Text(if (open) "Close details" else "Manage device")
          }
          if (open) {
            details.Show { byId ->
              val current = byId[device.id]
              if (current == null) {
                TextButton(onClick = details::reload) { Text("Reload device details") }
              } else {
                DevicePolicyAndSharing(settings, current, isOwner, onShowToast) { saved ->
                  details.state = SectionLoad.Ready(byId + (saved.device.id to saved.device))
                }
              }
            }
            Facts(settings, device.id, onShowToast)
            DesktopBoxes(settings, device.id, onShowToast)
            DeviceRemoval(settings, device, onShowToast) {
              expanded = null
              details.reload()
            }
          }
        }
      }
    }
  }
  FolderRoots(settings, onShowToast)
}

@Composable
private fun PairDevice(settings: SettingsController, toast: (String) -> Unit, reload: () -> Unit) {
  val actions = rememberActions(settings, toast)
  var entered by remember { mutableStateOf("") }
  var proof by remember { mutableStateOf("") }
  var request by remember { mutableStateOf<DeviceLookupRequest?>(null) }
  val code = pairingCode(entered)
  val check = pairingCode(proof, check = true)
  fun clear() {
    entered = ""
    proof = ""
    request = null
  }
  SettingsPanel("Pair a device") {
    if (request == null) {
      SettingField("Pairing code", entered) { entered = it.take(32) }
      OutlinedButton(enabled = code != null && !actions.busy, onClick = {
        if (code != null) actions.run("Look up device", { settings.rpc().deviceLookup(code) }) {
          entered = code
          request = it.request
        }
      }) { Text("Look up device") }
    } else if (code != null) {
      request?.let {
        Text(it.name)
        Hint("Pairing code $code · Expires ${settingsDate(it.expiresAt)}")
        Text(it.keyFingerprint)
      }
      Hint("Check the fingerprint on the device you’re pairing. Enter its separate check code.")
      SettingField("Check code", proof) { proof = it.take(32) }
      Actions {
        Button(enabled = check != null && !actions.busy, onClick = {
          if (check != null) actions.run("Approve device", { settings.rpc().deviceApprove(code, check) }) {
            clear()
            reload()
            toast("Device approved")
          }
        }) { Text("Approve") }
        ConfirmAction("Deny", "Refuse this pairing request?", !actions.busy) {
          actions.run("Deny device", { settings.rpc().deviceDeny(code) }) {
            clear()
            toast(if (it.denied) "Request denied" else "Request already closed")
          }
        }
        TextButton(onClick = ::clear, enabled = !actions.busy) { Text("Cancel") }
      }
    }
  }
}

@Composable
private fun DevicePolicyAndSharing(
  settings: SettingsController,
  device: HubDevice,
  isOwner: Boolean,
  toast: (String) -> Unit,
  saved: (DeviceResult) -> Unit,
) {
  if (device.revokedAt != null) return
  val actions = rememberActions(settings, toast)
  val id = device.id
  var draft by remember(device.policy) { mutableStateOf(device.policy) }
  var pendingMode by remember { mutableStateOf<String?>(null) }
  Text("Approval mode", style = MaterialTheme.typography.titleSmall)
  val mode = ApprovalModeValues.modeOf(device.policy)
  if (mode == null) Hint("Custom: set risk by risk below.")
  ApprovalModePicker(mode, !actions.busy) { next -> if (next != mode) pendingMode = next }
  pendingMode?.let { next ->
    SettingsDialog("Switch ${device.name} to ${ApprovalModeValues.label(next)}?", "Apply", { pendingMode = null }, {
      pendingMode = null
      actions.run("Change approval mode", { settings.rpc().deviceSetApprovalMode(id, next) }, saved)
    }, enabled = !actions.busy) {
      Text(approvalModeConfirmation(next))
    }
  }
  Text("Approval policy", style = MaterialTheme.typography.titleSmall)
  PolicyChoice("Read files", draft.read) { draft = draft.copy(read = it) }
  PolicyChoice("Make changes", draft.write) { draft = draft.copy(write = it) }
  PolicyChoice("Run commands", draft.exec) { draft = draft.copy(exec = it) }
  PolicyChoice("Destructive actions", draft.destructive) { draft = draft.copy(destructive = it) }
  ConfirmAction("Save policy", "Automatic actions may run without asking you. Apply these choices to ${device.name}?",
    !actions.busy && draft != device.policy) {
    val policy: DevicePolicy = draft
    actions.run("Change device policy", { settings.rpc().deviceSetPolicy(id, policy) }, saved)
  }
  var confirmBotOnly by remember { mutableStateOf(false) }
  SettingSwitch("For bots only", device.botOnly == true, !actions.busy) { enabled ->
    if (enabled) confirmBotOnly = true
    else actions.run("Turn off bots-only access", { settings.rpc().deviceSetBotOnly(id, false) }, saved)
  }
  if (confirmBotOnly) {
    SettingsDialog("For bots only?", "Turn on", { confirmBotOnly = false }, {
      confirmBotOnly = false
      actions.run("Turn on bots-only access", { settings.rpc().deviceSetBotOnly(id, true) }, saved)
    }) {
      Text("Only do this on a dedicated device. Bots may run commands as administrator without asking you.")
    }
  }
  if (isOwner) {
    Text("Share device", style = MaterialTheme.typography.titleSmall)
    val people = rememberPanel { settings.account.members().filter { !it.disabled && it.userId != device.userId } }
    people.Show { members ->
      if (members.isEmpty()) Hint("No other active members.")
      members.forEach { person ->
        SettingSwitch(person.loginName, person.userId in device.sharedWith, !actions.busy) { share ->
          actions.run("Change device sharing", { settings.rpc().deviceShare(id, person.userId, share) }, saved)
        }
      }
    }
  }
}

@Composable
private fun PolicyChoice(label: String, value: String, select: (String) -> Unit) {
  Hint(label)
  Actions {
    Choice("Automatic", value == PolicyModeValues.AUTO) { select(PolicyModeValues.AUTO) }
    Choice("Ask", value == PolicyModeValues.ASK) { select(PolicyModeValues.ASK) }
    Choice("Deny", value == PolicyModeValues.DENY) { select(PolicyModeValues.DENY) }
  }
}

@Composable
private fun Facts(settings: SettingsController, id: String, toast: (String) -> Unit) {
  val data = rememberPanel { settings.rpc().deviceFacts(id).facts }
  val actions = rememberActions(settings, toast)
  var text by remember { mutableStateOf("") }
  Text("Device facts", style = MaterialTheme.typography.titleSmall)
  data.Show { facts ->
    facts.forEach { fact ->
      key(fact.key) {
        Text(fact.text)
        if (fact.kind == "learned") {
          ConfirmAction("Remove fact", "Forget this fact about the device?", !actions.busy) {
            actions.run("Remove fact", { settings.rpc().deviceRemoveFact(id, fact.key) }) { data.reload() }
          }
        } else Hint("Detected automatically")
      }
    }
    SettingField("New fact", text) { text = it }
    OutlinedButton(enabled = !actions.busy && text.isNotBlank(), onClick = {
      val fact = text.trim()
      actions.run("Add fact", { settings.rpc().deviceAddFact(id, fact) }) {
        text = ""
        data.reload()
      }
    }) { Text("Add fact") }
  }
}

@Composable
private fun DesktopBoxes(settings: SettingsController, id: String, toast: (String) -> Unit) {
  val data = rememberPanel { settings.rpc().desktopList(id).desktop }
  val actions = rememberActions(settings, toast)
  fun saved(result: DesktopResult) { data.state = SectionLoad.Ready(result.desktop) }
  Text("Desktop boxes", style = MaterialTheme.typography.titleSmall)
  data.Show { desktop ->
    if (desktop.supported == false) Hint("This device doesn’t support desktop boxes.")
    else {
      desktop.boxes.forEach { box ->
        key(box.id) {
          Text(box.name)
          StatusPill(box.state + (box.progress?.let { " · $it%" } ?: ""))
          Actions {
            if (box.state == "running") {
              OutlinedButton(enabled = !actions.busy, onClick = {
                actions.run("Stop desktop", { settings.rpc().desktopStop(id, box.id) }, ::saved)
              }) { Text("Stop") }
            }
            ConfirmAction("Delete box", "Remove ${box.name} and all data saved inside it?", !actions.busy) {
              actions.run("Delete desktop", { settings.rpc().desktopDelete(id, box.id) }, ::saved)
            }
          }
        }
      }
      Hint("The first start downloads about 3.75 GB on this device.")
      Actions {
        OutlinedButton(enabled = !actions.busy && desktop.online, onClick = {
          actions.run("Start desktop", { settings.rpc().desktopStart(id) }, ::saved)
        }) { Text("Start desktop") }
        TextButton(onClick = data::reload, enabled = !actions.busy) { Text("Refresh") }
      }
    }
  }
}

@Composable
private fun DeviceRemoval(settings: SettingsController, device: Device, toast: (String) -> Unit, reload: () -> Unit) {
  val actions = rememberActions(settings, toast)
  val id = device.id
  Actions {
    ConfirmAction("Revoke proxy tokens", "End existing model connections issued by ${device.name}?", !actions.busy) {
      actions.run("Revoke proxy tokens", { settings.rpc().deviceRevokeProxyTokens(id) }) {
        toast(if (it.revoked) "Tokens revoked" else "No tokens revoked")
      }
    }
    ConfirmAction("Revoke device", "Disconnect ${device.name} and require pairing again?", !actions.busy) {
      actions.run("Revoke device", { settings.rpc().deviceRevoke(id) }) {
        toast(if (it.revoked) "Device revoked" else "Device already unavailable")
        reload()
      }
    }
    ConfirmAction("Delete device", "Remove ${device.name}, its shares, facts and bot access?", !actions.busy) {
      actions.run("Delete device", { settings.rpc().deviceDelete(id) }) {
        toast(if (it.deleted) "Device deleted" else "Device already unavailable")
        reload()
      }
    }
  }
}

@Composable
private fun FolderRoots(settings: SettingsController, toast: (String) -> Unit) {
  val data = rememberPanel { settings.rpc().folderRootsGet() }
  val actions = rememberActions(settings, toast)
  SettingsPanel("Folder roots") {
    data.Show { current ->
      var text by remember(current) { mutableStateOf(current.roots.joinToString("\n")) }
      Hint("Choose which folders can be browsed. Enter one path per line.")
      if (current.home.isNotBlank()) Hint("Home folder · ${current.home}")
      current.unreadable.forEach { Hint("Can’t read $it") }
      SettingField("Allowed folders", text, multiline = true) { text = it }
      val paths = folderRoots(text)
      ConfirmAction("Save folders", "Replace the current list of allowed folders?", !actions.busy && paths != current.roots) {
        actions.run("Change folder access", { settings.rpc().folderRootsSet(paths) }) {
          data.state = SectionLoad.Ready(it)
          toast("Folders saved")
        }
      }
    }
  }
}
