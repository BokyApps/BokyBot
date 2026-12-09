package dev.bokybot.app.ui.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import coil3.ImageLoader
import coil3.compose.AsyncImage
import coil3.request.ImageRequest
import dev.bokybot.app.protocol.Attachment

@Composable
fun FullScreenImageViewer(
  attachment: Attachment,
  hubOrigin: String,
  imageLoader: ImageLoader,
  onDismiss: () -> Unit,
  onSaveToDownloads: (Attachment) -> Unit,
  onShare: (Attachment) -> Unit,
) {
  var scale by remember(attachment.id) { mutableFloatStateOf(1f) }
  var offset by remember(attachment.id) { mutableStateOf(Offset.Zero) }
  val context = LocalContext.current
  val url = "$hubOrigin/api/attachments/${attachment.id}"

  Dialog(
    onDismissRequest = onDismiss,
    properties = DialogProperties(usePlatformDefaultWidth = false),
  ) {
    Box(
      modifier =
        Modifier
          .fillMaxSize()
          .background(Color.Black),
    ) {
      AsyncImage(
        model = ImageRequest.Builder(context).data(url).build(),
        imageLoader = imageLoader,
        contentDescription = attachment.name ?: "Image",
        contentScale = ContentScale.Fit,
        modifier =
          Modifier
            .fillMaxSize()
            .pointerInput(attachment.id) {
              detectTransformGestures { _, pan, zoom, _ ->
                val nextScale = (scale * zoom).coerceIn(1f, 5f)
                scale = nextScale
                offset =
                  if (nextScale <= 1.01f) {
                    Offset.Zero
                  } else {
                    Offset(
                      x = offset.x + pan.x,
                      y = offset.y + pan.y,
                    )
                  }
              }
            }
            .pointerInput(attachment.id) {
              detectTapGestures(
                onDoubleTap = {
                  if (scale > 1.05f) {
                    scale = 1f
                    offset = Offset.Zero
                  } else {
                    scale = 2.5f
                  }
                },
              )
            }
            .graphicsLayer {
              scaleX = scale
              scaleY = scale
              translationX = offset.x
              translationY = offset.y
            },
      )

      Row(
        modifier =
          Modifier
            .fillMaxWidth()
            .statusBarsPadding()
            .background(Color.Black.copy(alpha = 0.55f))
            .padding(horizontal = 8.dp, vertical = 6.dp)
            .align(Alignment.TopCenter),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
      ) {
        IconButton(onClick = onDismiss) {
          Icon(Icons.Outlined.Close, contentDescription = "Close", tint = Color.White)
        }
        Text(
          text = attachment.name ?: attachment.id,
          style = MaterialTheme.typography.titleSmall,
          color = Color.White,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
          modifier = Modifier.weight(1f).padding(horizontal = 8.dp),
        )
        Row {
          IconButton(onClick = { onSaveToDownloads(attachment) }) {
            Icon(Icons.Outlined.Download, contentDescription = "Save to Downloads", tint = Color.White)
          }
          IconButton(onClick = { onShare(attachment) }) {
            Icon(Icons.Outlined.Share, contentDescription = "Share image", tint = Color.White)
          }
        }
      }
    }
  }
}
