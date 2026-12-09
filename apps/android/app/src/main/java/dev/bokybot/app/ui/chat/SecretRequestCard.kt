package dev.bokybot.app.ui.chat

import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExposedDropdownMenuBox
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.MenuAnchorType
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import dev.bokybot.app.protocol.SecretRequest
import dev.bokybot.app.protocol.SecretUse
import dev.bokybot.app.protocol.VaultRequestForm
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

private data class ExpiryOption(val label: String, val seconds: Long?)

private val EXPIRY_OPTIONS = listOf(
  ExpiryOption("Always", null),
  ExpiryOption("10 min", 10L * 60L),
  ExpiryOption("1 hour", 60L * 60L),
  ExpiryOption("1 day", 24L * 60L * 60L),
  ExpiryOption("1 week", 7L * 24L * 60L * 60L),
)

@Composable
fun SecretRequestCard(
  request: SecretRequest,
  botName: String?,
  deviceName: String?,
  onSubmitPlain: (requestId: String, secret: String) -> Unit,
  onSubmitVault: (requestId: String, values: JsonObject, name: String?, expiresInSeconds: Long?) -> Unit,
  onCancel: (requestId: String) -> Unit,
  modifier: Modifier = Modifier,
) {
  if (request.status != "pending") {
    val outcomeText =
      when {
        request.use is SecretUse.Terminal && request.delivery == "submitting" ->
          "Typing password into sudo on device…"
        request.use is SecretUse.Terminal && request.delivery == "unknown" ->
          "The device didn't confirm whether it typed the password. Check the terminal before typing again."
        request.use is SecretUse.Terminal && request.delivery == "not_entered" ->
          "Nothing was typed: sudo was no longer waiting in that terminal."
        request.use is SecretUse.Sudo && request.delivery == "not_entered" ->
          "Not used: the run ended or the device was no longer eligible."
        else -> "Secret request ${request.status}."
      }
    Surface(
      shape = RoundedCornerShape(12.dp),
      color = MaterialTheme.colorScheme.surfaceContainerLow,
      modifier = modifier.fillMaxWidth(),
    ) {
      Text(
        text = outcomeText,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(12.dp),
      )
    }
    return
  }

  val item = request.item
  if (item != null) {
    VaultItemSecretCard(
      request = request,
      item = item,
      onSubmitVault = onSubmitVault,
      onCancel = onCancel,
      modifier = modifier,
    )
    return
  }

  var secretValue by remember(request.id) { mutableStateOf("") }
  var showSecret by remember(request.id) { mutableStateOf(false) }

  val who = botName ?: "A bot"
  val devLabel =
    when (val u = request.use) {
      is SecretUse.Terminal -> deviceName ?: "device ${u.deviceId}"
      is SecretUse.Sudo -> deviceName ?: "device ${u.deviceId}"
      is SecretUse.File -> deviceName ?: "device ${u.deviceId}"
      else -> null
    }

  val title =
    when (request.use) {
      is SecretUse.Sudo -> "$who asks for your sudo password on $devLabel."
      is SecretUse.Terminal -> "$who needs your sudo password on $devLabel"
      else -> "$who asks for a secret"
    }

  val whereText =
    when (val u = request.use) {
      is SecretUse.Provider -> {
        val target = u.host ?: u.preset ?: "configured provider"
        val label = u.name ?: u.preset
        "Added as an AI provider${if (label != null) " ($label)" else ""}. Sent only to $target."
      }
      is SecretUse.Http -> "Used by the Hub in requests to https://${u.host}. Sent nowhere else."
      is SecretUse.Store -> "Saved to ${u.backend} as ${u.name}."
      is SecretUse.File -> "Written to ${u.path} on $devLabel."
      SecretUse.Vault -> "Saved in your Secret Vault. Your bots use it without seeing it."
      is SecretUse.Terminal ->
        "Typed by $devLabel into sudo in its terminal, then Enter, only if sudo is waiting there. Not saved."
      is SecretUse.Sudo ->
        "Held in Hub memory for this run only; forgotten automatically when the run ends."
      is SecretUse.Unknown -> "Use: ${u.kind}"
    }

  Surface(
    shape = RoundedCornerShape(14.dp),
    color = MaterialTheme.colorScheme.surfaceContainerLow,
    modifier =
      modifier
        .fillMaxWidth()
        .border(1.5.dp, MaterialTheme.colorScheme.primary.copy(alpha = 0.7f), RoundedCornerShape(14.dp)),
  ) {
    Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
      Row(verticalAlignment = Alignment.CenterVertically) {
        Icon(
          imageVector = Icons.Outlined.Key,
          contentDescription = null,
          tint = MaterialTheme.colorScheme.primary,
          modifier = Modifier.size(18.dp),
        )
        Spacer(Modifier.width(8.dp))
        Text(
          text = title,
          style = MaterialTheme.typography.titleSmall,
          fontWeight = FontWeight.SemiBold,
        )
      }

      Text(text = whereText, style = MaterialTheme.typography.bodySmall)

      val terminalUse = request.use as? SecretUse.Terminal
      if (terminalUse?.command != null) {
        Text(
          text = "Command reported by device:",
          style = MaterialTheme.typography.labelSmall,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Surface(
          shape = RoundedCornerShape(8.dp),
          color = MaterialTheme.colorScheme.surface,
          modifier =
            Modifier
              .fillMaxWidth()
              .heightIn(max = 160.dp)
              .verticalScroll(rememberScrollState())
              .horizontalScroll(rememberScrollState()),
        ) {
          Text(
            text = terminalUse.command,
            style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
            modifier = Modifier.padding(8.dp),
          )
        }
      }

      if (request.tainted) {
        TaintWarningBox(request.taintSources)
      }

      if (request.purpose.isNotBlank()) {
        Surface(
          shape = RoundedCornerShape(8.dp),
          color = MaterialTheme.colorScheme.surface,
          modifier = Modifier.fillMaxWidth(),
        ) {
          Column(modifier = Modifier.padding(8.dp)) {
            Text(
              text = "Why the bot asks",
              style = MaterialTheme.typography.labelSmall,
              color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(text = request.purpose, style = MaterialTheme.typography.bodySmall)
          }
        }
      }

      OutlinedTextField(
        value = secretValue,
        onValueChange = { secretValue = it },
        label = { Text(request.label) },
        singleLine = true,
        visualTransformation =
          if (showSecret) VisualTransformation.None else PasswordVisualTransformation(),
        keyboardOptions =
          KeyboardOptions(
            keyboardType = KeyboardType.Password,
            autoCorrectEnabled = false,
          ),
        trailingIcon = {
          IconButton(onClick = { showSecret = !showSecret }) {
            Icon(
              imageVector = if (showSecret) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility,
              contentDescription = if (showSecret) "Hide" else "Show",
            )
          }
        },
        modifier = Modifier.fillMaxWidth(),
      )

      Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedButton(
          onClick = {
            secretValue = ""
            showSecret = false
            onCancel(request.id)
          },
        ) {
          Text("Cancel")
        }
        Button(
          enabled = secretValue.isNotEmpty(),
          onClick = {
            val value = secretValue
            secretValue = ""
            showSecret = false
            onSubmitPlain(request.id, value)
          },
        ) {
          Text("Submit")
        }
      }
    }
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun VaultItemSecretCard(
  request: SecretRequest,
  item: VaultRequestForm,
  onSubmitVault: (requestId: String, values: JsonObject, name: String?, expiresInSeconds: Long?) -> Unit,
  onCancel: (requestId: String) -> Unit,
  modifier: Modifier = Modifier,
) {
  var showSecrets by remember(request.id) { mutableStateOf(false) }
  var expiryExpanded by remember(request.id) { mutableStateOf(false) }
  var selectedExpiry by remember(request.id) { mutableStateOf(EXPIRY_OPTIONS[0]) }

  // API key fields
  var itemName by remember(request.id) { mutableStateOf(item.name ?: "API key") }
  var apiKey by remember(request.id) { mutableStateOf("") }

  // Login fields
  var username by remember(request.id) { mutableStateOf("") }
  var password by remember(request.id) { mutableStateOf("") }
  var totp by remember(request.id) { mutableStateOf("") }

  // Card fields
  var cardholder by remember(request.id) { mutableStateOf("") }
  var cardNumber by remember(request.id) { mutableStateOf("") }
  var expMonth by remember(request.id) { mutableStateOf("") }
  var expYear by remember(request.id) { mutableStateOf("") }
  var cvc by remember(request.id) { mutableStateOf("") }

  fun clearAll() {
    apiKey = ""
    username = ""
    password = ""
    totp = ""
    cardholder = ""
    cardNumber = ""
    expMonth = ""
    expYear = ""
    cvc = ""
    showSecrets = false
  }

  val canSubmit =
    when (item.type) {
      "api_key" -> apiKey.isNotEmpty() && itemName.isNotBlank()
      "login" -> username.isNotEmpty() || password.isNotEmpty()
      "card" -> cardNumber.isNotBlank() && expMonth.isNotBlank() && expYear.isNotBlank()
      else -> false
    }

  val whereText =
    when (item.type) {
      "api_key" -> {
        val hosts = item.hosts.joinToString(", ")
        if (hosts.isNotEmpty()) "API key sent only to $hosts." else "Saved privately in your Secret Vault."
      }
      "login" -> {
        val sites = item.sites.joinToString(", ") { it.host }
        if (sites.isNotEmpty()) "Login for $sites." else "Login saved privately in your Secret Vault."
      }
      else -> "Card saved privately in your Secret Vault."
    }

  Surface(
    shape = RoundedCornerShape(14.dp),
    color = MaterialTheme.colorScheme.surfaceContainerLow,
    modifier =
      modifier
        .fillMaxWidth()
        .border(1.5.dp, MaterialTheme.colorScheme.primary.copy(alpha = 0.7f), RoundedCornerShape(14.dp)),
  ) {
    Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
      Row(verticalAlignment = Alignment.CenterVertically) {
        Icon(Icons.Outlined.Key, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(18.dp))
        Spacer(Modifier.width(8.dp))
        Text(
          text = "Secret Vault (${item.type.replace('_', ' ')})",
          style = MaterialTheme.typography.titleSmall,
          fontWeight = FontWeight.SemiBold,
        )
      }
      Text(text = whereText, style = MaterialTheme.typography.bodySmall)

      if (request.tainted) {
        TaintWarningBox(request.taintSources)
      }

      when (item.type) {
        "api_key" -> {
          OutlinedTextField(
            value = itemName,
            onValueChange = { itemName = it },
            label = { Text("Name") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
          )
          OutlinedTextField(
            value = apiKey,
            onValueChange = { apiKey = it },
            label = { Text("API Key") },
            singleLine = true,
            visualTransformation = if (showSecrets) VisualTransformation.None else PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false),
            modifier = Modifier.fillMaxWidth(),
          )
        }
        "login" -> {
          OutlinedTextField(
            value = username,
            onValueChange = { username = it },
            label = { Text("Username") },
            singleLine = true,
            keyboardOptions = KeyboardOptions(autoCorrectEnabled = false),
            modifier = Modifier.fillMaxWidth(),
          )
          OutlinedTextField(
            value = password,
            onValueChange = { password = it },
            label = { Text("Password") },
            singleLine = true,
            visualTransformation = if (showSecrets) VisualTransformation.None else PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false),
            modifier = Modifier.fillMaxWidth(),
          )
          OutlinedTextField(
            value = totp,
            onValueChange = { totp = it },
            label = { Text("MFA secret / otpauth:// (optional)") },
            singleLine = true,
            visualTransformation = if (showSecrets) VisualTransformation.None else PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false),
            modifier = Modifier.fillMaxWidth(),
          )
        }
        "card" -> {
          OutlinedTextField(
            value = cardholder,
            onValueChange = { cardholder = it },
            label = { Text("Cardholder name") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
          )
          OutlinedTextField(
            value = cardNumber,
            onValueChange = { cardNumber = it },
            label = { Text("Card number") },
            singleLine = true,
            visualTransformation = if (showSecrets) VisualTransformation.None else PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number, autoCorrectEnabled = false),
            modifier = Modifier.fillMaxWidth(),
          )
          Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(
              value = expMonth,
              onValueChange = { expMonth = it },
              label = { Text("MM") },
              singleLine = true,
              keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
              modifier = Modifier.weight(1f),
            )
            OutlinedTextField(
              value = expYear,
              onValueChange = { expYear = it },
              label = { Text("YYYY") },
              singleLine = true,
              keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
              modifier = Modifier.weight(1f),
            )
            OutlinedTextField(
              value = cvc,
              onValueChange = { cvc = it },
              label = { Text("CVC") },
              singleLine = true,
              visualTransformation = if (showSecrets) VisualTransformation.None else PasswordVisualTransformation(),
              keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number, autoCorrectEnabled = false),
              modifier = Modifier.weight(1f),
            )
          }
        }
      }

      Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
        modifier = Modifier.fillMaxWidth(),
      ) {
        ExposedDropdownMenuBox(
          expanded = expiryExpanded,
          onExpandedChange = { expiryExpanded = it },
          modifier = Modifier.weight(1f),
        ) {
          OutlinedTextField(
            value = selectedExpiry.label,
            onValueChange = {},
            readOnly = true,
            label = { Text("Keep for") },
            trailingIcon = { ExposedDropdownMenuDefaults.TrailingIcon(expanded = expiryExpanded) },
            modifier = Modifier.menuAnchor(MenuAnchorType.PrimaryNotEditable).fillMaxWidth(),
          )
          ExposedDropdownMenu(
            expanded = expiryExpanded,
            onDismissRequest = { expiryExpanded = false },
          ) {
            EXPIRY_OPTIONS.forEach { option ->
              DropdownMenuItem(
                text = { Text(option.label) },
                onClick = {
                  selectedExpiry = option
                  expiryExpanded = false
                },
              )
            }
          }
        }
        Spacer(Modifier.width(8.dp))
        OutlinedButton(onClick = { showSecrets = !showSecrets }) {
          Text(if (showSecrets) "Hide" else "Show")
        }
      }

      Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedButton(
          onClick = {
            clearAll()
            onCancel(request.id)
          },
        ) {
          Text("Cancel")
        }
        Button(
          enabled = canSubmit,
          onClick = {
            val values =
              when (item.type) {
                "api_key" -> buildJsonObject {
                  put("type", "api_key")
                  put("key", apiKey)
                }
                "login" -> buildJsonObject {
                  put("type", "login")
                  if (username.isNotEmpty()) put("username", username)
                  if (password.isNotEmpty()) put("password", password)
                  if (totp.isNotEmpty()) put("totp", totp)
                }
                else -> buildJsonObject {
                  put("type", "card")
                  if (cardholder.isNotEmpty()) put("cardholderName", cardholder)
                  put("number", cardNumber.trim())
                  put("expMonth", expMonth.trim())
                  put("expYear", expYear.trim())
                  if (cvc.isNotBlank()) put("code", cvc.trim())
                }
              }
            val submittedName = if (item.type == "api_key") itemName.trim() else null
            val expSec = selectedExpiry.seconds
            clearAll()
            onSubmitVault(request.id, values, submittedName, expSec)
          },
        ) {
          Text("Submit")
        }
      }
    }
  }
}

@Composable
private fun TaintWarningBox(sources: List<String>) {
  val what = sources.joinToString(", ").ifEmpty { "untrusted content" }
  Surface(
    shape = RoundedCornerShape(8.dp),
    color = MaterialTheme.colorScheme.errorContainer,
    modifier = Modifier.fillMaxWidth(),
  ) {
    Text(
      text = "Warning: this request came after reading $what. Check where the value goes before submitting.",
      style = MaterialTheme.typography.labelMedium,
      fontWeight = FontWeight.Bold,
      color = MaterialTheme.colorScheme.onErrorContainer,
      modifier = Modifier.padding(8.dp),
    )
  }
}
