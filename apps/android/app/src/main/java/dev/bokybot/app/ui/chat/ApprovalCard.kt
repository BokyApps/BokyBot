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
import androidx.compose.material.icons.outlined.Security
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material.icons.outlined.Info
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
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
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

      bossWarning(approval)?.let { reason -> BossWarning(reason) }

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

/** Mirror protocol/boss-review.ts, including reasons persisted before the copy change. */
internal const val BOSS_REASON_HEADING = "Why the Approval brain thinks you should deny this"

internal enum class ApprovalReviewKind(val heading: String, vararg val leads: String) {
  UNAVAILABLE(
    "The Approval brain couldn't check this one",
    "The Approval brain wasn't available to review this automatically",
    "Boss couldn't review this high-impact action right now",
    "Boss wasn't available to review this automatically",
  ),
  NEEDS_CHECK(
    "The Approval brain leaves this one to you",
    "The Approval brain leaves this one to you",
    "Boss cannot approve this high-impact action",
    "Boss cannot reliably verify",
    "Boss leaves this one to you",
  ),
  UNCLEAR(
    "The Approval brain's answer was unclear",
    "The Approval brain's reply was unclear or incomplete",
    "Boss gave an unclear",
    "Boss's reply was unclear or incomplete",
  ),
  DENY(BOSS_REASON_HEADING),
}

internal fun approvalReviewKind(reason: String): ApprovalReviewKind {
  val text = reason.trimStart()
  return ApprovalReviewKind.entries.firstOrNull { kind -> kind.leads.any { text.startsWith(it) } }
    ?: ApprovalReviewKind.DENY
}

/**
 * Auto mode: Boss's plain-English reason for denying [approval], ready to show, or null when Boss
 * gave none (an ordinary ask). Like the web card's `visible()`, every character that could hide or
 * reorder text (controls, format and bidi marks, separators other than a plain space, variation
 * selectors, blank fillers) is shown escaped, so a reason can't hide text from the person.
 */
internal fun bossWarning(approval: Approval): String? {
  val reason = approval.bossReason?.trim().orEmpty()
  if (reason.isEmpty()) return null
  val out = StringBuilder()
  var i = 0
  while (i < reason.length) {
    val cp = reason.codePointAt(i)
    if (cp != ' '.code && hidesText(cp)) {
      out.append("\\u{").append(Integer.toHexString(cp).padStart(4, '0')).append('}')
    } else {
      out.appendCodePoint(cp)
    }
    i += Character.charCount(cp)
  }
  return out.toString()
}

private fun hidesText(cp: Int): Boolean {
  when (Character.getType(cp).toByte()) {
    Character.CONTROL, Character.FORMAT, Character.LINE_SEPARATOR, Character.PARAGRAPH_SEPARATOR,
    Character.SPACE_SEPARATOR -> return true
  }
  return cp in 0xFE00..0xFE0F || cp in 0xE0100..0xE01EF || cp == 0x180B || cp == 0x180C ||
    cp == 0x180D || cp == 0x180F || cp == 0x115F || cp == 0x1160 || cp == 0x2800 ||
    cp == 0x3164 || cp == 0xFFA0 || cp == 0x034F
}

@Composable
private fun BossWarning(reason: String) {
  val kind = approvalReviewKind(reason)
  val deny = kind == ApprovalReviewKind.DENY
  val colors = MaterialTheme.colorScheme
  val accent = if (deny) colors.error else colors.secondary
  val content = if (deny) colors.onErrorContainer else colors.onSecondaryContainer
  Surface(
    shape = RoundedCornerShape(8.dp),
    color = if (deny) colors.errorContainer else colors.secondaryContainer,
    modifier =
      Modifier
        .fillMaxWidth()
        .border(2.dp, accent, RoundedCornerShape(8.dp))
        .semantics(mergeDescendants = true) {},
  ) {
    Row(modifier = Modifier.padding(10.dp), verticalAlignment = Alignment.Top) {
      Icon(
        imageVector = if (deny) Icons.Outlined.WarningAmber else Icons.Outlined.Info,
        contentDescription = null,
        tint = accent,
        modifier = Modifier.size(18.dp),
      )
      Spacer(Modifier.width(8.dp))
      Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(
          text = kind.heading,
          style = MaterialTheme.typography.labelLarge,
          fontWeight = FontWeight.Bold,
          color = content,
          modifier = Modifier.semantics { heading() },
        )
        Text(
          text = reason,
          style = MaterialTheme.typography.bodyMedium,
          color = content,
        )
      }
    }
  }
}
