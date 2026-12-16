package dev.bokybot.app.ui.settings.sections

import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalUriHandler
import dev.bokybot.app.protocol.*
import dev.bokybot.app.ui.settings.SettingsController
import dev.bokybot.app.ui.usage.SubscriptionUsageCard
import dev.bokybot.app.ui.usage.SubscriptionUsageUiState
import java.time.YearMonth
import java.time.ZoneOffset
import kotlinx.coroutines.delay

@Composable
fun BrainsSettingsSection(
  settings: SettingsController,
  onShowToast: (String) -> Unit,
  usageState: SubscriptionUsageUiState = SubscriptionUsageUiState(),
  usageOnline: Boolean = false,
  onRefreshUsage: () -> Unit = {},
  openApprovalBrain: Boolean = false,
) {
  val tabs = listOf("Providers", "Runtimes", "Presets & Defaults", "Capabilities", "Usage")
  AgentPanel(settings, onShowToast, tabs, initialTab = if (openApprovalBrain) 2 else 0) { actions, tab ->
    when (tab) {
      0 -> Providers(actions)
      1 -> Runtimes(actions)
      2 -> Defaults(actions)
      3 -> Capabilities(actions)
      else -> Usage(actions, usageState, usageOnline, onRefreshUsage)
    }
  }
}

@Composable
private fun Providers(actions: AgentActions) {
  var show by remember { mutableStateOf(false) }
  var edit by remember { mutableStateOf<ProviderView?>(null) }
  var login by remember { mutableStateOf<SignInStarted?>(null) }
  Button({ edit = null; show = true }) { Text("Add provider") }
  AgentData(actions, load = { listProviders().providers }) { providers ->
    if (providers.isEmpty()) AgentNote("Add an API key or sign in with a subscription.")
    providers.forEach { item ->
      key(item.id) {
        AgentCard(item.name) {
          AgentRow {
            AgentBadge(if (item.enabled) "Enabled" else "Disabled")
            AgentNote("${item.kind} · ${item.models.size} models")
          }
          AgentRow {
            OutlinedButton({
              actions.submit("Test provider", sensitive = true, call = { testProvider(item.id) }) {
                actions.toast(if (it.ok) "Connected. Found ${it.models.size} models." else "Connection failed.")
              }
            }) { Text("Test") }
            if (item.mine) {
              TextButton({ edit = item; show = true }) { Text("Edit") }
              AgentConfirm(actions, "Remove", "Remove ${item.name}? Bots using it may stop answering.") {
                actions.submit("Remove provider", call = { removeProvider(item.id) })
              }
            }
          }
        }
      }
    }
  }
  if (show) AgentDialog(actions, if (edit == null) "Add provider" else "Edit provider", { show = false }) {
    val old = edit
    var name by remember { mutableStateOf(old?.name.orEmpty()) }
    var kind by remember { mutableStateOf(old?.kind ?: "openai-compatible") }
    var url by remember { mutableStateOf("") }
    var apiKey by remember { mutableStateOf("") }
    var enabled by remember { mutableStateOf(old?.enabled ?: true) }
    var privateHost by remember { mutableStateOf(false) }
    AgentField("Name", name) { name = it }
    if (old == null) {
      AgentPick("Kind", kind, listOf("openai-compatible", "anthropic")) { kind = it }
      AgentField("Base URL", url) { url = it; privateHost = false }
      AgentCheck("Allow a server on my private network", privateHost) { privateHost = it }
    } else AgentCheck("Enabled", enabled) { enabled = it }
    if (old?.subscription == null) {
      AgentField(if (old == null) "API key (optional)" else "New API key (optional)", apiKey, secret = true) { apiKey = it }
    }
    Button({
      val input = ProviderAddInput(name.trim(), kind, url.optional(), apiKey.optional(), allowPrivateHost = privateHost)
      actions.submit("Save provider", sensitive = true, call = {
        if (old == null) addProvider(input) else updateProvider(old.id, input.name, enabled, input.apiKey)
      }) { show = false }
    }, enabled = name.isNotBlank() && (old != null || webAddress(url) != null || kind == "anthropic" && url.isBlank())) {
      Text("Save provider")
    }
    if (old == null) AgentData(actions, load = { providerSubscriptions().subscriptions }) { options ->
      if (options.isNotEmpty()) AgentNote("Or use a subscription")
      options.forEach { option ->
        val available = option.availability == "available"
        OutlinedButton({
          val label = name.trim().ifBlank { option.label }
          actions.submit("Sign in to subscription", refresh = false, sensitive = true, call = {
            providerSignIn(option.subscription, label)
          }) { show = false; login = it }
        }, enabled = available) { Text(if (available) "Sign in with ${option.label}" else "${option.label} unavailable") }
      }
    }
  }
  login?.let { session ->
    val browser = LocalUriHandler.current
    AgentDialog(actions, "Finish signing in", { login = null }) {
      Text("Enter this code on the provider's page.")
      Text(session.userCode, style = MaterialTheme.typography.headlineMedium)
      val url = webAddress(session.verificationUriComplete ?: session.verificationUri, httpsOnly = true)
      Button({
        runCatching { browser.openUri(url.toString()) }.onFailure { actions.toast("Couldn't open the browser.") }
      }, enabled = url != null) { Text("Open sign-in page") }
      AgentNote("Waiting for sign-in…")
      var attempt by remember { mutableIntStateOf(0) }
      LaunchedEffect(session.signInId, attempt) {
        delay(session.intervalMs.coerceAtLeast(1000L))
        if (session.expiresAt > 0 && System.currentTimeMillis() >= session.expiresAt) {
          login = null
          actions.toast("Sign-in expired.")
        } else {
          actions.submit("Check sign-in", refresh = false, sensitive = true, call = {
            providerSignInPoll(session.signInId)
          }) {
            when (it.status) {
              "pending" -> attempt++
              "ok" -> { login = null; actions.refresh(); actions.toast("Signed in.") }
              else -> { login = null; actions.toast("Sign-in didn't complete.") }
            }
          }
        }
      }
      if (actions.error != null) TextButton({ attempt++ }) { Text("Try again") }
    }
  }
}

@Composable
private fun Runtimes(actions: AgentActions) {
  var scan by remember { mutableStateOf<List<HarnessView>>(emptyList()) }
  AgentRow {
    Button({
      actions.submit("Scan runtimes", call = { scanRuntimes(true) }) { scan = it.harnesses }
    }) { Text("Scan") }
    TextButton({ actions.refresh() }) { Text("Refresh") }
  }
  scan.forEach { AgentNote("${it.id} · ${it.found} · ${it.adapter} · ${it.signIn}") }
  AgentData(actions, load = { listRuntimes().runtimes }) { runtimes ->
    if (runtimes.isEmpty()) AgentNote("No runtimes found.")
    runtimes.forEach { runtime ->
      key(runtime.id) {
        val id = runtime.id
        val installed = runtime.status != "missing"
        var accounts by remember { mutableStateOf(false) }
        AgentCard(id) {
          AgentNote(listOfNotNull(runtime.status, runtime.version, runtime.progress).joinToString(" · "))
          if (runtime.error != null) AgentNote("The last operation failed. Try scanning again.")
          if (runtime.progress != null) {
            LaunchedEffect(actions.revision) { delay(4000); actions.refresh() }
            TextButton({ actions.submit("Cancel installation", call = { cancelRuntime(id) }) }) { Text("Cancel install") }
          } else if (!installed || runtime.latest != null && runtime.latest != runtime.version) {
            OutlinedButton({
              actions.submit("Install runtime", call = { installRuntime(id) }) {
                actions.toast(if (it.ok) "Installation started." else "Couldn't start installation.")
              }
            }) { Text(if (installed) "Update" else "Install") }
          }
          AgentCheck("Enabled", runtime.enabled == true) { value ->
            actions.submit("Change runtime access", call = { enableRuntime(id, value) })
          }
          if (installed) {
            TextButton({ accounts = !accounts }) { Text(if (accounts) "Hide accounts" else "Manage accounts") }
            if (accounts) RuntimeAccounts(actions, id)
          }
        }
      }
    }
  }
}

@Composable
private fun RuntimeAccounts(actions: AgentActions, runtime: String) {
  OutlinedButton({ actions.submit("Add account", call = { addRuntimeAccount(runtime) }) }) { Text("Add account") }
  AgentData(actions, runtime, { listRuntimeAccounts(runtime).accounts }) { accounts ->
    accounts.forEach { account ->
      key(account.id) {
        val id = account.id
        var rename by remember { mutableStateOf(false) }
        var login by remember { mutableStateOf(false) }
        var affected by remember { mutableStateOf<List<BotRef>>(emptyList()) }
        HorizontalDivider()
        Text(account.label.ifBlank { account.email ?: id })
        AgentNote(account.signIn)
        AgentRow {
          TextButton({ rename = true }) { Text("Rename") }
          if (account.signIn == "signed-in" || account.refused) {
            AgentConfirm(actions, "Sign out", "Sign out of this account on the Hub?") {
              actions.submit("Sign out", call = { runtimeLoginSignOut(runtime, id) })
            }
          } else TextButton({
            actions.submit("Start sign-in", call = { runtimeLoginStart(runtime, id) }) {
              login = it.ok
              if (!it.ok) actions.toast("Couldn't start sign-in.")
            }
          }) { Text("Sign in") }
          AgentConfirm(actions, "Remove", "Remove this runtime account?") {
            actions.submit("Remove account", call = { removeRuntimeAccount(runtime, id) }) {
              if (!it.removed) affected = it.bots
            }
          }
        }
        if (affected.isNotEmpty()) {
          AgentConfirm(actions, "Remove anyway", "These bots will lose access: ${affected.joinToString { it.name }}") {
            actions.submit("Remove account", call = { removeRuntimeAccount(runtime, id, confirm = true) })
          }
        }
        if (rename) AgentDialog(actions, "Rename account", { rename = false }) {
          var name by remember { mutableStateOf(account.label) }
          AgentField("Name", name) { name = it }
          Button({
            actions.submit("Rename account", call = { renameRuntimeAccount(runtime, id, name.trim()) }) { rename = false }
          }, enabled = name.isNotBlank()) { Text("Save") }
        }
        if (login) AgentDialog(actions, "Runtime sign-in", { login = false }, "Close") {
          var code by remember { mutableStateOf("") }
          AgentNote("Follow the runtime's sign-in instructions on the Hub. If it gives you a code, enter it here.")
          AgentField("Sign-in code", code, secret = true) { code = it }
          Button({
            val value = code.trim()
            actions.submit("Submit code", sensitive = true, call = { runtimeLoginSubmit(runtime, value, id) }) {
              if (it.ok) login = false else actions.toast("Code wasn't accepted.")
            }
          }, enabled = code.isNotBlank()) { Text("Submit code") }
          TextButton({
            actions.submit("Cancel sign-in", call = { runtimeLoginCancel(runtime, id) }) { login = false }
          }) { Text("Cancel sign-in") }
        }
      }
    }
  }
}

internal fun BrainRef.selection(model: String?, effort: String?) =
  BotBrain(kind, providerId, runtimeId, accountId, model, effort)

@Composable
internal fun EffortPicker(value: String?, select: (String?) -> Unit) {
  AgentPick("Reasoning", value.orEmpty(), listOf("") + ReasoningEffortValues.ALL, { it.ifBlank { "Default" } }) {
    select(it.optional())
  }
}

@Composable
internal fun ModelPicker(models: List<String>, model: String, change: (String) -> Unit) {
  if (models.isNotEmpty()) AgentPick("Available models", model, models, select = change)
  AgentField("Model", model, change = change)
}

internal fun BrainView.canReviewApprovals() = ready && (
  ref.kind == "api" || (ref.kind == "harness" && ref.runtimeId in setOf("claude-code", "codex", "grok"))
)

@Composable
private fun Defaults(actions: AgentActions) {
  AgentData(actions, load = { getDefaultReasoning() }) { default ->
    AgentCard("Default reasoning effort") {
      EffortPicker(default.effort) { actions.submit("Set default reasoning", call = { setDefaultReasoning(it) }) }
    }
  }
  AgentData(actions, load = { listBrains().brains }) { brains ->
    AgentData(actions, load = { getApprovalBrain() }) { approval ->
      AgentCard("Approval brain") {
        AgentNote(APPROVAL_BRAIN_NOTE)
        val names = brains.associate { it.id to it.label }
        var chosen by remember(approval) { mutableStateOf(approval.brain) }
        AgentPick("Review requests with", chosen?.brainId.orEmpty(), listOf("") + brains.filter { it.canReviewApprovals() }.map { it.id },
          { names[it] ?: it.ifBlank { "Automatic" } }) { id ->
          val brain = brains.find { it.id == id }
          chosen = brain?.ref?.selection(if (brain.ref.kind == "api") brain.models.firstOrNull()?.id else null, null)
        }
        chosen?.let { brain ->
          val models = brains.find { it.id == brain.brainId }?.models.orEmpty()
          ModelPicker(models.map { it.id }, brain.model.orEmpty()) { chosen = brain.copy(model = it.optional()) }
          EffortPicker(brain.reasoning) { chosen = brain.copy(reasoning = it) }
        }
        Button({
          val value = chosen
          actions.submit("Set approval brain", call = { setApprovalBrain(value) })
        }, enabled = chosen != approval.brain && (chosen?.kind != "api" || chosen?.model != null)) { Text("Save") }
      }
    }
    AgentCard("Swarm brains") {
      AgentNote("Choose which brains can help other bots work together.")
      brains.forEach { brain ->
        AgentCheck(brain.label, brain.allowSwarm == true) { allow ->
          actions.submit("Change swarm access", call = { setBrainSwarm(brain.ref, allow) })
        }
      }
    }
  }
  var edit by remember { mutableStateOf<ModelPresetView?>(null) }
  var open by remember { mutableStateOf(false) }
  Button({ edit = null; open = true }) { Text("Add model preset") }
  AgentData(actions, load = { listModelPresets().modelPresets }) { presets ->
    presets.forEach { preset ->
      key(preset.id) {
        AgentCard(preset.name) {
          AgentNote("${preset.model} · ${preset.scope}")
          if (preset.mine) AgentRow {
            TextButton({ edit = preset; open = true }) { Text("Edit") }
            AgentConfirm(actions, "Remove", "Remove ${preset.name}? Bots may still use this preset.") {
              actions.submit("Remove preset", call = { removeModelPreset(preset.id) })
            }
          }
        }
      }
    }
  }
  if (open) PresetEditor(actions, edit) { open = false }
  AgentData(actions, load = { listTrustedModels().trusted }) { trusted ->
    AgentCard("Model trust") {
      AgentNote("Only older Hubs use this list. Current Hubs trust all models you add.")
      var value by remember(trusted) { mutableStateOf(trusted.joinToString("\n")) }
      AgentField("One model ID per line", value, lines = 2) { value = it }
      val ids = value.lines().mapNotNull { it.optional() }.distinct()
      OutlinedButton({
        actions.submit("Save model trust", call = { setTrustedModels(ids) }) {
          value = it.trusted.joinToString("\n")
          actions.toast(if (it.trusted.toSet() == ids.toSet()) "Saved." else "The Hub didn't apply this list.")
        }
      }, enabled = ids != trusted) { Text("Save list") }
    }
  }
}

@Composable
private fun PresetEditor(actions: AgentActions, old: ModelPresetView?, close: () -> Unit) {
  AgentDialog(actions, "Model preset", close) {
    var name by remember { mutableStateOf(old?.name.orEmpty()) }
    var provider by remember { mutableStateOf(old?.providerId.orEmpty()) }
    var model by remember { mutableStateOf(old?.model.orEmpty()) }
    var temperature by remember { mutableStateOf(old?.temperature?.toString().orEmpty()) }
    var budget by remember { mutableStateOf(old?.thinkingBudget?.toString().orEmpty()) }
    var shared by remember { mutableStateOf(old?.scope == "hub") }
    AgentField("Name", name) { name = it }
    AgentData(actions, load = { listProviders().providers }) { items ->
      val providers = items.associateBy { it.id }
      AgentPick("Provider", provider, providers.keys.toList(), { providers[it]?.name ?: it }) {
        provider = it
        model = ""
      }
      val api = providers[provider]
      ModelPicker(api?.models.orEmpty().filter { api?.modelFilter?.enabled(it) != false }, model) { model = it }
    }
    AgentField("Temperature (0 to 2)", temperature) { temperature = it }
    AgentField("Thinking budget (1 to 100000)", budget) { budget = it }
    AgentCheck("Share with everyone", shared) { shared = it }
    val temp = temperature.toDoubleOrNull()
    val valid = (temperature.isBlank() || temp != null && temp in 0.0..2.0) &&
      (budget.isBlank() || budget.toIntOrNull() in 1..100000)
    Button({
      val input = ModelPresetInput(name.trim(), provider, model.trim(), temp, budget.toIntOrNull(), shared)
      actions.submit("Save preset", call = {
        if (old == null) addModelPreset(input) else updateModelPreset(old.id, input)
      }) { close() }
    }, enabled = valid && name.isNotBlank() && provider.isNotBlank() && model.isNotBlank()) { Text("Save") }
  }
}

private val slotNames = mapOf(
  "image" to "Image generation", "video" to "Video generation", "web_search" to "Web search",
  "x_search" to "X search", "tts" to "Read aloud", "stt" to "Transcription",
)

@Composable
private fun Capabilities(actions: AgentActions) {
  AgentData(actions, load = { listCapabilities() }) { data ->
    slotNames.forEach { (slot, name) ->
      val saved = (data.allSelections ?: data.selections)[slot]
      val offers = (data.sourceOffers ?: data.offers).filter { it.slot == slot && it.available != false }
      val choices = offers.flatMap { offer ->
        offer.models.filter { offer.modelFilter?.enabled(it) != false }.map { model ->
          val label = offer.label ?: offer.providerName ?: offer.source?.kind.orEmpty()
          "$label · $model" to CapabilitySelection(offer.source, offer.providerId, model)
        }
      }
      key(slot, saved) {
        var selected by remember { mutableStateOf(saved) }
        var testing by remember { mutableStateOf(false) }
        val options = choices.mapIndexed { index, pair -> index.toString() to pair }.toMap()
        val choice = options.entries.find { (_, pair) ->
          val item = pair.second
          item.model == selected?.model && item.source == selected?.source && item.providerId == selected?.providerId
        }?.key
        AgentCard(name) {
          data.hints.orEmpty().find { it.slot == slot }?.let { AgentNote(it.hint) }
          AgentPick("Use", choice ?: if (selected == null) "" else "saved", listOf("") + options.keys,
            { id -> options[id]?.first ?: if (id == "") "Off" else selected?.model.orEmpty() }) {
            selected = options[it]?.second
          }
          AgentRow {
            Button({
              val value = selected
              actions.submit("Set capability", call = { setCapability(slot, value) })
            }, enabled = selected != saved) { Text("Save") }
            OutlinedButton({ testing = true }, enabled = selected != null) { Text("Test") }
          }
        }
        val value = selected
        if (testing && value != null) AgentDialog(actions, "Test $name", { testing = false }, "Close") {
          var input by remember { mutableStateOf("") }
          var result by remember { mutableStateOf<String?>(null) }
          val audio = slot == "stt"
          AgentField(if (audio) "Audio attachment ID" else "Test text", input) { input = it }
          Button({
            val sample = input.trim()
            actions.submit("Test capability", refresh = false, call = {
              if (audio) testCapability(slot, value, attachmentId = sample) else testCapability(slot, value, text = sample)
            }) { result = if (it.ok) it.output.ifBlank { "Test passed." } else "Test failed." }
          }, enabled = input.isNotBlank()) { Text("Run test") }
          result?.let { Text(it) }
        }
      }
    }
  }
  Text("Recipes", style = MaterialTheme.typography.titleMedium)
  AgentData(actions, load = { listRecipes().recipes }) { recipes ->
    if (recipes.isEmpty()) AgentNote("No recipes yet.")
    recipes.forEach { recipe ->
      key(recipe.id) {
        AgentCard(recipe.name) {
          AgentNote("${recipe.service} · ${recipe.slot} · ${recipe.status}")
          Text(recipe.hosts.joinToString())
          if (recipe.draft || recipe.pending == true) {
            AgentConfirm(actions, "Approve recipe", "Allow this recipe to contact ${recipe.hosts.joinToString()}?") {
              actions.submit("Approve recipe", call = { approveRecipe(recipe.id) })
            }
          }
          AgentConfirm(actions, "Delete recipe", "Permanently remove ${recipe.name}?") {
            actions.submit("Delete recipe", call = { deleteRecipe(recipe.id) })
          }
        }
      }
    }
  }
}

// The Hub enforces a fixed daily cap. Round down so a full month never exceeds the input.
internal fun dailyBudget(monthly: Long, days: Int): Long? =
  if (days in 28..31 && monthly >= days && monthly / days <= 1_000_000_000_000L) monthly / days else null

@Composable
private fun Usage(
  actions: AgentActions,
  usageState: SubscriptionUsageUiState,
  usageOnline: Boolean,
  onRefreshUsage: () -> Unit,
) {
  var target by remember { mutableStateOf<String?>(null) }
  // Live subscription limits first, shared with the top bar so Refresh really asks the Hub again.
  SubscriptionUsageCard(usageState, online = usageOnline, onRefresh = onRefreshUsage)
  AgentData(actions, load = { actions.settings.account.members() }) { members ->
    val names = members.associate { it.userId to it.loginName }
    val user = target ?: members.find { it.role == "owner" }?.userId
    AgentPick("Usage for", user.orEmpty(), names.keys.toList(), { names[it] ?: it }) { target = it }
    if (user != null) AgentData(actions, user, { getUsage(user, days = 30) }) { data ->
      val days = YearMonth.now(ZoneOffset.UTC).lengthOfMonth()
      AgentCard("Token budget") {
        AgentNote(data.dailyTokens?.let { "$it tokens per day" } ?: "No daily limit")
        var amount by remember(user, data.dailyTokens) { mutableStateOf("") }
        AgentField("Monthly target in tokens", amount) { amount = it }
        val cap = amount.toLongOrNull()?.let { dailyBudget(it, days) }
        AgentNote("The Hub enforces a daily limit. This month has $days days. The daily limit stays in place until you change it.")
        if (cap != null) AgentNote("Daily limit · $cap tokens")
        else if (amount.isNotBlank()) AgentNote("Enter at least $days tokens as a whole number.")
        Button({
          actions.submit("Set token budget", call = { setUsageBudget(user, cap) })
        }, enabled = cap != null) { Text("Apply daily limit") }
        if (data.dailyTokens != null) AgentConfirm(actions, "Remove limit", "Allow unlimited use for ${names[user]}?") {
          actions.submit("Remove budget", call = { setUsageBudget(user, null) })
        }
      }
      UsageDays(data)
    }
  }
  if (target == null) {
    TextButton({ actions.refresh() }) { Text("Refresh usage") }
  }
}

@Composable
private fun UsageDays(data: UsageResult) {
  AgentCard("Last 30 days") {
    Text("${data.days.sumOf { it.requests }} requests")
    AgentNote("${data.days.sumOf { it.inputTokens }} tokens in · ${data.days.sumOf { it.outputTokens }} out")
    data.days.sortedByDescending { it.day }.forEach { day ->
      HorizontalDivider()
      Text("${day.day} · ${day.requests} requests")
      AgentNote("${day.inputTokens} in · ${day.outputTokens} out")
    }
  }
}
