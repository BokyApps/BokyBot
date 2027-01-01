package dev.bokybot.app

import android.content.Context
import dev.bokybot.app.background.AndroidBackgroundConnectionController
import dev.bokybot.app.background.BackgroundConnectionController
import dev.bokybot.app.cache.HubCache
import dev.bokybot.app.cache.InMemoryHubCache
import dev.bokybot.app.core.BotInfo
import dev.bokybot.app.core.Hub
import dev.bokybot.app.core.HubStore
import dev.bokybot.app.core.Login
import dev.bokybot.app.network.AuthHttpClient
import dev.bokybot.app.network.HttpBootstrapClient
import dev.bokybot.app.network.HubHttpClients
import dev.bokybot.app.network.NetworkMonitor
import dev.bokybot.app.node.AndroidDeviceAccessController
import dev.bokybot.app.node.DeviceAccessController
import dev.bokybot.app.protocol.Bot
import dev.bokybot.app.protocol.NotificationPreferencesResult
import dev.bokybot.app.push.ForegroundHub
import dev.bokybot.app.push.LiveNotification
import dev.bokybot.app.push.NotificationPreferencesStore
import dev.bokybot.app.push.Notifier
import dev.bokybot.app.push.PushRegistry
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.rpc.HubIdentityProbe
import dev.bokybot.app.rpc.HubRpcClient
import dev.bokybot.app.rpc.OkHttpWsTransport
import dev.bokybot.app.security.EncryptedHubSecretStore
import dev.bokybot.app.security.HubSecrets
import dev.bokybot.app.share.PendingShares
import dev.bokybot.app.share.ShareFiles
import dev.bokybot.app.ui.components.PixelAvatarRenderer
import dev.bokybot.app.ui.theme.ThemeMode
import dev.bokybot.app.ui.theme.ThemePreferenceStore
import dev.bokybot.app.update.AppUpdateManager
import dev.bokybot.app.web.WebViewSessionSync
import dev.bokybot.app.widget.BotShortcuts
import dev.bokybot.app.widget.FavouriteBotWidget
import dev.bokybot.app.widget.WidgetStores
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject

/**
 * The process-wide graph for the Hub WebView shell: the Hub list and secrets, the native
 * background connection that feeds notifications, the phone node, widgets and the updater.
 * The Hub UI itself lives in the WebView; nothing here renders chats.
 */
class AppContainer(context: Context) {
  val appContext: Context = context.applicationContext
  private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

  val prefs = PrefsKeyValue(appContext)
  val hubStore = HubStore(prefs, BuildConfig.DEBUG)
  val secretStore: EncryptedHubSecretStore = HubSecrets.get(appContext)
  val themeStore = ThemePreferenceStore(prefs)

  val baseHttpClient = HubHttpClients.baseClient()
  val authHttpClient = AuthHttpClient(baseHttpClient, BuildConfig.DEBUG)
  val bootstrapHttpClient = HttpBootstrapClient(baseHttpClient, BuildConfig.DEBUG)

  /**
   * The background connection's state is kept in memory only: the WebView renders and caches
   * the chats, so the shell never writes a second copy of private messages to disk.
   */
  val hubCache: HubCache = InMemoryHubCache()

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
      currentVersionName = BuildConfig.VERSION_NAME,
      allowLoopbackHttp = BuildConfig.DEBUG,
      notificationsEnabledProvider = { notifier.isEnabled() },
    )

  private val _themeMode = MutableStateFlow(themeStore.get())
  val themeMode: StateFlow<ThemeMode> = _themeMode.asStateFlow()

  private val _hubs = MutableStateFlow(hubStore.list())
  val hubs: StateFlow<List<Hub>> = _hubs.asStateFlow()

  private val _activeHub = MutableStateFlow<Hub?>(null)
  val activeHub: StateFlow<Hub?> = _activeHub.asStateFlow()

  private val _activeClient = MutableStateFlow<HubRpcClient?>(null)
  val activeClient: StateFlow<HubRpcClient?> = _activeClient.asStateFlow()

  private val wsTransport = OkHttpWsTransport(HubHttpClients.webSocketClient(baseHttpClient))

  /** Verifies a pinned Hub's identity (hello only, no credential) before the WebView loads it. */
  val hubIdentityProbe =
    HubIdentityProbe(wsTransport, secretStore, allowLoopbackHttp = BuildConfig.DEBUG, clientVersion = BuildConfig.VERSION_NAME)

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

  /**
   * SHA-256 of the WebView session token most recently copied into the secret store, per Hub,
   * and of tokens the Hub then refused. A refused cookie is never copied in again, so a stale
   * `boky_session` left in the WebView cannot loop the background connection through
   * auth failures. Only digests are kept, never the token.
   */
  private val webViewTokenDigests = ConcurrentHashMap<String, String>()
  private val rejectedTokenDigests = ConcurrentHashMap<String, String>()

  /** Whether each Hub's `boky_session` cookie was seen in the WebView jar (no token stored). */
  val webViewCookieSeen: WebViewSessionSync.SeenStore =
    object : WebViewSessionSync.SeenStore {
      override fun cookieSeen(hubId: String): Boolean = prefs.get(cookieSeenKey(hubId)) == "true"

      override fun setCookieSeen(hubId: String, seen: Boolean) {
        prefs.put(cookieSeenKey(hubId), if (seen) "true" else null)
      }
    }

  /** [WebViewSessionSync] side effects, bound to this container. Tokens never leave it. */
  val webViewSessionEffects: WebViewSessionSync.Effects =
    object : WebViewSessionSync.Effects {
      override fun storeToken(hubId: String, token: String): Boolean = adoptWebViewSession(hubId, token)

      override fun clearToken(hubId: String) = onWebViewSignedOut(hubId)
    }

  private fun cookieSeenKey(hubId: String) = "webview.cookie_seen.$hubId"

  init {
    appScope.launch {
      ShareFiles.clean(File(appContext.cacheDir, "share"), PendingShares.paths())
      deleteLegacyNativeCaches()
    }
    networkMonitor.start()
    restoreInitialHub()
  }

  fun setThemeMode(mode: ThemeMode) {
    themeStore.set(mode)
    _themeMode.value = mode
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
      // A new or rotated session: a fresh client, so no socket, pending call, cached account
      // or callback of the previous session survives (connectHub closes the old one).
      val hub = _activeHub.value?.takeIf { it.id == hubId } ?: current.hub
      connectHub(hub)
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
      // While (and after) the cookie is deleted, a lingering copy of this signed-out session
      // must never be adopted back from the WebView jar. A new sign-in is a new token.
      rejectedTokenDigests[hubId] = digestOf(token)
      appScope.launch { authHttpClient.logout(hub.origin, token) }
    }
    webViewTokenDigests.remove(hubId)
    restartClientAfterSignOut(hub)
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
    webViewTokenDigests.remove(hub.id)
    rejectedTokenDigests.remove(hub.id)
    webViewCookieSeen.setCookieSeen(hub.id, false)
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
          // The Hub refused the token: if it came from the WebView cookie, remember its digest
          // so the same stale cookie is not copied back in on the next page load.
          webViewTokenDigests.remove(hub.id)?.let { rejectedTokenDigests[hub.id] = it }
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
        onClearEvents = { events, state, previousState ->
          if (secretStore.getSessionToken(hub.id) != null) {
            events.forEach { event ->
              LiveNotification.clearActions(event, state, previousState).forEach { action ->
                when (action) {
                  is LiveNotification.ClearAction.Conversation ->
                    notifier.clearConversation(hub, action.conversationId, includeApprovals = action.includeApprovals)
                  is LiveNotification.ClearAction.Approval ->
                    notifier.clearApproval(hub, action.approvalKey)
                }
              }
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
          client
            .callSettings(
              "push.preferences.get",
              JsonObject(emptyMap()),
              NotificationPreferencesResult.serializer(),
            ).preferences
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

  // ── WebView ↔ native session (WebViewSessionSync) ──────────────────────────────

  /**
   * The WebView page signed in (or the Hub rotated its cookie): adopt [token] as this Hub's
   * native session so notifications, the phone node and the updater use it too. Returns
   * false when the token is malformed, was refused by the Hub before, or could not be stored.
   */
  fun adoptWebViewSession(hubId: String, token: String): Boolean {
    if (!Login.isValidToken(token)) return false
    if (hubStore.list().none { it.id == hubId }) return false
    val digest = digestOf(token)
    if (rejectedTokenDigests[hubId] == digest) return false
    if (secretStore.getSessionToken(hubId) == token) {
      webViewTokenDigests[hubId] = digest
      return true
    }
    if (!secretStore.setSessionToken(hubId, token)) return false
    webViewTokenDigests[hubId] = digest
    rejectedTokenDigests.remove(hubId)
    onTokenSaved(hubId)
    return true
  }

  /**
   * The person signed out inside the WebView page: the Hub already ended the session, so only
   * local state is cleared (no second logout call with a dead token).
   */
  fun onWebViewSignedOut(hubId: String) {
    val hub = _hubs.value.firstOrNull { it.id == hubId } ?: return
    if (secretStore.getSessionToken(hubId) == null) return
    secretStore.clearSessionToken(hubId)
    webViewTokenDigests.remove(hubId)
    restartClientAfterSignOut(hub)
    transcriptStore.markHubSignedOut(hubId)
    notificationPreferences.clear(hubId)
    notifier.cancelHub(hub)
    FavouriteBotWidget.updateHub(appContext, hubId)
    deviceAccess.onHubSignedOut(hubId)
    if (_activeHub.value?.id == hubId) {
      backgroundConnection.sync(hub.name, false, _activeClient.value?.connectionState?.value)
    }
  }

  /** Bots the WebView page sent over `BokyAndroid` (`bots`), for widgets and shortcuts. */
  fun cacheBotsFromWebView(hub: Hub, bots: List<BotInfo>) {
    try {
      val cached = botCache.replace(hub.id, bots)
      botShortcuts.publish(hub, cached)
      FavouriteBotWidget.updateHub(appContext, hub.id)
    } catch (_: Exception) {
      // Widget/shortcut updates must never take the shell down.
    }
  }

  /**
   * Ends the signed-out session for good: the active client for [hub] is closed and replaced
   * by a fresh one (which finds no token and waits at AuthRequired), so a later sign-in
   * always reconnects cleanly. The Hub's cached state is dropped either way.
   */
  private fun restartClientAfterSignOut(hub: Hub) {
    // Synchronous (an in-memory map), so the fresh client can never hydrate the old state.
    try {
      hubCache.clear(hub.id)
    } catch (_: Exception) {
      // Nothing cached.
    }
    if (_activeClient.value?.hub?.id == hub.id) {
      val current = _activeHub.value?.takeIf { it.id == hub.id } ?: hub
      connectHub(current)
    }
  }

  private fun digestOf(token: String): String =
    MessageDigest.getInstance("SHA-256")
      .digest(token.toByteArray(Charsets.UTF_8))
      .joinToString("") { "%02x".format(it) }

  /**
   * The native Compose build (≤ 0.7.4) kept a Room database and a JSON cache of every chat;
   * the WebView shell renders chats in the page, so that private copy is deleted on upgrade.
   */
  private fun deleteLegacyNativeCaches() {
    try {
      appContext.deleteDatabase(LEGACY_ROOM_DB)
      File(appContext.filesDir, LEGACY_JSON_CACHE_DIR).takeIf { it.exists() }?.deleteRecursively()
      File(appContext.cacheDir, LEGACY_IMAGE_CACHE_DIR).takeIf { it.exists() }?.deleteRecursively()
    } catch (_: Exception) {
      // Best effort; a leftover file is retried on the next start.
    }
  }

  private companion object {
    const val LEGACY_ROOM_DB = "bokybot_hub_state.db"
    const val LEGACY_JSON_CACHE_DIR = "hub_cache"
    const val LEGACY_IMAGE_CACHE_DIR = "coil_images"
  }
}
