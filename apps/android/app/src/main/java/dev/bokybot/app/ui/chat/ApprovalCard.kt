package dev.bokybot.app.ui.chat

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.outlined.Security
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.bokybot.app.protocol.Approval

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ApprovalCard(
  approval: Approval,
  deviceName: String?,
  onRespond: (approval: Approval, decision: String, scope: String) -> Unit,
  modifier: Modifier = Modifier,
  sourceLabel: String? = null,
  onOpenSource: (() -> Unit)? = null,
) {
  var showArgs by remember(approval.id) { mutableStateOf(false) }
  val isDestructive = approval.risk == "destructive"
  val allowAlwaysAllowed =
    approval.deviceId != null && !approval.privileged && approval.tool != "secret_write_file"

  val borderColor =
    if (isDestructive) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary

  Surface(
    shape = RoundedCornerShape(14.dp),
    color = MaterialTheme.colorScheme.surfaceContainerLow,
    modifier =
      modifier
        .fillMaxWidth()
        .border(1.5.dp, borderColor.copy(alpha = 0.7f), RoundedCornerShape(14.dp)),
  ) {
    Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
      if (sourceLabel != null) {
        ApprovalSourceChip(label = sourceLabel, onOpen = onOpenSource)
      }
      Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
        modifier = Modifier.fillMaxWidth(),
      ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
          Icon(
            imageVector = if (isDestructive) Icons.Outlined.WarningAmber else Icons.Outlined.Security,
            contentDescription = null,
            tint = borderColor,
            modifier = Modifier.size(18.dp),
          )
          Spacer(Modifier.width(8.dp))
          Text(
            text = approval.tool,
            style = MaterialTheme.typography.titleSmall.copy(fontFamily = FontFamily.Monospace),
            fontWeight = FontWeight.Bold,
          )
        }
        Surface(
          shape = RoundedCornerShape(6.dp),
          color =
            if (isDestructive) MaterialTheme.colorScheme.errorContainer
            else MaterialTheme.colorScheme.secondaryContainer,
        ) {
          Text(
            text = approval.risk,
            style = MaterialTheme.typography.labelSmall,
            color =
              if (isDestructive) MaterialTheme.colorScheme.onErrorContainer
              else MaterialTheme.colorScheme.onSecondaryContainer,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
          )
        }
      }

      if (approval.reason == "tainted" || approval.taintSources.isNotEmpty()) {
        Surface(
          shape = RoundedCornerShape(8.dp),
          color = MaterialTheme.colorScheme.errorContainer,
          modifier = Modifier.fillMaxWidth(),
        ) {
          val src = approval.taintSources.joinToString(", ").ifEmpty { "untrusted content" }
          Text(
            text = "Tainted run ($src): review carefully before approving.",
            style = MaterialTheme.typography.labelMedium,
            fontWeight = FontWeight.SemiBold,
            color = MaterialTheme.colorScheme.onErrorContainer,
            modifier = Modifier.padding(8.dp),
          )
        }
      }

      Text(
        text = approval.summary,
        style = MaterialTheme.typography.bodyMedium,
      )

      if (deviceName != null) {
        Text(
          text = "Device: $deviceName",
          style = MaterialTheme.typography.labelSmall,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
      }

      if (approval.args.isNotEmpty()) {
        Text(
          text = if (showArgs) "Hide arguments" else "Show arguments",
          style = MaterialTheme.typography.labelMedium,
          color = MaterialTheme.colorScheme.primary,
          modifier = Modifier.clickable { showArgs = !showArgs },
        )
        AnimatedVisibility(visible = showArgs) {
          Surface(
            shape = RoundedCornerShape(8.dp),
            color = MaterialTheme.colorScheme.surface,
            modifier = Modifier.fillMaxWidth(),
          ) {
            Text(
              text = approval.args.toString(),
              style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
              modifier = Modifier.padding(8.dp),
            )
          }
        }
      }

      Spacer(Modifier.height(2.dp))

      FlowRow(
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        OutlinedButton(onClick = { onRespond(approval, "deny", "once") }) {
          Text("Deny")
        }
        Button(
          colors =
            if (isDestructive) {
              ButtonDefaults.buttonColors(
                containerColor = MaterialTheme.colorScheme.error,
                contentColor = MaterialTheme.colorScheme.onError,
              )
            } else {
              ButtonDefaults.buttonColors()
            },
          onClick = { onRespond(approval, "approve", "once") },
        ) {
          Text("Allow once")
        }
        if (allowAlwaysAllowed) {
          TextButton(onClick = { onRespond(approval, "approve", "always_device") }) {
            Text("Allow always")
          }
        }
        if (approval.tool == "vault_fill_card") {
          TextButton(onClick = { onRespond(approval, "self_entry", "once") }) {
            Text("Enter myself")
          }
        }
      }
    }
  }
}

/**
 * The compact row on a card mirrored into a bot's main chat that names where it came from
 * ("From task: …" / "From thread: …"); tapping it opens that thread when [onOpen] is set.
 */
@Composable
private fun ApprovalSourceChip(label: String, onOpen: (() -> Unit)?) {
  Surface(
    shape = RoundedCornerShape(8.dp),
    color = MaterialTheme.colorScheme.tertiaryContainer,
    modifier =
      Modifier
        .fillMaxWidth()
        .then(
          if (onOpen != null) {
            Modifier.clickable(onClickLabel = "Open", role = Role.Button, onClick = onOpen)
          } else {
            Modifier
          },
        ),
  ) {
    Row(
      verticalAlignment = Alignment.CenterVertically,
      modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
    ) {
      Text(
        text = label,
        style = MaterialTheme.typography.labelMedium,
        fontWeight = FontWeight.SemiBold,
        color = MaterialTheme.colorScheme.onTertiaryContainer,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.weight(1f),
      )
      if (onOpen != null) {
        Spacer(Modifier.width(6.dp))
        Text(
          text = "Open",
          style = MaterialTheme.typography.labelMedium,
          color = MaterialTheme.colorScheme.onTertiaryContainer,
        )
        Icon(
          imageVector = Icons.AutoMirrored.Outlined.KeyboardArrowRight,
          contentDescription = null,
          tint = MaterialTheme.colorScheme.onTertiaryContainer,
          modifier = Modifier.size(16.dp),
        )
      }
    }
  }
}
