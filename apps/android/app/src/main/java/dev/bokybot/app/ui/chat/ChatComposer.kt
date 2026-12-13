package dev.bokybot.app.ui.chat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.outlined.AttachFile
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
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
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.bokybot.app.ui.PendingUpload

@Composable
fun ChatComposer(
  text: String,
  uploads: List<PendingUpload>,
  isRunActive: Boolean,
  isSending: Boolean,
  botName: String,
  onTextChange: (String) -> Unit,
  onPickMedia: () -> Unit,
  onPickDocuments: () -> Unit,
  onCancelUpload: (localId: String) -> Unit,
  onRetryUpload: (localId: String) -> Unit,
  onRemoveUpload: (localId: String) -> Unit,
  onSend: () -> Unit,
  onStopRun: () -> Unit,
  modifier: Modifier = Modifier,
) {
  var attachMenuExpanded by remember { mutableStateOf(false) }

  val hasUploading = uploads.any { it.status == PendingUpload.Status.UPLOADING }
  val hasUploaded = uploads.any { it.status == PendingUpload.Status.UPLOADED }
  val canSend = !isSending && !hasUploading && (text.isNotBlank() || hasUploaded)

  Surface(
    color = MaterialTheme.colorScheme.surface,
    tonalElevation = 2.dp,
    modifier = modifier.fillMaxWidth(),
  ) {
    Column(
      modifier =
        Modifier
          .fillMaxWidth()
          .navigationBarsPadding()
          .imePadding(),
    ) {
      HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))

      if (uploads.isNotEmpty()) {
        LazyRow(
          contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
          horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
          items(uploads, key = { it.localId }) { upload ->
            UploadChip(
              upload = upload,
              onCancel = { onCancelUpload(upload.localId) },
              onRetry = { onRetryUpload(upload.localId) },
              onRemove = { onRemoveUpload(upload.localId) },
            )
          }
        }
      }

      Row(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 8.dp),
        verticalAlignment = Alignment.Bottom,
      ) {
        Box {
          IconButton(onClick = { attachMenuExpanded = true }) {
            Icon(Icons.Outlined.AttachFile, contentDescription = "Attach file")
          }
          DropdownMenu(
            expanded = attachMenuExpanded,
            onDismissRequest = { attachMenuExpanded = false },
          ) {
            DropdownMenuItem(
              leadingIcon = { Icon(Icons.Outlined.Image, contentDescription = null) },
              text = { Text("Photos & videos") },
              onClick = {
                attachMenuExpanded = false
                onPickMedia()
              },
            )
            DropdownMenuItem(
              leadingIcon = { Icon(Icons.Outlined.Description, contentDescription = null) },
              text = { Text("Files & documents") },
              onClick = {
                attachMenuExpanded = false
                onPickDocuments()
              },
            )
          }
        }

        OutlinedTextField(
          value = text,
          onValueChange = onTextChange,
          placeholder = {
            Text(
              text = if (isRunActive) "Steer $botName…" else "Message $botName…",
              maxLines = 1,
              overflow = TextOverflow.Ellipsis,
            )
          },
          maxLines = 6,
          shape = RoundedCornerShape(24.dp),
          modifier = Modifier.weight(1f),
        )

        Spacer(Modifier.width(6.dp))

        if (isRunActive) {
          FilledIconButton(
            onClick = onStopRun,
            colors = IconButtonDefaults.filledIconButtonColors(
              containerColor = MaterialTheme.colorScheme.errorContainer,
              contentColor = MaterialTheme.colorScheme.onErrorContainer,
            ),
          ) {
            Icon(Icons.Filled.Stop, contentDescription = "Stop run")
          }
          Spacer(Modifier.width(4.dp))
        }

        FilledIconButton(
          enabled = canSend,
          onClick = onSend,
        ) {
          Icon(
            Icons.AutoMirrored.Filled.Send,
            contentDescription = if (isRunActive) "Steer" else "Send",
          )
        }
      }
    }
  }
}

@Composable
private fun UploadChip(
  upload: PendingUpload,
  onCancel: () -> Unit,
  onRetry: () -> Unit,
  onRemove: () -> Unit,
) {
  Surface(
    shape = RoundedCornerShape(12.dp),
    color =
      if (upload.status == PendingUpload.Status.FAILED) MaterialTheme.colorScheme.errorContainer
      else MaterialTheme.colorScheme.surfaceContainerHigh,
    modifier = Modifier.width(196.dp),
  ) {
    Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      Row(verticalAlignment = Alignment.CenterVertically) {
        if (upload.status == PendingUpload.Status.UPLOADED) {
          Icon(
            Icons.Outlined.CheckCircle,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.tertiary,
            modifier = Modifier.size(16.dp),
          )
          Spacer(Modifier.width(6.dp))
        }
        Text(
          text = upload.name,
          style = MaterialTheme.typography.labelMedium,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
          modifier = Modifier.weight(1f),
        )
        when (upload.status) {
          PendingUpload.Status.UPLOADING -> {
            IconButton(onClick = onCancel, modifier = Modifier.size(24.dp)) {
              Icon(Icons.Outlined.Close, contentDescription = "Cancel upload", modifier = Modifier.size(16.dp))
            }
          }
          PendingUpload.Status.FAILED, PendingUpload.Status.CANCELLED -> {
            IconButton(onClick = onRetry, modifier = Modifier.size(24.dp)) {
              Icon(Icons.Outlined.Refresh, contentDescription = "Retry upload", modifier = Modifier.size(16.dp))
            }
            IconButton(onClick = onRemove, modifier = Modifier.size(24.dp)) {
              Icon(Icons.Outlined.Close, contentDescription = "Remove upload", modifier = Modifier.size(16.dp))
            }
          }
          PendingUpload.Status.UPLOADED -> {
            IconButton(onClick = onRemove, modifier = Modifier.size(24.dp)) {
              Icon(Icons.Outlined.Close, contentDescription = "Remove attachment", modifier = Modifier.size(16.dp))
            }
          }
        }
      }

      if (upload.status == PendingUpload.Status.UPLOADING) {
        val fraction = upload.progressFraction
        if (fraction != null) {
          LinearProgressIndicator(progress = { fraction }, modifier = Modifier.fillMaxWidth())
        } else {
          LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
        }
      } else if (upload.error != null) {
        Text(
          text = upload.error,
          style = MaterialTheme.typography.labelSmall,
          color = MaterialTheme.colorScheme.onErrorContainer,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
      } else if (upload.sizeBytes != null) {
        Text(
          text = formatFileSize(upload.sizeBytes),
          style = MaterialTheme.typography.labelSmall,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
      }
    }
  }
}
