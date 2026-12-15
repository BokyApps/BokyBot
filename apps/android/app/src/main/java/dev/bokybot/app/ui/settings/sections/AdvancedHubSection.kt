package dev.bokybot.app.ui.settings.sections

import androidx.compose.material3.*
import androidx.compose.runtime.*
import dev.bokybot.app.protocol.AuditEntry
import dev.bokybot.app.protocol.AuditQuery
import dev.bokybot.app.protocol.ConfigProvenanceEntry
import dev.bokybot.app.protocol.HubSettingKeys
import dev.bokybot.app.protocol.HubUpdateStatus
import dev.bokybot.app.ui.settings.*
import kotlinx.coroutines.delay
import kotlinx.serialization.json.*

@Composable
fun AdvancedHubSection(settings: SettingsController, onShowToast: (String) -> Unit) {
  Features(settings, onShowToast)
  HubUpdates(settings, onShowToast)
  Configuration(settings, onShowToast)
  Proposals(settings, onShowToast)
  Curator(settings, onShowToast)
  Audit(settings)
}

@Composable
private fun Features(settings: SettingsController, toast: (String) -> Unit) {
  val data = rememberPanel { settings.rpc().hubSettingsGet() }
  val actions = rememberActions(settings, toast)
  SettingsPanel("Features") {
    Hint("These settings affect everyone on this Hub.")
    data.Show { hub ->
      val features = hub.features
      val options = listOf(
        Triple("Bot sharing", HubSettingKeys.SHARING, features.sharing),
        Triple("Routines", HubSettingKeys.ROUTINES, features.routines),
        Triple("Tasks", HubSettingKeys.PROJECTS, features.projects),
        Triple("Devices", HubSettingKeys.DEVICES, features.devices),
        Triple("Runtime sandbox", HubSettingKeys.RUNTIME_SANDBOX, hub.runtimeSandbox),
      )
      options.forEach { (label, setting, checked) ->
        SettingSwitch(label, checked, !actions.busy) { value ->
          actions.run("Change ${label.lowercase()}", { settings.rpc().hubSettingsSet(setting, value) }) {
            data.state = SectionLoad.Ready(it)
          }
        }
      }
    }
  }
}

internal fun uptimeLabel(start: Long, now: Long): String {
  if (start <= 0 || start > now) return "Unknown"
  val minutes = (now - start) / 60_000
  return "${minutes / 1440}d ${minutes / 60 % 24}h ${minutes % 60}m"
}

@Composable
private fun HubUpdates(settings: SettingsController, toast: (String) -> Unit) {
  val health = rememberPanel { settings.rpc().hubStatus() }
  val updates = rememberPanel { settings.rpc().hubUpdateStatus() }
  val actions = rememberActions(settings, toast)
  fun saved(status: HubUpdateStatus) { updates.state = SectionLoad.Ready(status) }
  SettingsPanel("Hub status & updates") {
    health.Show { status ->
      Text("Uptime · ${uptimeLabel(status.startedAt, System.currentTimeMillis())}")
      Hint("Last check-in · ${settingsDate(status.lastBeatAt)}")
      status.downtime?.let { Hint("Last interruption · ${settingsDate(it.from)} to ${settingsDate(it.to)}") }
    }
    updates.Show { update ->
      val target = update.latestVersion ?: update.latestCommit?.take(7)
      val running = update.state in listOf("checking", "applying", "restarting")
      Text("Version · ${update.currentVersion ?: update.currentCommit?.take(7) ?: "Unknown"}")
      StatusPill(update.state.replaceFirstChar { it.uppercase() })
      update.progressMessage?.let { Hint(it) }
      if (update.state == "failed") Hint("The update didn’t finish. Check the Hub and try again.")
      if (running) {
        LaunchedEffect(update, updates.revision) {
          delay(4000)
          updates.reload()
        }
      }
      if (update.state == "available") {
        Text("Update available · ${target.orEmpty()}", style = MaterialTheme.typography.titleMedium)
        update.releaseNotes?.let { Hint(it) }
        if (!update.canApply) Hint("Install this update on the computer running the Hub.")
        Actions {
          if (update.canApply) {
            ConfirmAction("Apply update", "Install ${target.orEmpty()}? The Hub may restart and briefly disconnect everyone.",
              !actions.busy) {
              actions.run("Update the Hub", { settings.rpc().hubUpdateApply(target) }, ::saved)
            }
          }
          if (target != null && target == update.dismissedVersion) StatusPill("Dismissed")
          else TextButton(enabled = !actions.busy, onClick = {
            actions.run("Dismiss update", { settings.rpc().hubUpdateDismiss(target) }, ::saved)
          }) { Text("Dismiss") }
        }
      }
      OutlinedButton(enabled = !actions.busy && !running, onClick = {
        actions.run("Check for Hub updates", { settings.rpc().hubUpdateCheck() }, ::saved)
      }) { Text("Check for updates") }
    }
  }
}

internal fun ConfigProvenanceEntry.editable() = layer == "runtime" && !redacted && source != "env"

internal fun ConfigProvenanceEntry.displayValue(pending: Boolean = false): String {
  if (redacted) return "Hidden"
  val value = if (pending) pendingValue else value
  return when (value) {
    null, JsonNull -> "Not set"
    is JsonPrimitive -> value.content
    else -> value.toString()
  }
}

// Preserve the existing wire type. Reset is a separate explicit action, never a parse fallback.
internal fun parseConfig(entry: ConfigProvenanceEntry, input: String): JsonElement? {
  if (!entry.editable() || input.isBlank() || input.length > 32_768) return null
  val current = entry.pendingValue ?: entry.value
  return when {
    current is JsonArray || entry.key == "runtimeDenyAccounts" -> {
      val array = runCatching { Json.parseToJsonElement(input) }.getOrNull() as? JsonArray
      array?.takeIf { it.size <= 64 && it.all { v -> v is JsonPrimitive && v.isString && v.content.length <= 512 } }
    }
    current is JsonObject || entry.key == "modelPrices" -> {
      val prices = runCatching { Json.parseToJsonElement(input) }.getOrNull() as? JsonObject
      prices?.takeIf { map ->
        map.all { (model, item) ->
          model.length in 1..200 && item is JsonObject && "input" in item && "output" in item &&
            item.all { (key, cost) ->
              key in setOf("input", "output", "cachedInput") && cost is JsonPrimitive && !cost.isString &&
                cost.doubleOrNull?.let { it in 0.0..1_000_000.0 } == true
            }
        }
      }
    }
    current is JsonPrimitive && !current.isString && current.booleanOrNull != null ->
      input.trim().toBooleanStrictOrNull()?.let { JsonPrimitive(it) }
    (current is JsonPrimitive && !current.isString && current != JsonNull) ||
      entry.key in setOf("sessionTokenBudget", "projectMaxWorkers", "fileMaxBytes", "uploadMaxBytes") ->
      input.trim().toLongOrNull()?.takeIf { it >= 0 }?.let { JsonPrimitive(it) }
    else -> JsonPrimitive(input)
  }
}

@Composable
private fun Configuration(settings: SettingsController, toast: (String) -> Unit) {
  val data = rememberPanel { settings.rpc().hubConfigGet() }
  val actions = rememberActions(settings, toast)
  var open by remember { mutableStateOf(false) }
  var editing by remember { mutableStateOf<ConfigProvenanceEntry?>(null) }
  var filter by remember { mutableStateOf("") }
  fun save(entry: ConfigProvenanceEntry, value: JsonElement) {
    if (!entry.editable()) return
    actions.run("Change Hub configuration", { settings.rpc().hubConfigSet(entry.key, value) }) {
      data.state = SectionLoad.Ready(it)
      editing = null
      toast(if (it.restartRequired) "Saved. Restart the Hub to finish." else "Settings saved")
    }
  }
  SettingsPanel("Hub configuration") {
    data.Show { config ->
      if (config.restartRequired) StatusPill("Restart needed")
      OutlinedButton(onClick = { open = !open }) {
        Text(if (open) "Hide diagnostics" else "Inspect ${config.entries.size} settings")
      }
      if (open) {
        SettingField("Find a setting", filter) { filter = it }
        config.entries.filter { it.key.contains(filter, true) || it.env.contains(filter, true) }.forEach { entry ->
          key(entry.key) {
            HorizontalDivider()
            Text(entry.key, style = MaterialTheme.typography.titleSmall)
            Hint("${entry.layer} · ${entry.source} · ${entry.env}")
            Text(entry.displayValue())
            if (entry.restartRequired) Hint("After restart · ${entry.displayValue(pending = true)}")
            if (entry.editable()) {
              Actions {
                TextButton(onClick = { editing = entry }) { Text("Edit") }
                ConfirmAction("Reset", "Use the default value for ${entry.key}?", !actions.busy) { save(entry, JsonNull) }
              }
            }
          }
        }
      }
    }
  }
  editing?.let { entry ->
    var text by remember(entry) {
      mutableStateOf(entry.displayValue(entry.restartRequired).takeUnless { it == "Not set" }.orEmpty())
    }
    val parsed = remember(text, entry) { parseConfig(entry, text) }
    SettingsDialog("Edit ${entry.key}", "Save", { editing = null }, {
      if (parsed != null) save(entry, parsed)
    }, enabled = parsed != null && !actions.busy) {
      Hint("Applies to the whole Hub. Keep the same format as the current value.")
      SettingField("New value", text, multiline = true) { text = it }
      if (parsed == null) Hint("Check the value and its format.")
      actions.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    }
  }
}

@Composable
private fun Proposals(settings: SettingsController, toast: (String) -> Unit) {
  val drafts = rememberPanel { settings.rpc().skillProposals().proposals }
  val reviews = rememberPanel { settings.rpc().skillCuratorProposals().proposals }
  val actions = rememberActions(settings, toast)
  SettingsPanel("Skill proposals") {
    drafts.Show { items ->
      if (items.isEmpty()) Hint("No bot drafts to review.")
      items.forEach { item ->
        key(item.id, item.hash) {
          Review(item.name, item.kind, item.description, item.content, item.diff, item.tainted, item.reviewFindings,
            !actions.busy,
            approve = {
              actions.run("Approve skill", { settings.rpc().skillApproveProposal(item.id, item.hash) }) { drafts.reload() }
            },
            reject = {
              actions.run("Reject skill", { settings.rpc().skillRejectProposal(item.id) }) { drafts.reload() }
            },
          )
        }
      }
    }
    Text("Curator suggestions", style = MaterialTheme.typography.titleSmall)
    reviews.Show { items ->
      if (items.isEmpty()) Hint("No suggestions to review.")
      items.forEach { item ->
        key(item.id, item.hash) {
          Review(item.name, item.kind, item.description, item.content, item.diff, item.tainted, item.reviewFindings,
            !actions.busy,
            approve = {
              actions.run("Approve curator suggestion", { settings.rpc().skillApproveCuratorProposal(item.id, item.hash) }) {
                reviews.reload()
              }
            },
            reject = {
              actions.run("Reject curator suggestion", { settings.rpc().skillRejectCuratorProposal(item.id) }) { reviews.reload() }
            },
          )
        }
      }
    }
  }
}

@Composable
private fun Review(
  name: String,
  kind: String,
  description: String,
  content: String,
  diff: String?,
  tainted: Boolean,
  findings: List<String>?,
  enabled: Boolean,
  approve: () -> Unit,
  reject: () -> Unit,
) {
  var open by remember { mutableStateOf(false) }
  HorizontalDivider()
  Text("$name · $kind")
  if (description.isNotBlank()) Hint(description)
  if (tainted) Text("Uses outside content. Review carefully.", color = MaterialTheme.colorScheme.error)
  findings?.forEach { Hint(it) }
  TextButton(onClick = { open = !open }) { Text(if (open) "Hide details" else "Review change") }
  if (open) {
    diff?.let { Text(it) }
    if (content.isNotBlank()) Text(content)
    Actions {
      ConfirmAction("Approve", "Apply the proposed change to $name?", enabled, approve)
      ConfirmAction("Reject", "Discard the proposal for $name?", enabled, reject)
    }
  }
}

@Composable
private fun Curator(settings: SettingsController, toast: (String) -> Unit) {
  val data = rememberPanel { settings.rpc().skillCuratorStatus() }
  val actions = rememberActions(settings, toast)
  SettingsPanel("Skill curator") {
    data.Show { status ->
      val config = status.config
      var draft by remember(config) { mutableStateOf(config) }
      var days by remember(config) { mutableStateOf(config.unusedDays.toString()) }
      SettingSwitch("Disable unused skills", draft.enabled) { draft = draft.copy(enabled = it) }
      SettingField("Days without use (1–3650)", days, numeric = true) { days = it }
      SettingSwitch("Suggest changes for review", draft.reviewEnabled) { draft = draft.copy(reviewEnabled = it) }
      SettingSwitch("Include installed skills", draft.includeInstalled) { draft = draft.copy(includeInstalled = it) }
      SettingSwitch("Include built-in skills", draft.includeBundled) { draft = draft.copy(includeBundled = it) }
      val count = days.toIntOrNull()
      val next = count?.takeIf { it in 1..3650 }?.let { draft.copy(unusedDays = it) }
      OutlinedButton(enabled = next != null && next != config && !actions.busy, onClick = {
        if (next != null) actions.run("Save curator settings", { settings.rpc().skillSetCuratorConfig(next) }) { data.reload() }
      }) { Text("Save curator settings") }
      var expanded by remember { mutableStateOf(false) }
      TextButton(onClick = { expanded = !expanded }) {
        Text(if (expanded) "Hide skills" else "Manage ${status.skills.size} skills")
      }
      if (expanded) {
        status.skills.forEach { skill ->
          key(skill.name) {
            HorizontalDivider()
            SettingSwitch(skill.name, skill.pinned, !actions.busy) { pinned ->
              actions.run("Change pinned skill", { settings.rpc().skillSetPinned(skill.name, pinned) }) { data.reload() }
            }
            Hint("${if (skill.pinned) "Pinned" else "Not pinned"} · Last used ${settingsDate(skill.lastUsedAt)}")
            if (skill.disabled) {
              OutlinedButton(enabled = !actions.busy, onClick = {
                actions.run("Restore skill", { settings.rpc().skillRestore(skill.name) }) { data.reload() }
              }) { Text("Restore") }
            } else if (skill.wouldDisable) Hint("Due to be disabled")
          }
        }
      }
    }
  }
}

internal fun AuditEntry.matchesFilter(filter: String) =
  listOfNotNull(kind, tool, decision, status, summary, deviceId, botId).any { it.contains(filter.trim(), true) }

@Composable
private fun Audit(settings: SettingsController) {
  val data = rememberPanel { settings.rpc().auditList(AuditQuery(limit = 100)).entries }
  var filter by remember { mutableStateOf("") }
  var limit by remember(filter) { mutableIntStateOf(10) }
  SettingsPanel("Audit log") {
    SettingField("Filter recent activity", filter) { filter = it }
    TextButton(onClick = data::reload) { Text("Refresh log") }
    data.Show { entries ->
      val matching = entries.filter { it.matchesFilter(filter) }
      if (matching.isEmpty()) Hint("No matching activity.")
      matching.take(limit).forEach { event ->
        HorizontalDivider()
        Text(listOfNotNull(event.kind, event.tool).joinToString(" · "), style = MaterialTheme.typography.titleSmall)
        Hint(listOfNotNull(settingsDate(event.ts), event.decision, event.status).joinToString(" · "))
        event.summary?.let { Text(it) }
      }
      if (matching.size > limit) TextButton(onClick = { limit += 10 }) { Text("Show more") }
    }
  }
}
