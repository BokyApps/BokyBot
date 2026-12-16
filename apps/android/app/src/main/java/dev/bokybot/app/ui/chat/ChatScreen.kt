package dev.bokybot.app.ui.chat

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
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
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import dev.bokybot.app.ui.settings.ChatFontScale
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import coil3.ImageLoader
import dev.bokybot.app.core.Hub
import dev.bokybot.app.protocol.Approval
import dev.bokybot.app.protocol.Attachment
import dev.bokybot.app.protocol.Bot
import dev.bokybot.app.protocol.Message
import dev.bokybot.app.protocol.Run
import dev.bokybot.app.protocol.TraceStep
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.state.HubSelectors
import dev.bokybot.app.state.HubState
import dev.bokybot.app.ui.OutgoingMessage
import dev.bokybot.app.ui.PendingUpload
import dev.bokybot.app.ui.chatComposerKey
import dev.bokybot.app.ui.components.BotAvatarView
import dev.bokybot.app.ui.components.ConnectionBanner
import dev.bokybot.app.ui.components.GroupBotsDialog
import dev.bokybot.app.ui.markdown.MarkdownText
import dev.bokybot.app.ui.markdown.resolveMarkdownLinkColor
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlin.math.PI
import kotlin.math.sin

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatScreen(
  hub: Hub?,
  hubState: HubState,
  connectionState: ConnectionState,
  imageLoader: ImageLoader,
  initialConversationId: String?,
  initialBotId: String?,
  composerTextForKey: (String) -> String,
  uploadsForKey: (String) -> List<PendingUpload>,
  pendingMessages: List<OutgoingMessage>,
  onRetryMessage: (clientMessageId: String, onConversationCreated: (String) -> Unit) -> Unit,
  onUpdateComposerText: (composerKey: String, text: String) -> Unit,
  onEnqueueUploads: (composerKey: String, uris: List<Uri>) -> Unit,
  onCancelUpload: (composerKey: String, localId: String) -> Unit,
  onRetryUpload: (composerKey: String, localId: String) -> Unit,
  onRemoveUpload: (composerKey: String, localId: String) -> Unit,
  onSendMessage: (
    composerKey: String,
    conversationId: String?,
    botId: String?,
    onConversationCreated: (String) -> Unit,
  ) -> Unit,
  onCancelRun: (runId: String) -> Unit,
  onRestartConversation: (conversationId: String) -> Unit,
  onRenameTopic: (conversationId: String, title: String) -> Unit,
  onDeleteTopic: (conversationId: String) -> Unit,
  onSetConversationBots: (conversationId: String, botIds: List<String>) -> Unit,
  onRespondApproval: (approval: Approval, decision: String, scope: String) -> Unit,
  onSubmitPlainSecret: (requestId: String, secret: String) -> Unit,
  onSubmitVaultSecret: (requestId: String, values: JsonObject, name: String?, expiresIn: Long?) -> Unit,
  onCancelSecret: (requestId: String) -> Unit,
  onFinishBrowserHelp: (helpId: String, outcome: String) -> Unit,
  onFinishDesktopHelp: (helpId: String, outcome: String) -> Unit,
  onDownloadAttachment: (Attachment) -> Unit,
  onShareAttachment: (Attachment) -> Unit,
  onOpenExternalUrl: (String) -> Unit,
  onMarkRead: (String) -> Unit,
  onSignIn: () -> Unit,
  onRetryConnection: () -> Unit,
  onTrustNewKey: (String?) -> Unit,
  onBack: () -> Unit,
  onLoadOlderMessages: (conversationId: String) -> Unit = {},
  onLoadTraceSteps: (runId: String) -> Unit = {},
  chatFontScale: ChatFontScale = ChatFontScale.DEFAULT,
  onOpenConversation: ((conversationId: String, botId: String?) -> Unit)? = null,
  modifier: Modifier = Modifier,
) {
  var resolvedConversationId by remember(initialConversationId, initialBotId) {
    mutableStateOf(initialConversationId)
  }

  // If opened by botId without a conversationId, attach automatically once main chat appears in HubState.
  LaunchedEffect(hubState.conversations, hubState.tasks, initialBotId, resolvedConversationId) {
    if (resolvedConversationId == null && initialBotId != null) {
      val main = HubSelectors.mainConversationForBot(hubState, initialBotId)
      if (main != null) resolvedConversationId = main.id
    }
  }

  val conversation =
    resolvedConversationId?.let { HubSelectors.conversation(hubState, it) }
  val leadBotId = conversation?.botId ?: initialBotId
  val leadBot: Bot? = leadBotId?.let { id -> hubState.bots.firstOrNull { it.id == id } }
  // Keep the draft address stable when the first message creates a conversation.
  val composerKey = chatComposerKey(initialConversationId, initialBotId)

  val confirmedMessages =
    remember(hubState.messages, resolvedConversationId) {
      resolvedConversationId?.let { HubSelectors.messagesFor(hubState, it) }.orEmpty()
    }
  val outgoing = remember(pendingMessages, hub?.id, composerKey, leadBotId, conversation, resolvedConversationId, confirmedMessages) {
    pendingMessages.filter { pending ->
      pending.hubId == hub?.id && (
        pending.composerKey == composerKey ||
          (resolvedConversationId != null && pending.result?.conversationId == resolvedConversationId) ||
          (pending.conversationId == null && pending.botId == leadBotId && conversation?.kind == "main")
        ) && confirmedMessages.none {
          it.id == pending.result?.messageId || it.clientMessageId == pending.clientMessageId
        }
    }
  }
  val outgoingById = remember(outgoing) { outgoing.associateBy { "pending:${it.clientMessageId}" } }
  val messages = remember(confirmedMessages, outgoing, resolvedConversationId) {
    if (outgoing.isEmpty()) confirmedMessages
    else (confirmedMessages + outgoing.map {
      Message(
        id = "pending:${it.clientMessageId}",
        conversationId = resolvedConversationId.orEmpty(),
        role = "user",
        text = it.text,
        attachments = it.uploads.mapNotNull { upload -> upload.attachment },
        createdAt = it.createdAt,
      )
    }).sortedBy { it.createdAt }
  }
  val activeRun =
    remember(hubState.runs, hubState.runIdsByConversation, resolvedConversationId) {
      resolvedConversationId?.let { HubSelectors.activeRun(hubState, it) }
    }
  val latestRun =
    remember(hubState.runs, hubState.runIdsByConversation, resolvedConversationId) {
      resolvedConversationId?.let { HubSelectors.latestRun(hubState, it) }
    }
  val activeRunSteps =
    remember(hubState.stepsByRun, activeRun?.id) {
      activeRun?.id?.let { HubSelectors.traceStepsForRun(hubState, it) }.orEmpty()
    }
  val activeRunHasAssistantMsg =
    remember(messages, activeRun?.id) {
      activeRun != null && messages.any { it.runId == activeRun.id && it.role == "assistant" }
    }
  val activeRunStatusLabel =
    remember(activeRun?.id, activeRun?.status, activeRunSteps) {
      activeRun?.let { HubSelectors.activeRunStatusLabel(it, activeRunSteps) }.orEmpty()
    }
  val showFailedRunCard =
    remember(activeRun?.id, latestRun?.id, latestRun?.status, latestRun?.finishedAt, messages) {
      HubSelectors.shouldShowFailedRunCard(activeRun, latestRun, messages)
    }
  // As on the Hub website: the chat's own approvals plus the pending ones of background tasks
  // routed to it (their source chat, else their bot's main chat; unattached tasks in the bot's
  // draft), each once and answered by the same approvalId.
  val pendingApprovals =
    remember(
      hubState.approvals,
      hubState.tasks,
      hubState.conversations,
      hubState.runs,
      resolvedConversationId,
      initialBotId,
    ) {
      HubSelectors.chatPendingApprovalsFor(
        hubState,
        resolvedConversationId,
        fallbackBotId = if (resolvedConversationId == null) initialBotId else null,
      )
    }
  val activeSecrets =
    remember(hubState.secretRequests, resolvedConversationId) {
      resolvedConversationId?.let { HubSelectors.activeSecretRequestsFor(hubState, it) }.orEmpty()
    }
  val browserHelps =
    remember(hubState.browserHelps, resolvedConversationId) {
      resolvedConversationId?.let { HubSelectors.activeBrowserHelpsFor(hubState, it) }.orEmpty()
    }
  val desktopHelps =
    remember(hubState.desktopHelps, resolvedConversationId) {
      resolvedConversationId?.let { HubSelectors.activeDesktopHelpsFor(hubState, it) }.orEmpty()
    }

  LaunchedEffect(resolvedConversationId, messages.size, messages.lastOrNull()?.text) {
    val cid = resolvedConversationId
    if (cid != null) onMarkRead(cid)
  }

  val hasMoreOlder =
    resolvedConversationId?.let { hubState.hasMoreMessagesByConversation[it] == true } == true
  val isLoadingOlder =
    resolvedConversationId?.let { it in hubState.loadingOlderMessages } == true

  // LazyColumn uses reverseLayout = true so index 0 is the bottom of the chat on frame 0
  // with zero scroll animation, and prepending older history at the far end never shifts viewport.
  val listState = rememberLazyListState()
  val coroutineScope = rememberCoroutineScope()
  val lastMessageId = messages.lastOrNull()?.id
  val lastMessageLen = messages.lastOrNull()?.text?.length ?: 0
  val tailCardsCount =
    pendingApprovals.size + activeSecrets.size + browserHelps.size + desktopHelps.size
  var hasInitializedScroll by remember(resolvedConversationId) { mutableStateOf(false) }

  LaunchedEffect(
    resolvedConversationId,
    lastMessageId,
    lastMessageLen,
    activeRun?.id,
    showFailedRunCard,
    tailCardsCount,
  ) {
    if (!hasInitializedScroll) {
      hasInitializedScroll = true
      return@LaunchedEffect
    }
    if (listState.firstVisibleItemIndex <= 2) {
      listState.animateScrollToItem(0)
    }
  }

  var menuOpen by remember { mutableStateOf(false) }
  var showRenameDialog by remember { mutableStateOf(false) }
  var showDeleteDialog by remember { mutableStateOf(false) }
  var showGroupDialog by remember { mutableStateOf(false) }
  var lightboxAttachment by remember { mutableStateOf<Attachment?>(null) }

  val mediaPicker =
    rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(8)) { uris ->
      if (uris.isNotEmpty()) onEnqueueUploads(composerKey, uris)
    }
  val docPicker =
    rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
      if (uris.isNotEmpty()) onEnqueueUploads(composerKey, uris)
    }

  val title =
    when {
      conversation == null -> leadBot?.name ?: "Chat"
      conversation.isMain -> leadBot?.name ?: conversation.title.ifBlank { "Chat" }
      else -> conversation.title.ifBlank { "New topic" }
    }
  val subtitle =
    when {
      activeRun != null -> "${leadBot?.name ?: "Bot"} · $activeRunStatusLabel"
      conversation != null && !conversation.isMain -> {
        val extra = (conversation.participantBotIds.size - 1).coerceAtLeast(0)
        if (extra > 0) "${leadBot?.name ?: "Topic"} +$extra bots" else (leadBot?.name ?: "Topic")
      }
      else -> hub?.name.orEmpty()
    }

  Scaffold(
    modifier = modifier.fillMaxSize(),
    topBar = {
      TopAppBar(
        navigationIcon = {
          IconButton(onClick = onBack) {
            Icon(Icons.AutoMirrored.Outlined.ArrowBack, contentDescription = "Back")
          }
        },
        title = {
          Row(verticalAlignment = Alignment.CenterVertically) {
            BotAvatarView(
              avatar = leadBot?.avatar,
              name = leadBot?.name ?: title,
              hubOrigin = hub?.origin,
              imageLoader = imageLoader,
              size = 36.dp,
              isRunning = activeRun != null,
            )
            Spacer(Modifier.width(10.dp))
            Column {
              Text(
                text = title,
                style = MaterialTheme.typography.titleMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
              )
              if (subtitle.isNotBlank()) {
                Text(
                  text = subtitle,
                  style = MaterialTheme.typography.labelSmall,
                  color =
                    if (activeRun != null) MaterialTheme.colorScheme.primary
                    else MaterialTheme.colorScheme.onSurfaceVariant,
                  maxLines = 1,
                  overflow = TextOverflow.Ellipsis,
                )
              }
            }
          }
        },
        actions = {
          if (conversation != null) {
            Box {
              IconButton(onClick = { menuOpen = true }) {
                Icon(Icons.Outlined.MoreVert, contentDescription = "Chat actions")
              }
              DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                if (!conversation.isMain) {
                  DropdownMenuItem(
                    text = { Text("Rename topic") },
                    onClick = {
                      menuOpen = false
                      showRenameDialog = true
                    },
                  )
                  DropdownMenuItem(
                    text = { Text("Group bots") },
                    onClick = {
                      menuOpen = false
                      showGroupDialog = true
                    },
                  )
                }
                DropdownMenuItem(
                  text = { Text("Restart conversation") },
                  onClick = {
                    menuOpen = false
                    onRestartConversation(conversation.id)
                  },
                )
                if (!conversation.isMain) {
                  DropdownMenuItem(
                    text = { Text("Delete topic", color = MaterialTheme.colorScheme.error) },
                    onClick = {
                      menuOpen = false
                      showDeleteDialog = true
                    },
                  )
                }
              }
            }
          }
        },
      )
    },
    bottomBar = {
      ChatComposer(
        text = composerTextForKey(composerKey),
        uploads = uploadsForKey(composerKey),
        isRunActive = activeRun != null,
        isSending = outgoing.any { it.sending },
        botName = leadBot?.name ?: "Bot",
        onTextChange = { onUpdateComposerText(composerKey, it) },
        onPickMedia = {
          mediaPicker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo))
        },
        onPickDocuments = { docPicker.launch(arrayOf("*/*")) },
        onCancelUpload = { id -> onCancelUpload(composerKey, id) },
        onRetryUpload = { id -> onRetryUpload(composerKey, id) },
        onRemoveUpload = { id -> onRemoveUpload(composerKey, id) },
        onSend = {
          onSendMessage(
            composerKey,
            resolvedConversationId,
            leadBotId,
          ) { newConvId ->
            if (resolvedConversationId == null) resolvedConversationId = newConvId
          }
          coroutineScope.launch { listState.animateScrollToItem(0) }
        },
        onStopRun = {
          activeRun?.let { onCancelRun(it.id) }
        },
      )
    },
  ) { innerPadding ->
    Column(
      modifier =
        Modifier
          .fillMaxSize()
          .padding(innerPadding),
    ) {
      ConnectionBanner(
        state = connectionState,
        onSignIn = onSignIn,
        onRetry = onRetryConnection,
        onTrustNewKey = onTrustNewKey,
      )

      if (messages.isEmpty() && activeRun == null && !showFailedRunCard &&
        pendingApprovals.isEmpty() && activeSecrets.isEmpty() &&
        browserHelps.isEmpty() && desktopHelps.isEmpty()
      ) {
        Box(
          modifier = Modifier.fillMaxSize().padding(24.dp),
          contentAlignment = Alignment.Center,
        ) {
          Column(horizontalAlignment = Alignment.CenterHorizontally) {
            BotAvatarView(
              avatar = leadBot?.avatar,
              name = leadBot?.name ?: title,
              hubOrigin = hub?.origin,
              imageLoader = imageLoader,
              size = 64.dp,
            )
            Spacer(Modifier.height(12.dp))
            Text(
              text = "Say hi to ${leadBot?.name ?: title}",
              style = MaterialTheme.typography.titleMedium,
            )
          }
        }
      } else {
        LazyColumn(
          state = listState,
          reverseLayout = true,
          contentPadding = PaddingValues(horizontal = 12.dp, vertical = 12.dp),
          verticalArrangement = Arrangement.spacedBy(10.dp),
          modifier = Modifier.fillMaxSize(),
        ) {
          items(desktopHelps.asReversed(), key = { "dhf:${it.id}" }) { help ->
            val botName = hubState.bots.firstOrNull { it.id == help.botId }?.name
            DesktopHelpCard(
              help = help,
              botName = botName,
              hubOrigin = hub?.origin,
              onOpenExternalUrl = onOpenExternalUrl,
              onFinish = onFinishDesktopHelp,
            )
          }

          items(browserHelps.asReversed(), key = { "bhp:${it.id}" }) { help ->
            val botName = hubState.bots.firstOrNull { it.id == help.botId }?.name
            BrowserHelpCard(
              help = help,
              botName = botName,
              hubOrigin = hub?.origin,
              onOpenExternalUrl = onOpenExternalUrl,
              onFinish = onFinishBrowserHelp,
            )
          }

          items(activeSecrets.asReversed(), key = { "srq:${it.id}" }) { req ->
            val botName = hubState.bots.firstOrNull { it.id == req.botId }?.name
            val devId =
              when (val u = req.use) {
                is dev.bokybot.app.protocol.SecretUse.File -> u.deviceId
                is dev.bokybot.app.protocol.SecretUse.Terminal -> u.deviceId
                is dev.bokybot.app.protocol.SecretUse.Sudo -> u.deviceId
                else -> null
              }
            val devName = devId?.let { hubState.devices[it]?.name }
            SecretRequestCard(
              request = req,
              botName = botName,
              deviceName = devName,
              onSubmitPlain = onSubmitPlainSecret,
              onSubmitVault = onSubmitVaultSecret,
              onCancel = onCancelSecret,
            )
          }

          items(pendingApprovals.asReversed(), key = { "apr:${it.id}" }) { approval ->
            val devName = approval.deviceId?.let { hubState.devices[it]?.name }
            val source =
              remember(approval, hubState.tasks, hubState.conversations, hubState.runs, resolvedConversationId) {
                HubSelectors.mirroredApprovalSource(hubState, approval, resolvedConversationId)
              }
            ApprovalCard(
              approval = approval,
              deviceName = devName,
              onRespond = onRespondApproval,
              sourceLabel = source?.label,
              onOpenSource =
                if (source != null && onOpenConversation != null && source.conversationId.isNotEmpty()) {
                  { onOpenConversation(source.conversationId, source.botId.ifEmpty { null }) }
                } else {
                  null
                },
            )
          }

          if (activeRun != null && !activeRunHasAssistantMsg) {
            item(key = "active_run_indicator:${activeRun.id}") {
              ActiveRunIndicatorRow(
                run = activeRun,
                statusLabel = activeRunStatusLabel,
                steps = activeRunSteps,
                bot = leadBot,
                fallbackName = title,
                hubOrigin = hub?.origin,
                imageLoader = imageLoader,
              )
            }
          } else if (showFailedRunCard && latestRun != null) {
            item(key = "failed_run:${latestRun.id}") {
              val failedSteps = HubSelectors.traceStepsForRun(hubState, latestRun.id)
              val hasAssistantForFailedRun =
                messages.any { it.runId == latestRun.id && it.role == "assistant" }
              FailedRunCard(
                run = latestRun,
                steps = if (hasAssistantForFailedRun) emptyList() else failedSteps,
                isLoadingSteps = latestRun.id in hubState.loadingTraceRunIds,
                hasLoadedSteps =
                  failedSteps.isNotEmpty() || latestRun.id in hubState.loadedTraceRunIds,
                onLoadTraceSteps =
                  if (hasAssistantForFailedRun) null
                  else {
                    { onLoadTraceSteps(latestRun.id) }
                  },
              )
            }
          }

          items(messages.asReversed(), key = { it.id }) { msg ->
            val runId = msg.runId
            val run = runId?.let { hubState.runs[it] }
            val steps = runId?.let { HubSelectors.traceStepsForRun(hubState, it) }.orEmpty()
            val isLoadingSteps = runId != null && runId in hubState.loadingTraceRunIds
            val hasLoadedSteps =
              runId != null && (steps.isNotEmpty() || runId in hubState.loadedTraceRunIds)
            val isStreamingThisMsg =
              msg.role == "assistant" && (!msg.final || (activeRun != null && runId == activeRun.id))
            val streamingLabel =
              if (activeRun != null && runId == activeRun.id) activeRunStatusLabel
              else "Streaming…"
            Column {
              MessageItemRow(
                message = msg,
                chatFontScale = chatFontScale,
                run = run,
                steps = steps,
                isLoadingSteps = isLoadingSteps,
                hasLoadedSteps = hasLoadedSteps,
                isStreaming = isStreamingThisMsg,
                streamingLabel = streamingLabel,
                onLoadTraceSteps =
                  runId?.let { rid ->
                    { onLoadTraceSteps(rid) }
                  },
                hubOrigin = hub?.origin,
                imageLoader = imageLoader,
                onOpenImage = { lightboxAttachment = it },
                onDownloadAttachment = onDownloadAttachment,
                onOpenExternalUrl = onOpenExternalUrl,
              )
              outgoingById[msg.id]?.let { pending ->
                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End,
                  verticalAlignment = Alignment.CenterVertically) {
                  if (pending.failed) {
                    Text("Could not send", style = MaterialTheme.typography.labelSmall,
                      color = MaterialTheme.colorScheme.error)
                    TextButton(onClick = {
                      onRetryMessage(pending.clientMessageId) { newConvId ->
                        if (resolvedConversationId == null) resolvedConversationId = newConvId
                      }
                    }) { Text("Retry") }
                  } else {
                    Text("Sending…", style = MaterialTheme.typography.labelSmall,
                      color = MaterialTheme.colorScheme.onSurfaceVariant)
                  }
                }
              }
            }
          }

          if (hasMoreOlder || isLoadingOlder) {
            item(key = "load_older_header") {
              val cid = resolvedConversationId
              if (cid != null && hasMoreOlder && !isLoadingOlder) {
                LaunchedEffect(cid, messages.firstOrNull()?.id) {
                  onLoadOlderMessages(cid)
                }
              }
              Box(
                modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
                contentAlignment = Alignment.Center,
              ) {
                if (isLoadingOlder) {
                  CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                } else if (cid != null) {
                  TextButton(onClick = { onLoadOlderMessages(cid) }) {
                    Text("Load older messages")
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  val img = lightboxAttachment
  val origin = hub?.origin
  if (img != null && origin != null) {
    FullScreenImageViewer(
      attachment = img,
      hubOrigin = origin,
      imageLoader = imageLoader,
      onDismiss = { lightboxAttachment = null },
      onSaveToDownloads = onDownloadAttachment,
      onShare = onShareAttachment,
    )
  }

  if (showRenameDialog && conversation != null) {
    var nextTitle by remember(conversation.id) { mutableStateOf(conversation.title) }
    AlertDialog(
      onDismissRequest = { showRenameDialog = false },
      title = { Text("Rename topic") },
      text = {
        OutlinedTextField(
          value = nextTitle,
          onValueChange = { nextTitle = it },
          label = { Text("Title") },
          singleLine = true,
          modifier = Modifier.fillMaxWidth(),
        )
      },
      confirmButton = {
        Button(
          enabled = nextTitle.isNotBlank(),
          onClick = {
            onRenameTopic(conversation.id, nextTitle)
            showRenameDialog = false
          },
        ) {
          Text("Save")
        }
      },
      dismissButton = {
        TextButton(onClick = { showRenameDialog = false }) { Text("Cancel") }
      },
    )
  }

  if (showDeleteDialog && conversation != null) {
    AlertDialog(
      onDismissRequest = { showDeleteDialog = false },
      title = { Text("Delete topic?") },
      text = { Text("Delete \"${conversation.title.ifBlank { "New topic" }}\" and its messages?") },
      confirmButton = {
        Button(
          onClick = {
            showDeleteDialog = false
            onDeleteTopic(conversation.id)
          },
        ) {
          Text("Delete")
        }
      },
      dismissButton = {
        TextButton(onClick = { showDeleteDialog = false }) { Text("Cancel") }
      },
    )
  }

  if (showGroupDialog && conversation != null) {
    GroupBotsDialog(
      bots = hubState.bots,
      leadBotId = conversation.botId,
      currentParticipants = conversation.participantBotIds,
      onDismiss = { showGroupDialog = false },
      onSave = { extraIds -> onSetConversationBots(conversation.id, extraIds) },
    )
  }
}

@Composable
private fun ActiveRunIndicatorRow(
  run: Run,
  statusLabel: String,
  steps: List<TraceStep>,
  bot: Bot?,
  fallbackName: String,
  hubOrigin: String?,
  imageLoader: ImageLoader,
) {
  Row(
    modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp),
    verticalAlignment = Alignment.Top,
  ) {
    BotAvatarView(
      avatar = bot?.avatar,
      name = bot?.name ?: fallbackName,
      hubOrigin = hubOrigin,
      imageLoader = imageLoader,
      size = 32.dp,
      isRunning = true,
    )
    Spacer(Modifier.width(8.dp))
    Column(
      modifier = Modifier.widthIn(max = 330.dp),
      verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
      Surface(
        shape = RoundedCornerShape(18.dp),
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.45f)),
      ) {
        Row(
          modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
          PulsingDotsIndicator(
            color = MaterialTheme.colorScheme.primary,
            dotSize = 6.dp,
          )
          Text(
            text = statusLabel,
            style = MaterialTheme.typography.bodySmall,
            fontWeight = FontWeight.Medium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
          )
        }
      }
      if (steps.isNotEmpty()) {
        TraceAccordion(
          run = run,
          steps = steps,
          runId = run.id,
          isLoading = false,
          hasLoaded = true,
          onLoadSteps = null,
          modifier = Modifier.fillMaxWidth(),
        )
      }
    }
  }
}

@Composable
private fun FailedRunCard(
  run: Run,
  steps: List<TraceStep>,
  isLoadingSteps: Boolean,
  hasLoadedSteps: Boolean,
  onLoadTraceSteps: (() -> Unit)?,
) {
  val errorText = run.error?.message?.takeIf { it.isNotBlank() } ?: "Run failed"
  Column(
    modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp),
    verticalArrangement = Arrangement.spacedBy(6.dp),
  ) {
    if (steps.isNotEmpty() || onLoadTraceSteps != null) {
      TraceAccordion(
        run = run,
        steps = steps,
        runId = run.id,
        isLoading = isLoadingSteps,
        hasLoaded = hasLoadedSteps,
        onLoadSteps = onLoadTraceSteps,
        modifier = Modifier.widthIn(max = 360.dp),
      )
    }
    Surface(
      shape = RoundedCornerShape(14.dp),
      color = MaterialTheme.colorScheme.errorContainer.copy(alpha = 0.28f),
      border = BorderStroke(1.dp, MaterialTheme.colorScheme.error.copy(alpha = 0.55f)),
      modifier = Modifier.widthIn(max = 360.dp).fillMaxWidth(),
    ) {
      Column(
        modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
      ) {
        Row(
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
          Icon(
            imageVector = Icons.Outlined.ErrorOutline,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.error,
            modifier = Modifier.size(18.dp),
          )
          Text(
            text = "The run failed",
            style = MaterialTheme.typography.titleSmall,
            fontWeight = FontWeight.SemiBold,
            color = MaterialTheme.colorScheme.error,
          )
        }
        Text(
          text = errorText,
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
      }
    }
  }
}

@Composable
private fun PulsingDotsIndicator(
  color: Color,
  dotSize: Dp = 6.dp,
) {
  val infiniteTransition = rememberInfiniteTransition(label = "pulsing_dots")
  val phase by infiniteTransition.animateFloat(
    initialValue = 0f,
    targetValue = (2.0 * PI).toFloat(),
    animationSpec =
      infiniteRepeatable(
        animation = tween(durationMillis = 1200, easing = LinearEasing),
        repeatMode = RepeatMode.Restart,
      ),
    label = "pulsing_dots_phase",
  )

  Row(
    horizontalArrangement = Arrangement.spacedBy(4.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    for (i in 0 until 3) {
      val wave = ((sin((phase - i * 0.9f).toDouble()) + 1.0) * 0.5).toFloat()
      val alpha = 0.28f + 0.72f * wave
      val scale = 0.75f + 0.30f * wave
      Box(
        modifier =
          Modifier
            .size(dotSize)
            .graphicsLayer {
              this.alpha = alpha
              scaleX = scale
              scaleY = scale
            }
            .clip(CircleShape)
            .background(color),
      )
    }
  }
}

@Composable
private fun MessageItemRow(
  chatFontScale: ChatFontScale,
  message: Message,
  run: Run?,
  steps: List<TraceStep>,
  isLoadingSteps: Boolean,
  hasLoadedSteps: Boolean,
  isStreaming: Boolean,
  streamingLabel: String,
  onLoadTraceSteps: (() -> Unit)?,
  hubOrigin: String?,
  imageLoader: ImageLoader,
  onOpenImage: (Attachment) -> Unit,
  onDownloadAttachment: (Attachment) -> Unit,
  onOpenExternalUrl: (String) -> Unit,
) {
  if (message.boundary != null) {
    val label =
      message.boundary.label
        ?: if (message.boundary.kind == "restart") "Session restarted" else "Brain updated"
    Row(
      modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      HorizontalDivider(modifier = Modifier.weight(1f), color = MaterialTheme.colorScheme.outlineVariant)
      Text(
        text = label,
        style = MaterialTheme.typography.labelSmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(horizontal = 10.dp),
      )
      HorizontalDivider(modifier = Modifier.weight(1f), color = MaterialTheme.colorScheme.outlineVariant)
    }
    return
  }

  val isUser = message.role == "user"
  Column(
    modifier = Modifier.fillMaxWidth(),
    horizontalAlignment = if (isUser) Alignment.End else Alignment.Start,
  ) {
    if (!isUser && (steps.isNotEmpty() || message.runId != null)) {
      TraceAccordion(
        run = run,
        steps = steps,
        runId = message.runId,
        isLoading = isLoadingSteps,
        hasLoaded = hasLoadedSteps,
        onLoadSteps = onLoadTraceSteps,
        modifier = Modifier.widthIn(max = 360.dp).padding(bottom = 6.dp),
      )
    }

    val bubbleColor =
      if (isUser) MaterialTheme.colorScheme.primaryContainer
      else MaterialTheme.colorScheme.surfaceContainerLow
    val contentColor =
      if (isUser) MaterialTheme.colorScheme.onPrimaryContainer
      else MaterialTheme.colorScheme.onSurface

    Surface(
      shape =
        RoundedCornerShape(
          topStart = 16.dp,
          topEnd = 16.dp,
          bottomStart = if (isUser) 16.dp else 4.dp,
          bottomEnd = if (isUser) 4.dp else 16.dp,
        ),
      color = bubbleColor,
      modifier = Modifier.widthIn(max = 360.dp),
    ) {
      Column(
        modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        message.requestedBy?.let { req ->
          Text(
            text = "Requested by ${req.name}",
            style = MaterialTheme.typography.labelSmall,
            color = contentColor.copy(alpha = 0.75f),
          )
        }

        if (message.attachments.isNotEmpty()) {
          MessageAttachmentList(
            attachments = message.attachments,
            hubOrigin = hubOrigin,
            imageLoader = imageLoader,
            onOpenImage = onOpenImage,
            onDownloadAttachment = onDownloadAttachment,
          )
        }

        if (message.text.isNotBlank()) {
          val linkColor = resolveMarkdownLinkColor(bubbleColor, isUserBubble = isUser)
          // Scope the multiplier to Markdown, including headings, code and tables.
          val density = LocalDensity.current
          val messageDensity = remember(density, chatFontScale) {
            Density(density.density, density.fontScale * chatFontScale.scale)
          }
          CompositionLocalProvider(LocalDensity provides messageDensity) {
            MarkdownText(
              markdown = message.text,
              onOpenExternalUrl = onOpenExternalUrl,
              textColor = contentColor,
              linkColor = linkColor,
              codeBackgroundColor =
                if (isUser) contentColor.copy(alpha = 0.12f)
                else MaterialTheme.colorScheme.surfaceContainerHigh,
              quoteBorderColor =
                if (isUser) contentColor.copy(alpha = 0.5f)
                else linkColor.copy(alpha = 0.65f),
              dividerColor =
                if (isUser) contentColor.copy(alpha = 0.28f)
                else MaterialTheme.colorScheme.outlineVariant,
              tableHeaderBackground =
                if (isUser) contentColor.copy(alpha = 0.10f)
                else MaterialTheme.colorScheme.surfaceContainer,
            )
          }
        }

        if (isStreaming) {
          Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(7.dp),
          ) {
            PulsingDotsIndicator(
              color = MaterialTheme.colorScheme.primary,
              dotSize = 5.dp,
            )
            Text(
              text = streamingLabel,
              style = MaterialTheme.typography.labelSmall,
              color = MaterialTheme.colorScheme.primary,
              fontWeight = FontWeight.Medium,
            )
          }
        }

        if (message.waiting) {
          Text(
            text = "Queued to steer active run",
            style = MaterialTheme.typography.labelSmall,
            color = contentColor.copy(alpha = 0.75f),
          )
        }
      }
    }
  }
}
