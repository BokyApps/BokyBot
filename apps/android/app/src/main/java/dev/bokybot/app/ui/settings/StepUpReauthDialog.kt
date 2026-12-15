package dev.bokybot.app.ui.settings

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue

@Composable
fun StepUpReauthDialog(
  prompt: StepUpPromptState,
  submitStepUpPassword: (String, String?) -> Unit,
  startStepUpPasskey: () -> Unit,
  cancelStepUp: () -> Unit,
) {
  var password by remember { mutableStateOf("") }
  var code by remember { mutableStateOf("") }
  var expanded by remember { mutableStateOf(false) }
  val needsCode = prompt.hasTotp || expanded
  fun clear() {
    password = ""
    code = ""
  }

  SettingsDialog(
    title = "Confirm it’s you",
    confirm = if (prompt.busy) "Checking…" else "Confirm",
    dismiss = { clear(); cancelStepUp() },
    submit = {
      submitStepUpPassword(password, code.takeIf { needsCode })
      clear()
    },
    enabled = !prompt.busy && password.isNotEmpty() && (!needsCode || code.length == 6),
  ) {
    Text(prompt.reason)
    prompt.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    SettingField("Password", password, sensitive = true) { password = it }
    if (needsCode) {
      SettingField("6-digit authenticator code", code, sensitive = true, numeric = true) {
        code = authenticatorDigits(it)
      }
    }
    if (!prompt.hasTotp) {
      TextButton(onClick = { expanded = !expanded; code = "" }) {
        Text(if (expanded) "Use password only" else "Use 6-digit authenticator code")
      }
    }
    OutlinedButton(enabled = !prompt.busy, onClick = { clear(); startStepUpPasskey() }) {
      Text("Confirm with passkey")
    }
  }
}
