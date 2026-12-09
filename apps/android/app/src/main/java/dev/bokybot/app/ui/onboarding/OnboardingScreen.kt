package dev.bokybot.app.ui.onboarding

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.bokybot.app.ui.components.BotAvatarView

@Composable
fun OnboardingScreen(
  onConnectAndSignIn: (url: String, label: String, onError: (String?) -> Unit) -> Unit,
  modifier: Modifier = Modifier,
) {
  var address by remember { mutableStateOf("") }
  var label by remember { mutableStateOf("") }
  var error by remember { mutableStateOf<String?>(null) }

  val submit = {
    onConnectAndSignIn(address, label) { err ->
      error = err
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
      BotAvatarView(
        avatar = "preset:boss",
        name = "BokyBot",
        size = 76.dp,
      )
      Spacer(Modifier.height(20.dp))
      Text(
        text = "Connect your BokyBot Hub",
        style = MaterialTheme.typography.headlineSmall,
        fontWeight = FontWeight.Bold,
        textAlign = TextAlign.Center,
      )
      Spacer(Modifier.height(8.dp))
      Text(
        text = "Enter your Hub's address, then sign in securely with your passkey.",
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
        label = { Text("Hub address") },
        placeholder = { Text("https://bokybot.example.com") },
        singleLine = true,
        isError = error != null,
        supportingText = error?.let { msg -> { Text(msg) } },
        keyboardOptions =
          KeyboardOptions(
            keyboardType = KeyboardType.Uri,
            imeAction = ImeAction.Next,
          ),
        modifier = Modifier.fillMaxWidth(),
      )
      Spacer(Modifier.height(12.dp))
      OutlinedTextField(
        value = label,
        onValueChange = { label = it },
        label = { Text("Label (optional)") },
        placeholder = { Text("Home Hub") },
        singleLine = true,
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
        keyboardActions = KeyboardActions(onDone = { submit() }),
        modifier = Modifier.fillMaxWidth(),
      )
      Spacer(Modifier.height(24.dp))
      Button(
        onClick = submit,
        modifier =
          Modifier
            .fillMaxWidth()
            .height(50.dp),
      ) {
        Text("Connect & Sign In")
      }
    }
  }
}
