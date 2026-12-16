package dev.bokybot.app.ui.navigation

import android.content.Intent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ChatBubble
import androidx.compose.material.icons.filled.Checklist
import androidx.compose.material.icons.filled.MenuBook
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Checklist
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.MenuBook
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.compose.currentStateAsState
import androidx.navigation.NavDestination.Companion.hasRoute
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import androidx.navigation.toRoute
import dev.bokybot.app.protocol.Approval
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.state.HubSelectors
import dev.bokybot.app.ui.AppViewModel
import dev.bokybot.app.ui.NavEvent
import dev.bokybot.app.ui.chat.ChatScreen
import dev.bokybot.app.ui.chatComposerKey
import dev.bokybot.app.ui.chats.ChatsScreen
import dev.bokybot.app.ui.onboarding.OnboardingScreen
import dev.bokybot.app.ui.settings.DeviceAccessActions
import dev.bokybot.app.ui.settings.SettingsScreen
import dev.bokybot.app.ui.settings.StepUpReauthDialog
import dev.bokybot.app.ui.tasks.TasksScreen
import dev.bokybot.app.ui.usage.SubscriptionUsageController
import dev.bokybot.app.ui.usage.SubscriptionUsageTopBarChip
import dev.bokybot.app.ui.usage.UsageFetcher
import dev.bokybot.app.ui.usage.UsageSessionKey
import dev.bokybot.app.ui.wiki.WikiController
import dev.bokybot.app.ui.wiki.WikiScreen
import kotlinx.serialization.Serializable

@Serializable data object OnboardingRoute

@Serializable data object HomeRoute

@Serializable data class ChatRoute(val conversationId: String? = null, val botId: String? = null)

enum class HomeTab(val label: String) {
  CHATS("Chats"),
  WIKI("Wiki"),
  TASKS("Tasks"),
  SETTINGS("Settings"),
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun BokyNavHost(
  viewModel: AppViewModel,
  pendingOpenChat: NavEvent.OpenChat?,
  onConsumedPendingOpenChat: () -> Unit,
  pendingOpenSettings: Boolean,
  onConsumedPendingOpenSettings: () -> Unit,
  onPickSafFolder: () -> Unit,
  onLaunchCustomTab: (String) -> Boolean,
  onOpenExternalUrl: (String) -> Unit,
  onStartShareIntent: (Intent) -> Unit,
  onConfirmDestructiveApproval: (
    approval: Approval,
    decision: String,
    scope: String,
    onConfirmed: () -> Unit,
  ) -> Unit,
  onTogglePush: (enable: Boolean) -> Unit,
  onToggleAppNotifications: (Boolean) -> Unit,
  onOpenNotificationSettings: () -> Unit,
  onToggleBackgroundConnection: (Boolean) -> Unit,
  onRequestBatteryOptimizationExemption: () -> Unit,
  onCheckForUpdates: () -> Unit,
  onInstallOrDownloadUpdate: () -> Unit,
  onSetAutoDownloadOnWifi: (Boolean) -> Unit,
  onDismissUpdateBanner: (Int) -> Unit,
  onActiveConversationChanged: (hubId: String?, conversationId: String?, composerKey: String?) -> Unit,
  modifier: Modifier = Modifier,
) {
  val navController = rememberNavController()
  val isOwner by viewModel.isOwner.collectAsStateWithLifecycle()
  val stepUpPrompt by viewModel.stepUpPrompt.collectAsStateWithLifecycle()
  val chatFontScale by viewModel.chatFontScale.collectAsStateWithLifecycle()
  val hubs by viewModel.hubs.collectAsStateWithLifecycle()
  val activeHub by viewModel.activeHub.collectAsStateWithLifecycle()
  val hubState by viewModel.hubState.collectAsStateWithLifecycle()
  val connectionState by viewModel.connectionState.collectAsStateWithLifecycle()
  val themeMode by viewModel.themeMode.collectAsStateWithLifecycle()
  val deviceAccess by viewModel.deviceAccessState.collectAsStateWithLifecycle()
  val backgroundConnection by viewModel.backgroundConnectionState.collectAsStateWithLifecycle()
  val pendingShare by viewModel.pendingShareForPicker.collectAsStateWithLifecycle()
  val pushEndpoint by viewModel.pushEndpoint.collectAsStateWithLifecycle()
  val pushBusy by viewModel.pushBusy.collectAsStateWithLifecycle()
  val pendingMessages by viewModel.pendingMessages.collectAsStateWithLifecycle()
  val appNotificationsEnabled by viewModel.appNotificationsEnabled.collectAsStateWithLifecycle()
  val pushDistributorAvailable by viewModel.pushDistributorAvailable.collectAsStateWithLifecycle()
  val pushDistributorStatus by viewModel.pushDistributorStatus.collectAsStateWithLifecycle()
  val updateState by viewModel.updateState.collectAsStateWithLifecycle()
  val autoDownloadOnWifi by viewModel.autoDownloadOnWifi.collectAsStateWithLifecycle()
  val dismissedUpdateVersionCode by viewModel.dismissedUpdateVersionCode.collectAsStateWithLifecycle()
  val composerTexts by viewModel.composerTexts.collectAsStateWithLifecycle()
  val uploadsByComposer by viewModel.uploadsByComposer.collectAsStateWithLifecycle()
  val routines by viewModel.routines.collectAsStateWithLifecycle()
  val tasksRefreshing by viewModel.tasksRefreshing.collectAsStateWithLifecycle()

  // Subscription usage (owner only): one controller feeds the top bar, Settings and Brains › Usage.
  val usageScope = rememberCoroutineScope()
  val usageController =
    remember(viewModel) {
      SubscriptionUsageController(
        scope = usageScope,
        // Bound when a live stretch starts, to that Hub's client only: a read never follows a
        // later Hub switch onto another session.
        fetcherFor = { key ->
          val rpc = viewModel.container.activeSettingsRpc()
          if (rpc == null || viewModel.activeHub.value?.id != key.hubId) {
            null
          } else {
            val bound: UsageFetcher = { refresh -> rpc.usageSubscriptions(refresh) }
            bound
          }
        },
      )
    }
  DisposableEffect(usageController) { onDispose { usageController.close() } }
  // Poll only while the UI is at least STARTED.
  val usageLifecycle by LocalLifecycleOwner.current.lifecycle.currentStateAsState()
  val usageForeground = usageLifecycle.isAtLeast(Lifecycle.State.STARTED)
  LaunchedEffect(usageController, usageForeground, activeHub?.id, hubState.user?.id, isOwner, connectionState) {
    usageController.updateSession(
      activeHub?.id, hubState.user?.id, isOwner, connectionState, foreground = usageForeground,
    )
  }
  val usageSession = UsageSessionKey(activeHub?.id, hubState.user?.id)
  val usageControllerState by usageController.state.collectAsStateWithLifecycle()
  // Matched against the session on screen now, so a Hub switch never flashes the old Hub's
  // usage in the frame before the effect above rescopes the controller.
  val usageState = usageControllerState.forSession(usageSession)
  val usageOnline = connectionState is ConnectionState.Live

  val snackbarHostState = remember { SnackbarHostState() }
  var selectedTab by rememberSaveable { mutableStateOf(HomeTab.CHATS) }
  var settingsRefreshNonce by remember { mutableIntStateOf(0) }

  // Fixed for the initial composition so starting Custom Tab sign-in does not prematurely
  // leave onboarding when a temporary Hub entry is created.
  val startDestination: Any = remember { if (hubs.isEmpty()) OnboardingRoute else HomeRoute }

  fun navigateToChat(conversationId: String?, botId: String?) {
    if (hubs.isEmpty()) return
    val isOnboarding = navController.currentBackStackEntry?.destination?.hasRoute<OnboardingRoute>() == true
    if (isOnboarding) {
      navController.navigate(HomeRoute) {
        popUpTo<OnboardingRoute> { inclusive = true }
        launchSingleTop = true
      }
    }
    navController.navigate(ChatRoute(conversationId = conversationId, botId = botId)) {
      popUpTo<HomeRoute> { inclusive = false }
    }
  }

  LaunchedEffect(viewModel) {
    viewModel.messages.collect { msg ->
      snackbarHostState.showSnackbar(msg)
    }
  }

  LaunchedEffect(viewModel) {
    viewModel.navEvents.collect { event ->
      when (event) {
        NavEvent.SignedInFromOnboarding -> {
          selectedTab = HomeTab.CHATS
          settingsRefreshNonce++
          navController.navigate(HomeRoute) {
            popUpTo<OnboardingRoute> { inclusive = true }
            launchSingleTop = true
          }
        }
        NavEvent.AllHubsRemoved -> {
          selectedTab = HomeTab.CHATS
          settingsRefreshNonce++
          navController.navigate(OnboardingRoute) {
            popUpTo<HomeRoute> { inclusive = true }
            launchSingleTop = true
          }
        }
        is NavEvent.OpenChat -> {
          navigateToChat(event.conversationId, event.botId)
        }
      }
    }
  }

  LaunchedEffect(pendingShare) {
    if (pendingShare != null) {
      selectedTab = HomeTab.CHATS
      if (navController.currentBackStackEntry?.destination?.hasRoute<ChatRoute>() == true &&
        activeHub?.id != pendingShare?.hubId
      ) {
        navController.popBackStack<HomeRoute>(inclusive = false)
      }
    }
  }

  LaunchedEffect(pendingOpenChat, hubs) {
    val target = pendingOpenChat ?: return@LaunchedEffect
    if (hubs.isNotEmpty()) {
      navigateToChat(target.conversationId, target.botId)
      onConsumedPendingOpenChat()
    }
  }

  LaunchedEffect(pendingOpenSettings, hubs) {
    if (pendingOpenSettings) {
      if (hubs.isNotEmpty()) {
        selectedTab = HomeTab.SETTINGS
        val isOnboarding = navController.currentBackStackEntry?.destination?.hasRoute<OnboardingRoute>() == true
        if (isOnboarding) {
          navController.navigate(HomeRoute) {
            popUpTo<OnboardingRoute> { inclusive = true }
            launchSingleTop = true
          }
        } else if (navController.currentBackStackEntry?.destination?.hasRoute<ChatRoute>() == true) {
          navController.popBackStack<HomeRoute>(inclusive = false)
        }
      }
      onConsumedPendingOpenSettings()
    }
  }

  // Track which Hub + conversation is actively displayed so ForegroundHub suppresses duplicate push notices
  // and ShareActivity can prefill into an open chat composer when applicable.
  val backStackEntry by navController.currentBackStackEntryAsState()
  val isChatRoute = backStackEntry?.destination?.hasRoute<ChatRoute>() == true
  val chatRouteArgs = if (isChatRoute) runCatching { backStackEntry?.toRoute<ChatRoute>() }.getOrNull() else null
  val activeChatConversationId =
    chatRouteArgs?.let { args ->
      args.conversationId ?: args.botId?.let { HubSelectors.mainConversationForBot(hubState, it)?.id }
    }
  val activeChatComposerKey =
    chatRouteArgs?.let { args ->
      chatComposerKey(args.conversationId, args.botId)
    }
  LaunchedEffect(activeHub?.id, activeChatConversationId, activeChatComposerKey) {
    onActiveConversationChanged(activeHub?.id, activeChatConversationId, activeChatComposerKey)
  }

  val workingTaskCount = remember(hubState.tasks) { HubSelectors.workingTaskCount(hubState) }
  val activeHubId = activeHub?.id
  val authenticatedUserId = hubState.user?.id
  val wikiScope = rememberCoroutineScope()
  val wikiController =
    remember(viewModel, wikiScope) {
      WikiController(
        scope = wikiScope,
        rpcProvider = { viewModel.settings.rpc() },
        onToast = { msg -> viewModel.showMessage(msg) },
      )
    }
  val wikiState by wikiController.state.collectAsStateWithLifecycle()
  val wikiPendingCount = wikiState.pendingCount
  var pendingHubSwitchId by remember { mutableStateOf<String?>(null) }

  LaunchedEffect(activeHubId, authenticatedUserId, connectionState) {
    wikiController.syncSession(
      hubId = activeHubId,
      userId = authenticatedUserId,
      connectionState = connectionState,
    )
  }

  fun requestHubSwitch(targetHubId: String) {
    if (targetHubId == activeHub?.id) return
    if (wikiController.hasUnsavedDraft) {
      pendingHubSwitchId = targetHubId
    } else {
      viewModel.switchHub(targetHubId)
    }
  }
  val pinnedKeyFingerprint =
    remember(activeHubId, connectionState, settingsRefreshNonce) {
      activeHubId?.let { viewModel.container.secretStore.getPinnedHubKeyId(it) }
    }
  val hasSessionToken =
    remember(activeHubId, connectionState, settingsRefreshNonce) {
      activeHubId?.let { viewModel.container.secretStore.getSessionToken(it) != null } == true
    }

  Box(modifier = modifier.fillMaxSize()) {
    NavHost(
      navController = navController,
      startDestination = startDestination,
      modifier = Modifier.fillMaxSize(),
    ) {
      composable<OnboardingRoute> {
        OnboardingScreen(
          onConnectAndSignIn = { url, label, onError ->
            viewModel.addHubAndSignIn(
              rawUrl = url,
              label = label,
              isOnboarding = true,
              launchCustomTab = onLaunchCustomTab,
              onResult = onError,
            )
          },
        )
      }

      composable<HomeRoute> {
        var hubMenuExpanded by remember { mutableStateOf(false) }

        Scaffold(
          topBar = {
            TopAppBar(
              title = {
                if (hubs.size > 1 && activeHub != null) {
                  Box {
                    Surface(
                      shape = RoundedCornerShape(10.dp),
                      color = MaterialTheme.colorScheme.surfaceContainerHigh,
                      onClick = { hubMenuExpanded = true },
                    ) {
                      Row(
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                      ) {
                        Text(
                          text = activeHub?.name ?: "BokyBot",
                          style = MaterialTheme.typography.titleMedium,
                          fontWeight = FontWeight.SemiBold,
                          maxLines = 1,
                          overflow = TextOverflow.Ellipsis,
                        )
                        Spacer(Modifier.width(4.dp))
                        Icon(
                          imageVector = Icons.Outlined.KeyboardArrowDown,
                          contentDescription = "Switch Hub",
                          modifier = Modifier.size(18.dp),
                        )
                      }
                    }
                    DropdownMenu(
                      expanded = hubMenuExpanded,
                      onDismissRequest = { hubMenuExpanded = false },
                    ) {
                      hubs.forEach { hub ->
                        DropdownMenuItem(
                          text = {
                            Text(
                              text = hub.name,
                              fontWeight = if (hub.id == activeHub?.id) FontWeight.Bold else FontWeight.Normal,
                            )
                          },
                          leadingIcon = {
                            if (hub.id == activeHub?.id) {
                              Icon(Icons.Outlined.Check, contentDescription = null)
                            }
                          },
                          onClick = {
                            hubMenuExpanded = false
                            requestHubSwitch(hub.id)
                          },
                        )
                      }
                    }
                  }
                } else {
                  Text(
                    text = activeHub?.name ?: "BokyBot",
                    style = MaterialTheme.typography.titleLarge,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                  )
                }
              },
              actions = {
                if (isOwner && connectionState is ConnectionState.Live) {
                  SubscriptionUsageTopBarChip(
                    state = usageState,
                    online = usageOnline,
                    isOwner = isOwner,
                    onRefresh = { usageController.refresh(force = true) },
                    modifier = Modifier.padding(end = 8.dp),
                  )
                }
              },
            )
          },
          bottomBar = {
            NavigationBar {
              NavigationBarItem(
                selected = selectedTab == HomeTab.CHATS,
                onClick = { selectedTab = HomeTab.CHATS },
                icon = {
                  Icon(
                    imageVector =
                      if (selectedTab == HomeTab.CHATS) Icons.Filled.ChatBubble
                      else Icons.Outlined.ChatBubbleOutline,
                    contentDescription = HomeTab.CHATS.label,
                  )
                },
                label = { Text(HomeTab.CHATS.label) },
              )
              NavigationBarItem(
                selected = selectedTab == HomeTab.WIKI,
                onClick = { selectedTab = HomeTab.WIKI },
                icon = {
                  BadgedBox(
                    badge = {
                      if (wikiPendingCount > 0) {
                        Badge { Text(wikiPendingCount.toString()) }
                      }
                    },
                  ) {
                    Icon(
                      imageVector =
                        if (selectedTab == HomeTab.WIKI) Icons.Filled.MenuBook
                        else Icons.Outlined.MenuBook,
                      contentDescription = HomeTab.WIKI.label,
                    )
                  }
                },
                label = { Text(HomeTab.WIKI.label) },
              )
              NavigationBarItem(
                selected = selectedTab == HomeTab.TASKS,
                onClick = { selectedTab = HomeTab.TASKS },
                icon = {
                  BadgedBox(
                    badge = {
                      if (workingTaskCount > 0) {
                        Badge { Text(workingTaskCount.toString()) }
                      }
                    },
                  ) {
                    Icon(
                      imageVector =
                        if (selectedTab == HomeTab.TASKS) Icons.Filled.Checklist
                        else Icons.Outlined.Checklist,
                      contentDescription = HomeTab.TASKS.label,
                    )
                  }
                },
                label = { Text(HomeTab.TASKS.label) },
              )
              NavigationBarItem(
                selected = selectedTab == HomeTab.SETTINGS,
                onClick = { selectedTab = HomeTab.SETTINGS },
                icon = {
                  Icon(
                    imageVector =
                      if (selectedTab == HomeTab.SETTINGS) Icons.Filled.Settings
                      else Icons.Outlined.Settings,
                    contentDescription = HomeTab.SETTINGS.label,
                  )
                },
                label = { Text(HomeTab.SETTINGS.label) },
              )
            }
          },
        ) { innerPadding ->
          HomeTabContentWithUpdateBanner(
            showBannerArea = selectedTab != HomeTab.SETTINGS,
            updateState = updateState,
            dismissedVersionCode = dismissedUpdateVersionCode,
            onInstallOrDownloadUpdate = onInstallOrDownloadUpdate,
            onDismissUpdateBanner = onDismissUpdateBanner,
            modifier =
              Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .consumeWindowInsets(innerPadding),
          ) {
            when (selectedTab) {
              HomeTab.CHATS -> {
                ChatsScreen(
                  hub = activeHub,
                  hubState = hubState,
                  connectionState = connectionState,
                  imageLoader = viewModel.container.imageLoader,
                  pendingShare = pendingShare,
                  onOpenChat = { conversationId, botId ->
                    navController.navigate(ChatRoute(conversationId = conversationId, botId = botId))
                  },
                  onCreateTopic = { botId, title, extraBotIds ->
                    viewModel.createTopic(
                      botId = botId,
                      title = title,
                      extraBotIds = extraBotIds,
                    ) { createdConvId ->
                      navController.navigate(ChatRoute(conversationId = createdConvId, botId = botId))
                    }
                  },
                  onRenameTopic = { convId, title -> viewModel.renameTopic(convId, title) },
                  onDeleteTopic = { convId -> viewModel.deleteTopic(convId) },
                  onRestartConversation = { convId -> viewModel.restartConversation(convId) },
                  onSetConversationBots = { convId, botIds ->
                    viewModel.setConversationBots(convId, botIds)
                  },
                  onPinBotWidget = { botId -> viewModel.pinBotWidget(botId) },
                  onSignIn = { activeHub?.let { viewModel.startSignIn(it, onLaunchCustomTab) } },
                  onRetryConnection = { viewModel.reconnect() },
                  onTrustNewKey = { keyId -> viewModel.trustNewHubKey(keyId) },
                  onRouteShareToBot = { botId -> viewModel.routePendingShareToBot(botId) },
                  onDismissShare = { viewModel.dismissPendingSharePicker() },
                )
              }
              HomeTab.WIKI -> {
                WikiScreen(
                  controller = wikiController,
                  connectionState = connectionState,
                  onOpenExternalUrl = onOpenExternalUrl,
                  onSignIn = { activeHub?.let { viewModel.startSignIn(it, onLaunchCustomTab) } },
                  onRetryConnection = { viewModel.reconnect() },
                  onTrustNewKey = { keyId -> viewModel.trustNewHubKey(keyId) },
                )
              }
              HomeTab.TASKS -> {
                TasksScreen(
                  hub = activeHub,
                  hubState = hubState,
                  connectionState = connectionState,
                  imageLoader = viewModel.container.imageLoader,
                  routines = routines,
                  refreshing = tasksRefreshing,
                  onOpenTaskConversation = { conversationId, botId ->
                    navController.navigate(ChatRoute(conversationId = conversationId, botId = botId))
                  },
                  onSettleOrReopenTask = { taskId, state ->
                    viewModel.settleOrReopenTask(taskId, state)
                  },
                  onDeleteTask = { taskId -> viewModel.deleteTask(taskId) },
                  onRunTask = { taskId -> viewModel.runTask(taskId) },
                  onToggleRoutine = { routineId, enabled ->
                    viewModel.toggleRoutine(routineId, enabled)
                  },
                  onDeleteRoutine = { routineId -> viewModel.deleteRoutine(routineId) },
                  onRefresh = { viewModel.refreshTasks() },
                  onSignIn = { activeHub?.let { viewModel.startSignIn(it, onLaunchCustomTab) } },
                  onRetryConnection = { viewModel.reconnect() },
                  onTrustNewKey = { keyId -> viewModel.trustNewHubKey(keyId) },
                )
              }
              HomeTab.SETTINGS -> {
                SettingsScreen(
                  settings = viewModel.settings,
                  isOwner = isOwner,
                  authenticatedClient = viewModel.container.authenticatedHttpClient,
                  chatFontScale = chatFontScale,
                  onSetChatFontScale = viewModel::setChatFontScale,
                  onOpenExternalUrl = onOpenExternalUrl,
                  onRefreshBots = {
                    val client = viewModel.activeClient.value
                    if (client != null) {
                      viewModel.settings.run(
                        "Refresh bots",
                        { client.listBots() },
                        onSuccess = {},
                        onError = { viewModel.showMessage(it) },
                      )
                    }
                  },
                  hubs = hubs,
                  activeHub = activeHub,
                  hubState = hubState,
                  connectionState = connectionState,
                  pinnedKeyFingerprint = pinnedKeyFingerprint,
                  hasSessionToken = hasSessionToken,
                  pushEndpoint = pushEndpoint,
                  pushBusy = pushBusy,
                  appNotificationsEnabled = appNotificationsEnabled,
                  pushDistributorAvailable = pushDistributorAvailable,
                  pushDistributorStatus = pushDistributorStatus,
                  backgroundConnection = backgroundConnection,
                  updateState = updateState,
                  autoDownloadOnWifi = autoDownloadOnWifi,
                  themeMode = themeMode,
                  deviceAccess = deviceAccess,
                  deviceAccessActions =
                    DeviceAccessActions(
                      onSelectLevel = { level -> viewModel.selectDeviceAccessLevel(level) },
                      onPairNow = { viewModel.pairDeviceNode() },
                      onReconnectNode = { viewModel.reconnectDeviceNode() },
                      onStopNode = { viewModel.stopDeviceNode() },
                      onUnpairDevice = { viewModel.unpairDeviceNode() },
                      onPickSafFolder = onPickSafFolder,
                      onRemoveSafFolder = { uriString -> viewModel.removeSafFolder(uriString) },
                      onSetAllFilesToggle = { enabled -> viewModel.setAllFilesToggle(enabled) },
                      onRequestShizukuPermission = { viewModel.requestShizukuPermission() },
                      onReconnectShizuku = { viewModel.reconnectShizuku() },
                      onOpenManageAllFilesSettings = { viewModel.openManageAllFilesSettings() },
                      onOpenUsageAccessSettings = { viewModel.openUsageAccessSettings() },
                      onOpenNotificationListenerSettings = { viewModel.openNotificationListenerSettings() },
                      onOpenAccessibilitySettings = { viewModel.openAccessibilitySettings() },
                      onOpenAppDetailsSettings = { viewModel.openAppDetailsSettings() },
                      onClearAuditLog = { viewModel.clearDeviceAuditLog() },
                      onSignInForReauth = { pairingCode ->
                        activeHub?.let { viewModel.startSignIn(it, onLaunchCustomTab, pairingCode) }
                      },
                      onOpenVerificationUri = { url ->
                        if (onLaunchCustomTab(url)) {
                          viewModel.onDeviceApprovalPageOpened(url)
                        } else {
                          viewModel.showMessage("Could not open the pairing approval page")
                        }
                      },
                    ),
                  onSelectHub = { hubId -> requestHubSwitch(hubId) },
                  onAddHub = { url, name, onError ->
                    viewModel.addHubAndSignIn(
                      rawUrl = url,
                      label = name,
                      isOnboarding = false,
                      launchCustomTab = onLaunchCustomTab,
                      onResult = onError,
                    )
                  },
                  onRenameHub = { hubId, name -> viewModel.renameHub(hubId, name) },
                  onRemoveHub = { hub -> viewModel.removeHub(hub) },
                  onSignIn = { hub -> viewModel.startSignIn(hub, onLaunchCustomTab) },
                  onSignOut = { hub ->
                    viewModel.signOutHub(hub.id)
                    settingsRefreshNonce++
                  },
                  onReconnect = { viewModel.reconnect() },
                  onResetKeyPin = { hubId ->
                    viewModel.resetHubKeyPin(hubId)
                    settingsRefreshNonce++
                  },
                  onTogglePush = onTogglePush,
                  onToggleAppNotifications = onToggleAppNotifications,
                  onOpenNotificationSettings = onOpenNotificationSettings,
                  onToggleBackgroundConnection = onToggleBackgroundConnection,
                  onRequestBatteryOptimizationExemption = onRequestBatteryOptimizationExemption,
                  onCheckForUpdates = onCheckForUpdates,
                  onInstallOrDownloadUpdate = onInstallOrDownloadUpdate,
                  onSetAutoDownloadOnWifi = onSetAutoDownloadOnWifi,
                  onSetThemeMode = { mode -> viewModel.setThemeMode(mode) },
                  onShowToast = { msg -> viewModel.showMessage(msg) },
                  onOpenWiki = { selectedTab = HomeTab.WIKI },
                  usageState = usageState,
                  onRefreshUsage = { usageController.refresh(force = true) },
                )
              }
            }
          }
        }
      }

      composable<ChatRoute> { backStackEntry ->
        val route = backStackEntry.toRoute<ChatRoute>()
        val chatHubId = activeHub?.id
        ChatScreen(
          chatFontScale = chatFontScale,
          hub = activeHub,
          hubState = hubState,
          connectionState = connectionState,
          imageLoader = viewModel.container.imageLoader,
          initialConversationId = route.conversationId,
          initialBotId = route.botId,
          composerTextForKey = { key -> composerTexts[key].orEmpty() },
          uploadsForKey = { key -> uploadsByComposer[key].orEmpty() },
          pendingMessages = pendingMessages,
          onRetryMessage = { id, onConversationCreated ->
            viewModel.retryMessage(id) { result ->
              if (result != null) onConversationCreated(result.conversationId)
            }
          },
          onUpdateComposerText = { key, text -> viewModel.updateComposerText(key, text) },
          onEnqueueUploads = { key, uris -> viewModel.enqueueUriUploads(key, uris) },
          onCancelUpload = { key, localId -> viewModel.cancelUpload(key, localId) },
          onRetryUpload = { key, localId -> viewModel.retryUpload(key, localId) },
          onRemoveUpload = { key, localId -> viewModel.removeUpload(key, localId) },
          onSendMessage = { key, convId, botId, onConversationCreated ->
            viewModel.sendMessage(
              composerKey = key,
              conversationId = convId,
              botId = botId,
            ) { res ->
              if (res != null) onConversationCreated(res.conversationId)
            }
          },
          onCancelRun = { runId -> viewModel.cancelRun(runId) },
          onRestartConversation = { convId -> viewModel.restartConversation(convId) },
          onRenameTopic = { convId, title -> viewModel.renameTopic(convId, title) },
          onDeleteTopic = { convId ->
            viewModel.deleteTopic(convId) {
              navController.popBackStack()
            }
          },
          onSetConversationBots = { convId, botIds ->
            viewModel.setConversationBots(convId, botIds)
          },
          onRespondApproval = respond@{ approval, decision, scope ->
            // Bind the tap before the destructive confirmation can suspend or outlive this chat.
            val client = viewModel.activeClient.value?.takeIf { it.hub.id == chatHubId } ?: return@respond
            val submit = { viewModel.respondApproval(client, approval, decision, scope) }
            if (approval.risk == "destructive" && decision == "approve") {
              onConfirmDestructiveApproval(approval, decision, scope, submit)
            } else {
              submit()
            }
          },
          onSubmitPlainSecret = { requestId, secret ->
            viewModel.submitPlainSecret(requestId, secret)
          },
          onSubmitVaultSecret = { requestId, values, name, expiresIn ->
            viewModel.submitVaultSecret(requestId, values, name, expiresIn)
          },
          onCancelSecret = { requestId -> viewModel.cancelSecret(requestId) },
          onFinishBrowserHelp = { helpId, outcome ->
            viewModel.finishBrowserHelp(helpId, outcome)
          },
          onFinishDesktopHelp = { helpId, outcome ->
            viewModel.finishDesktopHelp(helpId, outcome)
          },
          onDownloadAttachment = { attachment -> viewModel.downloadAttachment(attachment) },
          onShareAttachment = { attachment ->
            viewModel.shareAttachment(attachment, onStartShareIntent)
          },
          onOpenExternalUrl = onOpenExternalUrl,
          onMarkRead = { convId -> viewModel.markConversationRead(convId) },
          onSignIn = { activeHub?.let { viewModel.startSignIn(it, onLaunchCustomTab) } },
          onRetryConnection = { viewModel.reconnect() },
          onTrustNewKey = { keyId -> viewModel.trustNewHubKey(keyId) },
          onBack = { navController.popBackStack() },
          onLoadOlderMessages = { convId -> viewModel.loadOlderMessages(convId) },
          onLoadTraceSteps = { runId -> viewModel.loadRunTraceSteps(runId) },
          // Pushed on top of this chat (not via navigateToChat, which pops to Home), so Back
          // returns to the main chat the mirrored card was opened from.
          onOpenConversation = { cid, bid ->
            navController.navigate(ChatRoute(conversationId = cid, botId = bid))
          },
        )
      }
    }

    pendingHubSwitchId?.let { targetHubId ->
      AlertDialog(
        onDismissRequest = { pendingHubSwitchId = null },
        title = { Text("Discard unsaved Wiki changes and switch Hub?") },
        text = { Text("You have unsaved edits in the Wiki editor. Switching Hubs will discard them.") },
        confirmButton = {
          Button(
            colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error),
            onClick = {
              pendingHubSwitchId = null
              viewModel.switchHub(targetHubId)
            },
          ) {
            Text("Discard & switch")
          }
        },
        dismissButton = {
          TextButton(onClick = { pendingHubSwitchId = null }) {
            Text("Keep editing")
          }
        },
      )
    }

    stepUpPrompt?.let { prompt ->
      StepUpReauthDialog(
        prompt = prompt,
        submitStepUpPassword = viewModel::submitStepUpPassword,
        startStepUpPasskey = { viewModel.startStepUpPasskey(onLaunchCustomTab) },
        cancelStepUp = viewModel::cancelStepUp,
      )
    }

    SnackbarHost(
      hostState = snackbarHostState,
      modifier =
        Modifier
          .align(Alignment.BottomCenter)
          .navigationBarsPadding()
          .imePadding()
          .padding(horizontal = 16.dp, vertical = 16.dp),
    )
  }
}
