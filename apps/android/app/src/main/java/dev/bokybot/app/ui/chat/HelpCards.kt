package dev.bokybot.app.ui.chat

import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.DesktopWindows
import androidx.compose.material.icons.outlined.Language
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import dev.bokybot.app.core.DeepLink
import dev.bokybot.app.protocol.BrowserHelp
import dev.bokybot.app.protocol.DesktopHelp
import kotlin.math.ceil

@Composable
fun BrowserHelpCard(
  help: BrowserHelp,
  botName: String?,
  hubOrigin: String?,
  onOpenExternalUrl: (String) -> Unit,
  onFinish: (helpId: String, outcome: String) -> Unit,
  modifier: Modifier = Modifier,
) {
  val mins = ceil(((help.expiresAt - System.currentTimeMillis()).coerceAtLeast(0L)) / 60_000.0).toInt()
  val bot = botName ?: "The bot"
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
        Icon(Icons.Outlined.Language, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(18.dp))
        Spacer(Modifier.width(8.dp))
        Text(
          text = "$bot needs your help on ${help.host}",
          style = MaterialTheme.typography.titleSmall,
          fontWeight = FontWeight.SemiBold,
        )
      }
      if (help.reason.isNotBlank()) {
        Text(text = help.reason, style = MaterialTheme.typography.bodyMedium)
      }
      Text(
        text = "$mins min left · opens in browser (Custom Tab)",
        style = MaterialTheme.typography.labelSmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
      )
      Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        if (hubOrigin != null) {
          val frag = DeepLink.conversation(help.conversationId)
          val target = if (frag != null) "$hubOrigin/#$frag" else hubOrigin
          Button(onClick = { onOpenExternalUrl(target) }) {
            Icon(Icons.AutoMirrored.Outlined.OpenInNew, contentDescription = null, modifier = Modifier.size(16.dp))
            Spacer(Modifier.width(6.dp))
            Text("Take over")
          }
        }
        OutlinedButton(onClick = { onFinish(help.id, "done") }) {
          Text("Done")
        }
        OutlinedButton(onClick = { onFinish(help.id, "cancel") }) {
          Text("Cancel")
        }
      }
    }
  }
}

@Composable
fun DesktopHelpCard(
  help: DesktopHelp,
  botName: String?,
  hubOrigin: String?,
  onOpenExternalUrl: (String) -> Unit,
  onFinish: (helpId: String, outcome: String) -> Unit,
  modifier: Modifier = Modifier,
) {
  val mins = ceil(((help.expiresAt - System.currentTimeMillis()).coerceAtLeast(0L)) / 60_000.0).toInt()
  val bot = botName ?: "The bot"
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
        Icon(Icons.Outlined.DesktopWindows, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(18.dp))
        Spacer(Modifier.width(8.dp))
        Text(
          text = "$bot needs you on the desktop",
          style = MaterialTheme.typography.titleSmall,
          fontWeight = FontWeight.SemiBold,
        )
      }
      if (help.reason.isNotBlank()) {
        Text(text = help.reason, style = MaterialTheme.typography.bodyMedium)
      }
      Text(
        text = "$mins min left · opens desktop handover in browser",
        style = MaterialTheme.typography.labelSmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
      )
      Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        if (hubOrigin != null) {
          val frag = DeepLink.conversation(help.conversationId)
          val target = if (frag != null) "$hubOrigin/#$frag" else hubOrigin
          Button(onClick = { onOpenExternalUrl(target) }) {
            Icon(Icons.AutoMirrored.Outlined.OpenInNew, contentDescription = null, modifier = Modifier.size(16.dp))
            Spacer(Modifier.width(6.dp))
            Text("Open desktop")
          }
        }
        OutlinedButton(onClick = { onFinish(help.id, "done") }) {
          Text("Done")
        }
        OutlinedButton(onClick = { onFinish(help.id, "cancel") }) {
          Text("Cancel")
        }
      }
    }
  }
}
