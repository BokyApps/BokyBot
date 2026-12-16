package dev.bokybot.app.ui.settings.sections

import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import dev.bokybot.app.protocol.ApprovalModeValues
import dev.bokybot.app.protocol.User
import dev.bokybot.app.ui.settings.*

internal const val APPROVAL_BRAIN_NOTE = "Antigravity can't be used as the Approval brain because automated " +
  "approval checks risk breaching Google's Terms of Service. Pick Claude Code, Codex, Grok, or an API brain instead."

@Composable
internal fun SecurityApprovalsSection(
  settings: SettingsController,
  user: User,
  isOwner: Boolean,
  toast: (String) -> Unit,
  onOpenBrains: () -> Unit,
) {
  SettingsPanel("Default approval mode") { ApprovalModeSettings(settings, user, toast) }
  SettingsPanel("Approval brain") {
    Hint("Automatic uses your ready eligible brains and skips Antigravity.")
    Hint(APPROVAL_BRAIN_NOTE)
    if (isOwner) OutlinedButton(onClick = onOpenBrains) { Text("Change in Brains") }
    else Hint("The Hub owner manages this setting.")
  }
}

@Composable
internal fun ApprovalModeSettings(settings: SettingsController, user: User, toast: (String) -> Unit) {
  val actions = rememberActions(settings, toast)
  var pending by remember { mutableStateOf<String?>(null) }
  Text("Approval mode")
  Hint("Applies to the Hub and all devices you own. You can adjust each device separately.")
  ApprovalModePicker(user.approvalMode ?: ApprovalModeValues.DEFAULT, !actions.busy) { pending = it }
  pending?.let { mode ->
    SettingsDialog("Switch to ${ApprovalModeValues.label(mode)}?", "Apply", { pending = null }, {
      pending = null
      actions.run("Change approval mode", { settings.rpc().setApprovalMode(mode) }) { pending = null }
    }, enabled = !actions.busy) {
      Text(approvalModeConfirmation(mode))
      Hint("This replaces the approval settings on every device you own.")
    }
  }
}

internal fun approvalModeConfirmation(mode: String): String = when (ApprovalModeValues.normalize(mode)) {
  ApprovalModeValues.YOLO ->
    "Yolo runs everything with no approvals at all, even destructive and root commands."
  ApprovalModeValues.PARANOID -> "Bots ask you before running actions, with strict checks."
  else -> ApprovalModeValues.description(ApprovalModeValues.AUTO)
}
