package dev.bokybot.app.ui.onboarding

import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.bokybot.app.R
import dev.bokybot.app.ui.components.PixelAvatarRenderer

/**
 * First run: the only thing the app needs is the Hub's address. The Hub's own page (in the
 * WebView) then handles sign-in, including passkeys; that one session also powers phone
 * notifications and phone control.
 */
@Composable
fun OnboardingScreen(
  onConnect: (url: String, label: String) -> String?,
  onOpenPhoneControls: (() -> Unit)? = null,
  modifier: Modifier = Modifier,
) {
  var address by remember { mutableStateOf("") }
  var label by remember { mutableStateOf("") }
  var error by remember { mutableStateOf<String?>(null) }
  val avatar = remember { PixelAvatarRenderer.renderBitmap("preset:boss", 96).asImageBitmap() }

  val submit: () -> Unit = {
    if (address.isNotBlank()) {
      error = onConnect(address.trim(), label.trim())
    }
  }

  Scaffold(modifier = modifier.fillMaxSize()) { innerPadding ->
    Column(
      modifier =
        Modifier
          .fillMaxSize()
          .padding(innerPadding)
          .imePadding()
          .verticalScroll(rememberScrollState())
          .padding(horizontal = 24.dp, vertical = 32.dp),
      horizontalAlignment = Alignment.CenterHorizontally,
      verticalArrangement = Arrangement.Center,
    ) {
      Image(
        bitmap = avatar,
        contentDescription = null,
        filterQuality = FilterQuality.None,
        modifier = Modifier.size(76.dp).clip(RoundedCornerShape(16.dp)),
      )
      Spacer(Modifier.height(20.dp))
      Text(
        text = stringResource(R.string.onboarding_title),
        style = MaterialTheme.typography.headlineSmall,
        fontWeight = FontWeight.Bold,
        textAlign = TextAlign.Center,
      )
      Spacer(Modifier.height(8.dp))
      Text(
        text = stringResource(R.string.onboarding_body),
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        textAlign = TextAlign.Center,
      )
      Spacer(Modifier.height(28.dp))
      OutlinedTextField(
        value = address,
        onValueChange = {
          address = it
          error = null
        },
        label = { Text(stringResource(R.string.hub_address)) },
        placeholder = { Text(stringResource(R.string.hub_hint)) },
        singleLine = true,
        isError = error != null,
        supportingText = error?.let { message -> { Text(message) } },
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Next),
        modifier = Modifier.fillMaxWidth(),
      )
      Spacer(Modifier.height(12.dp))
      OutlinedTextField(
        value = label,
        onValueChange = { label = it },
        label = { Text(stringResource(R.string.hub_name)) },
        singleLine = true,
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
        keyboardActions = KeyboardActions(onDone = { submit() }),
        modifier = Modifier.fillMaxWidth(),
      )
      Spacer(Modifier.height(24.dp))
      Button(
        onClick = submit,
        enabled = address.isNotBlank(),
        modifier = Modifier.fillMaxWidth().height(50.dp),
      ) {
        Text(stringResource(R.string.onboarding_connect))
      }
      if (onOpenPhoneControls != null) {
        Spacer(Modifier.height(8.dp))
        TextButton(onClick = onOpenPhoneControls) { Text(stringResource(R.string.offline_open_controls)) }
      }
    }
  }
}
