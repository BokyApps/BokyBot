package dev.bokybot.app.ui.settings

import android.content.ClipData
import android.content.ClipboardManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PersistableBundle
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import dev.bokybot.app.protocol.ApprovalModeValues
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.SecureFlagPolicy
import java.text.DateFormat
import java.util.Date
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.isActive

internal fun settingsDate(time: Long?): String =
  if (time == null || time <= 0) "Never"
  else DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(time))

internal fun authenticatorDigits(input: String) = input.filter { it in '0'..'9' }.take(6)

@Composable
internal fun SettingsPanel(title: String, content: @Composable () -> Unit) {
  Surface(
    modifier = Modifier.fillMaxWidth(),
    shape = RoundedCornerShape(18.dp),
    color = MaterialTheme.colorScheme.surfaceContainerLow,
    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.6f)),
  ) {
    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
      Text(title, style = MaterialTheme.typography.titleMedium, color = MaterialTheme.colorScheme.primary)
      content()
    }
  }
}

@Composable
internal fun Hint(text: String) {
  Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
internal fun StatusPill(text: String) {
  Surface(shape = RoundedCornerShape(50), color = MaterialTheme.colorScheme.secondaryContainer) {
    Text(text, Modifier.padding(horizontal = 10.dp, vertical = 4.dp), style = MaterialTheme.typography.labelMedium)
  }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun Actions(content: @Composable () -> Unit) {
  FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) { content() }
}

@Composable
internal fun Choice(label: String, selected: Boolean, onSelect: () -> Unit) {
  FilterChip(selected = selected, onClick = onSelect, label = { Text(label) })
}

/**
 * The three approval modes (Paranoid / Auto / Yolo), each with its plain-English description.
 * [selected] may be a legacy name or null; it is normalized, and null shows no selection.
 */
@Composable
internal fun ApprovalModePicker(selected: String?, enabled: Boolean = true, onSelect: (String) -> Unit) {
  val current = ApprovalModeValues.normalize(selected)
  Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
    for (mode in ApprovalModeValues.ALL) {
      FilterChip(
        selected = current == mode,
        enabled = enabled,
        onClick = { onSelect(mode) },
        label = { Text(ApprovalModeValues.label(mode)) },
      )
      Hint(ApprovalModeValues.description(mode))
    }
  }
}

@Composable
internal fun SettingSwitch(label: String, checked: Boolean, enabled: Boolean = true, onChange: (Boolean) -> Unit) {
  Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
    Text(label, Modifier.weight(1f))
    Switch(checked = checked, enabled = enabled, onCheckedChange = onChange)
  }
}

@Composable
internal fun SettingField(
  label: String,
  value: String,
  sensitive: Boolean = false,
  multiline: Boolean = false,
  numeric: Boolean = false,
  onChange: (String) -> Unit,
) {
  OutlinedTextField(
    value = value,
    onValueChange = onChange,
    label = { Text(label) },
    modifier = Modifier.fillMaxWidth(),
    singleLine = !multiline,
    maxLines = if (multiline) 6 else 1,
    visualTransformation = if (sensitive) PasswordVisualTransformation() else VisualTransformation.None,
    keyboardOptions = KeyboardOptions(
      keyboardType = when {
        numeric && sensitive -> KeyboardType.NumberPassword
        numeric -> KeyboardType.Number
        sensitive -> KeyboardType.Password
        else -> KeyboardType.Text
      },
    ),
  )
}

@Composable
internal fun SettingsDialog(
  title: String,
  confirm: String,
  dismiss: () -> Unit,
  submit: () -> Unit,
  enabled: Boolean = true,
  cancel: String? = "Cancel",
  content: @Composable () -> Unit,
) {
  AlertDialog(
    properties = DialogProperties(securePolicy = SecureFlagPolicy.SecureOn),
    onDismissRequest = dismiss,
    title = { Text(title) },
    text = {
      Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        content()
      }
    },
    confirmButton = { Button(onClick = submit, enabled = enabled) { Text(confirm) } },
    dismissButton = { if (cancel != null) TextButton(onClick = dismiss) { Text(cancel) } },
  )
}

@Composable
internal fun ConfirmAction(label: String, message: String, enabled: Boolean = true, action: () -> Unit) {
  var asking by remember { mutableStateOf(false) }
  TextButton(onClick = { asking = true }, enabled = enabled) { Text(label) }
  if (asking) {
    SettingsDialog("$label?", label, { asking = false }, { asking = false; action() }) { Text(message) }
  }
}

@Composable
internal fun CopyValue(label: String, value: String, sensitive: Boolean = true) {
  val context = LocalContext.current.applicationContext
  var copied by remember { mutableStateOf(false) }
  TextButton(onClick = {
    val clipboard = context.getSystemService(ClipboardManager::class.java) ?: return@TextButton
    val clip = ClipData.newPlainText("BokyBot", value)
    if (sensitive) {
      val id = UUID.randomUUID().toString()
      clip.description.extras = PersistableBundle().apply {
        putBoolean("android.content.extra.IS_SENSITIVE", true)
        putString("boky.copy", id)
      }
      // Keep only the random marker in the timer. Never erase a subsequent copy.
      Handler(Looper.getMainLooper()).postDelayed({
        if (clipboard.primaryClipDescription?.extras?.getString("boky.copy") == id) {
          if (Build.VERSION.SDK_INT >= 28) clipboard.clearPrimaryClip()
          else clipboard.setPrimaryClip(ClipData.newPlainText("", ""))
        }
      }, 30_000L)
    }
    clipboard.setPrimaryClip(clip)
    copied = true
  }) { Text(if (copied) "Copied" else label) }
}

// Each resource loads independently so a missing Hub feature cannot hide unrelated controls.
internal class PanelData<T> {
  var state by mutableStateOf<SectionLoad<T>>(SectionLoad.Loading)
  var revision by mutableIntStateOf(0)
  fun reload() { revision++ }

  @Composable
  fun Show(content: @Composable (T) -> Unit) {
    when (val current = state) {
      is SectionLoad.Ready -> {
        if (current.refreshing) LinearProgressIndicator(Modifier.fillMaxWidth())
        content(current.value)
      }
      is SectionLoad.Failed -> {
        Hint(current.message)
        TextButton(onClick = ::reload) { Text("Try again") }
      }
      else -> LinearProgressIndicator(Modifier.fillMaxWidth())
    }
  }
}

@Composable
internal fun <T> rememberPanel(key: Any? = Unit, load: suspend () -> T): PanelData<T> {
  val panel = remember(key) { PanelData<T>() }
  LaunchedEffect(panel, panel.revision) {
    panel.state = panel.state.valueOrNull()?.let { SectionLoad.Ready(it, refreshing = true) } ?: SectionLoad.Loading
    panel.state = try {
      SectionLoad.Ready(load())
    } catch (e: CancellationException) {
      throw e
    } catch (e: Exception) {
      SectionLoad.Failed(settingsErrorText(e))
    }
  }
  return panel
}

// Step-up runs in the ViewModel. Ignore late responses and prevent retries after leaving the panel.
internal class SettingsActions(
  private val settings: SettingsController,
  private val scope: CoroutineScope,
  private val toast: (String) -> Unit,
) {
  var busy by mutableStateOf(false)
    private set
  var error by mutableStateOf<String?>(null)
    private set

  fun <T> run(reason: String, block: suspend () -> T, success: (T) -> Unit) {
    if (busy || !scope.isActive) return
    busy = true
    error = null
    settings.run(
      reason,
      {
        if (!scope.isActive) throw CancellationException()
        block()
      },
      onSuccess = {
        busy = false
        if (scope.isActive) success(it)
      },
      onError = {
        busy = false
        if (scope.isActive && it != StepUpCoordinator.CANCELLED) {
          error = it
          toast(it)
        }
      },
    )
  }
}

@Composable
internal fun rememberActions(settings: SettingsController, toast: (String) -> Unit): SettingsActions {
  val scope = rememberCoroutineScope()
  return remember(settings) { SettingsActions(settings, scope, toast) }
}
