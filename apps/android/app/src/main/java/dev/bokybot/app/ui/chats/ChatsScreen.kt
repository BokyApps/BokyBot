package dev.bokybot.app.ui.chats

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.Tag
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Badge
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import coil3.ImageLoader
import dev.bokybot.app.core.Hub
import dev.bokybot.app.protocol.Bot
import dev.bokybot.app.protocol.Conversation
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.share.StagedShare
import dev.bokybot.app.state.ApprovalBadgeIndex
import dev.bokybot.app.state.BotChatGroup
import dev.bokybot.app.state.HubSelectors
import dev.bokybot.app.state.HubState
import dev.bokybot.app.ui.components.BotAvatarView
import dev.bokybot.app.ui.components.ConnectionBanner
import dev.bokybot.app.ui.components.GroupBotsDialog
import dev.bokybot.app.ui.components.NewTopicDialog
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

@OptIn(ExperimentalFoundationApi::class)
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
  var expandedBotTopics by remember(hub?.id) { mutableStateOf<Set<String>>(emptySet()) }
  var showNewTopic by remember { mutableStateOf(false) }
  var newTopicInitialBotId by remember { mutableStateOf<String?>(null) }
  var renameTarget by remember { mutableStateOf<Conversation?>(null) }
  var deleteTarget by remember { mutableStateOf<Conversation?>(null) }
  var groupTarget by remember { mutableStateOf<Conversation?>(null) }

  val activeBots = remember(hubState.bots) { hubState.bots.filter { it.archivedAt == null } }
  val runningBotIds = remember(hubState.runs) {
    hubState.runs.values.asSequence().filter { it.isActive }.map { it.botId }.toHashSet()
  }
  // Approval attention, built once from exactly the cards the chats show; reused by the
  // bot ordering, the bot badges and the topic rows.
  val approvalBadges =
    remember(hubState.bots, hubState.approvals, hubState.tasks, hubState.conversations, hubState.runs) {
      HubSelectors.approvalBadgeIndex(hubState)
    }
  val botGroups =
    remember(
      hubState.bots,
      hubState.conversations,
      hubState.tasks,
      hubState.messages,
      hubState.primaryBotId,
      selectedBotFilter,
      approvalBadges,
    ) {
      HubSelectors.botChatGroups(hubState, selectedBotFilter, approvalBadges)
    }

  Scaffold(
    modifier = modifier.fillMaxSize(),
    floatingActionButton = {
      if (activeBots.isNotEmpty() && selectedBotFilter == null) {
        FloatingActionButton(
          onClick = {
            newTopicInitialBotId = null
            showNewTopic = true
          },
        ) {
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

      if (activeBots.isNotEmpty()) {
        BotSelectorStrip(
          bots = activeBots,
          selectedBotId = selectedBotFilter,
          runningBotIds = runningBotIds,
          pendingApprovalBotIds = approvalBadges.countByBot.keys,
          hubOrigin = hub?.origin,
          imageLoader = imageLoader,
          onSelectBot = { botId ->
            selectedBotFilter =
              if (botId != null && selectedBotFilter == botId) null else botId
          },
          onOpenMainChat = { botId ->
            val mainConv = HubSelectors.mainConversationForBot(hubState, botId)
            onOpenChat(mainConv?.id, botId)
          },
          onNewTopicForBot = { botId ->
            newTopicInitialBotId = botId
            showNewTopic = true
          },
          onRestartMainChat = { botId ->
            val mainConv = HubSelectors.mainConversationForBot(hubState, botId)
            if (mainConv != null) onRestartConversation(mainConv.id)
          },
          onPinWidget = onPinBotWidget,
          hasMainConversation = { botId ->
            HubSelectors.mainConversationForBot(hubState, botId) != null
          },
        )
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.4f))
      }

      if (botGroups.isEmpty()) {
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
              text =
                if (connectionState is ConnectionState.Live) "No conversations yet"
                else "Waiting for Hub sync",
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
      } else if (selectedBotFilter != null) {
        val group = botGroups.first()
        val isTopicsExpanded = group.bot.id in expandedBotTopics
        SingleBotChatView(
          group = group,
          hubState = hubState,
          approvalBadges = approvalBadges,
          hubOrigin = hub?.origin,
          imageLoader = imageLoader,
          topicsExpanded = isTopicsExpanded,
          onToggleTopics = {
            expandedBotTopics =
              if (isTopicsExpanded) expandedBotTopics - group.bot.id
              else expandedBotTopics + group.bot.id
          },
          onOpenChat = onOpenChat,
          onNewTopic = {
            newTopicInitialBotId = group.bot.id
            showNewTopic = true
          },
          onRenameTopic = { renameTarget = it },
          onManageGroup = { groupTarget = it },
          onRestartConversation = onRestartConversation,
          onDeleteTopic = { deleteTarget = it },
          onPinWidget = onPinBotWidget,
        )
      } else {
        LazyColumn(
          modifier = Modifier.fillMaxSize(),
          contentPadding = PaddingValues(top = 6.dp, bottom = 88.dp),
        ) {
          items(botGroups, key = { it.bot.id }) { group ->
            val isExpanded = group.bot.id in expandedBotTopics
            AllBotsGroupItem(
              group = group,
              hubState = hubState,
              approvalBadges = approvalBadges,
              hubOrigin = hub?.origin,
              imageLoader = imageLoader,
              topicsExpanded = isExpanded,
              onToggleTopics = {
                expandedBotTopics =
                  if (isExpanded) expandedBotTopics - group.bot.id
                  else expandedBotTopics + group.bot.id
              },
              onOpenChat = onOpenChat,
              onNewTopic = {
                newTopicInitialBotId = group.bot.id
                showNewTopic = true
              },
              onRenameTopic = { renameTarget = it },
              onManageGroup = { groupTarget = it },
              onRestartConversation = onRestartConversation,
              onDeleteTopic = { deleteTarget = it },
              onPinWidget = onPinBotWidget,
            )
            HorizontalDivider(
              color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.28f),
              modifier = Modifier.padding(start = 76.dp, end = 16.dp),
            )
          }
        }
      }
    }
  }

  if (showNewTopic) {
    NewTopicDialog(
      bots = activeBots,
      initialBotId = newTopicInitialBotId ?: selectedBotFilter,
      onDismiss = { showNewTopic = false },
      onCreate = { botId, title, extraIds ->
        onCreateTopic(botId, title, extraIds)
        expandedBotTopics = expandedBotTopics + botId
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
            onRenameTopic(target.id, newTitle.trim())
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
      bots = activeBots,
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
          activeBots.forEach { bot ->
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

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun BotSelectorStrip(
  bots: List<Bot>,
  selectedBotId: String?,
  runningBotIds: Set<String>,
  pendingApprovalBotIds: Set<String>,
  hubOrigin: String?,
  imageLoader: ImageLoader,
  onSelectBot: (String?) -> Unit,
  onOpenMainChat: (String) -> Unit,
  onNewTopicForBot: (String) -> Unit,
  onRestartMainChat: (String) -> Unit,
  onPinWidget: (String) -> Unit,
  hasMainConversation: (String) -> Boolean,
) {
  val haptics = LocalHapticFeedback.current
  LazyRow(
    contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
    horizontalArrangement = Arrangement.spacedBy(8.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    item(key = "filter:all") {
      val selected = selectedBotId == null
      Surface(
        shape = RoundedCornerShape(20.dp),
        color =
          if (selected) MaterialTheme.colorScheme.primaryContainer
          else MaterialTheme.colorScheme.surfaceContainerLow,
        border =
          if (selected) null
          else BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f)),
        modifier =
          Modifier
            .clip(RoundedCornerShape(20.dp))
            .clickable { onSelectBot(null) },
      ) {
        Text(
          text = "All",
          style = MaterialTheme.typography.labelLarge,
          fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
          color =
            if (selected) MaterialTheme.colorScheme.onPrimaryContainer
            else MaterialTheme.colorScheme.onSurfaceVariant,
          modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
        )
      }
    }

    items(bots, key = { it.id }) { bot ->
      val selected = selectedBotId == bot.id
      val running = bot.id in runningBotIds
      var menuExpanded by remember { mutableStateOf(false) }

      Box {
        Surface(
          shape = RoundedCornerShape(20.dp),
          color =
            if (selected) MaterialTheme.colorScheme.primaryContainer
            else MaterialTheme.colorScheme.surfaceContainerLow,
          border =
            if (selected) null
            else BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f)),
          modifier =
            Modifier
              .clip(RoundedCornerShape(20.dp))
              .combinedClickable(
                onClick = { onSelectBot(bot.id) },
                onLongClick = {
                  haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                  menuExpanded = true
                },
              ),
        ) {
          Row(
            modifier = Modifier.padding(start = 6.dp, end = 12.dp, top = 5.dp, bottom = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
          ) {
            Box {
              BotAvatarView(
                avatar = bot.avatar,
                name = bot.name,
                hubOrigin = hubOrigin,
                imageLoader = imageLoader,
                size = 26.dp,
                isRunning = running,
              )
              if (bot.id in pendingApprovalBotIds) {
                ApprovalAttentionDot(modifier = Modifier.align(Alignment.TopEnd))
              }
            }
            Text(
              text = bot.name,
              style = MaterialTheme.typography.labelLarge,
              fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
              color =
                if (selected) MaterialTheme.colorScheme.onPrimaryContainer
                else MaterialTheme.colorScheme.onSurface,
              maxLines = 1,
              overflow = TextOverflow.Ellipsis,
            )
          }
        }

        DropdownMenu(
          expanded = menuExpanded,
          onDismissRequest = { menuExpanded = false },
        ) {
          DropdownMenuItem(
            text = { Text("Open main chat") },
            onClick = {
              menuExpanded = false
              onOpenMainChat(bot.id)
            },
          )
          DropdownMenuItem(
            text = { Text("New topic") },
            onClick = {
              menuExpanded = false
              onNewTopicForBot(bot.id)
            },
          )
          if (hasMainConversation(bot.id)) {
            DropdownMenuItem(
              text = { Text("Restart main chat") },
              onClick = {
                menuExpanded = false
                onRestartMainChat(bot.id)
              },
            )
          }
          DropdownMenuItem(
            text = { Text("Pin to home screen") },
            onClick = {
              menuExpanded = false
              onPinWidget(bot.id)
            },
          )
        }
      }
    }
  }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun SingleBotChatView(
  group: BotChatGroup,
  hubState: HubState,
  approvalBadges: ApprovalBadgeIndex,
  hubOrigin: String?,
  imageLoader: ImageLoader,
  topicsExpanded: Boolean,
  onToggleTopics: () -> Unit,
  onOpenChat: (conversationId: String?, botId: String?) -> Unit,
  onNewTopic: () -> Unit,
  onRenameTopic: (Conversation) -> Unit,
  onManageGroup: (Conversation) -> Unit,
  onRestartConversation: (String) -> Unit,
  onDeleteTopic: (Conversation) -> Unit,
  onPinWidget: (String) -> Unit,
) {
  val bot = group.bot
  val mainConv = group.mainConversation
  val pendingApprovalCount = approvalBadges.countForBot(bot.id)
  val mainPreview = rememberConversationPreview(hubState, mainConv, isMain = true, botName = bot.name)
  val hasTopicActivity =
    remember(hubState.runs, hubState.messages, hubState.lastReadAtByConversation, group.topics) {
      group.topics.any { topic ->
        HubSelectors.activeRun(hubState, topic.id) != null ||
          HubSelectors.unreadCountFor(hubState, topic.id) > 0
      }
    }
  val haptics = LocalHapticFeedback.current
  var mainMenuOpen by remember { mutableStateOf(false) }

  LazyColumn(
    modifier = Modifier.fillMaxSize(),
    contentPadding = PaddingValues(horizontal = 16.dp, vertical = 14.dp),
    verticalArrangement = Arrangement.spacedBy(12.dp),
  ) {
    item(key = "single:main:${bot.id}") {
      Box {
        Surface(
          shape = RoundedCornerShape(18.dp),
          color = MaterialTheme.colorScheme.surfaceContainerLow,
          border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.45f)),
          modifier =
            Modifier
              .fillMaxWidth()
              .clip(RoundedCornerShape(18.dp))
              .combinedClickable(
                onClick = { onOpenChat(mainConv?.id, bot.id) },
                onLongClick = {
                  haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                  mainMenuOpen = true
                },
              ),
        ) {
          Row(
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            BotAvatarView(
              avatar = bot.avatar,
              name = bot.name,
              hubOrigin = hubOrigin,
              imageLoader = imageLoader,
              size = 52.dp,
              isRunning = mainPreview.isRunning,
            )
            Spacer(Modifier.width(14.dp))
            Column(modifier = Modifier.weight(1f)) {
              Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
              ) {
                Text(
                  text = bot.name,
                  style = MaterialTheme.typography.titleMedium,
                  fontWeight =
                    if (mainPreview.unreadCount > 0) FontWeight.Bold else FontWeight.SemiBold,
                  maxLines = 1,
                  overflow = TextOverflow.Ellipsis,
                  modifier = Modifier.weight(1f, fill = false),
                )
                Surface(
                  shape = RoundedCornerShape(6.dp),
                  color = MaterialTheme.colorScheme.surfaceContainerHigh,
                ) {
                  Text(
                    text = "Main",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                  )
                }
                Spacer(Modifier.weight(1f))
                if (mainPreview.timestampMs > 0L) {
                  Text(
                    text = formatCompactTime(mainPreview.timestampMs),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                  )
                }
              }
              Spacer(Modifier.height(4.dp))
              Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
              ) {
                Text(
                  text = mainPreview.text,
                  style = MaterialTheme.typography.bodyMedium,
                  color =
                    if (mainPreview.isRunning) MaterialTheme.colorScheme.primary
                    else MaterialTheme.colorScheme.onSurfaceVariant,
                  maxLines = 2,
                  overflow = TextOverflow.Ellipsis,
                  modifier = Modifier.weight(1f),
                )
                if (pendingApprovalCount > 0) {
                  Spacer(Modifier.width(10.dp))
                  ApprovalAttentionPill(pendingApprovalCount)
                }
                if (mainPreview.unreadCount > 0) {
                  Spacer(Modifier.width(10.dp))
                  Badge { Text(mainPreview.unreadCount.toString()) }
                }
              }
            }
          }
        }

        DropdownMenu(
          expanded = mainMenuOpen,
          onDismissRequest = { mainMenuOpen = false },
        ) {
          DropdownMenuItem(
            text = { Text("New topic") },
            onClick = {
              mainMenuOpen = false
              onNewTopic()
            },
          )
          if (mainConv != null) {
            DropdownMenuItem(
              text = { Text("Restart conversation") },
              onClick = {
                mainMenuOpen = false
                onRestartConversation(mainConv.id)
              },
            )
          }
          DropdownMenuItem(
            text = { Text("Pin bot to home screen") },
            onClick = {
              mainMenuOpen = false
              onPinWidget(bot.id)
            },
          )
        }
      }
    }

    item(key = "single:topics_controls:${bot.id}") {
      Row(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        if (group.topics.isNotEmpty()) {
          TopicsTogglePill(
            count = group.topics.size,
            expanded = topicsExpanded,
            hasBadge = !topicsExpanded && hasTopicActivity,
            onClick = onToggleTopics,
          )
        } else {
          Text(
            text = "No topical chats yet",
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(start = 4.dp),
          )
        }
        Spacer(Modifier.weight(1f))
        Surface(
          shape = RoundedCornerShape(12.dp),
          color = MaterialTheme.colorScheme.primaryContainer,
          modifier =
            Modifier
              .clip(RoundedCornerShape(12.dp))
              .clickable(onClick = onNewTopic),
        ) {
          Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
          ) {
            Icon(
              imageVector = Icons.Outlined.Add,
              contentDescription = null,
              tint = MaterialTheme.colorScheme.onPrimaryContainer,
              modifier = Modifier.size(16.dp),
            )
            Text(
              text = "New topic",
              style = MaterialTheme.typography.labelMedium,
              fontWeight = FontWeight.SemiBold,
              color = MaterialTheme.colorScheme.onPrimaryContainer,
            )
          }
        }
      }
    }

    if (group.topics.isNotEmpty()) {
      item(key = "single:topics_list:${bot.id}") {
        AnimatedVisibility(
          visible = topicsExpanded,
          enter = expandVertically() + fadeIn(),
          exit = shrinkVertically() + fadeOut(),
        ) {
          TopicThreadsBranch(
            topics = group.topics,
            hubState = hubState,
            approvalBadges = approvalBadges,
            startIndent = 10.dp,
            onOpenTopic = { topic -> onOpenChat(topic.id, topic.botId) },
            onRenameTopic = onRenameTopic,
            onManageGroup = onManageGroup,
            onRestartTopic = { topic -> onRestartConversation(topic.id) },
            onDeleteTopic = onDeleteTopic,
          )
        }
      }
    }
  }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun AllBotsGroupItem(
  group: BotChatGroup,
  hubState: HubState,
  approvalBadges: ApprovalBadgeIndex,
  hubOrigin: String?,
  imageLoader: ImageLoader,
  topicsExpanded: Boolean,
  onToggleTopics: () -> Unit,
  onOpenChat: (conversationId: String?, botId: String?) -> Unit,
  onNewTopic: () -> Unit,
  onRenameTopic: (Conversation) -> Unit,
  onManageGroup: (Conversation) -> Unit,
  onRestartConversation: (String) -> Unit,
  onDeleteTopic: (Conversation) -> Unit,
  onPinWidget: (String) -> Unit,
) {
  val bot = group.bot
  val mainConv = group.mainConversation
  val pendingApprovalCount = approvalBadges.countForBot(bot.id)
  val mainPreview = rememberConversationPreview(hubState, mainConv, isMain = true, botName = bot.name)
  val hasTopicActivity =
    remember(hubState.runs, hubState.messages, hubState.lastReadAtByConversation, group.topics) {
      group.topics.any { topic ->
        HubSelectors.activeRun(hubState, topic.id) != null ||
          HubSelectors.unreadCountFor(hubState, topic.id) > 0
      }
    }
  val haptics = LocalHapticFeedback.current
  var menuOpen by remember { mutableStateOf(false) }

  Column(modifier = Modifier.fillMaxWidth()) {
    Box {
      Row(
        modifier =
          Modifier
            .fillMaxWidth()
            .combinedClickable(
              onClick = { onOpenChat(mainConv?.id, bot.id) },
              onLongClick = {
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                menuOpen = true
              },
            )
            .padding(
              start = 16.dp,
              end = 16.dp,
              top = 12.dp,
              bottom = if (group.topics.isNotEmpty()) 6.dp else 12.dp,
            ),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        BotAvatarView(
          avatar = bot.avatar,
          name = bot.name,
          hubOrigin = hubOrigin,
          imageLoader = imageLoader,
          size = 48.dp,
          isRunning = mainPreview.isRunning,
        )
        Spacer(Modifier.width(12.dp))
        Column(modifier = Modifier.weight(1f)) {
          Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
          ) {
            Text(
              text = bot.name,
              style = MaterialTheme.typography.titleMedium,
              fontWeight =
                if (mainPreview.unreadCount > 0) FontWeight.Bold else FontWeight.SemiBold,
              maxLines = 1,
              overflow = TextOverflow.Ellipsis,
              modifier = Modifier.weight(1f),
            )
            if (mainPreview.timestampMs > 0L) {
              Text(
                text = formatCompactTime(mainPreview.timestampMs),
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
              text = mainPreview.text,
              style = MaterialTheme.typography.bodySmall,
              color =
                if (mainPreview.isRunning) MaterialTheme.colorScheme.primary
                else MaterialTheme.colorScheme.onSurfaceVariant,
              maxLines = 1,
              overflow = TextOverflow.Ellipsis,
              modifier = Modifier.weight(1f),
            )
            if (pendingApprovalCount > 0) {
              Spacer(Modifier.width(8.dp))
              ApprovalAttentionPill(pendingApprovalCount)
            }
            if (mainPreview.unreadCount > 0) {
              Spacer(Modifier.width(8.dp))
              Badge { Text(mainPreview.unreadCount.toString()) }
            }
          }
        }
      }

      DropdownMenu(
        expanded = menuOpen,
        onDismissRequest = { menuOpen = false },
      ) {
        DropdownMenuItem(
          text = { Text("New topic") },
          onClick = {
            menuOpen = false
            onNewTopic()
          },
        )
        if (mainConv != null) {
          DropdownMenuItem(
            text = { Text("Restart conversation") },
            onClick = {
              menuOpen = false
              onRestartConversation(mainConv.id)
            },
          )
        }
        DropdownMenuItem(
          text = { Text("Pin bot to home screen") },
          onClick = {
            menuOpen = false
            onPinWidget(bot.id)
          },
        )
      }
    }

    if (group.topics.isNotEmpty()) {
      Box(
        modifier =
          Modifier
            .fillMaxWidth()
            .padding(start = 76.dp, end = 16.dp, bottom = if (topicsExpanded) 6.dp else 10.dp),
      ) {
        TopicsTogglePill(
          count = group.topics.size,
          expanded = topicsExpanded,
          hasBadge = !topicsExpanded && hasTopicActivity,
          onClick = onToggleTopics,
        )
      }

      AnimatedVisibility(
        visible = topicsExpanded,
        enter = expandVertically() + fadeIn(),
        exit = shrinkVertically() + fadeOut(),
      ) {
        Box(modifier = Modifier.padding(start = 28.dp, end = 16.dp, bottom = 10.dp)) {
          TopicThreadsBranch(
            topics = group.topics,
            hubState = hubState,
            approvalBadges = approvalBadges,
            startIndent = 12.dp,
            onOpenTopic = { topic -> onOpenChat(topic.id, topic.botId) },
            onRenameTopic = onRenameTopic,
            onManageGroup = onManageGroup,
            onRestartTopic = { topic -> onRestartConversation(topic.id) },
            onDeleteTopic = onDeleteTopic,
          )
        }
      }
    }
  }
}

@Composable
private fun TopicsTogglePill(
  count: Int,
  expanded: Boolean,
  hasBadge: Boolean,
  onClick: () -> Unit,
) {
  val label = "$count ${if (count == 1) "topic" else "topics"}"
  Surface(
    shape = RoundedCornerShape(10.dp),
    color =
      if (expanded) MaterialTheme.colorScheme.secondaryContainer
      else MaterialTheme.colorScheme.surfaceContainerHigh,
    modifier =
      Modifier
        .clip(RoundedCornerShape(10.dp))
        .clickable(onClick = onClick),
  ) {
    Row(
      modifier = Modifier.padding(start = 8.dp, end = 10.dp, top = 5.dp, bottom = 5.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
      Icon(
        imageVector =
          if (expanded) Icons.Outlined.KeyboardArrowDown
          else Icons.AutoMirrored.Outlined.KeyboardArrowRight,
        contentDescription = if (expanded) "Collapse topics" else "Expand topics",
        tint =
          if (expanded) MaterialTheme.colorScheme.onSecondaryContainer
          else MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.size(16.dp),
      )
      Text(
        text = label,
        style = MaterialTheme.typography.labelMedium,
        fontWeight = FontWeight.Medium,
        color =
          if (expanded) MaterialTheme.colorScheme.onSecondaryContainer
          else MaterialTheme.colorScheme.onSurfaceVariant,
      )
      if (hasBadge) {
        Spacer(Modifier.width(2.dp))
        Box(
          modifier =
            Modifier
              .size(7.dp)
              .clip(CircleShape)
              .background(MaterialTheme.colorScheme.primary),
        )
      }
    }
  }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun TopicThreadsBranch(
  topics: List<Conversation>,
  hubState: HubState,
  approvalBadges: ApprovalBadgeIndex,
  startIndent: androidx.compose.ui.unit.Dp,
  onOpenTopic: (Conversation) -> Unit,
  onRenameTopic: (Conversation) -> Unit,
  onManageGroup: (Conversation) -> Unit,
  onRestartTopic: (Conversation) -> Unit,
  onDeleteTopic: (Conversation) -> Unit,
) {
  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .height(IntrinsicSize.Min)
        .padding(start = startIndent),
  ) {
    Box(
      modifier =
        Modifier
          .width(2.dp)
          .fillMaxHeight()
          .padding(vertical = 4.dp)
          .clip(RoundedCornerShape(1.dp))
          .background(MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.65f)),
    )
    Spacer(Modifier.width(12.dp))
    Column(
      modifier = Modifier.weight(1f),
      verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
      topics.forEach { topic ->
        TopicThreadRow(
          conversation = topic,
          hubState = hubState,
          approvalCount = approvalBadges.countForConversation(topic.id),
          onClick = { onOpenTopic(topic) },
          onRename = { onRenameTopic(topic) },
          onManageGroup = { onManageGroup(topic) },
          onRestart = { onRestartTopic(topic) },
          onDelete = { onDeleteTopic(topic) },
        )
      }
    }
  }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun TopicThreadRow(
  conversation: Conversation,
  hubState: HubState,
  approvalCount: Int,
  onClick: () -> Unit,
  onRename: () -> Unit,
  onManageGroup: () -> Unit,
  onRestart: () -> Unit,
  onDelete: () -> Unit,
) {
  val preview = rememberConversationPreview(hubState, conversation, isMain = false, botName = null)
  val title = conversation.title.ifBlank { "Untitled topic" }
  val extraBots = (conversation.participantBotIds.size - 1).coerceAtLeast(0)
  val haptics = LocalHapticFeedback.current
  var menuOpen by remember { mutableStateOf(false) }

  Box {
    Surface(
      shape = RoundedCornerShape(12.dp),
      color = MaterialTheme.colorScheme.surfaceContainerLow,
      modifier =
        Modifier
          .fillMaxWidth()
          .clip(RoundedCornerShape(12.dp))
          .combinedClickable(
            onClick = onClick,
            onLongClick = {
              haptics.performHapticFeedback(HapticFeedbackType.LongPress)
              menuOpen = true
            },
          ),
    ) {
      Row(
        modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Box(
          modifier = Modifier.size(32.dp),
          contentAlignment = Alignment.Center,
        ) {
          Box(
            modifier =
              Modifier
                .fillMaxSize()
                .clip(RoundedCornerShape(9.dp))
                .background(
                  if (preview.isRunning) MaterialTheme.colorScheme.primaryContainer
                  else MaterialTheme.colorScheme.surfaceContainerHigh,
                ),
            contentAlignment = Alignment.Center,
          ) {
            Icon(
              imageVector = Icons.Outlined.Tag,
              contentDescription = null,
              tint =
                if (preview.isRunning || preview.unreadCount > 0) MaterialTheme.colorScheme.primary
                else MaterialTheme.colorScheme.onSurfaceVariant,
              modifier = Modifier.size(16.dp),
            )
          }
          if (preview.isRunning) {
            Box(
              modifier =
                Modifier
                  .align(Alignment.BottomEnd)
                  .size(8.dp)
                  .clip(CircleShape)
                  .background(Color(0xFF22C55E)),
            )
          }
        }
        Spacer(Modifier.width(10.dp))
        Column(modifier = Modifier.weight(1f)) {
          Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
          ) {
            Text(
              text = title,
              style = MaterialTheme.typography.titleSmall,
              fontWeight = if (preview.unreadCount > 0) FontWeight.Bold else FontWeight.SemiBold,
              maxLines = 1,
              overflow = TextOverflow.Ellipsis,
              modifier = Modifier.weight(1f, fill = false),
            )
            if (extraBots > 0) {
              Surface(
                shape = RoundedCornerShape(6.dp),
                color = MaterialTheme.colorScheme.secondaryContainer,
              ) {
                Text(
                  text = "+$extraBots",
                  style = MaterialTheme.typography.labelSmall,
                  color = MaterialTheme.colorScheme.onSecondaryContainer,
                  modifier = Modifier.padding(horizontal = 5.dp, vertical = 1.dp),
                )
              }
            }
            Spacer(Modifier.weight(1f))
            if (preview.timestampMs > 0L) {
              Text(
                text = formatCompactTime(preview.timestampMs),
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
              text = preview.text,
              style = MaterialTheme.typography.bodySmall,
              color =
                if (preview.isRunning) MaterialTheme.colorScheme.primary
                else MaterialTheme.colorScheme.onSurfaceVariant,
              maxLines = 1,
              overflow = TextOverflow.Ellipsis,
              modifier = Modifier.weight(1f),
            )
            if (approvalCount > 0) {
              Spacer(Modifier.width(8.dp))
              ApprovalAttentionPill(approvalCount)
            }
            if (preview.unreadCount > 0) {
              Spacer(Modifier.width(8.dp))
              Badge { Text(preview.unreadCount.toString()) }
            }
          }
        }
      }
    }

    DropdownMenu(
      expanded = menuOpen,
      onDismissRequest = { menuOpen = false },
    ) {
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
      DropdownMenuItem(
        text = { Text("Restart conversation") },
        onClick = {
          menuOpen = false
          onRestart()
        },
      )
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

private data class ConversationPreview(
  val text: String,
  val timestampMs: Long,
  val isRunning: Boolean,
  val unreadCount: Int,
)

@Composable
private fun rememberConversationPreview(
  hubState: HubState,
  conversation: Conversation?,
  isMain: Boolean,
  botName: String?,
): ConversationPreview {
  if (conversation == null) {
    return ConversationPreview(
      text = if (botName != null) "Start a chat with $botName" else "Main chat",
      timestampMs = 0L,
      isRunning = false,
      unreadCount = 0,
    )
  }
  val activeRun =
    remember(hubState.runs, hubState.runIdsByConversation, conversation.id) {
      HubSelectors.activeRun(hubState, conversation.id)
    }
  val activeSteps =
    remember(hubState.stepsByRun, activeRun?.id) {
      activeRun?.id?.let { HubSelectors.traceStepsForRun(hubState, it) }.orEmpty()
    }
  val messages = hubState.messages[conversation.id].orEmpty()
  val lastMessage = remember(messages) { messages.lastOrNull { it.boundary == null } }
  val unread =
    remember(messages, hubState.lastReadAtByConversation[conversation.id]) {
      HubSelectors.unreadCountFor(hubState, conversation.id)
    }
  val snippet =
    remember(activeRun?.id, activeRun?.status, activeSteps, lastMessage?.id, lastMessage?.text, lastMessage?.final, isMain) {
      when {
        activeRun != null && lastMessage?.final == false && lastMessage.text.isNotBlank() ->
          PreviewFormatter.plainSnippet(lastMessage.text)
        activeRun != null ->
          HubSelectors.activeRunStatusLabel(activeRun, activeSteps)
        lastMessage != null -> {
          val plain = PreviewFormatter.plainSnippet(lastMessage.text)
          if (plain.isNotEmpty()) plain
          else if (lastMessage.attachments.isNotEmpty()) "(Attachment)"
          else if (isMain) "Main chat" else "Empty topic"
        }
        else -> if (isMain) "Main chat" else "Empty topic"
      }
    }
  return ConversationPreview(
    text = snippet,
    timestampMs = lastMessage?.createdAt ?: conversation.updatedAt,
    isRunning = activeRun != null,
    unreadCount = unread,
  )
}

private fun formatCompactTime(epochMs: Long): String {
  val now = System.currentTimeMillis()
  val diff = now - epochMs
  return when {
    diff < 24 * 60 * 60 * 1000L ->
      SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date(epochMs))
    else -> SimpleDateFormat("MMM d", Locale.getDefault()).format(Date(epochMs))
  }
}

/** "1 approval" / "n approvals": a bot or thread has an approval waiting on you. */
@Composable
private fun ApprovalAttentionPill(count: Int) {
  Surface(
    shape = RoundedCornerShape(10.dp),
    color = MaterialTheme.colorScheme.errorContainer,
  ) {
    Text(
      text = if (count == 1) "1 approval" else "$count approvals",
      style = MaterialTheme.typography.labelSmall,
      fontWeight = FontWeight.SemiBold,
      color = MaterialTheme.colorScheme.onErrorContainer,
      maxLines = 1,
      modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
    )
  }
}

/** The compact dot on a bot chip whose bot has an approval waiting. */
@Composable
private fun ApprovalAttentionDot(modifier: Modifier = Modifier) {
  Box(
    modifier =
      modifier
        .size(9.dp)
        .clip(CircleShape)
        .background(MaterialTheme.colorScheme.surface)
        .padding(1.5.dp)
        .clip(CircleShape)
        .background(MaterialTheme.colorScheme.error)
        .semantics { contentDescription = "Approval waiting" },
  )
}
