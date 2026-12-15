package dev.bokybot.app.ui.navigation

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import dev.bokybot.app.update.AppUpdateState

@Composable
internal fun HomeTabContentWithUpdateBanner(
  showBannerArea: Boolean,
  updateState: AppUpdateState,
  dismissedVersionCode: Int,
  onInstallOrDownloadUpdate: () -> Unit,
  onDismissUpdateBanner: (Int) -> Unit,
  modifier: Modifier = Modifier,
  content: @Composable BoxScope.() -> Unit,
) {
  Column(modifier = modifier) {
    if (showBannerArea) {
      AppUpdateBanner(
        state = updateState,
        dismissedVersionCode = dismissedVersionCode,
        onInstallOrDownload = onInstallOrDownloadUpdate,
        onDismiss = onDismissUpdateBanner,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
      )
    }
    Box(
      modifier = Modifier.weight(1f).fillMaxWidth(),
      content = content,
    )
  }
}

@Composable
fun AppUpdateBanner(
  state: AppUpdateState,
  dismissedVersionCode: Int,
  onInstallOrDownload: () -> Unit,
  onDismiss: (Int) -> Unit,
  modifier: Modifier = Modifier,
) {
  val release =
    when (state) {
      is AppUpdateState.Available -> state.release
      is AppUpdateState.Downloading -> state.release
      is AppUpdateState.ReadyToInstall -> state.release
      is AppUpdateState.PermissionRequired -> state.release
      else -> return
    }
  if (release.versionCode == dismissedVersionCode) return

  val title: String
  val subtitle: String?
  val actionLabel: String?
  when (state) {
    is AppUpdateState.Available -> {
      title = "Update available: v${release.versionName}"
      subtitle = formatBytesMb(release.sizeBytes)
      actionLabel = "Download"
    }
    is AppUpdateState.Downloading -> {
      title = "Downloading update v${release.versionName}..."
      subtitle =
        if (state.totalBytes > 0L) {
          "${formatBytesMb(state.bytesDownloaded)} / ${formatBytesMb(state.totalBytes)}"
        } else {
          "Fetching package from Hub..."
        }
      actionLabel = null
    }
    is AppUpdateState.ReadyToInstall -> {
      title = "Update ready: v${release.versionName}"
      subtitle = "Verified and ready to install"
      actionLabel = "Install"
    }
    is AppUpdateState.PermissionRequired -> {
      title = "Allow installs to apply v${release.versionName}"
      subtitle = "Grant unknown-app install permission to continue"
      actionLabel = "Grant"
    }
    else -> return
  }

  Surface(
    modifier = modifier,
    shape = RoundedCornerShape(12.dp),
    color = MaterialTheme.colorScheme.secondaryContainer,
    tonalElevation = 2.dp,
  ) {
    Column(
      modifier = Modifier.fillMaxWidth().padding(start = 14.dp, end = 6.dp, top = 8.dp, bottom = 8.dp),
    ) {
      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        Column(modifier = Modifier.weight(1f)) {
          Text(
            text = title,
            style = MaterialTheme.typography.labelLarge,
            fontWeight = FontWeight.SemiBold,
            color = MaterialTheme.colorScheme.onSecondaryContainer,
          )
          if (!subtitle.isNullOrBlank()) {
            Text(
              text = subtitle,
              style = MaterialTheme.typography.bodySmall,
              color = MaterialTheme.colorScheme.onSecondaryContainer.copy(alpha = 0.8f),
            )
          }
        }
        if (actionLabel != null) {
          FilledTonalButton(onClick = onInstallOrDownload) {
            Text(actionLabel)
          }
        }
        IconButton(onClick = { onDismiss(release.versionCode) }) {
          Icon(
            imageVector = Icons.Default.Close,
            contentDescription = "Dismiss update banner",
            tint = MaterialTheme.colorScheme.onSecondaryContainer,
          )
        }
      }
      if (state is AppUpdateState.Downloading) {
        Spacer(modifier = Modifier.height(6.dp))
        if (state.totalBytes > 0L) {
          val fraction = (state.bytesDownloaded.toFloat() / state.totalBytes.toFloat()).coerceIn(0f, 1f)
          LinearProgressIndicator(
            progress = { fraction },
            modifier = Modifier.fillMaxWidth().padding(end = 8.dp),
          )
        } else {
          LinearProgressIndicator(
            modifier = Modifier.fillMaxWidth().padding(end = 8.dp),
          )
        }
      }
    }
  }
}

private fun formatBytesMb(bytes: Long): String {
  if (bytes <= 0L) return "Unknown size"
  val mb = bytes / (1024.0 * 1024.0)
  return String.format(java.util.Locale.US, "%.1f MB", mb)
}
