package dev.bokybot.app.ui.settings.sections

import androidx.compose.material3.*
import androidx.compose.runtime.*
import dev.bokybot.app.protocol.*
import dev.bokybot.app.ui.settings.ApprovalModePicker
import dev.bokybot.app.ui.settings.SettingsController
import dev.bokybot.app.state.HubState
import dev.bokybot.app.ui.components.BotAvatarView

internal fun botOrder(bots: List<Bot>, from: Int, to: Int): List<String> {
  val ids = bots.map { it.id }.toMutableList()
  if (from in ids.indices && to in ids.indices) ids.add(to, ids.removeAt(from))
  return ids
}

private fun Bot.harness() = brain?.kind in listOf("runtime", "harness")

private fun Bot.choice(): BotBrain? =
  if (harness()) brain?.copy(kind = "harness", accountId = brain.accountId ?: "default")
  else model?.let { BotBrain.api(it.providerId, it.model, reasoningEffort) }

internal fun botChanges(old: Bot?, draft: Bot, choice: BotBrain?, preset: String?, effort: String?): BotUpdate {
  val swap = choice != old?.choice() || preset != old?.modelPresetId
  val switchBrain = swap && preset == null && (choice?.kind == "harness" || old?.harness() == true)
  val fields = BotFieldsInput(
    name = draft.name.trim().takeIf { it != old?.name },
    avatar = draft.avatar.takeIf { it != old?.avatar },
    instructions = draft.instructions.takeIf { it != old?.instructions },
    personality = draft.personality?.takeIf { it != old?.personality },
    model = if (swap && !switchBrain && preset == null && choice?.providerId != null && choice.model != null)
      ModelRef(choice.providerId, choice.model) else null,
    modelPresetId = preset?.takeIf { swap },
    tools = draft.tools.takeIf { it != old?.tools },
    skills = draft.skills.takeIf { it != old?.skills },
    visibility = draft.visibility.takeIf { it != old?.visibility },
    sharedWith = draft.sharedWith?.takeIf { it != old?.sharedWith },
    allowedDevices = draft.allowedDevices?.takeIf { it != old?.allowedDevices },
    sandbox = draft.sandbox?.takeIf { it != old?.sandbox },
    repos = draft.repos?.takeIf { it != old?.repos },
  )
  return BotUpdate(
    fields = fields,
    brain = if (switchBrain && choice != null) Patch.Set(choice) else Patch.Keep,
    reasoningEffort = when {
      switchBrain || effort == old?.reasoningEffort -> Patch.Keep
      effort == null -> Patch.Clear
      else -> Patch.Set(effort)
    },
    safetyPreset = when {
      draft.safetyPreset == old?.safetyPreset -> Patch.Keep
      draft.safetyPreset == null -> Patch.Clear
      else -> Patch.Set(draft.safetyPreset)
    },
    proactive = when {
      draft.proactive == old?.proactive -> Patch.Keep
      draft.proactive == null -> Patch.Clear
      else -> Patch.Set(draft.proactive)
    },
  )
}

@Composable
fun BotsSettingsSection(
  settings: SettingsController,
  hubState: HubState,
  isOwner: Boolean,
  onShowToast: (String) -> Unit,
  onRefreshBots: () -> Unit,
) {
  key(hubState.user?.id, isOwner) {
    AgentPanel(settings, onShowToast) { actions, _ ->
      var editing by remember { mutableStateOf(false) }
      var selected by remember { mutableStateOf<Bot?>(null) }
      var primary by remember { mutableStateOf(false) }
      var starters by remember { mutableStateOf(false) }
      var listed by remember { mutableStateOf<BotListResult?>(null) }
      var presetNames by remember { mutableStateOf(emptyMap<String, String>()) }
      val bots = listed?.bots ?: hubState.bots
      val primaryId = listed?.primaryBotId ?: hubState.primaryBotId
      AgentData(actions, hubState.botsVersion, { listBots() }) { SideEffect { listed = it } }
      if (bots.any { it.modelPresetId != null }) {
        AgentData(actions, load = { listModelPresets().modelPresets }) { presets ->
          SideEffect { presetNames = presets.associate { it.id to it.name } }
        }
      }
      if (isOwner) {
        Button({ selected = null; primary = false; editing = true }) { Text("Create bot") }
        if (listed != null && bots.isEmpty()) {
          OutlinedButton({ starters = true }) { Text("Create starter bots") }
        }
      } else AgentNote("You can reorder your bots. The Hub owner manages their settings.")
      if (listed != null && bots.isEmpty()) AgentNote("No bots yet.")
      bots.forEachIndexed { index, bot ->
        key(bot.id) {
          val main = bot.primary || bot.id == primaryId
          val mine = bot.userId == hubState.user?.id || bot.userId.isEmpty() && isOwner
          fun move(to: Int) {
            val order = botOrder(bots, index, to)
            actions.submit("Reorder bots", call = { reorderBots(order) }) { onRefreshBots() }
          }
          AgentCard(bot.name, { selected = bot; primary = main; editing = true }) {
            AgentRow {
              BotAvatarView(bot.avatar, bot.name)
              if (main) AgentBadge("Primary")
              AgentBadge(if (bot.visibility == "shared") "Shared" else "Personal")
            }
            AgentNote(when {
              bot.harness() -> listOfNotNull(bot.brain?.runtimeId, bot.brain?.model).joinToString(" · ")
              bot.modelPresetId != null -> presetNames[bot.modelPresetId] ?: bot.modelPresetId
              else -> bot.model?.model ?: "Default brain"
            })
            AgentRow {
              TextButton({ move(index - 1) }, enabled = index > 0 && !actions.busy) { Text("↑ Move up") }
              TextButton({ move(index + 1) }, enabled = index < bots.lastIndex && !actions.busy) { Text("↓ Move down") }
              if (isOwner && mine) AgentBadge("Tap to edit")
            }
          }
        }
      }
      if (starters) StarterBots(actions, { starters = false }, onRefreshBots)
      if (editing) {
        val old = selected
        val mine = old == null || old.userId == hubState.user?.id || isOwner && old.userId.isEmpty()
        val close = { editing = false }
        if (isOwner && mine) BotEditor(actions, old, primary, hubState, close, onRefreshBots)
        else if (old != null) AgentDialog(actions, old.name, close, "Close") {
          Text(old.instructions)
          old.personality?.let { AgentNote(it) }
          if (mine && !old.harness() && old.visibility == "personal") {
            var choice by remember { mutableStateOf(old.choice()) }
            BotModelPicker(actions, choice, null, allowHarness = false, allowPreset = false) { next, _ -> choice = next }
            val next = choice
            if (next?.providerId != null && !next.model.isNullOrBlank()) Button({
              actions.submit("Change bot model", call = { setBotModel(old.id, ModelRef(next.providerId, next.model)) }) {
                close()
                onRefreshBots()
              }
            }) { Text("Change model") }
          }
        }
      }
    }
  }
}

@Composable
private fun StarterBots(actions: AgentActions, close: () -> Unit, refresh: () -> Unit) {
  var picks by remember { mutableStateOf(listOf("coder", "assistant")) }
  var choice by remember { mutableStateOf<BotBrain?>(null) }
  AgentDialog(actions, "Create starter bots", close) {
    AgentNote("Boss is included as your primary bot. These bots can use all your devices with their preset access.")
    listOf("coder", "assistant", "researcher", "writer", "planner", "sysadmin").forEach { id ->
      AgentCheck(id.replaceFirstChar { it.uppercase() }, id in picks) { picks = picks.toggle(id) }
    }
    AgentNote("Choose a brain for all starters.")
    BotModelPicker(actions, choice, null, allowPreset = false) { next, _ -> choice = next }
    Button({
      val specs = (listOf("boss") + picks).map { BotStarterSpec(it, brain = choice) }
      actions.submit("Create starter bots", call = { createStarterBots(specs) }) { close(); refresh() }
    }, enabled = choice?.kind == "harness" || !choice?.model.isNullOrBlank()) { Text("Create starter bots") }
  }
}

@Composable
private fun BotModelPicker(
  actions: AgentActions,
  choice: BotBrain?,
  preset: String?,
  allowHarness: Boolean = true,
  allowPreset: Boolean = true,
  select: (BotBrain?, String?) -> Unit,
) {
  if (allowPreset) AgentData(actions, load = { listModelPresets().modelPresets }) { presets ->
    if (presets.isNotEmpty()) {
      val names = presets.associate { it.id to it.name }
      AgentPick("Preset", preset.orEmpty(), names.keys.toList(), { names[it] ?: it }) { select(null, it) }
    }
  }
  AgentData(actions, load = { listProviders().providers.filter { it.enabled } }) { list ->
    val providers = list.associateBy { it.id }
    AgentPick("Provider", choice?.providerId.orEmpty(), providers.keys.toList(), { providers[it]?.name ?: it }) { id ->
      select(BotBrain.api(id), null)
    }
    val selected = providers[choice?.providerId]
    if (choice != null && choice.kind == "api") {
      val models = selected?.models.orEmpty().filter { selected?.modelFilter?.enabled(it) != false }
      ModelPicker(models, choice.model.orEmpty()) { select(choice.copy(model = it.optional()), null) }
    }
  }
  if (allowHarness) AgentData(actions, load = { listBrains().brains }) { brains ->
    val ready = brains.filter { it.ref.kind == "harness" && it.ready }.associateBy { it.id }
    if (ready.isNotEmpty()) {
      val id = choice?.takeIf { it.kind == "harness" }?.brainId.orEmpty()
      AgentPick("Runtime", id, ready.keys.toList(), { ready[it]?.label ?: it }) {
        ready[it]?.let { brain -> select(brain.ref.selection(null, null), null) }
      }
      if (choice != null && id.isNotEmpty()) {
        ModelPicker(ready[id]?.models.orEmpty().map { it.id }, choice.model.orEmpty()) {
          select(choice.copy(model = it.optional()), null)
        }
      }
    }
  }
}

@Composable
private fun BotEditor(
  actions: AgentActions,
  old: Bot?,
  primary: Boolean,
  hub: HubState,
  close: () -> Unit,
  refresh: () -> Unit,
) {
  var draft by remember { mutableStateOf(old ?: Bot("", name = "", sandbox = BotSandbox())) }
  var choice by remember { mutableStateOf(old?.choice()) }
  var preset by remember { mutableStateOf(old?.modelPresetId) }
  var effort by remember { mutableStateOf(old?.choice()?.reasoning ?: old?.reasoningEffort) }
  var tab by remember { mutableIntStateOf(0) }
  val tabs = listOf("Profile", "Brain", "Tools & Skills", "Access & Repos", "Check-ins", "Email")
  AgentDialog(actions, if (old == null) "Create bot" else "Edit bot", close) {
    AgentTabs(tabs, tab) { tab = it }
    key(tab) {
      when (tab) {
        0 -> {
          AgentField("Name", draft.name) { draft = draft.copy(name = it) }
          BotAvatarView(draft.avatar, draft.name.ifBlank { "Bot" })
          val avatars = listOf("default", "boss", "coder", "assistant", "researcher", "writer", "planner", "sysadmin")
          AgentPick("Avatar", draft.avatar.removePrefix("preset:"), avatars) { draft = draft.copy(avatar = "preset:$it") }
          AgentField("Instructions", draft.instructions, lines = 4) { draft = draft.copy(instructions = it) }
          AgentField("Personality", draft.personality.orEmpty(), lines = 2) { draft = draft.copy(personality = it) }
          AgentCheck("Shared with other people", draft.visibility == "shared") {
            draft = draft.copy(visibility = if (it) "shared" else "personal", sharedWith = emptyList())
          }
          if (draft.visibility == "shared") AgentData(actions, load = { actions.settings.account.members() }) { members ->
            val people = members.filter { !it.disabled && it.userId != hub.user?.id && it.role != "owner" }
            if (people.isEmpty()) AgentNote("There are no other active members.")
            people.forEach { person ->
              AgentCheck(person.loginName, person.userId in draft.sharedWith.orEmpty()) {
                draft = draft.copy(sharedWith = draft.sharedWith.orEmpty().toggle(person.userId))
              }
            }
          }
        }
        1 -> {
          if (old?.harness() == true) AgentNote("Switch to a provider and save before choosing a preset.")
          BotModelPicker(actions, choice, preset, allowPreset = old?.harness() != true) { next, id ->
            choice = next
            preset = id
          }
          EffortPicker(effort) { effort = it }
        }
        2 -> BotTools(actions, draft) { draft = it }
        3 -> BotAccess(actions, hub, draft) { draft = it }
        4 -> BotCheckIns(draft.proactive ?: BotProactive()) { draft = draft.copy(proactive = it) }
        else -> if (old == null) AgentNote("Save your bot before adding an inbox.") else BotInbox(actions, old.id)
      }
    }
    HorizontalDivider()
    val validShare = draft.visibility != "shared" || !draft.sharedWith.isNullOrEmpty()
    val validChoice = choice?.kind != "api" || !choice?.model.isNullOrBlank()
    if (!validShare) AgentNote("Choose at least one person on the Profile tab.")
    if (!validChoice) AgentNote("Choose a model on the Brain tab.")
    val change = botChanges(old, draft, choice?.copy(reasoning = effort), preset, effort)
    Button({
      val model = change.fields.model
      actions.submit("Save bot", call = {
        when {
          old == null -> createBot(change)
          model != null && change == BotUpdate(BotFieldsInput(model = model)) -> setBotModel(old.id, model)
          else -> updateBot(old.id, change)
        }
      }) {
        close()
        refresh()
        actions.toast(if (it.warnings.isEmpty()) "Bot saved." else it.warnings.joinToString("\n"))
      }
    }, enabled = !actions.busy && draft.name.isNotBlank() && validShare && validChoice) { Text("Save bot") }
    if (old != null && tab == 0) {
      AgentConfirm(actions, "Delete bot", "Archive ${old.name} and all its conversations?", !primary) {
        actions.submit("Delete bot", call = { deleteBot(old.id) }) { close(); refresh() }
      }
    }
  }
}

@Composable
private fun BotTools(actions: AgentActions, draft: Bot, update: (Bot) -> Unit) {
  var search by remember { mutableStateOf("") }
  AgentField("Find tools and skills", search) { search = it }
  AgentData(actions, load = { skillCuratorStatus().skills }) { skills ->
    Text("Skills", style = MaterialTheme.typography.titleMedium)
    val names = (skills.filter { !it.disabled }.map { it.name } + draft.skills).distinct()
    names.filter { it.contains(search, true) }.forEach { name ->
      AgentCheck(name, name in draft.skills) { update(draft.copy(skills = draft.skills.toggle(name))) }
    }
  }
  AgentData(actions, load = { toolCatalog().tools }) { tools ->
    Text("Tools", style = MaterialTheme.typography.titleMedium)
    val summaries = tools.associate { it.name to it.summary }
    (summaries.keys + draft.tools).filter {
      it.contains(search, true) || summaries[it].orEmpty().contains(search, true)
    }.forEach { name ->
      AgentCheck(name, name in draft.tools) { update(draft.copy(tools = draft.tools.toggle(name))) }
      summaries[name]?.optional()?.let { AgentNote(it) }
    }
  }
}

@Composable
private fun BotCheckIns(value: BotProactive, update: (BotProactive) -> Unit) {
  val modes = mapOf("off" to "Off", "follow_ups" to "Follow-ups", "proactive" to "Check in regularly")
  AgentPick("Messages", value.mode, modes.keys.toList(), { modes[it] ?: it }) { update(value.copy(mode = it)) }
  if (value.mode == "off") return
  if (value.mode == "proactive") {
    AgentPick("Minutes between checks", (value.checkInIntervalMinutes ?: 180).toString(),
      listOf("30", "60", "120", "180", "360", "720", "1440")) { update(value.copy(checkInIntervalMinutes = it.toInt())) }
  }
  AgentPick("Daily maximum", (value.maxPerDay ?: 3).toString(), (1..12).map { it.toString() }) {
    update(value.copy(maxPerDay = it.toInt()))
  }
  AgentField("Quiet from (HH:MM)", value.quietHoursStart.orEmpty()) { update(value.copy(quietHoursStart = it.optional())) }
  AgentField("Until (HH:MM)", value.quietHoursEnd.orEmpty()) { update(value.copy(quietHoursEnd = it.optional())) }
  AgentField("Time zone", value.timezone.orEmpty()) { update(value.copy(timezone = it.optional())) }
  AgentField("When should I check in?", value.guidance.orEmpty(), lines = 2) {
    update(value.copy(guidance = it.take(500).ifEmpty { null }))
  }
}

@Composable
private fun BotAccess(actions: AgentActions, hub: HubState, draft: Bot, update: (Bot) -> Unit) {
  Text("Tool safety", style = MaterialTheme.typography.titleMedium)
  val safety = ApprovalModeValues.fromSafetyPreset(draft.safetyPreset)
  if (safety == null) AgentNote("Each device's own approval settings decide until you pick one.")
  ApprovalModePicker(safety, !actions.busy) { mode ->
    update(draft.copy(safetyPreset = ApprovalModeValues.safetyPreset(mode)))
  }
  if (safety != null) {
    TextButton(onClick = { update(draft.copy(safetyPreset = null)) }, enabled = !actions.busy) {
      Text("Use each device's settings")
    }
  }
  HorizontalDivider()
  val all = draft.allowedDevices == AllOrList.All
  val allowed = (draft.allowedDevices as? AllOrList.Only)?.ids.orEmpty()
  AgentCheck("All devices, including future devices", all) {
    update(draft.copy(allowedDevices = if (it) AllOrList.All else AllOrList.Only(emptyList())))
  }
  if (!all) {
    (hub.devices.keys + allowed).forEach { id ->
      AgentCheck(hub.devices[id]?.name ?: id, id in allowed) {
        update(draft.copy(allowedDevices = AllOrList.Only(allowed.toggle(id))))
      }
    }
  }
  val sandbox = draft.sandbox ?: BotSandbox()
  val labels = mapOf("sandboxed" to "Isolated", "scoped" to "Selected folders", "host" to "Full device")
  AgentPick("File access", sandbox.mode, labels.keys.toList(), { labels[it] ?: it }) {
    if (it != sandbox.mode) update(draft.copy(sandbox = BotSandbox(it)))
  }
  if (sandbox.mode == "host") AgentNote("This bot can work as the device user, including outside its own folders.")
  if (sandbox.mode == "scoped") {
    fun paths(values: List<SandboxPath>) = update(draft.copy(sandbox = sandbox.copy(paths = values)))
    sandbox.paths.forEachIndexed { index, folder ->
      AgentCard(hub.devices[folder.device]?.name ?: folder.device) {
        Text(folder.path)
        AgentCheck("Read only", folder.ro) { readOnly ->
          paths(sandbox.paths.mapIndexed { i, item -> if (i == index) item.copy(ro = readOnly) else item })
        }
        TextButton({ paths(sandbox.paths - folder) }) { Text("Remove folder") }
      }
    }
    val devices = hub.devices.values.filter { (it.userId == hub.user?.id || it.userId.isEmpty()) && (all || it.id in allowed) }
    var device by remember { mutableStateOf("") }
    var path by remember { mutableStateOf("") }
    if (devices.isEmpty()) AgentNote("Allow one of your devices first.")
    AgentPick("Device", device, devices.map { it.id }, { hub.devices[it]?.name ?: it }) { device = it }
    AgentField("Full folder path", path) { path = it }
    OutlinedButton({
      paths(sandbox.paths + SandboxPath(device, path.trim()))
      path = ""
    }, enabled = devices.any { it.id == device } && path.isNotBlank()) { Text("Add folder") }
  }
  Text("Repositories", style = MaterialTheme.typography.titleMedium)
  val repos = draft.repos.orEmpty()
  repos.forEachIndexed { index, repo ->
    AgentCard("${repo.owner}/${repo.name}") {
      AgentPick("Permission", repo.permission, listOf("read", "branch_pr", "write"),
        { if (it == "branch_pr") "Branch and pull request" else it }) { permission ->
        update(draft.copy(repos = repos.mapIndexed { i, r -> if (i == index) r.copy(permission = permission) else r }))
      }
      TextButton({ update(draft.copy(repos = repos - repo)) }) { Text("Remove access") }
    }
  }
  var browse by remember { mutableStateOf(false) }
  OutlinedButton({ browse = !browse }) { Text(if (browse) "Hide repositories" else "Add repository") }
  if (browse) AgentData(actions, load = { listGitAccounts().accounts }) { accounts ->
    if (accounts.isEmpty()) AgentNote("Add a Git account in Connectors first.")
    var selected by remember { mutableStateOf("") }
    AgentPick("Git account", selected, accounts.map { it.id },
      { id -> accounts.find { it.id == id }?.label ?: id }) { selected = it }
    accounts.find { it.id == selected }?.let { account ->
      var text by remember { mutableStateOf("") }
      var query by remember { mutableStateOf("") }
      var page by remember(selected, query) { mutableIntStateOf(1) }
      AgentField("Repository name", text) { text = it }
      TextButton({ query = text.trim() }) { Text("Search") }
      AgentData(actions, Triple(selected, query, page), { listGitRepos(selected, query.optional(), page) }) { result ->
        result.repos.forEach { repo ->
          val linked = repos.any { it.accountId == selected && it.owner == repo.owner && it.name == repo.name }
          TextButton({
            val grant = BotRepoAccess(account.id, account.provider, account.baseUrl, repo.owner, repo.name, repo.defaultBranch)
            update(draft.copy(repos = repos + grant))
          }, enabled = !linked) { Text("${repo.owner}/${repo.name}") }
        }
        AgentRow {
          if (page > 1) TextButton({ page-- }) { Text("Previous") }
          if (result.hasMore) TextButton({ page++ }) { Text("Next") }
        }
      }
    }
  }
  if (draft.id.isNotEmpty()) OutlinedButton({
    actions.submit("Sync saved repositories", refresh = false, call = { syncBotRepos(draft.id) }) { result ->
      actions.toast("${result.results.count { it.ok }} of ${result.results.size} repositories synced.")
    }
  }) { Text("Sync saved repositories") }
}

@Composable
private fun BotInbox(actions: AgentActions, id: String) {
  AgentNote("Inbox changes take effect immediately.")
  AgentData(actions, id, { agentMailInboxGet(id) }) { data ->
    val inbox = data.inbox
    if (inbox != null) {
      Text(inbox.address)
      AgentNote("${inbox.provider ?: "AgentMail"} · ${inbox.status}")
      val purely = inbox.provider == "purelymail"
      if (purely) {
        OutlinedButton({
          actions.submit("Sync inbox", sensitive = true, call = { purelymailSync(id) }) {
            actions.toast("Imported ${it.ingested} messages.")
          }
        }) { Text("Sync now") }
        PurelymailForm(actions, id, inbox)
      }
      AgentConfirm(actions, "Remove inbox", "Remove ${inbox.address} from this bot?") {
        actions.submit("Remove inbox", sensitive = true, call = {
          if (purely) purelymailRemove(id) else agentMailInboxRemove(id)
        })
      }
    } else {
      var tab by remember { mutableIntStateOf(0) }
      AgentTabs(listOf("Purelymail", "AgentMail"), tab) { tab = it }
      if (tab == 0) PurelymailForm(actions, id, null)
      else {
        var name by remember { mutableStateOf("") }
        AgentField("Inbox name (optional)", name) { name = it }
        Button({
          actions.submit("Create inbox", call = { agentMailInboxCreate(id, name.optional()) })
        }) { Text("Create inbox") }
        AgentData(actions, load = { agentMailInboxAvailable().addresses }) { addresses ->
          if (addresses.isEmpty()) AgentNote("No other inboxes available. Manage AgentMail in Connectors.")
          addresses.forEach { address ->
            OutlinedButton({
              actions.submit("Attach inbox", call = { agentMailInboxAttach(id, address) })
            }) { Text("Attach $address") }
          }
        }
      }
    }
  }
}

@Composable
private fun PurelymailForm(actions: AgentActions, id: String, inbox: BotEmailView?) {
  var address by remember { mutableStateOf(inbox?.address.orEmpty()) }
  var password by remember { mutableStateOf("") }
  var user by remember { mutableStateOf(inbox?.username.orEmpty()) }
  var protocol by remember { mutableStateOf(inbox?.protocol ?: "imap") }
  var folder by remember { mutableStateOf(inbox?.imapFolder ?: "INBOX") }
  var seconds by remember { mutableStateOf(inbox?.pollIntervalSec?.toString() ?: "300") }
  var delete by remember { mutableStateOf(inbox?.deleteAfterFetch == true) }
  AgentField("Email address", address) { address = it }
  AgentField("Username (optional)", user) { user = it }
  AgentField(if (inbox == null) "App password" else "New password (optional)", password, secret = true) { password = it }
  AgentPick("Receive mail with", protocol, listOf("imap", "pop3")) { protocol = it }
  if (protocol == "imap") AgentField("Folder", folder) { folder = it }
  AgentField("Check every 30 to 3600 seconds", seconds) { seconds = it }
  AgentCheck("Delete messages from the server after fetching", delete) { delete = it }
  val valid = '@' in address && (inbox != null || password.isNotEmpty()) && seconds.toIntOrNull() in 30..3600
  fun input() = PurelymailInput(
    botId = id, address = address.trim(), username = user.textPatch(), password = password.ifEmpty { null },
    protocol = protocol, imapFolder = folder.optional()?.takeIf { protocol == "imap" },
    pollIntervalSec = seconds.toIntOrNull(), deleteAfterFetch = delete,
  )
  AgentRow {
    OutlinedButton({
      val value = input()
      actions.submit("Test inbox", refresh = false, sensitive = true, call = { purelymailTest(value) }) {
        actions.toast(if (it.ok) "Connected." else "Test failed.")
      }
    }, enabled = valid) { Text("Test") }
    Button({
      val value = input()
      actions.submit("Save inbox", sensitive = true, call = {
        if (inbox == null) purelymailConnect(value) else purelymailUpdate(value)
      }) { password = ""; actions.toast("Inbox saved.") }
    }, enabled = valid) { Text(if (inbox == null) "Connect" else "Save inbox") }
  }
}
