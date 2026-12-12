package dev.bokybot.app.ui.chats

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
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Badge
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import coil3.ImageLoader
import dev.bokybot.app.core.Hub
import dev.bokybot.app.protocol.Bot
import dev.bokybot.app.protocol.Conversation
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.share.StagedShare
import dev.bokybot.app.state.HubSelectors
import dev.bokybot.app.state.HubState
import dev.bokybot.app.ui.components.BotAvatarView
import dev.bokybot.app.ui.components.ConnectionBanner
import dev.bokybot.app.ui.components.GroupBotsDialog
import dev.bokybot.app.ui.components.NewTopicDialog
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

@Composable
fun ChatsScreen(
  hub: Hub?,
  hubState: HubState,
  connectionState: ConnectionState,
  imageLoader: ImageLoader,
  pendingShare: StagedShare?,
  onOpenChat: (conversationId: String?, botId: String?) -> Unit,
  onCreateTopic: (botId: String, title: String?, extraBotIds: List<String>) -> Unit,
  onRenameTopic: (conversationId: String, title: String) -> Unit,
  onDeleteTopic: (conversationId: String) -> Unit,
  onRestartConversation: (conversationId: String) -> Unit,
  onSetConversationBots: (conversationId: String, botIds: List<String>) -> Unit,
  onPinBotWidget: (botId: String) -> Unit,
  onSignIn: () -> Unit,
  onRetryConnection: () -> Unit,
  onTrustNewKey: (String?) -> Unit,
  onRouteShareToBot: (botId: String) -> Unit,
  onDismissShare: () -> Unit,
  modifier: Modifier = Modifier,
) {
  var selectedBotFilter by remember(hub?.id) { mutableStateOf<String?>(null) }
  var showNewTopic by remember { mutableStateOf(false) }
  var renameTarget by remember { mutableStateOf<Conversation?>(null) }
  var deleteTarget by remember { mutableStateOf<Conversation?>(null) }
  var groupTarget by remember { mutableStateOf<Conversation?>(null) }

  val bots = hubState.bots
  val botsById = remember(bots) { bots.associateBy { it.id } }
  val runningBotIds = remember(hubState.runs) {
    hubState.runs.values.asSequence().filter { it.isActive }.map { it.botId }.toHashSet()
  }
  val conversations = remember(hubState.conversations, selectedBotFilter) {
    val all = HubSelectors.activeConversations(hubState)
    val filter = selectedBotFilter
    if (filter == null) all else all.filter { it.botId == filter || filter in it.participantBotIds }
  }

  Scaffold(
    modifier = modifier.fillMaxSize(),
    floatingActionButton = {
      if (bots.isNotEmpty()) {
        FloatingActionButton(onClick = { showNewTopic = true }) {
          Icon(Icons.Outlined.Add, contentDescription = "New topic")
        }
      }
    },
  ) { innerPadding ->
    Column(
      modifier =
        Modifier
          .fillMaxSize()
          .padding(bottom = innerPadding.calculateBottomPadding()),
    ) {
      ConnectionBanner(
        state = connectionState,
        onSignIn = onSignIn,
        onRetry = onRetryConnection,
        onTrustNewKey = onTrustNewKey,
      )

      if (bots.isNotEmpty()) {
        LazyRow(
          contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
          horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
          item {
            FilterChip(
              selected = selectedBotFilter == null,
              onClick = { selectedBotFilter = null },
              label = { Text("All bots") },
            )
          }
          items(bots, key = { it.id }) { bot ->
            val running = bot.id in runningBotIds
            var botMenuExpanded by remember { mutableStateOf(false) }
            Box {
              FilterChip(
                selected = selectedBotFilter == bot.id,
                onClick = {
                  selectedBotFilter = if (selectedBotFilter == bot.id) null else bot.id
                },
                leadingIcon = {
                  BotAvatarView(
                    avatar = bot.avatar,
                    name = bot.name,
                    hubOrigin = hub?.origin,
                    imageLoader = imageLoader,
                    size = 24.dp,
                    isRunning = running,
                  )
                },
                trailingIcon = {
                  IconButton(
                    onClick = { botMenuExpanded = true },
                    modifier = Modifier.size(20.dp),
                  ) {
                    Icon(
                      Icons.Outlined.MoreVert,
                      contentDescription = "${bot.name} options",
                      modifier = Modifier.size(16.dp),
                    )
                  }
                },
                label = { Text(bot.name, maxLines = 1, overflow = TextOverflow.Ellipsis) },
              )
              DropdownMenu(
                expanded = botMenuExpanded,
                onDismissRequest = { botMenuExpanded = false },
              ) {
                val mainConv = HubSelectors.mainConversationForBot(hubState, bot.id)
                DropdownMenuItem(
                  text = { Text("Open main chat") },
                  onClick = {
                    botMenuExpanded = false
                    onOpenChat(mainConv?.id, bot.id)
                  },
                )
                DropdownMenuItem(
                  text = { Text("New topic") },
                  onClick = {
                    botMenuExpanded = false
                    onCreateTopic(bot.id, null, emptyList())
                  },
                )
                if (mainConv != null) {
                  DropdownMenuItem(
                    text = { Text("Restart main chat") },
                    onClick = {
                      botMenuExpanded = false
                      onRestartConversation(mainConv.id)
                    },
                  )
                }
                DropdownMenuItem(
                  text = { Text("Add to home screen") },
                  onClick = {
                    botMenuExpanded = false
                    onPinBotWidget(bot.id)
                  },
                )
              }
            }
          }
        }
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))
      }

      // Main list: Show conversations, plus quick-start rows for any bots without a main conversation yet.
      val botsWithoutMain = remember(bots, conversations, selectedBotFilter) {
        if (selectedBotFilter != null) {
          val targetBot = bots.firstOrNull { it.id == selectedBotFilter }
          val hasMain = conversations.any { it.botId == selectedBotFilter && it.isMain }
          if (targetBot != null && !hasMain) listOf(targetBot) else emptyList()
        } else {
          bots.filter { b -> conversations.none { it.botId == b.id && it.isMain } }
        }
      }

      if (conversations.isEmpty() && botsWithoutMain.isEmpty()) {
        Box(
          modifier = Modifier.fillMaxSize().padding(24.dp),
          contentAlignment = Alignment.Center,
        ) {
          Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Icon(
              imageVector = Icons.Outlined.ChatBubbleOutline,
              contentDescription = null,
              modifier = Modifier.size(44.dp),
              tint = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Spacer(Modifier.height(12.dp))
            Text(
              text = if (connectionState is ConnectionState.Live) "No conversations yet" else "Waiting for Hub sync",
              style = MaterialTheme.typography.titleMedium,
            )
            Spacer(Modifier.height(4.dp))
            Text(
              text = "Start a chat with any bot once connected.",
              style = MaterialTheme.typography.bodySmall,
              color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
          }
        }
      } else {
        LazyColumn(modifier = Modifier.fillMaxSize()) {
          items(botsWithoutMain, key = { "start:${it.id}" }) { bot ->
            BotQuickStartRow(
              bot = bot,
              hubOrigin = hub?.origin,
              imageLoader = imageLoader,
              onClick = { onOpenChat(null, bot.id) },
            )
            HorizontalDivider(
              color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.35f),
              modifier = Modifier.padding(start = 76.dp),
            )
          }
          items(conversations, key = { it.id }) { conv ->
            val leadBot = botsById[conv.botId]
            val activeRun =
              remember(hubState.runs, hubState.runIdsByConversation, conv.id) {
                HubSelectors.activeRun(hubState, conv.id)
              }
            val messages = hubState.messages[conv.id].orEmpty()
            val lastMessage = remember(messages) { messages.lastOrNull { it.boundary == null } }
            val unread =
              remember(messages, hubState.lastReadAtByConversation[conv.id]) {
                HubSelectors.unreadCountFor(hubState, conv.id)
              }
            ConversationRow(
              conversation = conv,
              bot = leadBot,
              hubOrigin = hub?.origin,
              imageLoader = imageLoader,
              isRunning = activeRun != null,
              unreadCount = unread,
              previewText =
                when {
                  activeRun != null && lastMessage?.final == false -> lastMessage.text.ifBlank { "Thinking…" }
                  activeRun != null -> "Running…"
                  lastMessage != null -> lastMessage.text.ifBlank { "(Attachment)" }
                  else -> if (conv.isMain) "Main chat" else "Empty topic"
                },
              timestampMs = lastMessage?.createdAt ?: conv.updatedAt,
              onClick = { onOpenChat(conv.id, conv.botId) },
              onRename = { renameTarget = conv },
              onRestart = { onRestartConversation(conv.id) },
              onManageGroup = { groupTarget = conv },
              onDelete = { deleteTarget = conv },
              onPinWidget = { onPinBotWidget(conv.botId) },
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

  if (showNewTopic) {
    NewTopicDialog(
      bots = bots,
      initialBotId = selectedBotFilter,
      onDismiss = { showNewTopic = false },
      onCreate = { botId, title, extraIds ->
        onCreateTopic(botId, title, extraIds)
      },
    )
  }

  renameTarget?.let { target ->
    var newTitle by remember(target.id) { mutableStateOf(target.title) }
    AlertDialog(
      onDismissRequest = { renameTarget = null },
      title = { Text("Rename topic") },
      text = {
        OutlinedTextField(
          value = newTitle,
          onValueChange = { newTitle = it },
          label = { Text("Title") },
          singleLine = true,
          modifier = Modifier.fillMaxWidth(),
        )
      },
      confirmButton = {
        Button(
          enabled = newTitle.isNotBlank(),
          onClick = {
            onRenameTopic(target.id, newTitle)
            renameTarget = null
          },
        ) {
          Text("Save")
        }
      },
      dismissButton = {
        TextButton(onClick = { renameTarget = null }) { Text("Cancel") }
      },
    )
  }

  deleteTarget?.let { target ->
    AlertDialog(
      onDismissRequest = { deleteTarget = null },
      title = { Text("Delete topic?") },
      text = { Text("Delete \"${target.title.ifBlank { "New topic" }}\" and all its messages?") },
      confirmButton = {
        Button(
          onClick = {
            onDeleteTopic(target.id)
            deleteTarget = null
          },
        ) {
          Text("Delete")
        }
      },
      dismissButton = {
        TextButton(onClick = { deleteTarget = null }) { Text("Cancel") }
      },
    )
  }

  groupTarget?.let { target ->
    GroupBotsDialog(
      bots = bots,
      leadBotId = target.botId,
      currentParticipants = target.participantBotIds,
      onDismiss = { groupTarget = null },
      onSave = { extraIds -> onSetConversationBots(target.id, extraIds) },
    )
  }

  if (pendingShare != null) {
    AlertDialog(
      onDismissRequest = onDismissShare,
      title = { Text("Share to bot") },
      text = {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
          Text(
            text = "Choose which bot should receive the shared content in its composer.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
          )
          bots.forEach { bot ->
            Surface(
              shape = RoundedCornerShape(12.dp),
              color = MaterialTheme.colorScheme.surfaceContainerLow,
              modifier =
                Modifier
                  .fillMaxWidth()
                  .clickable { onRouteShareToBot(bot.id) },
            ) {
              Row(
                modifier = Modifier.padding(10.dp),
                verticalAlignment = Alignment.CenterVertically,
              ) {
                BotAvatarView(
                  avatar = bot.avatar,
                  name = bot.name,
                  hubOrigin = hub?.origin,
                  imageLoader = imageLoader,
                  size = 36.dp,
                )
                Spacer(Modifier.width(12.dp))
                Text(bot.name, style = MaterialTheme.typography.titleSmall)
              }
            }
          }
        }
      },
      confirmButton = {},
      dismissButton = {
        TextButton(onClick = onDismissShare) { Text("Cancel") }
      },
    )
  }
}

@Composable
private fun BotQuickStartRow(
  bot: Bot,
  hubOrigin: String?,
  imageLoader: ImageLoader,
  onClick: () -> Unit,
) {
  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .clickable(onClick = onClick)
        .padding(horizontal = 16.dp, vertical = 12.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    BotAvatarView(
      avatar = bot.avatar,
      name = bot.name,
      hubOrigin = hubOrigin,
      imageLoader = imageLoader,
      size = 48.dp,
    )
    Spacer(Modifier.width(12.dp))
    Column(modifier = Modifier.weight(1f)) {
      Text(bot.name, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
      Text(
        text = "Start conversation with ${bot.name}",
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
    }
  }
}

@Composable
private fun ConversationRow(
  conversation: Conversation,
  bot: Bot?,
  hubOrigin: String?,
  imageLoader: ImageLoader,
  isRunning: Boolean,
  unreadCount: Int,
  previewText: String,
  timestampMs: Long,
  onClick: () -> Unit,
  onRename: () -> Unit,
  onRestart: () -> Unit,
  onManageGroup: () -> Unit,
  onDelete: () -> Unit,
  onPinWidget: () -> Unit,
) {
  var menuOpen by remember { mutableStateOf(false) }
  val title =
    if (conversation.isMain) {
      bot?.name ?: conversation.title.ifBlank { "Chat" }
    } else {
      conversation.title.ifBlank { "New topic" }
    }

  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .clickable(onClick = onClick)
        .padding(start = 16.dp, end = 4.dp, top = 12.dp, bottom = 12.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    BotAvatarView(
      avatar = bot?.avatar,
      name = bot?.name ?: title,
      hubOrigin = hubOrigin,
      imageLoader = imageLoader,
      size = 48.dp,
      isRunning = isRunning,
    )
    Spacer(Modifier.width(12.dp))
    Column(modifier = Modifier.weight(1f)) {
      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
      ) {
        Text(
          text = title,
          style = MaterialTheme.typography.titleMedium,
          fontWeight = if (unreadCount > 0) FontWeight.Bold else FontWeight.SemiBold,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
          modifier = Modifier.weight(1f, fill = false),
        )
        if (!conversation.isMain) {
          Surface(
            shape = RoundedCornerShape(6.dp),
            color = MaterialTheme.colorScheme.secondaryContainer,
          ) {
            val extraCount = (conversation.participantBotIds.size - 1).coerceAtLeast(0)
            val label =
              if (extraCount > 0) "${bot?.name ?: "Topic"} +$extraCount"
              else (bot?.name ?: "Topic")
            Text(
              text = label,
              style = MaterialTheme.typography.labelSmall,
              color = MaterialTheme.colorScheme.onSecondaryContainer,
              modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
            )
          }
        }
        Spacer(Modifier.weight(1f))
        if (timestampMs > 0L) {
          Text(
            text = formatCompactTime(timestampMs),
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
          )
        }
      }
      Spacer(Modifier.height(2.dp))
      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Text(
          text = previewText.replace('\n', ' '),
          style = MaterialTheme.typography.bodySmall,
          color =
            if (isRunning) MaterialTheme.colorScheme.primary
            else MaterialTheme.colorScheme.onSurfaceVariant,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
          modifier = Modifier.weight(1f),
        )
        if (unreadCount > 0) {
          Spacer(Modifier.width(8.dp))
          Badge { Text(unreadCount.toString()) }
        }
      }
    }
    Box {
      IconButton(onClick = { menuOpen = true }) {
        Icon(Icons.Outlined.MoreVert, contentDescription = "Conversation actions")
      }
      DropdownMenu(
        expanded = menuOpen,
        onDismissRequest = { menuOpen = false },
      ) {
        if (!conversation.isMain) {
          DropdownMenuItem(
            text = { Text("Rename topic") },
            onClick = {
              menuOpen = false
              onRename()
            },
          )
          DropdownMenuItem(
            text = { Text("Group bots") },
            onClick = {
              menuOpen = false
              onManageGroup()
            },
          )
        }
        DropdownMenuItem(
          text = { Text("Restart conversation") },
          onClick = {
            menuOpen = false
            onRestart()
          },
        )
        DropdownMenuItem(
          text = { Text("Pin bot to home screen") },
          onClick = {
            menuOpen = false
            onPinWidget()
          },
        )
        if (!conversation.isMain) {
          DropdownMenuItem(
            text = { Text("Delete topic", color = MaterialTheme.colorScheme.error) },
            onClick = {
              menuOpen = false
              onDelete()
            },
          )
        }
      }
    }
  }
}

private fun formatCompactTime(epochMs: Long): String {
  val now = System.currentTimeMillis()
  val diff = now - epochMs
  return when {
    diff < 24 * 60 * 60 * 1000L -> SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date(epochMs))
    else -> SimpleDateFormat("MMM d", Locale.getDefault()).format(Date(epochMs))
  }
}
