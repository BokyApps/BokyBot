package dev.bokybot.app.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import dev.bokybot.app.core.Hub
import dev.bokybot.app.protocol.Bot
import dev.bokybot.app.rpc.ConnectionState
import kotlinx.coroutines.delay

@Composable
fun ConnectionBanner(
  state: ConnectionState,
  onSignIn: () -> Unit,
  onRetry: () -> Unit,
  onTrustNewKey: (String?) -> Unit,
  modifier: Modifier = Modifier,
) {
  var showTrustConfirm by remember { mutableStateOf(false) }
  val recovering = state == ConnectionState.Connecting || state == ConnectionState.Authenticating ||
    state is ConnectionState.Reconnecting || state is ConnectionState.Syncing
  var showRecovery by remember { mutableStateOf(false) }
  LaunchedEffect(recovering) {
    showRecovery = false
    if (recovering) {
      delay(1_800L)
      showRecovery = true
    }
  }
  // Keep the grace period across connect/auth/sync transitions and retry attempts.
  if (recovering && !showRecovery) return

  when (state) {
    ConnectionState.Live, ConnectionState.Disconnected -> Unit
    ConnectionState.Connecting, ConnectionState.Authenticating -> {
      Surface(
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        modifier = modifier.fillMaxWidth(),
      ) {
        Row(
          modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
          CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
          Text(
            text = if (state is ConnectionState.Connecting) "Connecting to Hub…" else "Authenticating…",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
          )
          TextButton(onClick = onRetry) { Text("Retry") }
        }
      }
    }
    is ConnectionState.Syncing -> {
      Surface(
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        modifier = modifier.fillMaxWidth(),
      ) {
        Row(
          modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
          CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
          Text(
            text = "Syncing messages…",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
          )
          TextButton(onClick = onRetry) { Text("Retry") }
        }
      }
    }
    is ConnectionState.Reconnecting -> {
      Surface(
        color = MaterialTheme.colorScheme.secondaryContainer,
        modifier = modifier.fillMaxWidth(),
      ) {
        Row(
          modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          Icon(
            imageVector = Icons.Outlined.Refresh,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSecondaryContainer,
            modifier = Modifier.size(18.dp),
          )
          Spacer(Modifier.width(10.dp))
          Text(
            text = "Reconnecting (attempt ${state.attempt})…",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSecondaryContainer,
            modifier = Modifier.weight(1f),
          )
          TextButton(onClick = onRetry) {
            Text("Retry")
          }
        }
      }
    }
    is ConnectionState.AuthRequired -> {
      Surface(
        color = MaterialTheme.colorScheme.tertiaryContainer,
        modifier = modifier.fillMaxWidth(),
      ) {
        Row(
          modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          Icon(
            imageVector = Icons.Outlined.Lock,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onTertiaryContainer,
            modifier = Modifier.size(20.dp),
          )
          Spacer(Modifier.width(12.dp))
          Column(modifier = Modifier.weight(1f)) {
            Text(
              text = "Sign in required",
              style = MaterialTheme.typography.labelLarge,
              color = MaterialTheme.colorScheme.onTertiaryContainer,
            )
            Text(
              text = "Sign in with passkey to connect to this Hub.",
              style = MaterialTheme.typography.bodySmall,
              color = MaterialTheme.colorScheme.onTertiaryContainer,
            )
          }
          Spacer(Modifier.width(8.dp))
          Button(onClick = onSignIn) {
            Text("Sign in")
          }
        }
      }
    }
    is ConnectionState.HubKeyChanged -> {
      Surface(
        color = MaterialTheme.colorScheme.errorContainer,
        modifier = modifier.fillMaxWidth(),
      ) {
        Column(modifier = Modifier.padding(16.dp)) {
          Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(
              imageVector = Icons.Outlined.WarningAmber,
              contentDescription = null,
              tint = MaterialTheme.colorScheme.error,
            )
            Spacer(Modifier.width(8.dp))
            Text(
              text = "Hub security key changed",
              style = MaterialTheme.typography.titleSmall,
              fontWeight = FontWeight.Bold,
              color = MaterialTheme.colorScheme.onErrorContainer,
            )
          }
          Spacer(Modifier.height(6.dp))
          Text(
            text = "This Hub presented a different identity key than the one pinned on first connect. Connection paused before sending your session token.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onErrorContainer,
          )
          Spacer(Modifier.height(6.dp))
          Text(
            text = "Pinned: ${state.pinnedKeyId.take(22)}…",
            style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
            color = MaterialTheme.colorScheme.onErrorContainer,
          )
          Text(
            text = "Offered: ${state.offeredKeyId?.take(22)?.plus("…") ?: "none"}",
            style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
            color = MaterialTheme.colorScheme.onErrorContainer,
          )
          Spacer(Modifier.height(10.dp))
          Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(
              colors = ButtonDefaults.buttonColors(
                containerColor = MaterialTheme.colorScheme.error,
                contentColor = MaterialTheme.colorScheme.onError,
              ),
              onClick = { showTrustConfirm = true },
            ) {
              Icon(Icons.Outlined.Key, contentDescription = null, modifier = Modifier.size(16.dp))
              Spacer(Modifier.width(6.dp))
              Text("Trust new key")
            }
          }
        }
      }
      if (showTrustConfirm) {
        AlertDialog(
          onDismissRequest = { showTrustConfirm = false },
          title = { Text("Trust new Hub key?") },
          text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
              Text("Only accept this if you intentionally reinstalled or rotated your Hub's identity key.")
              Text(
                text = "New key:\n${state.offeredKeyId ?: "(none)"}",
                style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
              )
            }
          },
          confirmButton = {
            Button(
              colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error),
              onClick = {
                showTrustConfirm = false
                onTrustNewKey(state.offeredKeyId)
              },
            ) {
              Text("Trust & reconnect")
            }
          },
          dismissButton = {
            TextButton(onClick = { showTrustConfirm = false }) { Text("Cancel") }
          },
        )
      }
    }
    is ConnectionState.UnsupportedProtocol -> {
      Surface(
        color = MaterialTheme.colorScheme.errorContainer,
        modifier = modifier.fillMaxWidth(),
      ) {
        Text(
          text = state.message,
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.onErrorContainer,
          modifier = Modifier.padding(16.dp),
        )
      }
    }
    ConnectionState.Closed -> Unit
  }
}

@Composable
fun AddHubDialog(
  onDismiss: () -> Unit,
  onAdd: (url: String, name: String, onError: (String?) -> Unit) -> Unit,
) {
  var url by remember { mutableStateOf("") }
  var name by remember { mutableStateOf("") }
  var error by remember { mutableStateOf<String?>(null) }

  AlertDialog(
    onDismissRequest = onDismiss,
    title = { Text("Add Hub") },
    text = {
      Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        OutlinedTextField(
          value = url,
          onValueChange = {
            url = it
            error = null
          },
          label = { Text("Hub address") },
          placeholder = { Text("https://bokybot.example.com") },
          singleLine = true,
          isError = error != null,
          supportingText = error?.let { msg -> { Text(msg) } },
          modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
          value = name,
          onValueChange = { name = it },
          label = { Text("Name (optional)") },
          singleLine = true,
          modifier = Modifier.fillMaxWidth(),
        )
      }
    },
    confirmButton = {
      Button(
        onClick = {
          onAdd(url, name) { err ->
            if (err != null) error = err else onDismiss()
          }
        },
      ) {
        Text("Add & Sign In")
      }
    },
    dismissButton = {
      TextButton(onClick = onDismiss) { Text("Cancel") }
    },
  )
}

@Composable
fun RenameHubDialog(
  hub: Hub,
  onDismiss: () -> Unit,
  onRename: (String) -> Boolean,
) {
  var name by remember(hub.id) { mutableStateOf(hub.name) }
  var error by remember { mutableStateOf<String?>(null) }
  AlertDialog(
    onDismissRequest = onDismiss,
    title = { Text("Rename Hub") },
    text = {
      OutlinedTextField(
        value = name,
        onValueChange = {
          name = it
          error = null
        },
        label = { Text("Name") },
        singleLine = true,
        isError = error != null,
        supportingText = error?.let { msg -> { Text(msg) } },
        modifier = Modifier.fillMaxWidth(),
      )
    },
    confirmButton = {
      Button(
        onClick = {
          if (onRename(name)) onDismiss() else error = "Enter a valid name"
        },
      ) {
        Text("Save")
      }
    },
    dismissButton = {
      TextButton(onClick = onDismiss) { Text("Cancel") }
    },
  )
}

@Composable
fun NewTopicDialog(
  bots: List<Bot>,
  initialBotId: String?,
  onDismiss: () -> Unit,
  onCreate: (botId: String, title: String?, extraBotIds: List<String>) -> Unit,
) {
  val leadFallback = bots.firstOrNull()?.id.orEmpty()
  var selectedBotId by remember { mutableStateOf(initialBotId ?: leadFallback) }
  var title by remember { mutableStateOf("") }
  val extraIds = remember { mutableStateListOf<String>() }

  AlertDialog(
    onDismissRequest = onDismiss,
    title = { Text("New topic") },
    text = {
      Column(
        modifier = Modifier.verticalScroll(rememberScrollState()),
        verticalArrangement = Arrangement.spacedBy(12.dp),
      ) {
        OutlinedTextField(
          value = title,
          onValueChange = { title = it },
          label = { Text("Topic title (optional)") },
          placeholder = { Text("New topic") },
          singleLine = true,
          modifier = Modifier.fillMaxWidth(),
        )
        Text("Lead bot", style = MaterialTheme.typography.labelLarge)
        bots.forEach { bot ->
          Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            OutlinedButton(
              onClick = {
                selectedBotId = bot.id
                extraIds.remove(bot.id)
              },
              modifier = Modifier.fillMaxWidth(),
            ) {
              Text(if (selectedBotId == bot.id) "✓ ${bot.name}" else bot.name)
            }
          }
        }
        val others = bots.filter { it.id != selectedBotId }
        if (others.isNotEmpty()) {
          Text("Additional group bots (optional)", style = MaterialTheme.typography.labelLarge)
          others.forEach { bot ->
            val checked = bot.id in extraIds
            Row(
              modifier = Modifier.fillMaxWidth(),
              verticalAlignment = Alignment.CenterVertically,
            ) {
              Checkbox(
                checked = checked,
                onCheckedChange = { isChecked ->
                  if (isChecked && extraIds.size < 7) extraIds.add(bot.id)
                  else extraIds.remove(bot.id)
                },
              )
              Text(bot.name, style = MaterialTheme.typography.bodyMedium)
            }
          }
        }
      }
    },
    confirmButton = {
      Button(
        enabled = selectedBotId.isNotEmpty(),
        onClick = {
          onCreate(selectedBotId, title.trim().ifEmpty { null }, extraIds.toList())
          onDismiss()
        },
      ) {
        Text("Create")
      }
    },
    dismissButton = {
      TextButton(onClick = onDismiss) { Text("Cancel") }
    },
  )
}

@Composable
fun GroupBotsDialog(
  bots: List<Bot>,
  leadBotId: String,
  currentParticipants: List<String>,
  onDismiss: () -> Unit,
  onSave: (List<String>) -> Unit,
) {
  val selected = remember {
    mutableStateListOf<String>().apply {
      addAll(currentParticipants.filter { it != leadBotId })
    }
  }
  AlertDialog(
    onDismissRequest = onDismiss,
    title = { Text("Group participants") },
    text = {
      Column(
        modifier = Modifier.verticalScroll(rememberScrollState()),
        verticalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        val leadName = bots.firstOrNull { it.id == leadBotId }?.name ?: leadBotId
        Text(
          text = "Lead bot: $leadName",
          style = MaterialTheme.typography.labelLarge,
          color = MaterialTheme.colorScheme.primary,
        )
        bots.filter { it.id != leadBotId }.forEach { bot ->
          val checked = bot.id in selected
          Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            Checkbox(
              checked = checked,
              onCheckedChange = { isChecked ->
                if (isChecked && selected.size < 7) selected.add(bot.id)
                else selected.remove(bot.id)
              },
            )
            Text(bot.name, style = MaterialTheme.typography.bodyMedium)
          }
        }
      }
    },
    confirmButton = {
      Button(
        onClick = {
          onSave(selected.toList())
          onDismiss()
        },
      ) {
        Text("Save")
      }
    },
    dismissButton = {
      TextButton(onClick = onDismiss) { Text("Cancel") }
    },
  )
}
