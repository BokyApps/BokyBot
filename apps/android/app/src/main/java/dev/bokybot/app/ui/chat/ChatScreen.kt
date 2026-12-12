package dev.bokybot.app.ui.chat

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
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
import androidx.compose.runtime.LaunchedEffect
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
import dev.bokybot.app.protocol.Approval
import dev.bokybot.app.protocol.Attachment
import dev.bokybot.app.protocol.Bot
import dev.bokybot.app.protocol.Message
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.state.HubSelectors
import dev.bokybot.app.state.HubState
import dev.bokybot.app.ui.PendingUpload
import dev.bokybot.app.ui.components.BotAvatarView
import dev.bokybot.app.ui.components.ConnectionBanner
import dev.bokybot.app.ui.components.GroupBotsDialog
import dev.bokybot.app.ui.markdown.MarkdownText
import kotlinx.serialization.json.JsonObject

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
  onUpdateComposerText: (composerKey: String, text: String) -> Unit,
  onEnqueueUploads: (composerKey: String, uris: List<Uri>) -> Unit,
  onCancelUpload: (composerKey: String, localId: String) -> Unit,
  onRetryUpload: (composerKey: String, localId: String) -> Unit,
  onRemoveUpload: (composerKey: String, localId: String) -> Unit,
  onSendMessage: (
    composerKey: String,
    conversationId: String?,
    botId: String?,
    text: String,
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
  modifier: Modifier = Modifier,
) {
  var resolvedConversationId by remember(initialConversationId, initialBotId) {
    mutableStateOf(initialConversationId)
  }

  // If opened by botId without a conversationId, attach automatically once main chat appears in HubState.
  LaunchedEffect(hubState.conversations, initialBotId, resolvedConversationId) {
    if (resolvedConversationId == null && initialBotId != null) {
      val main = HubSelectors.mainConversationForBot(hubState, initialBotId)
      if (main != null) resolvedConversationId = main.id
    }
  }

  val conversation =
    resolvedConversationId?.let { HubSelectors.conversation(hubState, it) }
  val leadBotId = conversation?.botId ?: initialBotId
  val leadBot: Bot? = leadBotId?.let { id -> hubState.bots.firstOrNull { it.id == id } }
  val composerKey = resolvedConversationId ?: "bot:${leadBotId ?: "default"}"

  val messages =
    remember(hubState.messages, resolvedConversationId) {
      resolvedConversationId?.let { HubSelectors.messagesFor(hubState, it) }.orEmpty()
    }
  val activeRun =
    remember(hubState.runs, hubState.runIdsByConversation, resolvedConversationId) {
      resolvedConversationId?.let { HubSelectors.activeRun(hubState, it) }
    }
  val pendingApprovals =
    remember(hubState.approvals, resolvedConversationId) {
      resolvedConversationId?.let { HubSelectors.pendingApprovalsFor(hubState, it) }.orEmpty()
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

  val listState = rememberLazyListState()
  val headerOffset = if (hasMoreOlder || isLoadingOlder) 1 else 0
  val totalItemsCount =
    headerOffset +
      messages.size + pendingApprovals.size + activeSecrets.size + browserHelps.size + desktopHelps.size
  val lastMessageId = messages.lastOrNull()?.id
  val lastMessageLen = messages.lastOrNull()?.text?.length ?: 0
  val tailCardsCount =
    pendingApprovals.size + activeSecrets.size + browserHelps.size + desktopHelps.size
  // Auto-scroll to bottom ONLY when new tail messages/cards arrive or stream grows — NOT when
  // older history is prepended at the top.
  LaunchedEffect(resolvedConversationId, lastMessageId, lastMessageLen, tailCardsCount) {
    if (totalItemsCount > 0) {
      listState.animateScrollToItem((totalItemsCount - 1).coerceAtLeast(0))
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
      activeRun != null -> "${leadBot?.name ?: "Bot"} · ${activeRun.status.replace('_', ' ')}…"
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
            composerTextForKey(composerKey),
          ) { newConvId ->
            if (resolvedConversationId == null) resolvedConversationId = newConvId
          }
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

      if (messages.isEmpty() && pendingApprovals.isEmpty() && activeSecrets.isEmpty() &&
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
          contentPadding = PaddingValues(horizontal = 12.dp, vertical = 12.dp),
          verticalArrangement = Arrangement.spacedBy(10.dp),
          modifier = Modifier.fillMaxSize(),
        ) {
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

          items(messages, key = { it.id }) { msg ->
            val runId = msg.runId
            val run = runId?.let { hubState.runs[it] }
            val steps = runId?.let { HubSelectors.traceStepsForRun(hubState, it) }.orEmpty()
            val isLoadingSteps = runId != null && runId in hubState.loadingTraceRunIds
            val hasLoadedSteps = runId != null && (steps.isNotEmpty() || runId in hubState.loadedTraceRunIds)
            MessageItemRow(
              message = msg,
              run = run,
              steps = steps,
              isLoadingSteps = isLoadingSteps,
              hasLoadedSteps = hasLoadedSteps,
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
          }

          items(pendingApprovals, key = { "apr:${it.id}" }) { approval ->
            val devName = approval.deviceId?.let { hubState.devices[it]?.name }
            ApprovalCard(
              approval = approval,
              deviceName = devName,
              onRespond = onRespondApproval,
            )
          }

          items(activeSecrets, key = { "srq:${it.id}" }) { req ->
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

          items(browserHelps, key = { "bhp:${it.id}" }) { help ->
            val botName = hubState.bots.firstOrNull { it.id == help.botId }?.name
            BrowserHelpCard(
              help = help,
              botName = botName,
              hubOrigin = hub?.origin,
              onOpenExternalUrl = onOpenExternalUrl,
              onFinish = onFinishBrowserHelp,
            )
          }

          items(desktopHelps, key = { "dhf:${it.id}" }) { help ->
            val botName = hubState.bots.firstOrNull { it.id == help.botId }?.name
            DesktopHelpCard(
              help = help,
              botName = botName,
              hubOrigin = hub?.origin,
              onOpenExternalUrl = onOpenExternalUrl,
              onFinish = onFinishDesktopHelp,
            )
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
private fun MessageItemRow(
  message: Message,
  run: dev.bokybot.app.protocol.Run?,
  steps: List<dev.bokybot.app.protocol.TraceStep>,
  isLoadingSteps: Boolean,
  hasLoadedSteps: Boolean,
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
          if (isUser) {
            Text(
              text = message.text,
              style = MaterialTheme.typography.bodyMedium,
              color = contentColor,
            )
          } else {
            MarkdownText(
              markdown = message.text,
              onOpenExternalUrl = onOpenExternalUrl,
              textColor = contentColor,
            )
          }
        }

        if (!message.final) {
          Text(
            text = "Streaming…",
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.primary,
            fontWeight = FontWeight.Medium,
          )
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
