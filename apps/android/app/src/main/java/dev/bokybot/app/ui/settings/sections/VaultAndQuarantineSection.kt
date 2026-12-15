package dev.bokybot.app.ui.settings.sections

import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import dev.bokybot.app.protocol.*
import dev.bokybot.app.rpc.HubSettingsRpcClient
import dev.bokybot.app.state.HubState
import dev.bokybot.app.ui.settings.*
import java.net.URI
import kotlinx.coroutines.delay

internal enum class VaultCategory(val title: String) {
  ALL("All"), KEYS("API keys"), LOGINS("Logins"), CARDS("Cards"), SSH("SSH keys"), SECRETS("Secrets");

  fun includes(item: VaultItem): Boolean = when (this) {
    ALL -> true
    KEYS -> item.type == VaultItemTypes.API_KEY
    LOGINS -> item.type == VaultItemTypes.LOGIN || item.type == VaultItemTypes.PASSKEY
    CARDS -> item.type == VaultItemTypes.CARD
    SSH -> item.type == VaultItemTypes.SSH_KEY
    SECRETS -> item.type == VaultItemTypes.SUDO || (item.type == VaultItemTypes.API_KEY && item.service == "custom")
  }
}

private enum class EntryKind(val label: String, val wire: String) {
  API("API key", VaultItemTypes.API_KEY),
  LOGIN("Login", VaultItemTypes.LOGIN),
  CARD("Card", VaultItemTypes.CARD),
  SSH("SSH key", VaultItemTypes.SSH_KEY),
  GENERIC("Secret", VaultItemTypes.API_KEY),
  SUDO("Administrator password", VaultItemTypes.SUDO),
  PASSKEY("Passkey", VaultItemTypes.PASSKEY),
}

private fun VaultItem.kind() = EntryKind.entries.firstOrNull { it.wire == type }

@Composable
fun VaultAndQuarantineSection(settings: SettingsController, hubState: HubState, onShowToast: (String) -> Unit) {
  val vault = rememberPanel { settings.rpc().vaultList().items }
  val legacy = rememberPanel { settings.rpc().secretList().secrets }
  val actions = rememberActions(settings, onShowToast)
  var category by remember { mutableStateOf(VaultCategory.ALL) }
  var editing by remember { mutableStateOf<VaultItem?>(null) }
  var editor by remember { mutableStateOf(false) }
  var generate by remember { mutableStateOf(false) }
  var publicKey by remember { mutableStateOf<String?>(null) }
  var purge by remember { mutableStateOf(false) }
  var reveal by remember { mutableStateOf<VaultRevealResult?>(null) }
  val resolved = remember { mutableStateMapOf<String, Boolean>() }
  val holds = remember(hubState.messages) {
    heldInChats(hubState.messages.values.asSequence().flatten().map { it.text })
  }

  DisposableEffect(Unit) { onDispose { reveal = null } }
  LifecycleEventEffect(Lifecycle.Event.ON_STOP) { reveal = null }
  SettingsPanel("Saved items") {
    Actions {
      Button(onClick = { editing = null; editor = true }) { Text("Add secret") }
      OutlinedButton(onClick = { generate = true }) { Text("Generate SSH key") }
    }
    Actions {
      VaultCategory.entries.forEach { filter ->
        Choice(filter.title, filter == category) { category = filter }
      }
    }
    vault.Show { items ->
      val filtered = items.filter(category::includes)
      if (filtered.isEmpty()) Hint("No items in this category.")
      filtered.forEach { item ->
        key(item.id) {
          HorizontalDivider()
          Text(item.name, style = MaterialTheme.typography.titleSmall)
          Actions {
            StatusPill(item.kind()?.label ?: "Secret")
            StatusPill(item.status)
          }
          item.last4?.let { Hint("Ending in $it") }
          item.expiresAt?.let { Hint("Expires ${settingsDate(it)}") }
          item.publicKey?.let { CopyValue("Copy public key", it, sensitive = false) }
          Actions {
            TextButton(enabled = !actions.busy, onClick = {
              actions.run("Reveal secret", { settings.rpc().vaultReveal(item.id) }) { reveal = it }
            }) { Text("Reveal") }
            TextButton(enabled = !actions.busy && item.kind() != null, onClick = {
              editing = item
              editor = true
            }) { Text("Edit") }
            val revoke = item.status != "revoked"
            val label = if (revoke) "Revoke" else "Restore"
            ConfirmAction(label, "$label bot access to ${item.name}?", !actions.busy) {
              actions.run("$label secret", { settings.rpc().vaultRevoke(listOf(item.id), revoke) }) { vault.reload() }
            }
            ConfirmAction("Delete", "Permanently delete ${item.name}?", !actions.busy) {
              actions.run("Delete secret", { settings.rpc().vaultDelete(listOf(item.id)) }) { vault.reload() }
            }
          }
        }
      }
    }
    HorizontalDivider()
    TextButton(onClick = { purge = true }, enabled = !actions.busy) {
      Text("Purge entire vault", color = MaterialTheme.colorScheme.error)
    }
  }
  FoundInChats(settings, hubState.user?.role == "owner", holds.filterNot { resolved.containsKey(it.id) },
    legacy, onShowToast) { resolved[it] = true }

  if (editor) {
    VaultEditor(settings, editing, onShowToast, { editor = false }) {
      editor = false
      category = VaultCategory.ALL
      vault.reload()
    }
  }
  if (generate) {
    GenerateKey(settings, onShowToast, { generate = false }) {
      generate = false
      publicKey = it.publicKey
      if (it.publicKey == null) onShowToast("Key saved. Refresh to see the public key.")
      vault.reload()
    }
  }
  publicKey?.let { value ->
    val close = { publicKey = null }
    SettingsDialog("Public SSH key", "Done", close, close, cancel = null) {
      Text(value)
      CopyValue("Copy public key", value, sensitive = false)
    }
  }
  reveal?.let { RevealDialog(it) { reveal = null } }
  if (purge) {
    var typed by remember { mutableStateOf("") }
    SettingsDialog("Purge entire vault?", "Purge", { purge = false }, {
      val confirmation = typed
      purge = false
      actions.run("Purge your entire vault", { settings.rpc().vaultPurge(confirmation) }) {
        holds.forEach { hold -> resolved[hold.id] = true }
        vault.reload()
        legacy.reload()
        onShowToast("Removed ${it.deleted} items")
      }
    }, enabled = typed == HubSettingsRpcClient.VAULT_PURGE_CONFIRM && !actions.busy) {
      Text("This permanently deletes all your vault items, saved secrets and secrets held for review on this Hub.")
      SettingField("Type PURGE to confirm", typed) { typed = it }
    }
  }
}

private fun VaultRevealResult.fields() = with(values) {
  listOfNotNull(
    key?.let { "Key" to it }, username?.let { "Username" to it }, password?.let { "Password" to it },
    totp?.let { "Authenticator key" to it }, cardholderName?.let { "Name on card" to it },
    number?.let { "Card number" to it }, expMonth?.let { "Month" to it }, expYear?.let { "Year" to it },
    code?.let { "Security code" to it }, privateKey?.let { "Private key" to it },
    passphrase?.let { "Passphrase" to it }, publicKey?.let { "Public key" to it },
    sudoPassword?.let { "Administrator password" to it }, credentialId?.let { "Credential ID" to it },
    keyValue?.let { "Passkey" to it }, rpId?.let { "Website" to it }, userHandle?.let { "User ID" to it },
    userName?.let { "Account" to it }, note?.let { "Note" to it },
  )
}

@Composable
private fun RevealDialog(result: VaultRevealResult, close: () -> Unit) {
  var visible by remember { mutableStateOf(false) }
  var seconds by remember { mutableIntStateOf(30) }
  LaunchedEffect(result) {
    val deadline = android.os.SystemClock.elapsedRealtime() + 30_000L
    while (seconds > 0) {
      delay(1000)
      seconds = ((deadline - android.os.SystemClock.elapsedRealtime() + 999L) / 1000L).toInt()
    }
    close()
  }
  SettingsDialog("Secret closes in ${seconds}s", "Close", close, close, cancel = null) {
    SettingSwitch("Show values", visible) { visible = it }
    val currentCode = result.totp?.takeIf { it.validUntil > System.currentTimeMillis() }
    val fields = result.fields() + listOfNotNull(currentCode?.let { "Current code" to it.code })
    fields.forEach { (label, value) ->
      key(label) {
        Hint(label)
        Text(if (visible) value else "••••••••")
        CopyValue("Copy $label", value)
      }
    }
  }
}

private fun hosts(input: String) = input.split(',').map { it.trim().lowercase() }.filter { it.isNotEmpty() }.distinct()

@Composable
private fun GenerateKey(settings: SettingsController, toast: (String) -> Unit, close: () -> Unit, saved: (VaultItem) -> Unit) {
  val actions = rememberActions(settings, toast)
  var name by remember { mutableStateOf("") }
  var user by remember { mutableStateOf("") }
  var targets by remember { mutableStateOf("") }
  SettingsDialog("Generate SSH key", "Generate", close, {
    val input = VaultSshGenerateInput(name.trim(), user.trim().ifEmpty { null }, hosts(targets).ifEmpty { null })
    actions.run("Generate SSH key", { settings.rpc().vaultSshGenerate(input) }) { saved(it.item) }
  }, enabled = name.isNotBlank() && !actions.busy) {
    Hint("The private key stays in your vault. Copy the public key after it’s created.")
    SettingField("Name", name) { name = it }
    SettingField("SSH username (optional)", user) { user = it }
    SettingField("Allowed hosts, comma separated", targets) { targets = it }
    actions.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
  }
}

// A generic secret uses the Hub's custom key type, avoiding automatic provider detection.
private fun EntryKind.values(fields: Map<String, String>): VaultValues? {
  fun field(id: String) = fields[id]?.takeIf { it.isNotEmpty() }
  val note = field("note")
  return when (this) {
    EntryKind.API, EntryKind.GENERIC -> VaultValues.apiKey(field("key") ?: return null, note)
    EntryKind.LOGIN -> if (field("user") == null && field("password") == null) null
      else VaultValues.login(field("user"), field("password"), field("totp"), note)
    EntryKind.SUDO -> VaultValues.sudo(field("password") ?: return null, note)
    EntryKind.CARD -> VaultValues(wire, cardholderName = field("holder"), number = field("number") ?: return null,
      expMonth = field("month") ?: return null, expYear = field("year") ?: return null, code = field("code"), note = note)
    EntryKind.SSH -> {
      if ((field("private") == null) == (field("password") == null)) return null
      VaultValues(wire, privateKey = field("private"), passphrase = field("passphrase"), password = field("password"),
        sudoPassword = field("sudo"), note = note)
    }
    EntryKind.PASSKEY -> VaultValues(wire, rpId = field("site") ?: return null, credentialId = field("id") ?: return null,
      keyValue = field("key") ?: return null, userName = field("user"), userHandle = field("handle"), note = note)
  }
}

@Composable
private fun VaultEditor(
  settings: SettingsController,
  item: VaultItem?,
  toast: (String) -> Unit,
  close: () -> Unit,
  saved: () -> Unit,
) {
  val actions = rememberActions(settings, toast)
  var kind by remember { mutableStateOf(item?.kind() ?: EntryKind.API) }
  var name by remember { mutableStateOf(item?.name.orEmpty()) }
  val original = item?.sites?.map { it.host } ?: item?.hosts.orEmpty()
  var targets by remember(kind) { mutableStateOf(original.joinToString(", ")) }
  var user by remember(kind) { mutableStateOf(item?.sshUsername.orEmpty()) }
  var replace by remember { mutableStateOf(item == null) }
  val fields = remember(kind, replace) { mutableStateMapOf<String, String>() }
  val values = if (replace) kind.values(fields) else null
  val names = hosts(targets)
  val requiresTarget = kind == EntryKind.LOGIN || (kind == EntryKind.SUDO && item?.device == null && item?.sshItem == null)
  val valid = name.isNotBlank() && (!replace || values != null) && (!requiresTarget || names.isNotEmpty()) &&
    (kind != EntryKind.SSH || fields["password"].isNullOrEmpty() || user.isNotBlank())
  SettingsDialog(if (item == null) "Add secret" else "Edit secret", "Save", close, {
    val type = kind.wire
    val login = kind == EntryKind.LOGIN
    val sites = if (login) names.map { host ->
      item?.sites?.find { it.host == host } ?: VaultSite(host, "host")
    } else null
    val allowed = if (login) null else names.ifEmpty { null }
    val sshUser = user.trim().ifEmpty { null }
    val add = VaultItemFields(name.trim(), service = if (kind == EntryKind.GENERIC) "custom" else null,
      hosts = allowed, sites = sites, sshUsername = sshUser)
    val update = VaultItemUpdateFields(
      name = name.trim(),
      sites = if (names != original) sites else null,
      hosts = when {
        login || names == original -> Patch.Keep
        allowed == null -> Patch.Clear
        else -> Patch.Set(allowed)
      },
      sshUsername = when {
        sshUser == item?.sshUsername -> Patch.Keep
        sshUser == null -> Patch.Clear
        else -> Patch.Set(sshUser)
      },
    )
    actions.run("Save secret", {
      if (item == null) settings.rpc().vaultAdd(type, add, requireNotNull(values))
      else settings.rpc().vaultUpdate(item.id, update, values)
    }) { fields.clear(); saved() }
  }, enabled = valid && !actions.busy) {
    if (item == null) {
      Actions {
        EntryKind.entries.forEach { option -> Choice(option.label, option == kind) { kind = option } }
      }
      Hint("New items can be used by all your bots.")
    }
    SettingField("Name", name) { name = it }
    if (kind == EntryKind.GENERIC) Hint("Saved as a custom key. The Hub asks before using it with a new site.")
    if (kind in listOf(EntryKind.LOGIN, EntryKind.API, EntryKind.SUDO, EntryKind.SSH)) {
      SettingField(if (kind == EntryKind.LOGIN) "Websites" else "Allowed hosts", targets) { targets = it }
      Hint("Enter host names without https://, separated by commas.")
    }
    if (kind == EntryKind.SSH || kind == EntryKind.SUDO) {
      SettingField("SSH username", user) { user = it }
    }
    if (item != null) {
      SettingSwitch("Replace stored values", replace) { replace = it }
      if (replace) Hint("Enter all values again. Blank optional fields will be removed.")
    }
    if (replace) ValueFields(kind, fields)
    actions.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
  }
}

@Composable
private fun ValueFields(kind: EntryKind, fields: MutableMap<String, String>) {
  @Composable
  fun Field(id: String, label: String, multiple: Boolean = false) {
    SettingField(label, fields[id].orEmpty(), sensitive = true, multiline = multiple) { fields[id] = it }
  }
  when (kind) {
    EntryKind.API, EntryKind.GENERIC -> Field("key", kind.label, kind == EntryKind.GENERIC)
    EntryKind.LOGIN -> {
      Field("user", "Username")
      Field("password", "Password")
      Field("totp", "Authenticator key (optional)")
    }
    EntryKind.CARD -> {
      Field("holder", "Name on card")
      Field("number", "Card number")
      Field("month", "Expiry month")
      Field("year", "Expiry year")
      Field("code", "Security code (optional)")
    }
    EntryKind.SUDO -> Field("password", "Administrator password")
    EntryKind.SSH -> {
      Hint("Enter a private key or use a password with an SSH username.")
      Field("private", "Private key", true)
      Field("passphrase", "Key passphrase (optional)")
      Field("password", "SSH password")
      Field("sudo", "Administrator password (optional)")
    }
    EntryKind.PASSKEY -> {
      Field("site", "Website host")
      Field("id", "Credential ID")
      Field("key", "Passkey private key")
      Field("user", "Account (optional)")
      Field("handle", "User ID (optional)")
    }
  }
  Field("note", "Private note (optional)", true)
}

internal data class HeldReference(val id: String, val label: String)

// Pass 1 does not retain quarantine events. A chat marker is a reference, never proof
// that the hold still exists. The Hub checks ownership and returns the current status.
private val heldMarker = Regex("""\[secret held: ([^\r\n]{1,64}?), (q_[A-Za-z0-9]{6,64})]""")

internal fun heldInChats(messages: Sequence<String>): List<HeldReference> =
  messages.flatMap { heldMarker.findAll(it) }
    .map { HeldReference(it.groupValues[2], it.groupValues[1]) }
    .distinctBy { it.id }
    .toList()

internal fun sourceLabel(source: SecretSourceView): String = when (source.kind) {
  "url" -> runCatching { URI(source.url.orEmpty()).host }.getOrNull() ?: "Website"
  "file" -> source.path?.substringAfterLast('/')?.substringAfterLast('\\')?.takeIf { it.isNotBlank() } ?: "File"
  "tool" -> source.tool ?: "Tool"
  else -> "Chat message"
}

@Composable
private fun FoundInChats(
  settings: SettingsController,
  owner: Boolean,
  holds: List<HeldReference>,
  legacy: PanelData<List<UserSecret>>,
  toast: (String) -> Unit,
  resolved: (String) -> Unit,
) {
  val sources = rememberPanel { settings.rpc().secretSources().sources }
  val actions = rememberActions(settings, toast)
  var scan by remember { mutableStateOf<SecretScanResult?>(null) }
  var keeping by remember { mutableStateOf<HeldReference?>(null) }
  SettingsPanel("Found in chats") {
    Hint("References in loaded messages may already be resolved. The Hub checks when you choose an action.")
    if (owner) {
      OutlinedButton(enabled = !actions.busy, onClick = {
        val restart = scan?.done != false
        actions.run("Scan saved history", { settings.rpc().secretScan(restart) }) {
          scan = it
          sources.reload()
          legacy.reload()
        }
      }) { Text(if (scan?.done == false) "Check scan progress" else "Scan now") }
      scan?.let { result ->
        Hint((if (result.done) "Finished" else "Scanning…") +
          " · ${result.stores.sumOf { it.scanned }} checked · ${result.stores.sumOf { it.redacted }} hidden" +
          " · ${result.stores.sumOf { it.failed }} failed")
      }
    }
    if (holds.isEmpty()) Hint("No references in the chats loaded on this phone.")
    holds.forEach { held ->
      key(held.id) {
        HorizontalDivider()
        Text(held.label)
        Actions {
          OutlinedButton(onClick = { keeping = held }, enabled = !actions.busy) { Text("Keep in Vault") }
          ConfirmAction("Discard", "Delete the held value? The marker in chat will stay.", !actions.busy) {
            actions.run("Discard held secret", { settings.rpc().secretDiscard(held.id) }) {
              if (it.status != "pending") resolved(held.id)
              toast("Secret status · ${it.status}")
            }
          }
        }
      }
    }
    Text("Kept secrets", style = MaterialTheme.typography.titleSmall)
    legacy.Show { secrets ->
      if (secrets.isEmpty()) Hint("No kept secrets.")
      secrets.forEach { secret ->
        key(secret.handle) {
          Text(secret.label)
          Hint("Saved ${settingsDate(secret.createdAt)}")
          ConfirmAction("Delete secret", "Permanently delete ${secret.label}?", !actions.busy) {
            actions.run("Delete kept secret", { settings.rpc().secretDelete(secret.handle) }) { legacy.reload() }
          }
        }
      }
    }
  }
  keeping?.let { held ->
    var host by remember { mutableStateOf("") }
    var label by remember { mutableStateOf(held.label) }
    var provider by remember { mutableStateOf(false) }
    val target = host.trim().lowercase()
    SettingsDialog("Keep in Vault", "Keep", { keeping = null }, {
      val use = if (provider) SecretUse.Provider(host = target) else SecretUse.Http(target)
      val name = label.trim()
      actions.run("Keep held secret", { settings.rpc().secretKeep(held.id, use, name) }) {
        keeping = null
        if (it.status != "pending") resolved(held.id)
        legacy.reload()
        toast("Secret status · ${it.status}")
      }
    }, enabled = !actions.busy && label.isNotBlank() && target.matches(Regex("[a-z0-9.-]+"))) {
      Text("Choose the only destination where this bot may use the secret.")
      SettingField("Name", label) { label = it }
      Actions {
        Choice("Website", !provider) { provider = false }
        Choice("Model provider", provider) { provider = true }
      }
      SettingField("Host, for example api.example.com", host) { host = it }
      actions.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    }
  }
  SettingsPanel("Remembered sources") {
    sources.Show { places ->
      if (places.isEmpty()) Hint("No remembered sources.")
      places.forEach { place ->
        key(place.id) {
          Text(sourceLabel(place.source))
          Hint(settingsDate(place.foundAt))
          ConfirmAction("Forget", "The Hub will stop asking before reading this source.", !actions.busy) {
            actions.run("Forget source", { settings.rpc().secretForgetSource(place.id) }) { sources.reload() }
          }
        }
      }
    }
  }
}
