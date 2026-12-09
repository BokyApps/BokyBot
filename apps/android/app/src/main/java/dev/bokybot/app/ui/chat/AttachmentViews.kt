package dev.bokybot.app.ui.chat

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AttachFile
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import coil3.ImageLoader
import coil3.compose.AsyncImage
import coil3.request.ImageRequest
import dev.bokybot.app.protocol.Attachment
import java.util.Locale

@Composable
fun MessageAttachmentList(
  attachments: List<Attachment>,
  hubOrigin: String?,
  imageLoader: ImageLoader,
  onOpenImage: (Attachment) -> Unit,
  onDownloadAttachment: (Attachment) -> Unit,
  modifier: Modifier = Modifier,
) {
  if (attachments.isEmpty() || hubOrigin == null) return
  val context = LocalContext.current

  Column(
    modifier = modifier.fillMaxWidth(),
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    attachments.forEach { attachment ->
      if (attachment.isImage) {
        val url = "$hubOrigin/api/attachments/${attachment.id}"
        AsyncImage(
          model = ImageRequest.Builder(context).data(url).build(),
          imageLoader = imageLoader,
          contentDescription = attachment.name ?: "Image attachment",
          contentScale = ContentScale.Crop,
          modifier =
            Modifier
              .fillMaxWidth()
              .heightIn(min = 120.dp, max = 260.dp)
              .clip(RoundedCornerShape(12.dp))
              .clickable { onOpenImage(attachment) },
        )
      } else {
        Surface(
          shape = RoundedCornerShape(10.dp),
          color = MaterialTheme.colorScheme.surfaceContainerHigh,
          modifier =
            Modifier
              .fillMaxWidth()
              .clickable { onDownloadAttachment(attachment) },
        ) {
          Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            Icon(
              imageVector = Icons.Outlined.AttachFile,
              contentDescription = null,
              modifier = Modifier.size(18.dp),
              tint = MaterialTheme.colorScheme.primary,
            )
            Spacer(Modifier.width(10.dp))
            Column(modifier = Modifier.weight(1f)) {
              Text(
                text = attachment.name ?: attachment.id,
                style = MaterialTheme.typography.bodySmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
              )
              Text(
                text = "${attachment.mediaType} · ${formatFileSize(attachment.size)}",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
              )
            }
            Icon(
              imageVector = Icons.Outlined.Download,
              contentDescription = "Download",
              modifier = Modifier.size(18.dp),
              tint = MaterialTheme.colorScheme.onSurfaceVariant,
            )
          }
        }
      }
    }
  }
}

fun formatFileSize(bytes: Long): String {
  if (bytes < 1024L) return "$bytes B"
  val kb = bytes / 1024.0
  if (kb < 1024.0) return String.format(Locale.ROOT, "%.1f KB", kb)
  val mb = kb / 1024.0
  return String.format(Locale.ROOT, "%.1f MB", mb)
}
