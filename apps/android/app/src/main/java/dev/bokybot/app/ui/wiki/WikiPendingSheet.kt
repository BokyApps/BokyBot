package dev.bokybot.app.ui.wiki

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.bokybot.app.protocol.WikiPendingWrite

/**
 * Full-height review dialog for staged bot wiki writes (`wiki.pending`, `wiki.pendingText`,
 * `wiki.approve`, `wiki.discard`).
 *
 * Security (INV-21): proposed text is untrusted model output and is strictly rendered as
 * plain monospace text — never Markdown or HTML.
 */
@Composable
fun WikiPendingSheet(
  writes: List<WikiPendingWrite>,
  fullTexts: Map<String, String>,
  loadingTextIds: Set<String>,
  isLive: Boolean,
  busyId: String?,
  error: Pair<String, String>?,
  onReadFullText: (WikiPendingWrite) -> Unit,
  onApprove: (WikiPendingWrite) -> Unit,
  onDiscard: (WikiPendingWrite) -> Unit,
  onDismiss: () -> Unit,
) {
  var discardTarget by remember { mutableStateOf<WikiPendingWrite?>(null) }

  Dialog(
    onDismissRequest = { if (busyId == null) onDismiss() },
    properties = DialogProperties(usePlatformDefaultWidth = false),
  ) {
    Surface(
      modifier = Modifier.fillMaxSize().padding(top = 24.dp),
      shape = RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp),
      color = MaterialTheme.colorScheme.surface,
    ) {
      Column(modifier = Modifier.fillMaxSize()) {
        Row(
          modifier = Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp, top = 12.dp, bottom = 8.dp),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          Column(modifier = Modifier.weight(1f)) {
            Text(
              text = "Pending wiki changes",
              style = MaterialTheme.typography.titleLarge,
              fontWeight = FontWeight.SemiBold,
            )
            Text(
              text = "Changes a bot saved for you to check. Your wiki stays as it is until you approve one.",
              style = MaterialTheme.typography.bodySmall,
              color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
          }
          IconButton(
            onClick = onDismiss,
            enabled = busyId == null,
          ) {
            Icon(Icons.Outlined.Close, contentDescription = "Close")
          }
        }
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

        if (writes.isEmpty()) {
          Box(
            modifier = Modifier.fillMaxSize().padding(24.dp),
            contentAlignment = Alignment.Center,
          ) {
            Column(
              horizontalAlignment = Alignment.CenterHorizontally,
              verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
              Text(
                text = "No pending wiki changes.",
                style = MaterialTheme.typography.titleMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
              )
              OutlinedButton(onClick = onDismiss) {
                Text("Close")
              }
            }
          }
        } else {
          LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
          ) {
            items(writes, key = { it.id }) { write ->
              PendingWriteCard(
                write = write,
                fullText = fullTexts[write.id],
                loadingFullText = write.id in loadingTextIds,
                isLive = isLive,
                isBusy = busyId == write.id,
                anyBusy = busyId != null,
                errorMessage = if (error?.first == write.id) error.second else null,
                onReadFullText = { onReadFullText(write) },
                onApprove = { onApprove(write) },
                onRequestDiscard = { discardTarget = write },
              )
            }
          }
        }
      }
    }
  }

  discardTarget?.let { target ->
    AlertDialog(
      onDismissRequest = { discardTarget = null },
      title = { Text("Discard pending change?") },
      text = {
        Text("Discard \"${pendingWikiHeading(target)}\"? This proposal will be removed and your wiki will remain unchanged.")
      },
      confirmButton = {
        Button(
          enabled = isLive && busyId == null,
          colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error),
          onClick = {
            discardTarget = null
            onDiscard(target)
          },
        ) {
          Text("Discard")
        }
      },
      dismissButton = {
        TextButton(onClick = { discardTarget = null }) {
          Text("Cancel")
        }
      },
    )
  }
}

@Composable
private fun PendingWriteCard(
  write: WikiPendingWrite,
  fullText: String?,
  loadingFullText: Boolean,
  isLive: Boolean,
  isBusy: Boolean,
  anyBusy: Boolean,
  errorMessage: String?,
  onReadFullText: () -> Unit,
  onApprove: () -> Unit,
  onRequestDiscard: () -> Unit,
) {
  val truncated = write.length > write.preview.length
  val displayText = fullText ?: (write.preview + if (truncated) "…" else "")

  Surface(
    shape = RoundedCornerShape(14.dp),
    color = MaterialTheme.colorScheme.surfaceContainerLow,
    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.7f)),
    modifier = Modifier.fillMaxWidth(),
  ) {
    Column(
      modifier = Modifier.padding(14.dp),
      verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        Text(
          text = pendingWikiHeading(write),
          style = MaterialTheme.typography.titleMedium,
          fontWeight = FontWeight.SemiBold,
          maxLines = 2,
          overflow = TextOverflow.Ellipsis,
          modifier = Modifier.weight(1f),
        )
        Surface(
          shape = RoundedCornerShape(8.dp),
          color = MaterialTheme.colorScheme.secondaryContainer,
        ) {
          Text(
            text = if (write.kind == "write") "Page" else "Source",
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSecondaryContainer,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
          )
        }
      }

      if (!write.slug.isNullOrBlank()) {
        val folderSuffix = if (!write.folder.isNullOrBlank()) " · in ${write.folder}" else ""
        Text(
          text = "Page: ${write.slug}$folderSuffix",
          style = MaterialTheme.typography.labelMedium,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
      }

      if (!write.url.isNullOrBlank()) {
        Text(
          text = "Source URL: ${write.url}",
          style = MaterialTheme.typography.labelSmall,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
          maxLines = 2,
          overflow = TextOverflow.Ellipsis,
        )
      }

      Text(
        text = pendingWikiReason(write),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
      )

      if (!write.summary.isNullOrBlank()) {
        Text(
          text = write.summary,
          style = MaterialTheme.typography.bodyMedium,
        )
      }

      // INV-21: plain monospace text only — never Markdown or HTML.
      Surface(
        shape = RoundedCornerShape(10.dp),
        color = MaterialTheme.colorScheme.surfaceContainerHighest,
        modifier = Modifier.fillMaxWidth(),
      ) {
        Box(
          modifier =
            Modifier
              .fillMaxWidth()
              .heightIn(max = 260.dp)
              .verticalScroll(rememberScrollState())
              .horizontalScroll(rememberScrollState())
              .padding(10.dp),
        ) {
          Text(
            text = displayText.ifEmpty { "(empty)" },
            style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
            color = MaterialTheme.colorScheme.onSurface,
          )
        }
      }

      if (truncated && fullText == null) {
        TextButton(
          onClick = onReadFullText,
          enabled = isLive && !loadingFullText && !anyBusy,
        ) {
          if (loadingFullText) {
            CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp)
            Spacer(Modifier.width(8.dp))
          }
          Text("Read full text")
        }
      }

      if (errorMessage != null) {
        Text(
          text = errorMessage,
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.error,
        )
      }

      Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        Button(
          onClick = onApprove,
          enabled = isLive && !anyBusy,
        ) {
          if (isBusy) {
            CircularProgressIndicator(
              modifier = Modifier.size(14.dp),
              strokeWidth = 2.dp,
              color = MaterialTheme.colorScheme.onPrimary,
            )
            Spacer(Modifier.width(8.dp))
          }
          Text("Approve")
        }
        OutlinedButton(
          onClick = onRequestDiscard,
          enabled = isLive && !anyBusy,
        ) {
          Text("Discard")
        }
      }
    }
  }
}
