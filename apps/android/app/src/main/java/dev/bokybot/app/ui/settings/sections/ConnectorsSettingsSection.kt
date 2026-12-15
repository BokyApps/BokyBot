package dev.bokybot.app.ui.settings.sections

import android.content.ClipData
import android.content.ClipboardManager
import android.os.PersistableBundle
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import dev.bokybot.app.protocol.*
import dev.bokybot.app.ui.settings.SettingsController
import java.net.URLEncoder
import kotlinx.coroutines.delay
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

@Composable
fun ConnectorsSettingsSection(
  settings: SettingsController,
  bots: List<Bot>,
  hubOrigin: String?,
  onOpenExternalUrl: (String) -> Unit,
  onShowToast: (String) -> Unit,
) {
  val tabs = listOf("External Bot Apps", "MCP Servers", "Git Accounts", "Composio", "Mail & Calendar")
  key(hubOrigin) {
    AgentPanel(settings, onShowToast, tabs) { actions, tab ->
      val open: (String) -> Unit = { url ->
        val safe = webAddress(url, httpsOnly = true)
        if (safe == null) onShowToast("Can't open this sign-in link.") else onOpenExternalUrl(safe.toString())
      }
      when (tab) {
        0 -> ExternalApps(actions, bots, hubOrigin)
        1 -> McpServers(actions, open)
        2 -> GitAccounts(actions)
        3 -> ComposioApps(actions, open)
        else -> MailCalendar(actions)
      }
    }
  }
}

internal fun bridgeOrigin(value: String?): String? {
  val uri = webAddress(value.orEmpty().replaceFirst(Regex("^ws(s?)://"), "http$1://")) ?: return null
  val prefix = uri.rawPath.trimEnd('/').removeSuffix("/ws/client")
  return "${uri.scheme}://${uri.rawAuthority}$prefix"
}

internal fun webhookLabel(value: String): String =
  webAddress(value)?.let { "${it.scheme}://${it.rawAuthority}${it.rawPath}" } ?: "Webhook configured"

internal fun shellWord(value: String) = "'" + value.replace("'", "'\\''") + "'"

private class OneTimeSetup(val app: ExternalAppSummary, val token: String? = null, val secret: String? = null) {
  override fun toString() = "OneTimeSetup(<redacted>)"
}

@Composable
private fun ExternalApps(actions: AgentActions, bots: List<Bot>, origin: String?) {
  var editing by remember { mutableStateOf(false) }
  var current by remember { mutableStateOf<ExternalAppSummary?>(null) }
  var setup by remember { mutableStateOf<OneTimeSetup?>(null) }
  DisposableEffect(Unit) { onDispose { setup = null } }
  LifecycleEventEffect(Lifecycle.Event.ON_STOP) { setup = null }
  val names = bots.associate { it.id to it.name }
  AgentData(actions, load = { listBridgeApps().apps }) { apps ->
    Button({ current = null; editing = true }, enabled = apps.size < BridgeLimits.MAX_APPS && !actions.busy) {
      Text("Create external app")
    }
    if (apps.isEmpty()) AgentNote("Let another app talk to just the bots you choose.")
    apps.forEach { app ->
      key(app.id) {
        var test by remember(app.webhookUrl) { mutableStateOf<String?>(null) }
        AgentCard(app.name) {
          AgentRow {
            AgentBadge(if (app.enabled) "Enabled" else "Disabled")
            AgentNote("Created ${agentDate(app.createdAt)}")
          }
          if (app.botIds.isEmpty()) AgentNote("No bots allowed.")
          else AgentRow { app.botIds.forEach { AgentBadge(names[it] ?: "Unavailable bot") } }
          app.lastSeenAt?.let { AgentNote("Last seen ${agentDate(it)}") }
          app.webhookUrl?.let {
            Text(webhookLabel(it))
            AgentNote("${app.pendingOutboxCount} waiting for delivery · ${if (app.hasWebhookSecret) "Signed" else "Unsigned"}")
            test?.let { result -> AgentNote(result) }
          }
          AgentRow {
            OutlinedButton({ current = app; editing = true }) { Text("Edit") }
            if (app.webhookUrl != null) TextButton({
              actions.submit("Test webhook", refresh = false, sensitive = true, call = { testBridgeWebhook(app.id) }) {
                val status = it.status?.let { code -> " · HTTP $code" }.orEmpty()
                test = (if (it.ok) "Test delivered" else "Delivery failed") + "$status · ${it.latencyMs} ms"
              }
            }, enabled = app.enabled) { Text("Test webhook") }
          }
          AgentConfirm(actions, "Rotate token", "The current token for ${app.name} will stop working immediately.") {
            actions.submit("Rotate app token", sensitive = true, call = { rotateBridgeToken(app.id) }) {
              setup = OneTimeSetup(it.app, token = it.token)
            }
          }
          if (app.webhookUrl != null || app.hasWebhookSecret) {
            AgentConfirm(actions, "Rotate webhook secret", "Update the receiving app with the new signing secret.") {
              actions.submit("Rotate webhook secret", sensitive = true, call = { rotateBridgeWebhookSecret(app.id) }) {
                setup = OneTimeSetup(it.app, secret = it.webhookSecret)
              }
            }
          }
          AgentConfirm(actions, "Delete app", "Permanently revoke access for ${app.name} and stop deliveries?") {
            actions.submit("Delete external app", call = { deleteBridgeApp(app.id) })
          }
        }
      }
    }
  }
  if (editing) BridgeForm(actions, current, bots, { editing = false }) { setup = it }
  setup?.let { QuickSetup(actions, it, bridgeOrigin(origin)) { setup = null } }
}

@Composable
private fun BridgeForm(
  actions: AgentActions,
  app: ExternalAppSummary?,
  bots: List<Bot>,
  close: () -> Unit,
  show: (OneTimeSetup) -> Unit,
) {
  var name by remember { mutableStateOf(app?.name.orEmpty()) }
  var enabled by remember { mutableStateOf(app?.enabled ?: true) }
  var ids by remember { mutableStateOf(app?.botIds.orEmpty()) }
  var url by remember { mutableStateOf(app?.webhookUrl.orEmpty()) }
  var privateNetwork by remember { mutableStateOf(app?.allowPrivateWebhook == true) }
  var sign by remember { mutableStateOf(true) }
  val valid = url.isBlank() || webAddress(url) != null
  AgentDialog(actions, if (app == null) "Create external app" else "Edit external app", close) {
    AgentField("App name", name) { name = it.take(200) }
    if (app != null) AgentCheck("Enabled", enabled) { enabled = it }
    AgentNote("Only checked bots will be visible to this app.")
    bots.forEach { bot -> AgentCheck(bot.name, bot.id in ids) { ids = ids.toggle(bot.id) } }
    ids.filter { id -> bots.none { it.id == id } }.forEach { id ->
      AgentCheck("Unavailable bot · $id", true) { ids = ids - id }
    }
    if (ids.isEmpty()) AgentNote("This app won't have access to any bots.")
    if (ids.size > BridgeLimits.MAX_BOTS) AgentNote("Choose at most ${BridgeLimits.MAX_BOTS} bots.")
    AgentField("Webhook URL (optional)", url) { url = it }
    if (!valid) AgentNote("Enter an HTTP or HTTPS address without a username or password.")
    if (url.isNotBlank()) {
      AgentCheck("Allow delivery to my private network", privateNetwork) { privateNetwork = it }
      if (app == null) AgentCheck("Sign deliveries", sign) { sign = it }
      else if (!app.hasWebhookSecret) AgentNote("Rotate the webhook secret after saving to sign deliveries.")
    }
    Button({
      val allowPrivate = url.isNotBlank() && privateNetwork
      if (app == null) {
        val input = BridgeCreateInput(name.trim(), ids, webhookUrl = url.optional(),
          generateWebhookSecret = sign && url.isNotBlank(), allowPrivateWebhook = allowPrivate)
        actions.submit("Create external app", sensitive = true, call = { createBridgeApp(input) }) {
          close()
          show(OneTimeSetup(it.app, it.token, it.webhookSecret))
        }
      } else {
        val input = BridgeUpdateInput(app.id, name.trim(), ids, url.textPatch(), allowPrivate, enabled)
        actions.submit("Update external app", sensitive = true, call = { updateBridgeApp(input) }) { close() }
      }
    }, enabled = !actions.busy && valid && name.isNotBlank() && ids.size <= BridgeLimits.MAX_BOTS) {
      Text(if (app == null) "Create" else "Save")
    }
  }
}

@Composable
private fun QuickSetup(actions: AgentActions, setup: OneTimeSetup, origin: String?, hide: () -> Unit) {
  AgentDialog(actions, "Quick setup · ${setup.app.name}", hide, "Saved — hide credentials") {
    Text("Shown once. Save these somewhere private before closing.", color = MaterialTheme.colorScheme.error)
    if (origin == null) AgentNote("Hub address unavailable. Use the address you connected to.")
    else CopySetupField(actions, "Hub address", origin)
    setup.secret?.let {
      CopySetupField(actions, "Webhook signing secret", it)
      AgentNote("Verify X-BokyBot-Signature with HMAC-SHA256 over timestamp.body.")
    }
    setup.token?.let { token ->
      CopySetupField(actions, "Bearer token", token)
      if (origin != null) {
        val base = "$origin/api/bridge/v1"
        val header = "Authorization: Bearer $token"
        val config = buildJsonObject {
          putJsonObject("mcpServers") {
            putJsonObject("bokybot-${setup.app.slug}") {
              put("type", "http")
              put("url", "$base/mcp")
              putJsonObject("headers") { put("Authorization", "Bearer $token") }
            }
          }
        }
        CopySetupField(actions, "MCP configuration", config.toString())
        setup.app.botIds.firstOrNull()?.let { id ->
          val path = URLEncoder.encode(id, "UTF-8").replace("+", "%20")
          val body = buildJsonObject { put("text", "Hello"); put("wait", true) }
          AgentNote("This sends a message to the first allowed bot and waits for its reply.")
          val endpoint = shellWord("$base/bots/$path/messages")
          CopySetupField(actions, "Test with curl",
            "curl -sS -X POST $endpoint -H ${shellWord(header)} -H 'Content-Type: application/json' -d ${shellWord(body.toString())}")
        }
        CopySetupField(actions, "Live replies", "curl -N -H ${shellWord(header)} ${shellWord("$base/events")}")
      }
    }
  }
}

@Composable
private fun CopySetupField(actions: AgentActions, label: String, value: String) {
  val context = LocalContext.current
  AgentCard(label) {
    Text(value, style = MaterialTheme.typography.bodySmall)
    OutlinedButton({
      val copied = runCatching {
        val clip = ClipData.newPlainText(label, value)
        clip.description.extras = PersistableBundle().apply { putBoolean("android.content.extra.IS_SENSITIVE", true) }
        requireNotNull(context.getSystemService(ClipboardManager::class.java)).setPrimaryClip(clip)
      }.isSuccess
      actions.toast(if (copied) "Copied." else "Couldn't copy.")
    }) { Text("Copy $label") }
  }
}

@Composable
private fun McpServers(actions: AgentActions, open: (String) -> Unit) {
  var adding by remember { mutableStateOf(false) }
  AgentRow {
    Button({ adding = true }) { Text("Add server") }
    TextButton({ actions.refresh() }) { Text("Check sign-in") }
  }
  AgentData(actions, load = { listMcpServers() }) { data ->
    if (data.servers.isEmpty()) AgentNote("No servers connected.")
    data.servers.forEach { server ->
      key(server.id) {
        var tools by remember { mutableStateOf(false) }
        AgentCard(server.name) {
          AgentNote("${server.status.replace('_', ' ')} · ${server.toolCount} tools")
          AgentRow {
            TextButton({
              actions.submit("Sign in to server", sensitive = true, call = {
                signInMcpServer(McpSignInInput(id = server.id))
              }) { open(it.authorizeUrl) }
            }) { Text("Sign in") }
            TextButton({
              actions.submit("Refresh server", call = { refreshMcpServer(server.id) }) { actions.toast(it.server.status) }
            }) { Text("Refresh") }
            AgentConfirm(actions, "Remove", "Disconnect ${server.name}?") {
              actions.submit("Remove server", call = { removeMcpServer(server.id) })
            }
          }
          if (!server.tools.isNullOrEmpty()) {
            TextButton({ tools = !tools }) { Text(if (tools) "Hide tools" else "Show tools") }
            if (tools) server.tools.forEach { tool ->
              RiskChoice(tool.title.ifBlank { tool.name }, tool.risk, tool.locked == true) { risk ->
                actions.submit("Change tool access", call = { setMcpToolRisk(server.id, tool.name, risk) })
              }
            }
          }
        }
      }
    }
    if (adding) AgentDialog(actions, "Add MCP server", { adding = false }) {
      var kind by remember { mutableStateOf("custom") }
      val choices = data.catalogue.associateBy { it.id }
      AgentPick("Server", kind, listOf("custom") + choices.keys, { choices[it]?.name ?: it }) { kind = it }
      key(kind) {
        val tile = choices[kind]
        var address by remember { mutableStateOf("") }
        var token by remember { mutableStateOf("") }
        var client by remember { mutableStateOf(tile?.clientId.orEmpty()) }
        tile?.let { AgentNote(it.blurb) }
        AgentField(tile?.addressLabel?.optional() ?: "Server address", address) { address = it }
        AgentField(tile?.tokenLabel?.optional() ?: "Token (optional)", token, secret = true) { token = it }
        AgentField("Client ID (optional)", client) { client = it }
        Button({
          val input = McpServerAddInput(kind, address.trim(), token.optional(), client.optional())
          actions.submit("Add server", sensitive = true, call = { addMcpServer(input) }) {
            adding = false
            it.authorizeUrl?.let(open)
          }
        }, enabled = address.isNotBlank() && (tile?.tokenRequired != true || token.isNotBlank())) { Text("Add") }
        if (tile?.signIn != false) TextButton({
          val input = McpSignInInput(catalogue = kind, address = address.trim(), clientId = client.optional())
          actions.submit("Sign in to server", sensitive = true, call = { signInMcpServer(input) }) {
            adding = false
            open(it.authorizeUrl)
          }
        }, enabled = address.isNotBlank()) { Text("Sign in with browser") }
      }
    }
  }
}

@Composable
private fun RiskChoice(label: String, risk: String, locked: Boolean, change: (String) -> Unit) {
  if (locked) AgentNote("$label · $risk (locked)")
  else AgentCheck("Treat $label as read-only", risk == "read") { change(if (it) "read" else "write") }
}

@Composable
private fun GitAccounts(actions: AgentActions) {
  var editing by remember { mutableStateOf(false) }
  var account by remember { mutableStateOf<GitAccountView?>(null) }
  Button({ account = null; editing = true }) { Text("Add Git account") }
  AgentData(actions, load = { listGitAccounts().accounts }) { accounts ->
    if (accounts.isEmpty()) AgentNote("No Git accounts connected.")
    accounts.forEach { item ->
      key(item.id) {
        AgentCard(item.label) {
          AgentNote("${item.provider} · ${item.status}")
          Text(item.baseUrl)
          AgentRow {
            TextButton({ account = item; editing = true }) { Text("Edit") }
            TextButton({
              actions.submit("Test Git account", call = { testGitAccount(item.id) }) { actions.toast(it.account.status) }
            }) { Text("Test") }
            AgentConfirm(actions, "Remove", "Remove ${item.label} and its access to repositories?") {
              actions.submit("Remove Git account", call = { removeGitAccount(item.id) })
            }
          }
        }
      }
    }
  }
  if (editing) AgentDialog(actions, "Git account", { editing = false }) {
    val old = account
    var kind by remember { mutableStateOf(old?.provider ?: "github") }
    var label by remember { mutableStateOf(old?.label.orEmpty()) }
    var url by remember { mutableStateOf(old?.baseUrl.orEmpty()) }
    var token by remember { mutableStateOf("") }
    var user by remember { mutableStateOf(old?.username.orEmpty()) }
    var email by remember { mutableStateOf(old?.email.orEmpty()) }
    if (old == null) {
      AgentPick("Service", kind, listOf("github", "forgejo")) { kind = it }
      AgentField("Base URL", url) { url = it }
    }
    AgentField("Label", label) { label = it }
    AgentField(if (old == null) "Access token" else "New token (optional)", token, secret = true) { token = it }
    AgentField("Username", user) { user = it }
    AgentField("Email", email) { email = it }
    Button({
      val add = GitAccountAddInput(kind, label.trim(), token.trim(), url.optional(), user.optional(), email.optional(), true)
      val update = old?.let { GitAccountUpdateInput(it.id, label.trim(), token.optional(), user.textPatch(), email.textPatch(), true) }
      actions.submit("Save Git account", sensitive = true, call = {
        if (update == null) addGitAccount(add) else updateGitAccount(update)
      }) { editing = false }
    }, enabled = label.isNotBlank() && (old != null || token.isNotBlank()) &&
      (url.isBlank() && kind == "github" || webAddress(url) != null)) { Text("Save and test") }
  }
}

private val lockedComposioTools = setOf(
  "COMPOSIO_MULTI_EXECUTE_TOOL", "COMPOSIO_MANAGE_CONNECTIONS", "COMPOSIO_REMOTE_BASH_TOOL",
  "COMPOSIO_REMOTE_WORKBENCH", "COMPOSIO_PROXY_EXECUTE",
)

@Composable
private fun ComposioApps(actions: AgentActions, open: (String) -> Unit) {
  var refresh by remember { mutableStateOf(false) }
  AgentData(actions, load = { composioStatus(refresh).status }) { status ->
    if (!status.connected) {
      ConnectKey(actions, "Composio") { value ->
        actions.submit("Connect Composio", sensitive = true, call = { composioConnect(value) })
      }
      return@AgentData
    }
    AgentRow {
      AgentBadge(status.status ?: "Connected")
      TextButton({ refresh = true; actions.refresh() }) { Text("Refresh") }
      AgentConfirm(actions, "Disconnect", "Disconnect Composio and its linked apps?") {
        actions.submit("Disconnect Composio", call = { composioDisconnect() })
      }
    }
    AgentPick("Approval", status.approvalPreset ?: "ask_all", listOf("ask_all", "reads_auto"),
      { if (it == "ask_all") "Always ask" else "Allow reads automatically" }) {
      actions.submit("Change approvals", call = { composioSetPreset(it) })
    }
    val pending = status.links.any { it.status == "pending" || it.accounts.orEmpty().any { a -> a.status == "pending" } }
    LaunchedEffect(pending, actions.revision) {
      if (pending) {
        delay(5000)
        refresh = true
        actions.refresh()
      }
    }
    fun link(slug: String) {
      actions.submit("Link app", sensitive = true, call = { composioLink(slug) }) {
        refresh = true
        open(it.url)
      }
    }
    status.links.forEach { app ->
      key(app.toolkit) {
        AgentCard(app.name.ifBlank { app.toolkit }) {
          AgentBadge(app.status)
          app.accounts.orEmpty().forEach { account ->
            key(account.accountId) {
              var rename by remember { mutableStateOf(false) }
              val label = account.alias ?: account.label ?: account.email ?: account.accountId
              Text("$label · ${account.status}")
              AgentRow {
                TextButton({ rename = true }) { Text("Rename") }
                AgentConfirm(actions, "Unlink", "Disconnect $label?") {
                  actions.submit("Unlink account", call = { composioUnlink(app.toolkit, account.accountId) })
                }
              }
              if (rename) AgentDialog(actions, "Rename account", { rename = false }) {
                var alias by remember { mutableStateOf(account.alias.orEmpty()) }
                AgentField("Account name", alias) { alias = it }
                Button({
                  actions.submit("Rename account", call = {
                    composioRenameAccount(app.toolkit, account.accountId, alias.trim())
                  }) { rename = false }
                }, enabled = alias.isNotBlank()) { Text("Save") }
              }
            }
          }
          if (app.accounts.isNullOrEmpty()) AgentConfirm(actions, "Unlink", "Unlink ${app.name}?") {
            actions.submit("Unlink app", call = { composioUnlink(app.toolkit) })
          }
          TextButton({ link(app.toolkit) }) { Text("Link another account") }
          if (!app.tools.isNullOrEmpty()) {
            var show by remember { mutableStateOf(false) }
            TextButton({ show = !show }) { Text(if (show) "Hide tools" else "Review tools") }
            if (show) app.tools.forEach { tool ->
              RiskChoice(tool.name.ifBlank { tool.slug }, tool.risk, tool.slug in lockedComposioTools) { risk ->
                actions.submit("Change tool access", call = { composioSetToolRisk(tool.slug, risk) })
              }
            }
          }
        }
      }
    }
    var query by remember { mutableStateOf("") }
    var search by remember { mutableStateOf<String?>(null) }
    AgentField("Search apps", query) { query = it.take(80) }
    Button({ search = query.trim() }) { Text(if (query.isBlank()) "Browse apps" else "Search") }
    search?.let { term ->
      AgentData(actions, term, { composioToolkits(term).toolkits }) { tools ->
        if (tools.isEmpty()) AgentNote("No apps found.")
        tools.forEach { tool ->
          AgentCard(tool.name) {
            tool.description?.let { AgentNote(it) }
            OutlinedButton({ link(tool.slug) }) { Text("Link account") }
          }
        }
      }
    }
  }
}

@Composable
private fun ConnectKey(actions: AgentActions, name: String, connect: (String) -> Unit) {
  var open by remember { mutableStateOf(false) }
  OutlinedButton({ open = true }) { Text("Connect $name") }
  if (open) AgentDialog(actions, "Connect $name", { open = false }) {
    var value by remember { mutableStateOf("") }
    AgentField("API key", value, secret = true) { value = it }
    Button({ connect(value.trim()) }, enabled = value.isNotBlank() && !actions.busy) { Text("Connect") }
  }
}

@Composable
private fun MailCalendar(actions: AgentActions) {
  AgentData(actions, load = { agentMailStatus().status }) { status ->
    AgentCard("AgentMail") {
      if (status.connected) {
        AgentNote("${status.inboxes.size} inboxes · Manage inboxes in Bots.")
        AgentConfirm(actions, "Disconnect", "Disconnect AgentMail for your bots?") {
          actions.submit("Disconnect AgentMail", call = { agentMailDisconnect() })
        }
      } else ConnectKey(actions, "AgentMail") { value ->
        actions.submit("Connect AgentMail", sensitive = true, call = { agentMailConnect(value) })
      }
    }
  }
  AgentData(actions, load = { listConnectors() }) { data ->
    data.connectors.forEach { item ->
      key(item.id) {
        AgentCard(item.label.ifBlank { item.account }) {
          AgentNote("${item.kind} · ${item.status}")
          AgentRow {
            TextButton({
              actions.submit("Test connection", sensitive = true, call = { testConnector(item.id) }) {
                actions.toast(it.connector.status)
              }
            }) { Text("Test") }
            AgentConfirm(actions, "Disconnect", "Disconnect ${item.label}?") {
              actions.submit("Disconnect account", call = { disconnectConnector(item.id) })
            }
          }
        }
      }
    }
    data.catalogue.filter { it.kind == "email" || it.kind == "calendar" }.forEach { tile ->
      var form by remember { mutableStateOf(false) }
      AgentCard(tile.name) {
        AgentNote(tile.blurb)
        OutlinedButton({ form = true }) { Text("Connect ${tile.name}") }
      }
      if (form) AgentDialog(actions, tile.name, { form = false }) {
        var label by remember { mutableStateOf("") }
        var secret by remember { mutableStateOf("") }
        var manual by remember { mutableStateOf(false) }
        var incoming by remember { mutableStateOf("") }
        var outgoing by remember { mutableStateOf("") }
        var imap by remember { mutableStateOf("993") }
        var smtp by remember { mutableStateOf("465") }
        val mail = tile.kind == "email"
        tile.help?.let { AgentNote(it) }
        AgentField(if (mail) "Email address" else "Calendar name (optional)", label) { label = it }
        AgentField(if (mail) "App password" else "Private calendar URL", secret, secret = true) { secret = it }
        if (mail) AgentCheck("Enter server details", manual) { manual = it }
        if (manual) {
          AgentField("IMAP host", incoming) { incoming = it }
          AgentField("IMAP port", imap) { imap = it }
          AgentField("SMTP host", outgoing) { outgoing = it }
          AgentField("SMTP port", smtp) { smtp = it }
        }
        val valid = !manual || (incoming.isNotBlank() && outgoing.isNotBlank() &&
          imap.toIntOrNull() in 1..65535 && smtp.toIntOrNull() in 1..65535)
        Button({
          val advanced = if (manual) EmailServerSettings(incoming.trim(), imap.toInt(), outgoing.trim(), smtp.toInt()) else null
          val input = if (mail) ConnectorConnectInput.Email(label.trim(), secret, advanced)
          else ConnectorConnectInput.Calendar(secret.trim(), label.optional())
          actions.submit("Connect account", sensitive = true, call = { connectConnector(input) }) { form = false }
        }, enabled = valid && secret.isNotEmpty() && (!mail || '@' in label)) { Text("Connect") }
      }
    }
  }
}
