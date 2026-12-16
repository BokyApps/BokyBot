package dev.bokybot.app.ui.settings.sections

import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.SecureFlagPolicy
import dev.bokybot.app.protocol.Patch
import dev.bokybot.app.rpc.HubSettingsRpcClient
import dev.bokybot.app.ui.settings.SectionLoad
import dev.bokybot.app.ui.settings.SettingsController
import dev.bokybot.app.ui.settings.settingsErrorText
import java.net.URI
import java.text.DateFormat
import java.util.Date
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive

internal fun String.optional() = trim().ifEmpty { null }

internal fun String.textPatch(): Patch<String> = optional()?.let { Patch.Set(it) } ?: Patch.Clear

internal fun List<String>.toggle(id: String) = if (id in this) this - id else this + id

internal fun agentDate(millis: Long): String =
  if (millis <= 0) "Unknown" else DateFormat.getDateInstance().format(Date(millis))

internal fun webAddress(value: String, httpsOnly: Boolean = false): URI? =
  runCatching { URI(value.trim()) }.getOrNull()?.takeIf {
    (it.scheme == "https" || (!httpsOnly && it.scheme == "http")) &&
      it.host != null && it.rawUserInfo == null && it.port != 0 && it.port <= 65535
  }

// Keep writes single-flight across confirmations and step-up retries. A late reply must
// never open a dialog (especially one containing credentials) on a different screen.
internal class AgentActions(
  val settings: SettingsController,
  val toast: (String) -> Unit,
) {
  var active = true
  var revision by mutableIntStateOf(0)
    private set
  var busy by mutableStateOf(false)
    private set
  var error by mutableStateOf<String?>(null)

  fun refresh() { revision++ }

  fun <T> submit(
    reason: String,
    refresh: Boolean = true,
    sensitive: Boolean = false,
    call: suspend HubSettingsRpcClient.() -> T,
    done: (T) -> Unit = { toast("Saved.") },
  ) {
    if (busy || !active) return
    busy = true
    error = null
    settings.run(
      reason,
      {
        check(active)
        settings.rpc().call()
      },
      onSuccess = {
        if (active) {
          busy = false
          if (refresh) refresh()
          done(it)
        }
      },
      onError = {
        if (active) {
          busy = false
          error = if (sensitive && it != "Cancelled.") "Couldn't finish. Check the details and try again." else it
          toast(error.orEmpty())
        }
      },
    )
  }
}

@Composable
internal fun AgentPanel(
  settings: SettingsController,
  onShowToast: (String) -> Unit,
  tabs: List<String> = emptyList(),
  initialTab: Int = 0,
  content: @Composable (AgentActions, Int) -> Unit,
) {
  val toast by rememberUpdatedState(onShowToast)
  var tab by remember(settings, initialTab) { mutableIntStateOf(initialTab) }
  key(settings, tab) {
    val actions = remember { AgentActions(settings) { toast(it) } }
    DisposableEffect(actions) { onDispose { actions.active = false } }
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
      if (tabs.isNotEmpty()) AgentTabs(tabs, tab) { if (!actions.busy) tab = it }
      if (actions.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
      actions.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
      content(actions, tab)
    }
  }
}

@Composable
internal fun AgentTabs(labels: List<String>, selected: Int, select: (Int) -> Unit) {
  AgentRow {
    labels.forEachIndexed { index, label ->
      FilterChip(selected == index, { select(index) }, { Text(label) })
    }
  }
}

@Composable
internal fun AgentRow(content: @Composable RowScope.() -> Unit) {
  Row(
    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(8.dp),
    content = content,
  )
}

@Composable
internal fun AgentCard(title: String, open: (() -> Unit)? = null, content: @Composable ColumnScope.() -> Unit) {
  OutlinedCard(Modifier.fillMaxWidth().then(if (open == null) Modifier else Modifier.clickable { open() })) {
    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
      Text(title, style = MaterialTheme.typography.titleMedium)
      content()
    }
  }
}

@Composable
internal fun AgentNote(text: String) {
  Text(text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
internal fun AgentBadge(text: String) {
  Surface(shape = MaterialTheme.shapes.small, color = MaterialTheme.colorScheme.secondaryContainer) {
    Text(text, Modifier.padding(horizontal = 8.dp, vertical = 4.dp), style = MaterialTheme.typography.labelMedium)
  }
}

@Composable
internal fun AgentField(
  label: String,
  value: String,
  secret: Boolean = false,
  lines: Int = 1,
  change: (String) -> Unit,
) {
  OutlinedTextField(
    value, change, Modifier.fillMaxWidth(), label = { Text(label) },
    singleLine = lines == 1, minLines = lines,
    visualTransformation = if (secret) PasswordVisualTransformation() else VisualTransformation.None,
    keyboardOptions = if (secret) KeyboardOptions(keyboardType = KeyboardType.Password) else KeyboardOptions.Default,
  )
}

@Composable
internal fun AgentCheck(label: String, checked: Boolean, change: (Boolean) -> Unit) {
  Row(Modifier.fillMaxWidth().clickable { change(!checked) }, verticalAlignment = Alignment.CenterVertically) {
    Checkbox(checked, change)
    Text(label)
  }
}

@Composable
internal fun AgentPick(
  label: String,
  value: String,
  options: List<String>,
  display: (String) -> String = { it },
  select: (String) -> Unit,
) {
  var expanded by remember { mutableStateOf(false) }
  Box {
    OutlinedButton({ expanded = true }, enabled = options.isNotEmpty()) {
      Text("$label · ${display(value).ifBlank { "Choose" }}")
    }
    DropdownMenu(expanded, { expanded = false }) {
      options.distinct().forEach { option ->
        DropdownMenuItem(
          text = { Text(display(option)) },
          onClick = { expanded = false; select(option) },
        )
      }
    }
  }
}

@Composable
internal fun AgentDialog(
  actions: AgentActions,
  title: String,
  close: () -> Unit,
  dismiss: String = "Cancel",
  content: @Composable ColumnScope.() -> Unit,
) {
  val exit = { if (!actions.busy) { actions.error = null; close() } }
  Dialog(
    onDismissRequest = exit,
    properties = DialogProperties(securePolicy = SecureFlagPolicy.SecureOn),
  ) {
    Surface(shape = MaterialTheme.shapes.extraLarge) {
      Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text(title, style = MaterialTheme.typography.titleLarge)
        Column(
          Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()).fillMaxWidth(),
          verticalArrangement = Arrangement.spacedBy(10.dp),
          content = content,
        )
        if (actions.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        actions.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        TextButton(exit, enabled = !actions.busy, modifier = Modifier.align(Alignment.End)) { Text(dismiss) }
      }
    }
  }
}

@Composable
internal fun AgentConfirm(
  actions: AgentActions,
  label: String,
  question: String,
  enabled: Boolean = true,
  confirm: () -> Unit,
) {
  var asking by remember { mutableStateOf(false) }
  TextButton({ asking = true }, enabled = enabled && !actions.busy) {
    Text(label, color = if (enabled) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.outline)
  }
  if (asking) {
    AlertDialog(
      onDismissRequest = { asking = false },
      title = { Text("$label?") },
      text = { Text(question) },
      confirmButton = { TextButton({ asking = false; confirm() }) { Text(label) } },
      dismissButton = { TextButton({ asking = false }) { Text("Cancel") } },
    )
  }
}

// Independent reads let an older Hub reject one feature without hiding the others.
@Composable
internal fun <T : Any> AgentData(
  actions: AgentActions,
  key: Any? = Unit,
  load: suspend HubSettingsRpcClient.() -> T,
  content: @Composable (T) -> Unit,
) {
  var state by remember(actions, key) { mutableStateOf<SectionLoad<T>>(SectionLoad.Loading) }
  var retry by remember { mutableIntStateOf(0) }
  LaunchedEffect(actions, actions.revision, key, retry) {
    try {
      val value = actions.settings.rpc().load()
      currentCoroutineContext().ensureActive()
      state = SectionLoad.Ready(value)
    } catch (cancel: CancellationException) {
      throw cancel
    } catch (error: Exception) {
      state = SectionLoad.Failed(settingsErrorText(error))
    }
  }
  when (val result = state) {
    is SectionLoad.Ready -> content(result.value)
    is SectionLoad.Failed -> {
      AgentNote(result.message)
      TextButton({ retry++ }) { Text("Try again") }
    }
    else -> LinearProgressIndicator(Modifier.fillMaxWidth())
  }
}
