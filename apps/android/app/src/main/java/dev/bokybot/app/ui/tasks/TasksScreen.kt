package dev.bokybot.app.ui.tasks

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AssignmentTurnedIn
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import coil3.ImageLoader
import dev.bokybot.app.core.Hub
import dev.bokybot.app.protocol.Task
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.state.HubSelectors
import dev.bokybot.app.state.HubState
import dev.bokybot.app.ui.components.BotAvatarView
import dev.bokybot.app.ui.components.ConnectionBanner
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

@Composable
fun TasksScreen(
  hub: Hub?,
  hubState: HubState,
  connectionState: ConnectionState,
  imageLoader: ImageLoader,
  onOpenTaskConversation: (conversationId: String, botId: String) -> Unit,
  onSignIn: () -> Unit,
  onRetryConnection: () -> Unit,
  onTrustNewKey: (String?) -> Unit,
  modifier: Modifier = Modifier,
) {
  val tasks = remember(hubState.tasks) { HubSelectors.orderedTasks(hubState) }
  val bots = hubState.bots

  Column(modifier = modifier.fillMaxSize()) {
    ConnectionBanner(
      state = connectionState,
      onSignIn = onSignIn,
      onRetry = onRetryConnection,
      onTrustNewKey = onTrustNewKey,
    )

    if (tasks.isEmpty()) {
      Box(
        modifier = Modifier.fillMaxSize().padding(24.dp),
        contentAlignment = Alignment.Center,
      ) {
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
          Icon(
            imageVector = Icons.Outlined.AssignmentTurnedIn,
            contentDescription = null,
            modifier = Modifier.size(44.dp),
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
          )
          Spacer(Modifier.height(12.dp))
          Text("No background tasks", style = MaterialTheme.typography.titleMedium)
          Spacer(Modifier.height(4.dp))
          Text(
            text = "Background tasks from this Hub appear here with live status.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
          )
        }
      }
    } else {
      LazyColumn(modifier = Modifier.fillMaxSize()) {
        items(tasks, key = { it.id }) { task ->
          val bot = bots.firstOrNull { it.id == task.botId }
          TaskRow(
            task = task,
            botName = bot?.name ?: task.botId,
            botAvatar = bot?.avatar,
            hubOrigin = hub?.origin,
            imageLoader = imageLoader,
            onClick = { onOpenTaskConversation(task.conversationId, task.botId) },
          )
          HorizontalDivider(
            color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.35f),
            modifier = Modifier.padding(start = 76.dp),
          )
        }
      }
    }
  }
}

@Composable
private fun TaskRow(
  task: Task,
  botName: String,
  botAvatar: String?,
  hubOrigin: String?,
  imageLoader: ImageLoader,
  onClick: () -> Unit,
) {
  val isWorking = task.state == "working"
  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .clickable(onClick = onClick)
        .padding(horizontal = 16.dp, vertical = 12.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    BotAvatarView(
      avatar = botAvatar,
      name = botName,
      hubOrigin = hubOrigin,
      imageLoader = imageLoader,
      size = 44.dp,
      isRunning = isWorking && (task.lastRunStatus == "running" || task.lastRunStatus == "queued"),
    )
    Spacer(Modifier.width(12.dp))
    Column(modifier = Modifier.weight(1f)) {
      Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        Text(
          text = task.title,
          style = MaterialTheme.typography.titleSmall,
          fontWeight = FontWeight.SemiBold,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
          modifier = Modifier.weight(1f),
        )
        Surface(
          shape = RoundedCornerShape(6.dp),
          color =
            if (isWorking) MaterialTheme.colorScheme.primaryContainer
            else MaterialTheme.colorScheme.surfaceContainerHigh,
        ) {
          Text(
            text = if (isWorking) "Working" else "Settled",
            style = MaterialTheme.typography.labelSmall,
            color =
              if (isWorking) MaterialTheme.colorScheme.onPrimaryContainer
              else MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
          )
        }
      }
      if (task.prompt.isNotBlank()) {
        Spacer(Modifier.height(2.dp))
        Text(
          text = task.prompt.replace('\n', ' '),
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
          maxLines = 2,
          overflow = TextOverflow.Ellipsis,
        )
      }
      Spacer(Modifier.height(4.dp))
      val dateStr =
        SimpleDateFormat("MMM d, HH:mm", Locale.getDefault()).format(Date(task.updatedAt))
      val runSuffix = task.lastRunStatus?.let { " · last run: $it" }.orEmpty()
      Text(
        text = "$botName · $dateStr$runSuffix",
        style = MaterialTheme.typography.labelSmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
      )
    }
  }
}
