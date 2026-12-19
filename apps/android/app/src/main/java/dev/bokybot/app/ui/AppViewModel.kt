package dev.bokybot.app.ui

import android.app.Activity
import android.app.Application
import android.net.Uri
import androidx.core.app.NotificationManagerCompat
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import dev.bokybot.app.BokyApp
import dev.bokybot.app.BuildConfig
import dev.bokybot.app.PendingSignIn
import dev.bokybot.app.R
import dev.bokybot.app.background.BackgroundConnectionState
import dev.bokybot.app.core.AddResult
import dev.bokybot.app.core.Hub
import dev.bokybot.app.core.HubUrl
import dev.bokybot.app.core.Login
import dev.bokybot.app.network.AuthHttpClient
import dev.bokybot.app.node.DeviceAccessLevel
import dev.bokybot.app.node.DeviceAccessSnapshot
import dev.bokybot.app.push.PushBridge
import dev.bokybot.app.push.PushRegistrationResult
import dev.bokybot.app.push.PushRegistry
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.ui.theme.ThemeMode
import dev.bokybot.app.update.AppUpdateState
import dev.bokybot.app.web.AndroidCookieJar
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

/**
 * State and actions for the native parts of the Hub WebView shell: onboarding, the Phone
 * Controls screen (Hub connection, phone notifications, phone device control, updates) and the
 * PKCE Custom Tab sign-in fallback. Everything else is the Hub's own web UI.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class AppViewModel(application: Application) : AndroidViewModel(application) {
  companion object {
    private const val PREF_PUSH_USER_DISABLED_PREFIX = "push.user_disabled."
  }

  val container = (application as BokyApp).container

  val hubs: StateFlow<List<Hub>> = container.hubs
  val activeHub: StateFlow<Hub?> = container.activeHub
  val themeMode: StateFlow<ThemeMode> = container.themeMode
  val deviceAccessState: StateFlow<DeviceAccessSnapshot> = container.deviceAccess.state
  val backgroundConnectionState: StateFlow<BackgroundConnectionState> = container.backgroundConnection.state
  val updateState: StateFlow<AppUpdateState> = container.appUpdater.state
  val autoDownloadOnWifi: StateFlow<Boolean> = container.appUpdater.autoDownloadOnWifi

  /** The native background connection's state (notifications), not the WebView's. */
  val connectionState: StateFlow<ConnectionState> =
    container.activeClient
      .flatMapLatest { client -> client?.connectionState ?: flowOf(ConnectionState.Disconnected) }
      .stateIn(viewModelScope, SharingStarted.Eagerly, ConnectionState.Disconnected)

  private val _messages = MutableSharedFlow<String>(extraBufferCapacity = 16)
  val messages: SharedFlow<String> = _messages.asSharedFlow()

  private val _appNotificationsEnabled = MutableStateFlow(false)
  val appNotificationsEnabled: StateFlow<Boolean> = _appNotificationsEnabled.asStateFlow()

  private val _pushDistributorStatus = MutableStateFlow(PushRegistry.distributorStatus(container.appContext))
  val pushDistributorStatus: StateFlow<PushRegistry.DistributorStatus> = _pushDistributorStatus.asStateFlow()

  private val _signedIn = MutableStateFlow(false)

  /** Whether the active Hub has a native session token (shared with the WebView cookie). */
  val signedIn: StateFlow<Boolean> = _signedIn.asStateFlow()

  private val autoPushAttemptedHubs = ConcurrentHashMap.newKeySet<String>()

  /** [PushBridge] holds its callback weakly; this keeps the silent registration's alive. */
  private var autoPushCallback: ((PushRegistrationResult) -> Unit)? = null

  init {
    viewModelScope.launch {
      activeHub.collect { refreshSignedIn() }
    }
    viewModelScope.launch {
      connectionState.collect { state ->
        refreshSignedIn()
        if (state == ConnectionState.Live) maybeAutoRegisterPush()
      }
    }
  }

  fun showMessage(text: String) {
    _messages.tryEmit(text)
  }

  fun refreshSignedIn() {
    val hub = activeHub.value
    _signedIn.value = hub != null && container.secretStore.getSessionToken(hub.id) != null
  }

  fun refreshNotificationSettings() {
    _appNotificationsEnabled.value =
      container.notifier.isEnabled() && NotificationManagerCompat.from(container.appContext).areNotificationsEnabled()
    _pushDistributorStatus.value = PushRegistry.distributorStatus(container.appContext)
  }

  // ── Hubs ────────────────────────────────────────────────────────────────────────

  /**
   * Adds a Hub by address and makes it active; the WebView then shows the Hub's own sign-in.
   * Returns an error text for the form, or `null` on success.
   */
  fun addHub(rawUrl: String, label: String): String? {
    val ctx = container.appContext
    return when (val added = container.hubStore.add(rawUrl, label)) {
      is AddResult.Added -> {
        container.onHubAdded(added.hub)
        null
      }
      AddResult.Duplicate -> {
        val origin = (HubUrl.parseHubOrigin(rawUrl, BuildConfig.DEBUG) as? HubUrl.Result.Valid)?.origin
        val existing = container.hubStore.list().firstOrNull { it.origin == origin }
        if (existing != null) {
          container.switchHub(existing.id)
          null
        } else {
          ctx.getString(R.string.hub_duplicate_error)
        }
      }
      is AddResult.SameHost -> ctx.getString(R.string.hub_same_host_error, added.existing.name)
      is AddResult.InvalidUrl -> ctx.getString(R.string.hub_address_error)
      AddResult.Full -> ctx.getString(R.string.hub_limit_error)
    }
  }

  fun switchHub(hubId: String) {
    container.switchHub(hubId)
    refreshSignedIn()
  }

  fun removeHub(hub: Hub) {
    container.removeHub(hub)
    refreshSignedIn()
  }

  /** Native sign-out: `/api/auth/logout` with the Bearer token, then local state. */
  fun signOutHub(hubId: String) {
    container.signOutHub(hubId)
    refreshSignedIn()
  }

  /** The Hub presented a different identity key; the person confirmed it is theirs. */
  fun trustNewHubKey(offeredKeyId: String?) {
    container.activeClient.value?.trustNewHubKey(offeredKeyId)
  }

  fun reconnectBackground() {
    container.activeClient.value?.reconnectNow(force = true)
    container.deviceAccess.reconnectNode()
  }

  // ── PKCE Custom Tab sign-in (fallback for passkeys the WebView cannot do) ──────────

  fun startSignIn(
    hub: Hub,
    launchCustomTab: (String) -> Boolean,
    pairingUserCode: String? = null,
    stepUp: Boolean = false,
  ): Boolean {
    // A newer attempt replaces an abandoned one; only the latest state/verifier can complete.
    val pending = PendingSignIn(container.appContext)
    val state = Login.newState()
    val verifier = Login.newVerifier()
    val isReauth = pairingUserCode != null || stepUp
    val url =
      Login.loginUrl(hub.origin, state, Login.challenge(verifier), BuildConfig.DEBUG, reauth = isReauth)
    if (url == null) {
      showMessage(container.appContext.getString(R.string.hub_address_error))
      return false
    }
    pending.save(hub.id, state, verifier, pairingUserCode = pairingUserCode, stepUp = stepUp)
    if (!launchCustomTab(url)) {
      pending.clear()
      showMessage(container.appContext.getString(R.string.signin_unavailable))
      return false
    }
    return true
  }

  /**
   * Cancels an abandoned step-up Custom Tab attempt when the user returns to the app without
   * completing passkey verification. Returns the Hub ID if a pending step-up was cleared.
   */
  fun cancelPendingStepUp(hubId: String): Boolean {
    val pending = PendingSignIn(container.appContext)
    val attempt = pending.read(hubId) ?: return false
    if (!attempt.stepUp) return false
    pending.clear()
    return true
  }

  /**
   * Finishes a PKCE sign-in from `bokybot://auth`. A new session is stored natively and handed
   * to [onSessionReady] so the activity can put the same token into the WebView cookie jar
   * and reload (sign in once, never twice). For WebView step-up re-auth (`attempt.stepUp`),
   * [onStepUpResult] delivers the result back to the page without reloading.
   */
  fun handleAuthCallback(
    hubId: String,
    callbackUri: String,
    onSessionReady: (hub: Hub, token: String) -> Unit,
    onStepUpResult: (hubId: String, ok: Boolean, reason: String?) -> Unit = { _, _, _ -> },
  ) {
    val ctx = container.appContext
    val pending = PendingSignIn(ctx)
    val attempt = pending.read(hubId) ?: return
    val hub =
      container.hubStore.list().firstOrNull { it.id == hubId } ?: run {
        pending.clear()
        if (attempt.stepUp) onStepUpResult(hubId, false, "failed")
        return
      }
    when (val parsed = Login.parseCallback(callbackUri, attempt.state)) {
      Login.CallbackResult.Ignored -> Unit
      is Login.CallbackResult.HubError -> {
        pending.clear()
        if (attempt.stepUp) {
          onStepUpResult(hub.id, false, "invalid")
        } else {
          showMessage(ctx.getString(R.string.signin_failed, parsed.code.ifEmpty { "refused" }))
        }
      }
      is Login.CallbackResult.Code -> {
        pending.clear()
        viewModelScope.launch {
          val reauthToken =
            if (attempt.isReauth) {
              container.secretStore.getSessionToken(hub.id) ?: AndroidCookieJar.sessionToken(hub.origin)
            } else {
              null
            }
          if (attempt.isReauth && reauthToken == null) {
            if (attempt.stepUp) {
              onStepUpResult(hub.id, false, "invalid")
            } else {
              showMessage(ctx.getString(R.string.signin_refused))
            }
            return@launch
          }
          when (
            val exchanged =
              container.authHttpClient.exchangeCode(hub.origin, parsed.code, attempt.verifier, reauthToken)
          ) {
            is AuthHttpClient.ExchangeResult.Success -> {
              val pairingCode = attempt.pairingUserCode
              when {
                pairingCode != null -> {
                  if (container.secretStore.getSessionToken(hub.id) == reauthToken) {
                    container.deviceAccess.onPairingReauthenticated(hub.id, pairingCode)
                  }
                }
                attempt.stepUp -> onStepUpResult(hub.id, true, null)
                attempt.isReauth -> showMessage(ctx.getString(R.string.signed_in))
                container.secretStore.setSessionToken(hub.id, exchanged.token) -> {
                  container.onTokenSaved(hub.id)
                  refreshSignedIn()
                  onSessionReady(hub, exchanged.token)
                  showMessage(ctx.getString(R.string.signed_in))
                }
                else -> showMessage(ctx.getString(R.string.signin_store_failed))
              }
            }
            AuthHttpClient.ExchangeResult.Invalid -> {
              if (attempt.stepUp) {
                onStepUpResult(hub.id, false, "invalid")
              } else {
                showMessage(ctx.getString(R.string.signin_refused))
              }
            }
            is AuthHttpClient.ExchangeResult.Network -> {
              if (attempt.stepUp) {
                onStepUpResult(hub.id, false, "network")
              } else {
                showMessage(ctx.getString(R.string.signin_failed, exchanged.message ?: "network"))
              }
            }
          }
        }
      }
    }
  }

  // ── Push (native UnifiedPush; the page's own push.register goes through the bridge) ──

  /**
   * Silently activates a saved/built-in UnifiedPush distributor once per Hub session when the
   * notification permission is granted and the user has not turned push off. Failures stay
   * silent: the persistent background connection still delivers notifications.
   */
  fun maybeAutoRegisterPush() {
    val hub = activeHub.value ?: return
    val client = container.activeClient.value?.takeIf { it.hub.id == hub.id } ?: return
    if (connectionState.value != ConnectionState.Live) return
    if (!container.notifier.isEnabled()) return
    if (!NotificationManagerCompat.from(container.appContext).areNotificationsEnabled()) return
    if (container.prefs.get("$PREF_PUSH_USER_DISABLED_PREFIX${hub.id}") == "true") return
    if (PushBridge.hasPending(hub.id)) return
    if (PushRegistry.endpoint(container.appContext, hub.id) != null) return
    if (!autoPushAttemptedHubs.add(hub.id)) return

    viewModelScope.launch {
      try {
        val vapid = client.pushConfig().publicKey
        val callback: (PushRegistrationResult) -> Unit = { result ->
          autoPushCallback = null
          if (result is PushRegistrationResult.Endpoint) {
            viewModelScope.launch {
              runCatching {
                client.pushSubscribe(
                  endpoint = result.info.url,
                  p256dh = result.info.p256dh,
                  auth = result.info.auth,
                  content = "preview",
                )
              }
              _pushDistributorStatus.value = PushRegistry.distributorStatus(container.appContext)
            }
          }
        }
        autoPushCallback = callback
        PushBridge.expect(hub.id, callback)
        if (!PushRegistry.registerSilentIfUnambiguous(container.appContext, hub, vapid)) {
          PushBridge.clear(hub.id)
          autoPushCallback = null
        }
      } catch (_: Exception) {
        PushBridge.clear(hub.id)
      }
    }
  }

  // ── Phone device node ───────────────────────────────────────────────────────────

  fun refreshDeviceAccess() = container.deviceAccess.refreshReadiness()

  fun onDeviceApprovalPageOpened(url: String) = container.deviceAccess.onApprovalPageOpened(url)

  fun checkDeviceApprovalOnResume() = container.deviceAccess.onAppResumed()

  fun selectDeviceAccessLevel(level: DeviceAccessLevel) {
    container.deviceAccess.selectLevel(level)?.let { showMessage(it) }
  }

  fun pairDeviceNode() = container.deviceAccess.pairNow()

  fun reconnectDeviceNode() = container.deviceAccess.reconnectNode()

  fun stopDeviceNode() = container.deviceAccess.stopNode()

  fun unpairDeviceNode() = container.deviceAccess.unpairDevice()

  fun addSafFolder(uri: Uri) = container.deviceAccess.addSafFolder(uri)

  fun removeSafFolder(uriString: String) = container.deviceAccess.removeSafFolder(uriString)

  fun setAllFilesToggle(enabled: Boolean) = container.deviceAccess.setAllFilesToggle(enabled)

  fun requestShizukuPermission() = container.deviceAccess.requestShizukuPermission()

  fun reconnectShizuku() = container.deviceAccess.reconnectShizuku()

  fun openManageAllFilesSettings() = container.deviceAccess.openManageAllFilesSettings()

  fun openUsageAccessSettings() = container.deviceAccess.openUsageAccessSettings()

  fun openNotificationListenerSettings() = container.deviceAccess.openNotificationListenerSettings()

  fun openAccessibilitySettings() = container.deviceAccess.openAccessibilitySettings()

  fun openAppDetailsSettings() = container.deviceAccess.openAppDetailsSettings()

  fun clearDeviceAuditLog() = container.deviceAccess.clearAuditLog()

  // ── Background connection & self-updates ────────────────────────────────────────

  fun setBackgroundConnectionEnabled(enabled: Boolean) = container.backgroundConnection.setEnabled(enabled)

  fun refreshBackgroundConnection() = container.backgroundConnection.refreshBatteryOptimizationState()

  fun onAppForegrounded(activity: Activity) {
    container.backgroundConnection.onAppForegrounded()
    container.appUpdater.onActivityResumed(activity)
    activeHub.value?.let { container.appUpdater.checkIfDue(it) }
  }

  fun checkForUpdates() {
    val hub =
      activeHub.value ?: run {
        showMessage(container.appContext.getString(R.string.no_hub))
        return
      }
    container.appUpdater.checkForUpdates(hub, manual = true)
  }

  fun installOrDownloadUpdate(activity: Activity) {
    when (val current = updateState.value) {
      is AppUpdateState.ReadyToInstall -> container.appUpdater.installReadyApk(activity, current.release, current.apkPath)
      is AppUpdateState.PermissionRequired ->
        container.appUpdater.installReadyApk(activity, current.release, current.apkPath)
      is AppUpdateState.Available -> container.appUpdater.downloadAndInstall(activity, current.release)
      is AppUpdateState.Error ->
        current.release?.let { container.appUpdater.downloadAndInstall(activity, it) } ?: checkForUpdates()
      AppUpdateState.Checking, is AppUpdateState.Downloading -> Unit
      AppUpdateState.Idle, is AppUpdateState.UpToDate -> checkForUpdates()
    }
  }

  fun setAutoDownloadOnWifi(enabled: Boolean) = container.appUpdater.setAutoDownloadOnWifi(enabled)

  fun requestBatteryOptimizationExemption(activity: Activity) {
    val intent = container.backgroundConnection.requestIgnoreBatteryOptimizationsIntent() ?: return
    val started = runCatching { activity.startActivity(intent) }.isSuccess
    if (started) return
    val openedSettings =
      runCatching {
        activity.startActivity(android.content.Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
      }.isSuccess
    if (!openedSettings) showMessage(container.appContext.getString(R.string.battery_settings_hint))
  }
}
