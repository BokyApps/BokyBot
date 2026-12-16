package dev.bokybot.app.ui.settings.sections

import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Logout
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import dev.bokybot.app.network.CreateInviteResult
import dev.bokybot.app.network.TotpBeginResult
import dev.bokybot.app.protocol.ApprovalModeValues
import dev.bokybot.app.protocol.NotificationPreferencesPatch
import dev.bokybot.app.protocol.User
import dev.bokybot.app.state.HubState
import dev.bokybot.app.ui.components.BotAvatarView
import dev.bokybot.app.ui.settings.*
import dev.bokybot.app.ui.theme.ThemeMode

@Composable
fun PeopleAndAccountSection(
  settings: SettingsController,
  hubState: HubState,
  isOwner: Boolean,
  online: Boolean,
  hubOrigin: String?,
  themeMode: ThemeMode,
  onSetThemeMode: (ThemeMode) -> Unit,
  chatFontScale: ChatFontScale,
  onSetChatFontScale: (ChatFontScale) -> Unit,
  onOpenExternalUrl: (String) -> Unit,
  onSignOut: (() -> Unit)?,
  onShowToast: (String) -> Unit,
  phoneNotifications: @Composable () -> Unit,
) {
  if (online) hubState.user?.let { Profile(it, isOwner, settings, onShowToast) }
  SettingsPanel("Appearance") {
    Text("Theme")
    Actions {
      ThemeMode.entries.forEach { mode ->
        Choice(if (mode == ThemeMode.SYSTEM) "System" else mode.label, themeMode == mode) { onSetThemeMode(mode) }
      }
    }
    Text("Chat font size · ${chatFontScale.label}")
    Actions {
      ChatFontScale.entries.forEach { size ->
        Choice(size.short, chatFontScale == size) { onSetChatFontScale(size) }
      }
    }
    Surface(shape = RoundedCornerShape(16.dp), color = MaterialTheme.colorScheme.primaryContainer) {
      val style = MaterialTheme.typography.bodyMedium
      Text(
        "Here’s how your messages will look.",
        Modifier.padding(12.dp),
        style = style.copy(fontSize = style.fontSize * chatFontScale.scale, lineHeight = style.lineHeight * chatFontScale.scale),
      )
    }
  }
  phoneNotifications()
  if (online) {
    Categories(settings, onShowToast)
    AccountSecurity(settings, hubOrigin, onOpenExternalUrl, onSignOut, onShowToast)
    AuthorizedAddresses(settings, onShowToast)
    if (isOwner) People(settings, hubState.user?.id, onShowToast)
  } else if (onSignOut != null) {
    OutlinedButton(onClick = onSignOut) { Text("Sign out on this phone") }
  }
}

@Composable
private fun Profile(user: User, isOwner: Boolean, settings: SettingsController, toast: (String) -> Unit) {
  val actions = rememberActions(settings, toast)
  var profile by remember(user) { mutableStateOf(user) }
  var pending by remember { mutableStateOf<String?>(null) }
  SettingsPanel(profile.displayName) {
    StatusPill(if (isOwner) "Hub owner" else "Member")
    Text("Avatar")
    Actions {
      for (name in listOf("boss", "coder", "researcher", "sysadmin")) {
        val avatar = "preset:$name"
        FilterChip(
          selected = profile.avatar == avatar,
          enabled = !actions.busy,
          onClick = {
            actions.run("Change your avatar", { settings.rpc().setAvatar(avatar) }) { profile = it.user }
          },
          leadingIcon = { BotAvatarView(avatar, name, size = 26.dp) },
          label = { Text(name.replaceFirstChar { it.uppercase() }) },
        )
      }
    }
    Text("Approval mode")
    Hint("Applies to the Hub and all devices you own. You can adjust each device separately.")
    ApprovalModePicker(profile.approvalMode ?: ApprovalModeValues.DEFAULT, !actions.busy) { pending = it }
    pending?.let { mode ->
      SettingsDialog("Switch to ${ApprovalModeValues.label(mode)}?", "Apply", { pending = null }, {
        pending = null
        actions.run("Change approval mode", { settings.rpc().setApprovalMode(mode) }) { profile = it.user }
      }, enabled = !actions.busy) {
        Text(approvalModeConfirmation(mode))
        Hint("This replaces the approval settings on every device you own.")
      }
    }
  }
}

@Composable
private fun Categories(settings: SettingsController, toast: (String) -> Unit) {
  val data = rememberPanel { settings.notificationPreferences() }
  val actions = rememberActions(settings, toast)
  LaunchedEffect(settings) {
    settings.liveNotificationPreferences.collect { updated ->
      if (!actions.busy) {
        data.state = SectionLoad.Ready(updated)
      }
    }
  }
  fun change(patch: NotificationPreferencesPatch) {
    actions.run("Change notification categories", { settings.setNotificationPreferences(patch) }) {
      data.state = SectionLoad.Ready(it)
    }
  }
  SettingsPanel("Notification categories") {
    Hint("Choose which updates this Hub sends you.")
    data.Show { prefs ->
      SettingSwitch("Bot messages", prefs.messages, !actions.busy) { change(NotificationPreferencesPatch(messages = it)) }
      SettingSwitch("Approval requests", prefs.approvals, !actions.busy) { change(NotificationPreferencesPatch(approvals = it)) }
      SettingSwitch("Errors", prefs.errors, !actions.busy) { change(NotificationPreferencesPatch(errors = it)) }
      SettingSwitch("Routines", prefs.routines, !actions.busy) { change(NotificationPreferencesPatch(routines = it)) }
      SettingSwitch("Completed tasks", prefs.tasks, !actions.busy) { change(NotificationPreferencesPatch(tasks = it)) }
    }
  }
}

@Composable
private fun AccountSecurity(
  settings: SettingsController,
  origin: String?,
  openUrl: (String) -> Unit,
  signOut: (() -> Unit)?,
  toast: (String) -> Unit,
) {
  val account = settings.account
  val auth = rememberPanel { account.state() }
  val keys = rememberPanel { account.passkeys() }
  val actions = rememberActions(settings, toast)
  var password by remember { mutableStateOf(false) }
  var setup by remember { mutableStateOf<TotpBeginResult?>(null) }
  DisposableEffect(Unit) { onDispose { setup = null } }
  LifecycleEventEffect(Lifecycle.Event.ON_STOP) { setup = null }
  SettingsPanel("Account security") {
    OutlinedButton(onClick = { password = true }) { Text("Change password") }
    auth.Show { state ->
      when (state.totp) {
        true -> StatusPill("Two-factor authentication on")
        false -> {
          Hint("Protect your account with a second sign-in step.")
          OutlinedButton(enabled = !actions.busy, onClick = {
            actions.run("Set up two-factor authentication", { account.totpBegin() }) { setup = it }
          }) { Text("Set up 2FA") }
        }
        null -> Hint("Two-factor status unavailable.")
      }
    }
    HorizontalDivider()
    Text("Passkeys", style = MaterialTheme.typography.titleSmall)
    keys.Show { passkeys ->
      if (passkeys.isEmpty()) Hint("No passkeys yet.")
      passkeys.forEach { passkey ->
        key(passkey.id) {
          val label = passkey.label?.takeIf { it.isNotBlank() } ?: "Passkey"
          Text(label)
          Hint("Created ${settingsDate(passkey.createdAt)} · Last used ${settingsDate(passkey.lastUsedAt)}")
          ConfirmAction("Remove passkey", "You won’t be able to sign in with $label again.", !actions.busy) {
            actions.run("Remove passkey", { account.removePasskey(passkey.id) }) { keys.reload() }
          }
        }
      }
    }
    if (origin != null) {
      OutlinedButton(onClick = { openUrl("${origin.trimEnd('/')}/#settings/people") }) {
        Text("Add passkey in browser")
      }
    }
    HorizontalDivider()
    if (signOut != null) {
      TextButton(onClick = signOut) {
        Icon(Icons.AutoMirrored.Outlined.Logout, contentDescription = null)
        Text("Sign out on this phone", Modifier.padding(start = 8.dp))
      }
      ConfirmAction("Sign out everywhere", "This ends all sessions on this Hub, including this phone.", !actions.busy) {
        actions.run("Sign out everywhere", { account.logoutEverywhere() }) { signOut() }
      }
    }
  }
  if (password) PasswordDialog(settings, toast) { password = false }
  setup?.let { seed ->
    var code by remember { mutableStateOf("") }
    SettingsDialog("Set up 2FA", "Verify", { setup = null }, {
      val digits = code
      code = ""
      actions.run("Enable two-factor authentication", { account.totpEnable(digits) }) {
        setup = null
        auth.reload()
        toast("Two-factor authentication is on")
      }
    }, enabled = code.length == 6 && !actions.busy) {
      Text("Enter this key in your authenticator app. It’s shown only during setup.")
      Text(seed.secret)
      CopyValue("Copy setup key", seed.secret)
      CopyValue("Copy authenticator link", seed.uri)
      SettingField("6-digit code", code, sensitive = true, numeric = true) { code = authenticatorDigits(it) }
      actions.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    }
  }
}

@Composable
private fun PasswordDialog(settings: SettingsController, toast: (String) -> Unit, close: () -> Unit) {
  val actions = rememberActions(settings, toast)
  var current by remember { mutableStateOf("") }
  var next by remember { mutableStateOf("") }
  var repeat by remember { mutableStateOf("") }
  SettingsDialog("Change password", "Save", close, {
    val old = current
    val replacement = next
    current = ""
    next = ""
    repeat = ""
    actions.run("Change your password", { settings.account.changePassword(old, replacement) }) {
      close()
      toast("Password changed")
    }
  }, enabled = !actions.busy && current.isNotEmpty() && next.isNotEmpty() && next == repeat) {
    SettingField("Current password", current, sensitive = true) { current = it }
    SettingField("New password", next, sensitive = true) { next = it }
    SettingField("Confirm new password", repeat, sensitive = true) { repeat = it }
    if (repeat.isNotEmpty() && next != repeat) Hint("The new passwords don’t match.")
    actions.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
  }
}

@Composable
private fun AuthorizedAddresses(settings: SettingsController, toast: (String) -> Unit) {
  val data = rememberPanel { settings.rpc().agentMailStatus().status.addresses }
  val actions = rememberActions(settings, toast)
  var address by remember { mutableStateOf("") }
  SettingsPanel("Authorized email addresses") {
    Hint("Verify the addresses your bots can send mail from.")
    data.Show { addresses ->
      addresses.forEach { entry ->
        key(entry.id) {
          HorizontalDivider()
          Text(entry.address)
          StatusPill(if (entry.verified) "Verified" else "Pending")
          if (!entry.verified) {
            var code by remember { mutableStateOf("") }
            SettingField("Verification code", code, sensitive = true) { code = it }
            OutlinedButton(enabled = !actions.busy && code.isNotBlank(), onClick = {
              val proof = code.trim()
              code = ""
              actions.run("Verify email", { settings.rpc().agentMailAddressVerify(entry.id, proof) }) { data.reload() }
            }) { Text("Verify") }
          }
          ConfirmAction("Remove address", "Stop using ${entry.address} for outgoing mail?", !actions.busy) {
            actions.run("Remove address", { settings.rpc().agentMailAddressRemove(entry.id) }) { data.reload() }
          }
        }
      }
      SettingField("Email address", address) { address = it }
      OutlinedButton(enabled = !actions.busy && '@' in address, onClick = {
        val email = address.trim()
        actions.run("Add address", { settings.rpc().agentMailAddressAdd(email) }) {
          address = ""
          data.reload()
        }
      }) { Text("Add address") }
    }
  }
}

@Composable
private fun People(settings: SettingsController, self: String?, toast: (String) -> Unit) {
  val account = settings.account
  val members = rememberPanel { account.members() }
  val invites = rememberPanel { account.invites() }
  val actions = rememberActions(settings, toast)
  var created by remember { mutableStateOf<CreateInviteResult?>(null) }
  DisposableEffect(Unit) { onDispose { created = null } }
  LifecycleEventEffect(Lifecycle.Event.ON_STOP) { created = null }
  SettingsPanel("People") {
    members.Show { people ->
      people.forEach { member ->
        key(member.userId) {
          Text(member.loginName)
          Actions {
            StatusPill(if (member.role == "owner") "Hub owner" else "Member")
            if (member.disabled) StatusPill("Disabled")
          }
          if (member.role != "owner" && member.userId != self) {
            val label = if (member.disabled) "Enable" else "Disable"
            ConfirmAction(label, "$label Hub access for ${member.loginName}?", !actions.busy) {
              actions.run("$label member", { account.setMemberDisabled(member.userId, !member.disabled) }) {
                members.reload()
              }
            }
          }
          HorizontalDivider()
        }
      }
    }
    Text("Invites", style = MaterialTheme.typography.titleSmall)
    OutlinedButton(enabled = !actions.busy, onClick = {
      actions.run("Create invite", { account.createInvite() }) {
        created = it
        invites.reload()
      }
    }) { Text("Create invite") }
    invites.Show { items ->
      if (items.isEmpty()) Hint("No invites yet.")
      items.forEach { invite ->
        key(invite.inviteId) {
          StatusPill(invite.status.replaceFirstChar { it.uppercase() })
          Hint("Created ${settingsDate(invite.createdAt)} · Expires ${settingsDate(invite.expiresAt)}")
          if (invite.status == "open") {
            ConfirmAction("Revoke invite", "The invite link will stop working.", !actions.busy) {
              actions.run("Revoke invite", { account.revokeInvite(invite.inviteId) }) { invites.reload() }
            }
          }
        }
      }
    }
  }
  created?.let { invite ->
    val close = { created = null }
    SettingsDialog("Invite link", "Done", close, close, cancel = null) {
      Text("Copy this link now. It won’t be shown again.")
      Text(invite.link)
      CopyValue("Copy invite link", invite.link)
    }
  }
}

/** What switching to [mode] means, shown before the change is applied. */
internal fun approvalModeConfirmation(mode: String): String = when (ApprovalModeValues.normalize(mode)) {
  ApprovalModeValues.YOLO ->
    "Yolo runs everything with no approvals at all, even destructive and root commands."
  ApprovalModeValues.PARANOID -> "Bots ask you before running actions, with strict checks."
  else -> "Boss approves actions automatically, including destructive ones. You're asked only " +
    "when Boss thinks an action should be denied, with Boss's reason in plain English."
}
