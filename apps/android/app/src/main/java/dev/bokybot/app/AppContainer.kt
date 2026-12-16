package dev.bokybot.app

import android.content.Context
import coil3.ImageLoader
import dev.bokybot.app.BokyApp
import dev.bokybot.app.background.AndroidBackgroundConnectionController
import dev.bokybot.app.background.BackgroundConnectionController
import dev.bokybot.app.cache.HubCache
import dev.bokybot.app.cache.RoomHubCache
import dev.bokybot.app.core.BotInfo
import dev.bokybot.app.core.Hub
import dev.bokybot.app.core.HubStore
import dev.bokybot.app.network.AuthHttpClient
import dev.bokybot.app.network.HttpBootstrapClient
import dev.bokybot.app.network.HubHttpClients
import dev.bokybot.app.network.HubImageLoader
import dev.bokybot.app.network.NetworkMonitor
import dev.bokybot.app.network.UploadClient
import dev.bokybot.app.node.AndroidDeviceAccessController
import dev.bokybot.app.node.DeviceAccessController
import dev.bokybot.app.protocol.Bot
import dev.bokybot.app.push.ForegroundHub
import dev.bokybot.app.push.Notifier
import dev.bokybot.app.protocol.NotificationPreferences
import dev.bokybot.app.push.LiveNotification
import dev.bokybot.app.push.NotificationPreferencesStore
import dev.bokybot.app.push.PushRegistry
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.rpc.HubRpcClient
import dev.bokybot.app.rpc.HubSettingsRpcClient
import dev.bokybot.app.rpc.OkHttpWsTransport
import dev.bokybot.app.security.EncryptedHubSecretStore
import dev.bokybot.app.security.HubSecrets
import dev.bokybot.app.share.PendingShares
import dev.bokybot.app.share.ShareFiles
import dev.bokybot.app.ui.components.PixelAvatarRenderer
import dev.bokybot.app.ui.settings.ChatFontPreferenceStore
import dev.bokybot.app.ui.settings.ChatFontScale
import dev.bokybot.app.ui.settings.SettingsAccountApi
import dev.bokybot.app.ui.theme.ThemeMode
import dev.bokybot.app.ui.theme.ThemePreferenceStore
import dev.bokybot.app.update.AppUpdateManager
import dev.bokybot.app.widget.BotShortcuts
import dev.bokybot.app.widget.FavouriteBotWidget
import dev.bokybot.app.widget.WidgetStores
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

class AppContainer(context: Context) {
  val appContext: Context = context.applicationContext
  private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

  val prefs = PrefsKeyValue(appContext)
  val hubStore = HubStore(prefs, BuildConfig.DEBUG)
  val secretStore: EncryptedHubSecretStore = HubSecrets.get(appContext)
  val themeStore = ThemePreferenceStore(prefs)
  val chatFontStore = ChatFontPreferenceStore(prefs)

  val baseHttpClient = HubHttpClients.baseClient()
  val authHttpClient = AuthHttpClient(baseHttpClient, BuildConfig.DEBUG)
  val bootstrapHttpClient = HttpBootstrapClient(baseHttpClient, BuildConfig.DEBUG)
  val uploadClient = UploadClient(baseHttpClient, BuildConfig.DEBUG)
  val hubCache: HubCache = RoomHubCache.create(appContext)

  val botCache = WidgetStores.bots(appContext)
  val widgetStore = WidgetStores.widgets(appContext)
  val transcriptStore = WidgetStores.transcripts(appContext)
  val botShortcuts = BotShortcuts(appContext)
  val notifier = Notifier(appContext)

  /** Each Hub's notification categories, as that Hub last stated them (the Hub decides). */
  val notificationPreferences = NotificationPreferencesStore(prefs)

  val appUpdater =
    AppUpdateManager(
      context = appContext,
      prefs = prefs,
      baseHttpClient = baseHttpClient,
      currentVersionCode = BuildConfig.VERSION_CODE,
      allowLoopbackHttp = BuildConfig.DEBUG,
      notificationsEnabledProvider = { notifier.isEnabled() },
    )

  private val _themeMode = MutableStateFlow(themeStore.get())
  val themeMode: StateFlow<ThemeMode> = _themeMode.asStateFlow()

  private val _chatFontScale = MutableStateFlow(chatFontStore.get())
  val chatFontScale: StateFlow<ChatFontScale> = _chatFontScale.asStateFlow()

  private val _hubs = MutableStateFlow(hubStore.list())
  val hubs: StateFlow<List<Hub>> = _hubs.asStateFlow()

  private val _activeHub = MutableStateFlow<Hub?>(null)
  val activeHub: StateFlow<Hub?> = _activeHub.asStateFlow()

  private val _activeClient = MutableStateFlow<HubRpcClient?>(null)
  val activeClient: StateFlow<HubRpcClient?> = _activeClient.asStateFlow()

  /** Typed Settings RPC client for the active Hub session (null when no Hub is active). */
  val settingsRpc: StateFlow<HubSettingsRpcClient?> =
    _activeClient
      .map { client -> client?.let { HubSettingsRpcClient.forClient(it) } }
      .stateIn(appScope, SharingStarted.Eagerly, null)

  /** The settings client for the active Hub right now (no flow lag after a Hub switch). */
  fun activeSettingsRpc(): HubSettingsRpcClient? = _activeClient.value?.let { HubSettingsRpcClient.forClient(it) }

  /**
   * Files a Hub's answered notification categories under the active client right now.
   * Rejects late responses if the user signed out or switched Hubs while the RPC was in flight;
   * when [onlyIfUnchanged] is true (`push.preferences.get`), also rejects responses older than
   * a newer live `push.preferences.changed` event or Settings `.set`.
   */
  fun activeNotificationPreferencesSink(onlyIfUnchanged: Boolean = false): (NotificationPreferences) -> Unit {
    val client = _activeClient.value ?: return {}
    val hubId = client.hub.id
    val expectedVersion = if (onlyIfUnchanged) notificationPreferences.version(hubId) else 0L
    return { preferences ->
      if (_activeClient.value === client &&
          secretStore.getSessionToken(hubId) != null &&
          hubStore.list().any { it.id == hubId }) {
        if (onlyIfUnchanged) {
          notificationPreferences.setIfUnchanged(hubId, expectedVersion, preferences)
        } else {
          notificationPreferences.set(hubId, preferences)
        }
      }
    }
  }

  /** Live preference updates for whichever Hub is currently active (for Settings UI). */
  val activeNotificationPreferencesUpdates: Flow<NotificationPreferences> =
    notificationPreferences.updates.mapNotNull { (hubId, preferences) ->
      if (_activeClient.value?.hub?.id == hubId && secretStore.getSessionToken(hubId) != null) {
        preferences
      } else {
        null
      }
    }

  /** Account & People HTTP calls bound to the active Hub's origin and session token. */
  val accountApi =
    SettingsAccountApi(
      http = authHttpClient,
      activeHub = { _activeHub.value },
      tokenFor = { hubId -> secretStore.getSessionToken(hubId) },
    )

  val authenticatedHttpClient =
    HubHttpClients.authenticatedClient(
      base = baseHttpClient,
      hubOriginProvider = { _activeHub.value?.origin },
      tokenProvider = { _activeHub.value?.id?.let { secretStore.getSessionToken(it) } },
    )

  val imageLoader: ImageLoader = HubImageLoader.create(appContext, authenticatedHttpClient)

  private val wsTransport = OkHttpWsTransport(HubHttpClients.webSocketClient(baseHttpClient))

  val backgroundConnection: BackgroundConnectionController =
    AndroidBackgroundConnectionController(appContext, prefs)

  private var connectionObserverJob: Job? = null

  val deviceAccess: DeviceAccessController =
    AndroidDeviceAccessController(
      context = appContext,
      prefs = prefs,
      hubStore = hubStore,
      secretStore = secretStore,
      baseHttpClient = baseHttpClient,
      allowLoopbackHttp = BuildConfig.DEBUG,
    )

  val networkMonitor =
    NetworkMonitor(appContext) {
      _activeClient.value?.reconnectNow()
      deviceAccess.reconnectNode()
    }

  init {
    appScope.launch {
      ShareFiles.clean(File(appContext.cacheDir, "share"), PendingShares.paths())
    }
    networkMonitor.start()
    restoreInitialHub()
  }

  fun setThemeMode(mode: ThemeMode) {
    themeStore.set(mode)
    _themeMode.value = mode
  }

  fun setChatFontScale(scale: ChatFontScale) {
    chatFontStore.set(scale)
    _chatFontScale.value = scale
  }

  fun reloadHubs() {
    _hubs.value = hubStore.list()
  }

  fun switchHub(hubId: String): Hub? {
    val list = hubStore.list()
    _hubs.value = list
    val target = list.firstOrNull { it.id == hubId } ?: return null
    if (_activeHub.value?.id == target.id && _activeClient.value != null) {
      hubStore.setLastOpened(target.id)
      return target
    }
    connectHub(target)
    return target
  }

  fun onHubAdded(hub: Hub) {
    _hubs.value = hubStore.list()
    connectHub(hub)
  }

  fun onTokenSaved(hubId: String) {
    val current = _activeClient.value
    if (current != null && current.hub.id == hubId) {
      current.reconnectNow()
      val hub = _activeHub.value?.takeIf { it.id == hubId } ?: current.hub
      deviceAccess.onActiveHubChanged(hub, current)
      backgroundConnection.sync(hub.name, secretStore.getSessionToken(hub.id) != null, current.connectionState.value)
    } else {
      switchHub(hubId)
    }
    FavouriteBotWidget.updateHub(appContext, hubId)
  }

  fun renameHub(hubId: String, newName: String): Boolean {
    if (!hubStore.rename(hubId, newName)) return false
    val list = hubStore.list()
    _hubs.value = list
    val updated = list.firstOrNull { it.id == hubId }
    if (updated != null && _activeHub.value?.id == hubId) {
      _activeHub.value = updated
      backgroundConnection.sync(
        updated.name,
        secretStore.getSessionToken(updated.id) != null,
        _activeClient.value?.connectionState?.value,
      )
    }
    FavouriteBotWidget.updateAll(appContext)
    return true
  }

  fun signOutHub(hubId: String) {
    val hub = _hubs.value.firstOrNull { it.id == hubId } ?: return
    val token = secretStore.getSessionToken(hubId)
    secretStore.clearSessionToken(hubId)
    if (token != null) {
      appScope.launch { authHttpClient.logout(hub.origin, token) }
    }
    if (_activeClient.value?.hub?.id == hubId) {
      _activeClient.value?.clearLocalStateOnSignOut()
    } else {
      appScope.launch { hubCache.clear(hubId) }
    }
    clearImageCache()
    transcriptStore.markHubSignedOut(hubId)
    notificationPreferences.clear(hubId)
    notifier.cancelHub(hub)
    FavouriteBotWidget.updateHub(appContext, hubId)
    deviceAccess.onHubSignedOut(hubId)
    if (_activeHub.value?.id == hubId) {
      backgroundConnection.sync(hub.name, false, _activeClient.value?.connectionState?.value)
    }
  }

  fun removeHub(hub: Hub) {
    if (_activeClient.value?.hub?.id == hub.id) {
      connectionObserverJob?.cancel()
      connectionObserverJob = null
      _activeClient.value?.close()
      _activeClient.value = null
      _activeHub.value = null
    }
    ForegroundHub.leave(hub.id)
    PushRegistry.unregister(appContext, hub)
    notifier.cancelHub(hub)
    PendingShares.drop(hub.id)
    PendingSignIn(appContext).clearIfHub(hub.id)
    secretStore.clearHub(hub.id)
    appScope.launch { hubCache.clear(hub.id) }
    botCache.clear(hub.id)
    transcriptStore.forgetHub(hub.id)
    notificationPreferences.clear(hub.id)
    widgetStore.forgetHub(hub.id)
    botShortcuts.clear(hub.id)
    hubStore.remove(hub.id)
    clearImageCache()
    FavouriteBotWidget.updateAll(appContext)
    deviceAccess.onHubRemoved(hub.id)

    val remaining = hubStore.list()
    _hubs.value = remaining
    val next = remaining.firstOrNull()
    if (next != null) {
      connectHub(next)
    } else {
      appUpdater.onActiveHubChanged(null)
      backgroundConnection.sync(null, false, null)
    }
  }

  fun createDownloaderForActiveHub(): Downloader? {
    val hub = _activeHub.value ?: return null
    return Downloader(
      context = appContext,
      origin = hub.origin,
      allowLoopbackHttp = BuildConfig.DEBUG,
      tokenProvider = { secretStore.getSessionToken(hub.id) },
    )
  }

  fun ensureActiveHubConnectedForBackground(): Boolean {
    val hub =
      _activeHub.value
        ?: run {
          restoreInitialHub()
          _activeHub.value
        }
        ?: return false
    if (secretStore.getSessionToken(hub.id) == null) {
      backgroundConnection.sync(hub.name, false, _activeClient.value?.connectionState?.value)
      return false
    }
    val current = _activeClient.value
    if (current == null || current.hub.id != hub.id) {
      connectHub(hub)
    } else {
      current.reconnectNow()
      backgroundConnection.sync(hub.name, true, current.connectionState.value)
    }
    return backgroundConnection.state.value.enabled
  }

  fun syncBackgroundConnectionFromBoot() {
    val hub =
      _activeHub.value
        ?: _hubs.value.firstOrNull { it.id == hubStore.lastOpenedId() }
        ?: _hubs.value.firstOrNull()
    val hasToken = hub != null && secretStore.getSessionToken(hub.id) != null
    backgroundConnection.sync(hub?.name, hasToken, _activeClient.value?.connectionState?.value)
  }

  private fun restoreInitialHub() {
    val list = _hubs.value
    if (list.isEmpty()) {
      backgroundConnection.sync(null, false, null)
      return
    }
    val lastId = hubStore.lastOpenedId()
    val target = list.firstOrNull { it.id == lastId } ?: list.first()
    connectHub(target)
  }

  private fun connectHub(hub: Hub) {
    connectionObserverJob?.cancel()
    _activeClient.value?.close()
    hubStore.setLastOpened(hub.id)
    _activeHub.value = hub

    val client =
      HubRpcClient(
        hub = hub,
        secretStore = secretStore,
        cache = hubCache,
        transport = wsTransport,
        allowLoopbackHttp = BuildConfig.DEBUG,
        clientVersion = BuildConfig.VERSION_NAME,
        onBotsSynced = { bots -> syncBotsToAndroid(hub, bots) },
        onAuthCleared = {
          clearImageCache()
          transcriptStore.markHubSignedOut(hub.id)
          notificationPreferences.clear(hub.id)
          notifier.cancelHub(hub)
          FavouriteBotWidget.updateHub(appContext, hub.id)
          deviceAccess.onHubSignedOut(hub.id)
          backgroundConnection.sync(
            _activeHub.value?.takeIf { it.id == hub.id }?.name ?: hub.name,
            false,
            ConnectionState.AuthRequired("Signed out"),
          )
        },
        bootstrapClient = bootstrapHttpClient,
        onLiveEvents = { events, state ->
          if (secretStore.getSessionToken(hub.id) != null) {
            // The Hub's categories gate the background connection's notifications exactly
            // as they gate Hub push (tasks are off until the user turns them on).
            val categories = notificationPreferences.get(hub.id)
            events.forEach { event ->
              LiveNotification.preview(event, state, categories)?.let { notifier.show(hub, it, _hubs.value.size > 1) }
            }
          }
        },
        onNotificationPreferences = { preferences ->
          if (secretStore.getSessionToken(hub.id) != null) notificationPreferences.set(hub.id, preferences)
        },
      )
    _activeClient.value = client
    client.start()
    deviceAccess.onActiveHubChanged(hub, client)
    appUpdater.onActiveHubChanged(hub)
    backgroundConnection.sync(
      hub.name,
      secretStore.getSessionToken(hub.id) != null,
      client.connectionState.value,
    )
    connectionObserverJob =
      appScope.launch {
        var prevState: ConnectionState? = null
        client.connectionState.collect { state ->
          val currentHub = _activeHub.value?.takeIf { it.id == hub.id } ?: hub
          backgroundConnection.sync(
            currentHub.name,
            secretStore.getSessionToken(hub.id) != null,
            state,
          )
          if (state == ConnectionState.Live && prevState != ConnectionState.Live) {
            val endpoint = PushRegistry.endpoint(appContext, hub.id)
            if (endpoint != null) {
              runCatching {
                client.pushSubscribe(
                  endpoint = endpoint.url,
                  p256dh = endpoint.p256dh,
                  auth = endpoint.auth,
                  content = "preview",
                )
              }
            }
            refreshNotificationPreferences(hub, client)
            appUpdater.checkIfDue(currentHub)
          }
          prevState = state
        }
      }
  }

  /**
   * Each time the connection goes live, ask the Hub for the user's categories (changed on
   * another device while this one was away). A Hub that predates `push.preferences.get`, or a
   * failed call, keeps the cached (or default) categories.
   */
  private fun refreshNotificationPreferences(hub: Hub, client: HubRpcClient) {
    val expectedVersion = notificationPreferences.version(hub.id)
    appScope.launch {
      val preferences =
        try {
          HubSettingsRpcClient.forClient(client).pushPreferencesGet().preferences
        } catch (_: Exception) {
          return@launch
        }
      if (_activeClient.value === client && secretStore.getSessionToken(hub.id) != null) {
        notificationPreferences.setIfUnchanged(hub.id, expectedVersion, preferences)
      }
    }
  }

  private fun syncBotsToAndroid(hub: Hub, bots: List<Bot>) {
    try {
      val infos =
        bots.map { bot ->
          val png =
            try {
              PixelAvatarRenderer.renderPngBytes(bot.avatar)
            } catch (_: Exception) {
              null
            }
          BotInfo(bot.id, bot.name, png)
        }
      val cached = botCache.replace(hub.id, infos)
      botShortcuts.publish(hub, cached)
      FavouriteBotWidget.updateHub(appContext, hub.id)
    } catch (_: Exception) {
      // Widget/shortcut updates must never interrupt RPC sync.
    }
  }

  private fun clearImageCache() {
    try {
      imageLoader.memoryCache?.clear()
      imageLoader.diskCache?.clear()
    } catch (_: Exception) {
      // Ignore cache clear failure.
    }
  }
}
