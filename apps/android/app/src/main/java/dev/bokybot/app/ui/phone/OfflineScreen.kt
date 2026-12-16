package dev.bokybot.app.ui.phone

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.bokybot.app.R

/**
 * Shown over the WebView when the Hub's page cannot load (offline, DNS, TLS, renderer crash)
 * or must not load (the Hub's identity key changed): Retry, the Phone Controls (notifications,
 * device control and the key review work without the page), or another Hub.
 */
@Composable
fun OfflineScreen(
  hubName: String,
  tlsError: Boolean,
  crashed: Boolean,
  keyChanged: Boolean = false,
  onRetry: () -> Unit,
  onOpenPhoneControls: () -> Unit,
  onSwitchHub: () -> Unit,
  modifier: Modifier = Modifier,
) {
  Surface(modifier = modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
    Column(
      modifier = Modifier.fillMaxSize().padding(horizontal = 32.dp),
      horizontalAlignment = Alignment.CenterHorizontally,
      verticalArrangement = Arrangement.Center,
    ) {
      Text(
        text =
          if (keyChanged) {
            stringResource(R.string.key_changed_title, hubName)
          } else {
            stringResource(R.string.offline_title, hubName)
          },
        style = MaterialTheme.typography.headlineSmall,
        textAlign = TextAlign.Center,
      )
      Spacer(Modifier.height(8.dp))
      Text(
        text =
          when {
            keyChanged -> stringResource(R.string.key_changed_body)
            tlsError -> stringResource(R.string.error_tls)
            crashed -> stringResource(R.string.page_crashed)
            else -> stringResource(R.string.offline_body)
          },
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        textAlign = TextAlign.Center,
      )
      Spacer(Modifier.height(24.dp))
      Button(onClick = onRetry, modifier = Modifier.fillMaxWidth()) { Text(stringResource(R.string.offline_retry)) }
      Spacer(Modifier.height(8.dp))
      OutlinedButton(onClick = onOpenPhoneControls, modifier = Modifier.fillMaxWidth()) {
        Text(stringResource(R.string.offline_open_controls))
      }
      TextButton(onClick = onSwitchHub) { Text(stringResource(R.string.offline_switch_hub)) }
    }
  }
}
