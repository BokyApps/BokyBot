package dev.bokybot.app.ui.tasks

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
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
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AssignmentTurnedIn
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.PlayArrow
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Replay
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import coil3.ImageLoader
import dev.bokybot.app.core.Hub
import dev.bokybot.app.protocol.Routine
import dev.bokybot.app.protocol.Task
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.state.HubSelectors
import dev.bokybot.app.state.HubState
import dev.bokybot.app.ui.components.BotAvatarView
import dev.bokybot.app.ui.components.ConnectionBanner
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

private enum class TasksSegment(val label: String) {
  WORKING("Working"),
  SETTLED("Settled"),
  ROUTINES("Routines"),
}

@Composable
fun TasksScreen(
  hub: Hub?,
  hubState: HubState,
  connectionState: ConnectionState,
  imageLoader: ImageLoader,
  routines: List<Routine>,
  refreshing: Boolean,
  onOpenTaskConversation: (conversationId: String, botId: String) -> Unit,
  onSettleOrReopenTask: (taskId: String, state: String) -> Unit,
  onDeleteTask: (taskId: String) -> Unit,
  onRunTask: (taskId: String) -> Unit,
  onToggleRoutine: (routineId: String, enabled: Boolean) -> Unit,
  onDeleteRoutine: (routineId: String) -> Unit,
  onRefresh: () -> Unit,
  onSignIn: () -> Unit,
  onRetryConnection: () -> Unit,
  onTrustNewKey: (String?) -> Unit,
  modifier: Modifier = Modifier,
) {
  var selectedSegment by remember { mutableStateOf(TasksSegment.WORKING) }

  val attentionConversationIds =
    remember(hubState.approvals, hubState.secretRequests) {
      buildSet {
        for (approval in hubState.approvals.values) {
          if (approval.status == "pending") add(approval.conversationId)
        }
        for (request in hubState.secretRequests.values) {
          if (request.status == "pending") add(request.conversationId)
        }
      }
    }

  val buckets = remember(hubState.tasks, attentionConversationIds) {
    partitionTasks(hubState.tasks.values, attentionConversationIds)
  }
  val orderedRoutines = remember(routines) { orderRoutines(routines) }
  val bots = hubState.bots

  LaunchedEffect(hub?.id, connectionState == ConnectionState.Live) { if (connectionState == ConnectionState.Live) onRefresh() }

  Column(modifier = modifier.fillMaxSize()) {
    ConnectionBanner(
      state = connectionState,
      onSignIn = onSignIn,
      onRetry = onRetryConnection,
      onTrustNewKey = onTrustNewKey,
    )

    Row(
      modifier =
        Modifier
          .fillMaxWidth()
          .padding(horizontal = 16.dp, vertical = 10.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Text(
        text = "Tasks",
        style = MaterialTheme.typography.titleLarge,
        fontWeight = FontWeight.SemiBold,
        modifier = Modifier.weight(1f),
      )
      if (refreshing) {
        CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
      } else {
        IconButton(onClick = onRefresh) {
          Icon(Icons.Outlined.Refresh, contentDescription = "Refresh")
        }
      }
    }

    SegmentTabs(
      selected = selectedSegment,
      workingCount = buckets.working.size,
      settledCount = buckets.settled.size,
      routinesCount = orderedRoutines.size,
      onSelect = { selectedSegment = it },
    )

    when (selectedSegment) {
      TasksSegment.WORKING -> {
        TaskList(
          tasks = buckets.working,
          bots = bots,
          hub = hub,
          imageLoader = imageLoader,
          hubState = hubState,
          attentionConversationIds = attentionConversationIds,
          emptyTitle = if (buckets.settled.isEmpty() && orderedRoutines.isEmpty()) "No tasks yet" else "No working tasks",
          emptyBody = "Working tasks run in the background and update here live.",
          onOpenTaskConversation = onOpenTaskConversation,
          onSettleOrReopenTask = onSettleOrReopenTask,
          onDeleteTask = onDeleteTask,
          onRunTask = onRunTask,
        )
      }
      TasksSegment.SETTLED -> {
        TaskList(
          tasks = buckets.settled,
          bots = bots,
          hub = hub,
          imageLoader = imageLoader,
          hubState = hubState,
          attentionConversationIds = attentionConversationIds,
          emptyTitle = "No settled tasks",
          emptyBody = "Settled tasks are removed after 7 days unless reopened.",
          onOpenTaskConversation = onOpenTaskConversation,
          onSettleOrReopenTask = onSettleOrReopenTask,
          onDeleteTask = onDeleteTask,
          onRunTask = onRunTask,
        )
      }
      TasksSegment.ROUTINES -> {
        RoutineList(
          routines = orderedRoutines,
          bots = bots,
          hub = hub,
          imageLoader = imageLoader,
          onOpenConversation = onOpenTaskConversation,
          onToggleRoutine = onToggleRoutine,
          onDeleteRoutine = onDeleteRoutine,
        )
      }
    }
  }
}

@Composable
private fun SegmentTabs(
  selected: TasksSegment,
  workingCount: Int,
  settledCount: Int,
  routinesCount: Int,
  onSelect: (TasksSegment) -> Unit,
) {
  val counts =
    mapOf(
      TasksSegment.WORKING to workingCount,
      TasksSegment.SETTLED to settledCount,
      TasksSegment.ROUTINES to routinesCount,
    )
  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .padding(horizontal = 16.dp),
    horizontalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    TasksSegment.entries.forEach { segment ->
      val isSelected = selected == segment
      Surface(
        shape = RoundedCornerShape(20.dp),
        color =
          if (isSelected) MaterialTheme.colorScheme.primaryContainer
          else MaterialTheme.colorScheme.surfaceContainerLow,
        modifier =
          Modifier
            .clip(RoundedCornerShape(20.dp))
            .clickable { onSelect(segment) },
      ) {
        Text(
          text = "${segment.label} ${counts[segment] ?: 0}",
          style = MaterialTheme.typography.labelLarge,
          fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Medium,
          color =
            if (isSelected) MaterialTheme.colorScheme.onPrimaryContainer
            else MaterialTheme.colorScheme.onSurfaceVariant,
          modifier = Modifier.padding(horizontal = 14.dp, vertical = 8.dp),
        )
      }
    }
  }
}

@Composable
private fun TaskList(
  tasks: List<Task>,
  bots: List<dev.bokybot.app.protocol.Bot>,
  hub: Hub?,
  imageLoader: ImageLoader,
  hubState: HubState,
  attentionConversationIds: Set<String>,
  emptyTitle: String,
  emptyBody: String,
  onOpenTaskConversation: (conversationId: String, botId: String) -> Unit,
  onSettleOrReopenTask: (taskId: String, state: String) -> Unit,
  onDeleteTask: (taskId: String) -> Unit,
  onRunTask: (taskId: String) -> Unit,
) {
  if (tasks.isEmpty()) {
    EmptyState(icon = Icons.Outlined.AssignmentTurnedIn, title = emptyTitle, body = emptyBody)
    return
  }

  LazyColumn(
    modifier = Modifier.fillMaxSize(),
    contentPadding = PaddingValues(vertical = 6.dp),
  ) {
    items(tasks, key = { it.id }) { task ->
      val bot = bots.firstOrNull { it.id == task.botId }
      val latestRun = HubSelectors.latestRun(hubState, task.conversationId)
      val kind =
        taskStatusKind(
          task = task,
          latestRunStatus = latestRun?.status,
          needsAttention = task.conversationId in attentionConversationIds,
        )
      TaskRow(
        task = task,
        botName = bot?.name ?: task.botId,
        botAvatar = bot?.avatar,
        hubOrigin = hub?.origin,
        imageLoader = imageLoader,
        statusKind = kind,
        onOpen = { onOpenTaskConversation(task.conversationId, task.botId) },
        onSettleOrReopen = { onSettleOrReopenTask(task.id, it) },
        onDelete = { onDeleteTask(task.id) },
        onRunNow = { onRunTask(task.id) },
      )
      HorizontalDivider(
        color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.35f),
        modifier = Modifier.padding(start = 76.dp),
      )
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
  statusKind: TaskStatusKind,
  onOpen: () -> Unit,
  onSettleOrReopen: (String) -> Unit,
  onDelete: () -> Unit,
  onRunNow: () -> Unit,
) {
  val isWorking = task.state == "working"
  var menuExpanded by remember { mutableStateOf(false) }

  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .clickable(onClick = onOpen)
        .padding(horizontal = 16.dp, vertical = 12.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Box(modifier = Modifier.size(44.dp), contentAlignment = Alignment.Center) {
      BotAvatarView(
        avatar = botAvatar,
        name = botName,
        hubOrigin = hubOrigin,
        imageLoader = imageLoader,
        size = 44.dp,
        isRunning = statusKind == TaskStatusKind.RUNNING,
      )
      TaskStatusIndicator(
        kind = statusKind,
        modifier = Modifier.align(Alignment.BottomEnd),
      )
    }
    Spacer(Modifier.width(12.dp))
    Column(modifier = Modifier.weight(1f)) {
      Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        Text(
          text = task.title.ifBlank { "Untitled task" },
          style = MaterialTheme.typography.titleSmall,
          fontWeight = FontWeight.SemiBold,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
          modifier = Modifier.weight(1f),
        )
        StatePill(text = if (isWorking) "Working" else "Settled", accent = isWorking)
      }
      Spacer(Modifier.height(2.dp))
      Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
      ) {
        Text(
          text = botName,
          style = MaterialTheme.typography.labelMedium,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
          modifier = Modifier.weight(1f, fill = false),
        )
        Text(
          text = formatRelativeTime(task.updatedAt),
          style = MaterialTheme.typography.labelSmall,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
      }
    }

    if (isWorking) {
      OutlinedButton(onClick = { onSettleOrReopen("settled") }, modifier = Modifier.padding(start = 6.dp)) {
        Text("Settle")
      }
    } else {
      OutlinedButton(onClick = { onSettleOrReopen("working") }, modifier = Modifier.padding(start = 6.dp)) {
        Icon(Icons.Outlined.Replay, contentDescription = null, modifier = Modifier.size(16.dp))
        Spacer(Modifier.width(4.dp))
        Text("Reopen")
      }
    }

    Box {
      IconButton(onClick = { menuExpanded = true }) {
        Icon(Icons.Outlined.MoreVert, contentDescription = "More actions")
      }
      DropdownMenu(expanded = menuExpanded, onDismissRequest = { menuExpanded = false }) {
        DropdownMenuItem(
          text = { Text("Open chat") },
          onClick = {
            menuExpanded = false
            onOpen()
          },
        )
        if (!isWorking) {
          DropdownMenuItem(
            text = { Text("Run now") },
            leadingIcon = { Icon(Icons.Outlined.PlayArrow, contentDescription = null) },
            onClick = {
              menuExpanded = false
              onRunNow()
            },
          )
        }
        DropdownMenuItem(
          text = { Text("Delete", color = MaterialTheme.colorScheme.error) },
          leadingIcon = {
            Icon(Icons.Outlined.DeleteOutline, contentDescription = null, tint = MaterialTheme.colorScheme.error)
          },
          onClick = {
            menuExpanded = false
            onDelete()
          },
        )
      }
    }
  }
}

@Composable
private fun RoutineList(
  routines: List<Routine>,
  bots: List<dev.bokybot.app.protocol.Bot>,
  hub: Hub?,
  imageLoader: ImageLoader,
  onOpenConversation: (conversationId: String, botId: String) -> Unit,
  onToggleRoutine: (routineId: String, enabled: Boolean) -> Unit,
  onDeleteRoutine: (routineId: String) -> Unit,
) {
  if (routines.isEmpty()) {
    EmptyState(
      icon = Icons.Outlined.Refresh,
      title = "No routines yet",
      body = "Recurring schedules for a bot to run on its own appear here.",
    )
    return
  }

  LazyColumn(
    modifier = Modifier.fillMaxSize(),
    contentPadding = PaddingValues(vertical = 6.dp),
  ) {
    items(routines, key = { it.id }) { routine ->
      val bot = bots.firstOrNull { it.id == routine.botId }
      RoutineRow(
        routine = routine,
        botName = bot?.name ?: routine.botId,
        botAvatar = bot?.avatar,
        hubOrigin = hub?.origin,
        imageLoader = imageLoader,
        onOpen = { onOpenConversation(routine.conversationId, routine.botId) },
        onToggle = { onToggleRoutine(routine.id, it) },
        onDelete = { onDeleteRoutine(routine.id) },
      )
      HorizontalDivider(
        color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.35f),
        modifier = Modifier.padding(start = 76.dp),
      )
    }
  }
}

@Composable
private fun RoutineRow(
  routine: Routine,
  botName: String,
  botAvatar: String?,
  hubOrigin: String?,
  imageLoader: ImageLoader,
  onOpen: () -> Unit,
  onToggle: (Boolean) -> Unit,
  onDelete: () -> Unit,
) {
  var menuExpanded by remember { mutableStateOf(false) }
  val nextText = routine.nextRunAt?.let { formatNextRun(it) }
  val lastText = routine.lastRunAt?.let { lastRunLabel(routine, it) }

  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .clickable(onClick = onOpen)
        .padding(horizontal = 16.dp, vertical = 12.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Box(modifier = Modifier.size(44.dp), contentAlignment = Alignment.Center) {
      BotAvatarView(
        avatar = botAvatar,
        name = botName,
        hubOrigin = hubOrigin,
        imageLoader = imageLoader,
        size = 44.dp,
      )
      Box(
        modifier =
          Modifier
            .align(Alignment.BottomEnd)
            .size(12.dp)
            .clip(CircleShape)
            .background(
              if (routine.enabled) Color(0xFF22C55E)
              else MaterialTheme.colorScheme.onSurfaceVariant,
            ),
      )
    }
    Spacer(Modifier.width(12.dp))
    Column(modifier = Modifier.weight(1f)) {
      Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        Text(
          text = routine.title.ifBlank { "Untitled routine" },
          style = MaterialTheme.typography.titleSmall,
          fontWeight = FontWeight.SemiBold,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
          modifier = Modifier.weight(1f),
        )
        if (!routine.enabled) {
          StatePill(text = "Paused", accent = false)
        }
      }
      Spacer(Modifier.height(2.dp))
      Text(
        text = "${humanCron(routine.cron)} · $botName",
        style = MaterialTheme.typography.labelMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
      val detail =
        listOfNotNull(
          if (routine.enabled) nextText?.let { "Next: $it" } else null,
          lastText,
        )
      if (detail.isNotEmpty()) {
        Spacer(Modifier.height(2.dp))
        Text(
          text = detail.joinToString(" · "),
          style = MaterialTheme.typography.labelSmall,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
      }
    }

    Switch(checked = routine.enabled, onCheckedChange = onToggle)

    Box {
      IconButton(onClick = { menuExpanded = true }) {
        Icon(Icons.Outlined.MoreVert, contentDescription = "More actions")
      }
      DropdownMenu(expanded = menuExpanded, onDismissRequest = { menuExpanded = false }) {
        DropdownMenuItem(
          text = { Text("Open chat") },
          onClick = {
            menuExpanded = false
            onOpen()
          },
        )
        DropdownMenuItem(
          text = { Text("Delete", color = MaterialTheme.colorScheme.error) },
          leadingIcon = {
            Icon(Icons.Outlined.DeleteOutline, contentDescription = null, tint = MaterialTheme.colorScheme.error)
          },
          onClick = {
            menuExpanded = false
            onDelete()
          },
        )
      }
    }
  }
}

@Composable
private fun TaskStatusIndicator(kind: TaskStatusKind, modifier: Modifier = Modifier) {
  when (kind) {
    TaskStatusKind.ATTENTION -> Box(
      modifier =
        modifier
          .size(12.dp)
          .clip(CircleShape)
          .background(Color(0xFFF59E0B)),
    )
    TaskStatusKind.RUNNING -> Box(
      modifier =
        modifier
          .size(12.dp)
          .clip(CircleShape)
          .background(MaterialTheme.colorScheme.primary),
    )
    TaskStatusKind.SUCCEEDED -> Box(
      modifier =
        modifier
          .size(12.dp)
          .clip(CircleShape)
          .background(Color(0xFF22C55E)),
    )
    TaskStatusKind.FAILED -> Box(
      modifier =
        modifier
          .size(12.dp)
          .clip(CircleShape)
          .background(MaterialTheme.colorScheme.error),
    )
    TaskStatusKind.SCHEDULED -> Box(
      modifier =
        modifier
          .size(12.dp)
          .clip(CircleShape)
          .background(MaterialTheme.colorScheme.onSurfaceVariant),
    )
    TaskStatusKind.IDLE -> Box(
      modifier =
        modifier
          .size(12.dp)
          .clip(CircleShape)
          .background(MaterialTheme.colorScheme.outlineVariant),
    )
  }
}

@Composable
private fun StatePill(text: String, accent: Boolean) {
  Surface(
    shape = RoundedCornerShape(6.dp),
    color =
      if (accent) MaterialTheme.colorScheme.primaryContainer
      else MaterialTheme.colorScheme.surfaceContainerHigh,
  ) {
    Text(
      text = text,
      style = MaterialTheme.typography.labelSmall,
      color =
        if (accent) MaterialTheme.colorScheme.onPrimaryContainer
        else MaterialTheme.colorScheme.onSurfaceVariant,
      modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
    )
  }
}

@Composable
private fun EmptyState(icon: androidx.compose.ui.graphics.vector.ImageVector, title: String, body: String) {
  Box(
    modifier = Modifier.fillMaxSize().padding(24.dp),
    contentAlignment = Alignment.Center,
  ) {
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
      Icon(
        imageVector = icon,
        contentDescription = null,
        modifier = Modifier.size(44.dp),
        tint = MaterialTheme.colorScheme.onSurfaceVariant,
      )
      Spacer(Modifier.height(12.dp))
      Text(title, style = MaterialTheme.typography.titleMedium)
      Spacer(Modifier.height(4.dp))
      Text(
        text = body,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
      )
    }
  }
}

private fun lastRunLabel(routine: Routine, lastRunAt: Long): String {
  val formatted =
    SimpleDateFormat("MMM d, HH:mm", Locale.getDefault()).format(Date(lastRunAt))
  return when (routine.lastStatus) {
    "succeeded" -> "Last succeeded $formatted"
    "failed" -> "Last failed $formatted"
    "cancelled" -> "Last cancelled $formatted"
    "skipped" -> "Last skipped $formatted"
    "missed" -> "Last missed $formatted"
    else -> "Last ran $formatted"
  }
}
