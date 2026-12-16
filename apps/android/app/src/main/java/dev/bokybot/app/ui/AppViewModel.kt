package dev.bokybot.app.ui

import android.app.Activity
import android.app.Application
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import androidx.core.content.FileProvider
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import dev.bokybot.app.BokyApp
import dev.bokybot.app.BuildConfig
import dev.bokybot.app.PendingSignIn
import dev.bokybot.app.R
import dev.bokybot.app.background.BackgroundConnectionState
import dev.bokybot.app.core.AddResult
import dev.bokybot.app.core.FileNames
import dev.bokybot.app.core.Hub
import dev.bokybot.app.core.HubStore
import dev.bokybot.app.core.HubUrl
import dev.bokybot.app.core.Login
import dev.bokybot.app.core.SafeLinks
import dev.bokybot.app.core.SharePolicy
import dev.bokybot.app.network.AuthHttpClient
import dev.bokybot.app.network.UploadResult
import dev.bokybot.app.node.DeviceAccessLevel
import dev.bokybot.app.node.DeviceAccessSnapshot
import dev.bokybot.app.protocol.Approval
import dev.bokybot.app.protocol.Attachment
import dev.bokybot.app.protocol.ChatSendResult
import dev.bokybot.app.protocol.ErrorCode
import dev.bokybot.app.protocol.Routine
import dev.bokybot.app.push.PushBridge
import dev.bokybot.app.push.PushEndpointInfo
import dev.bokybot.app.push.PushRegistrationResult
import dev.bokybot.app.push.PushRegistry
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.rpc.HubRpcClient
import dev.bokybot.app.rpc.HubSettingsRpcClient
import dev.bokybot.app.rpc.RpcCallException
import dev.bokybot.app.share.PendingShares
import dev.bokybot.app.share.StagedShare
import dev.bokybot.app.state.HubSelectors
import dev.bokybot.app.state.HubState
import dev.bokybot.app.ui.settings.ChatFontScale
import dev.bokybot.app.ui.settings.SettingsController
import dev.bokybot.app.ui.settings.StepUpCoordinator
import dev.bokybot.app.ui.settings.StepUpPromptState
import dev.bokybot.app.ui.theme.ThemeMode
import dev.bokybot.app.update.AppUpdateState
import dev.bokybot.app.widget.FavouriteBotWidget
import dev.bokybot.app.widget.WidgetPinReceiver
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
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
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import okhttp3.Call
import okhttp3.Request

data class PendingUpload(
  val localId: String,
  val composerKey: String,
  val name: String,
  val mime: String,
  val sizeBytes: Long?,
  val bytesSent: Long = 0L,
  val status: Status = Status.UPLOADING,
  val attachment: Attachment? = null,
  val error: String? = null,
  val uriString: String? = null,
  val tempFilePath: String? = null,
) {
  enum class Status { UPLOADING, UPLOADED, FAILED, CANCELLED }

  val progressFraction: Float?
    get() =
      if (sizeBytes != null && sizeBytes > 0L) {
        (bytesSent.toFloat() / sizeBytes.toFloat()).coerceIn(0f, 1f)
      } else {
        null
      }
}

sealed interface NavEvent {
  data object SignedInFromOnboarding : NavEvent

  data object AllHubsRemoved : NavEvent

  data class OpenChat(val conversationId: String? = null, val botId: String? = null) : NavEvent
}

@OptIn(ExperimentalCoroutinesApi::class)
class AppViewModel(application: Application) : AndroidViewModel(application) {
  companion object {
    private const val PREF_PUSH_USER_DISABLED_PREFIX = "push.user_disabled."
  }

  val container = (application as BokyApp).container

  val hubs: StateFlow<List<Hub>> = container.hubs
  val activeHub: StateFlow<Hub?> = container.activeHub
  val activeClient: StateFlow<HubRpcClient?> = container.activeClient
  val themeMode: StateFlow<ThemeMode> = container.themeMode
  val deviceAccessState: StateFlow<DeviceAccessSnapshot> = container.deviceAccess.state
  val backgroundConnectionState: StateFlow<BackgroundConnectionState> = container.backgroundConnection.state
  val updateState: StateFlow<AppUpdateState> = container.appUpdater.state
  val autoDownloadOnWifi: StateFlow<Boolean> = container.appUpdater.autoDownloadOnWifi
  val dismissedUpdateVersionCode: StateFlow<Int> = container.appUpdater.dismissedVersionCode

  val connectionState: StateFlow<ConnectionState> =
    container.activeClient
      .flatMapLatest { client -> client?.connectionState ?: flowOf(ConnectionState.Disconnected) }
      .stateIn(viewModelScope, SharingStarted.Eagerly, ConnectionState.Disconnected)

  val hubState: StateFlow<HubState> =
    container.activeClient
      .flatMapLatest { client -> client?.hubState ?: flowOf(HubState()) }
      .stateIn(viewModelScope, SharingStarted.Eagerly, HubState())

  // ── Settings layer (Pass 2 Compose screens build on these) ─────────────────────

  val chatFontScale: StateFlow<ChatFontScale> = container.chatFontScale

  /** Typed Settings RPC client for the active Hub session; null when no Hub is active. */
  val settingsRpc: StateFlow<HubSettingsRpcClient?> = container.settingsRpc

  /** The Account/People HTTP client (Bearer, no redirects, bounded replies). */
  val authHttpClient: AuthHttpClient get() = container.authHttpClient

  /** Whether the signed-in user owns this Hub (from `client.auth`); gates owner-only sections. */
  val isOwner: StateFlow<Boolean> =
    hubState
      .map { it.user?.role == "owner" }
      .stateIn(viewModelScope, SharingStarted.Eagerly, false)

  private val stepUp =
    StepUpCoordinator(
      scope = viewModelScope,
      reauthWithPassword = { password, totp -> container.accountApi.reauth(password, totp) },
      hasTotp = { container.accountApi.state().totp },
    )

  /** The "Confirm it's you" prompt; null when no step-up is pending. */
  val stepUpPrompt: StateFlow<StepUpPromptState?> = stepUp.prompt

  /** RPC + Account API + step-up for Settings screens. */
  val settings: SettingsController =
    SettingsController(
      rpcProvider = { container.activeSettingsRpc() },
      account = container.accountApi,
      stepUp = stepUp,
      notificationPreferencesSink = { onlyIfUnchanged -> container.activeNotificationPreferencesSink(onlyIfUnchanged) },
      liveNotificationPreferences = container.activeNotificationPreferencesUpdates,
    )

  private val _messages = MutableSharedFlow<String>(extraBufferCapacity = 16)
  val messages: SharedFlow<String> = _messages.asSharedFlow()

  private val _navEvents = MutableSharedFlow<NavEvent>(extraBufferCapacity = 16)
  val navEvents: SharedFlow<NavEvent> = _navEvents.asSharedFlow()

  private val _pendingShareForPicker = MutableStateFlow<StagedShare?>(null)
  val pendingShareForPicker: StateFlow<StagedShare?> = _pendingShareForPicker.asStateFlow()

  private val _composerTexts = MutableStateFlow<Map<String, String>>(emptyMap())
  val composerTexts: StateFlow<Map<String, String>> = _composerTexts.asStateFlow()

  private val _uploadsByComposer = MutableStateFlow<Map<String, List<PendingUpload>>>(emptyMap())
  val uploadsByComposer: StateFlow<Map<String, List<PendingUpload>>> = _uploadsByComposer.asStateFlow()

  private val chatSender = ChatSendController(
    scope = viewModelScope,
    readText = ::composerText,
    writeText = ::updateComposerText,
    readUploads = { _uploadsByComposer.value[it].orEmpty() },
    writeUploads = { key, uploads -> _uploadsByComposer.update { it + (key to uploads) } },
    send = { outgoing ->
      val client = activeClient.value?.takeIf { it.hub.id == outgoing.hubId }
        ?: throw IllegalStateException("Not connected to Hub")
      client.sendChat(
        conversationId = outgoing.conversationId,
        botId = if (outgoing.conversationId == null) outgoing.botId else null,
        text = outgoing.text.trim(),
        attachments = outgoing.attachmentIds,
        clientMessageId = outgoing.clientMessageId,
      )
    },
    onError = { e ->
      showMessage(when ((e as? RpcCallException)?.code) {
        ErrorCode.RATE_LIMITED -> "Too many waiting messages right now"
        ErrorCode.NOT_FOUND -> "Chat or attachment not found"
        else -> "Could not send message. Tap Retry to try again."
      })
    },
    canRestore = { activeHub.value?.id == it },
  )
  val pendingMessages = chatSender.pending

  private val _pushEndpoint = MutableStateFlow<PushEndpointInfo?>(null)
  val pushEndpoint: StateFlow<PushEndpointInfo?> = _pushEndpoint.asStateFlow()

  private val _pushBusy = MutableStateFlow(false)
  val pushBusy: StateFlow<Boolean> = _pushBusy.asStateFlow()

  private val _appNotificationsEnabled = MutableStateFlow(false)
  val appNotificationsEnabled: StateFlow<Boolean> = _appNotificationsEnabled.asStateFlow()
  private val _pushDistributorStatus =
    MutableStateFlow(PushRegistry.distributorStatus(container.appContext))
  val pushDistributorStatus: StateFlow<PushRegistry.DistributorStatus> =
    _pushDistributorStatus.asStateFlow()
  private val _pushDistributorAvailable = MutableStateFlow(_pushDistributorStatus.value.available)
  val pushDistributorAvailable: StateFlow<Boolean> = _pushDistributorAvailable.asStateFlow()

  private val autoPushAttemptedHubs = ConcurrentHashMap.newKeySet<String>()

  fun refreshNotificationSettings() {
    _appNotificationsEnabled.value = container.notifier.isEnabled() &&
      androidx.core.app.NotificationManagerCompat.from(container.appContext).areNotificationsEnabled()
    val distStatus = PushRegistry.distributorStatus(container.appContext)
    _pushDistributorStatus.value = distStatus
    _pushDistributorAvailable.value = distStatus.available
    _pushEndpoint.value = activeHub.value?.let { PushRegistry.endpoint(container.appContext, it.id) }
  }

  private val _routines = MutableStateFlow<List<Routine>>(emptyList())
  val routines: StateFlow<List<Routine>> = _routines.asStateFlow()

  private val _tasksRefreshing = MutableStateFlow(false)
  val tasksRefreshing: StateFlow<Boolean> = _tasksRefreshing.asStateFlow()

  private val uploadCalls = ConcurrentHashMap<String, Call>()

  private var onboardingAttemptInFlight = false

  init {
    viewModelScope.launch {
      container.activeClient.flatMapLatest { client ->
        client?.hubState?.let { state -> state.map { client.hub.id to it } } ?: flowOf(null)
      }.collect { snapshot ->
        snapshot?.let { (hubId, state) -> reconcileOutgoing(hubId, state) }
      }
    }
    viewModelScope.launch {
      container.activeHub.collect { hub ->
        _pushEndpoint.value = hub?.let { PushRegistry.endpoint(container.appContext, it.id) }
        _routines.value = emptyList()
      }
    }
    viewModelScope.launch {
      connectionState.collect { state ->
        if (state is ConnectionState.AuthRequired || state is ConnectionState.Closed) {
          _routines.value = emptyList()
        }
      }
    }
  }

  fun composerText(key: String): String = _composerTexts.value[key].orEmpty()

  fun updateComposerText(key: String, text: String) {
    _composerTexts.update { it + (key to text) }
  }

  fun clearComposerText(key: String) {
    _composerTexts.update { it - key }
  }

  fun showMessage(text: String) {
    _messages.tryEmit(text)
  }

  fun setThemeMode(mode: ThemeMode) {
    container.setThemeMode(mode)
  }

  fun setChatFontScale(scale: ChatFontScale) {
    container.setChatFontScale(scale)
  }

  // ── Step-up re-authentication (Settings) ────────────────────────────────────────

  /**
   * Runs a Settings action; if the Hub asks for a recent sign-in, shows [stepUpPrompt] and
   * retries the action once after the person confirms. Failures arrive as plain words.
   */
  fun <T> runWithStepUp(
    reason: String,
    block: suspend () -> T,
    onSuccess: (T) -> Unit,
    onError: (String) -> Unit,
  ): Job = stepUp.runWithStepUp(reason, block, onSuccess, onError)

  /** Confirms the pending step-up with the password (+ TOTP) via `POST /api/auth/reauth`. */
  fun submitStepUpPassword(password: String, totp: String?) {
    stepUp.submitPassword(password, totp)
  }

  /**
   * Confirms the pending step-up with a passkey: opens the Hub's `/app/login?reauth=1` in a
   * Custom Tab; [handleAuthCallback] exchanges the code with the current token and retries.
   */
  fun startStepUpPasskey(onLaunchCustomTab: (String) -> Boolean) {
    if (stepUp.prompt.value == null) return
    val hub = activeHub.value
    if (hub == null || container.secretStore.getSessionToken(hub.id) == null) {
      stepUp.onPasskeyFailed(container.appContext.getString(R.string.signin_refused))
      return
    }
    val pending = PendingSignIn(container.appContext)
    val state = Login.newState()
    val verifier = Login.newVerifier()
    val challenge = Login.challenge(verifier)
    val url = Login.loginUrl(hub.origin, state, challenge, BuildConfig.DEBUG, reauth = true)
    if (url == null) {
      stepUp.onPasskeyFailed(container.appContext.getString(R.string.hub_address_error))
      return
    }
    pending.save(hub.id, state, verifier, stepUp = true)
    if (!onLaunchCustomTab(url)) {
      pending.clear()
      stepUp.onPasskeyFailed(container.appContext.getString(R.string.signin_unavailable))
    }
  }

  /** Dismisses the step-up prompt; every parked action reports "Cancelled.". */
  fun cancelStepUp() {
    stepUp.cancel()
  }

  // ── Hub Management & Auth ─────────────────────────────────────────────────────

  fun addHubAndSignIn(
    rawUrl: String,
    label: String,
    isOnboarding: Boolean,
    launchCustomTab: (String) -> Boolean,
    onResult: (errorText: String?) -> Unit,
  ) {
    // If the user started onboarding, didn't finish signing in, and changed URLs, cleanly
    // replace an unauthenticated onboarding stub hub so we don't accumulate orphaned entries.
    if (isOnboarding) {
      val currentHubs = container.hubStore.list()
      if (currentHubs.size == 1 && container.secretStore.getSessionToken(currentHubs[0].id) == null) {
        val normalizedNew =
          (HubUrl.parseHubOrigin(rawUrl, BuildConfig.DEBUG) as? HubUrl.Result.Valid)?.origin
        if (normalizedNew != null && normalizedNew != currentHubs[0].origin) {
          container.removeHub(currentHubs[0])
        } else if (normalizedNew == currentHubs[0].origin) {
          if (label.isNotBlank()) container.renameHub(currentHubs[0].id, label)
          onboardingAttemptInFlight = true
          startSignIn(currentHubs[0], launchCustomTab)
          onResult(null)
          return
        }
      }
    }

    when (val added = container.hubStore.add(rawUrl, label)) {
      is AddResult.Added -> {
        container.onHubAdded(added.hub)
        if (isOnboarding) onboardingAttemptInFlight = true
        startSignIn(added.hub, launchCustomTab)
        onResult(null)
      }
      AddResult.Duplicate -> {
        val existing =
          container.hubStore.list().firstOrNull {
            val parsed = HubUrl.parseHubOrigin(rawUrl, BuildConfig.DEBUG)
            parsed is HubUrl.Result.Valid && it.origin == parsed.origin
          }
        if (isOnboarding && existing != null) {
          container.switchHub(existing.id)
          onboardingAttemptInFlight = true
          startSignIn(existing, launchCustomTab)
          onResult(null)
        } else {
          onResult(container.appContext.getString(R.string.hub_duplicate_error))
        }
      }
      is AddResult.InvalidUrl -> {
        onResult(container.appContext.getString(R.string.hub_address_error))
      }
      AddResult.Full -> {
        onResult(container.appContext.getString(R.string.hub_limit_error))
      }
    }
  }

  fun startSignIn(
    hub: Hub,
    launchCustomTab: (String) -> Boolean,
    pairingUserCode: String? = null,
  ) {
    val pending = PendingSignIn(container.appContext)
    val state = Login.newState()
    val verifier = Login.newVerifier()
    val challenge = Login.challenge(verifier)
    val url = Login.loginUrl(hub.origin, state, challenge, BuildConfig.DEBUG, reauth = pairingUserCode != null)
    if (url == null) {
      showMessage(container.appContext.getString(R.string.hub_address_error))
      return
    }
    pending.save(hub.id, state, verifier, pairingUserCode = pairingUserCode)
    if (!launchCustomTab(url)) {
      pending.clear()
      showMessage(container.appContext.getString(R.string.signin_unavailable))
    }
  }

  fun handleAuthCallback(hubId: String, callbackUri: String) {
    val ctx = container.appContext
    val pending = PendingSignIn(ctx)
    val attempt = pending.read(hubId) ?: return
    val hub = container.hubStore.list().firstOrNull { it.id == hubId } ?: run {
      pending.clear()
      return
    }
    when (val parsed = Login.parseCallback(callbackUri, attempt.state)) {
      Login.CallbackResult.Ignored -> Unit
      is Login.CallbackResult.HubError -> {
        pending.clear()
        val text = ctx.getString(R.string.signin_failed, parsed.code.ifEmpty { "refused" })
        if (attempt.stepUp) stepUp.onPasskeyFailed(text) else showMessage(text)
      }
      is Login.CallbackResult.Code -> {
        pending.clear()
        viewModelScope.launch {
          val pairingCode = attempt.pairingUserCode
          val isStepUp = attempt.stepUp
          val reauthToken = if (attempt.isReauth) container.secretStore.getSessionToken(hub.id) else null
          if (attempt.isReauth && reauthToken == null) {
            if (isStepUp) stepUp.onPasskeyFailed(ctx.getString(R.string.signin_refused))
            else showMessage(ctx.getString(R.string.signin_refused))
            return@launch
          }
          when (val exchanged = container.authHttpClient.exchangeCode(hub.origin, parsed.code, attempt.verifier, reauthToken)) {
            is AuthHttpClient.ExchangeResult.Success -> {
              if (pairingCode != null) {
                if (container.secretStore.getSessionToken(hub.id) == reauthToken) {
                  container.deviceAccess.onPairingReauthenticated(hub.id, pairingCode)
                }
              } else if (isStepUp) {
                // The Hub renewed this session's recent proof: retry the parked Settings actions.
                if (container.secretStore.getSessionToken(hub.id) == reauthToken) {
                  stepUp.onPasskeyConfirmed()
                } else {
                  stepUp.onPasskeyFailed(ctx.getString(R.string.signin_refused))
                }
              } else if (container.secretStore.setSessionToken(hub.id, exchanged.token)) {
                container.onTokenSaved(hub.id)
                showMessage(ctx.getString(R.string.signed_in))
                if (onboardingAttemptInFlight) {
                  onboardingAttemptInFlight = false
                  _navEvents.tryEmit(NavEvent.SignedInFromOnboarding)
                }
              } else {
                showMessage("Could not store session token securely")
              }
            }
            AuthHttpClient.ExchangeResult.Invalid -> {
              val text = ctx.getString(R.string.signin_refused)
              if (isStepUp) stepUp.onPasskeyFailed(text) else showMessage(text)
            }
            is AuthHttpClient.ExchangeResult.Network -> {
              val text = ctx.getString(R.string.signin_failed, exchanged.message ?: "network")
              if (isStepUp) stepUp.onPasskeyFailed(text) else showMessage(text)
            }
          }
        }
      }
    }
  }

  fun switchHub(hubId: String) {
    container.switchHub(hubId)
  }

  fun renameHub(hubId: String, name: String): Boolean = container.renameHub(hubId, name)

  fun signOutHub(hubId: String) {
    container.signOutHub(hubId)
  }

  fun removeHub(hub: Hub) {
    val wasLast = container.hubStore.list().size <= 1
    container.removeHub(hub)
    if (wasLast && container.hubStore.list().isEmpty()) {
      onboardingAttemptInFlight = false
      _navEvents.tryEmit(NavEvent.AllHubsRemoved)
    }
  }

  fun reconnect() {
    container.activeClient.value?.reconnectNow(force = true)
  }

  fun trustNewHubKey(offeredKeyId: String?) {
    container.activeClient.value?.trustNewHubKey(offeredKeyId)
  }

  fun resetHubKeyPin(hubId: String) {
    container.secretStore.clearPinnedHubKeyId(hubId)
    if (container.activeHub.value?.id == hubId) {
      container.activeClient.value?.reconnectNow()
    }
  }

  // ── Deep Links & Share Handoff ────────────────────────────────────────────────

  fun checkPendingShare(hubId: String) {
    val staged = PendingShares.peek(hubId) ?: return
    _pendingShareForPicker.value = staged
  }

  fun dismissPendingSharePicker() {
    val staged = _pendingShareForPicker.value ?: return
    _pendingShareForPicker.value = null
    PendingShares.delivered(staged.hubId, staged)
  }

  fun routePendingShareToBot(botId: String) {
    val staged = _pendingShareForPicker.value ?: return
    _pendingShareForPicker.value = null
    val state = hubState.value
    val mainConv =
      state.conversations.values.firstOrNull {
        it.archivedAt == null && it.botId == botId && it.isMain
      }
    val composerKey = mainConv?.id ?: "bot:$botId"
    stageShareIntoComposer(composerKey, staged)
    _navEvents.tryEmit(NavEvent.OpenChat(conversationId = mainConv?.id, botId = botId))
  }

  fun stageShareIntoComposer(composerKey: String, staged: StagedShare) {
    if (!staged.text.isNullOrBlank()) {
      val existing = composerText(composerKey)
      val next = if (existing.isBlank()) staged.text else "$existing\n${staged.text}"
      updateComposerText(composerKey, next)
    }
    if (staged.files.isNotEmpty()) {
      val tmpDir = File(container.appContext.cacheDir, "upload_tmp").apply { mkdirs() }
      val copiedItems =
        staged.files.mapNotNull { shared ->
          val src = File(shared.path)
          if (!src.isFile) return@mapNotNull null
          val dst = File(tmpDir, "${UUID.randomUUID()}_${FileNames.sanitize(shared.name)}")
          try {
            src.copyTo(dst, overwrite = true)
            Triple(dst, shared.name, shared.mime)
          } catch (_: Exception) {
            null
          }
        }
      for ((file, name, mime) in copiedItems) {
        enqueueFileUpload(
          hubId = staged.hubId,
          composerKey = composerKey,
          file = file,
          name = name,
          mime = mime,
        )
      }
    }
    PendingShares.delivered(staged.hubId, staged)
  }

  // ── Attachments & Uploads ─────────────────────────────────────────────────────

  fun enqueueUriUploads(composerKey: String, uris: List<Uri>) {
    val hub = activeHub.value ?: return
    val ctx = container.appContext
    val cr = ctx.contentResolver
    for (uri in uris) {
      var name = "attachment"
      var size: Long? = null
      try {
        cr.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)
          ?.use { cursor ->
            if (cursor.moveToFirst()) {
              val nIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
              if (nIdx >= 0 && !cursor.isNull(nIdx)) name = cursor.getString(nIdx)
              val sIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
              if (sIdx >= 0 && !cursor.isNull(sIdx)) size = cursor.getLong(sIdx)
            }
          }
      } catch (_: Exception) {
        // Fallback name/size.
      }
      val safeName = FileNames.sanitize(name)
      val mime = SharePolicy.mimeType(cr.getType(uri))
      val localId = UUID.randomUUID().toString()
      val item =
        PendingUpload(
          localId = localId,
          composerKey = composerKey,
          name = safeName,
          mime = mime,
          sizeBytes = size,
          status = PendingUpload.Status.UPLOADING,
          uriString = uri.toString(),
        )
      addOrUpdateUpload(composerKey, item)
      startUploadJob(hub, item)
    }
  }

  private fun enqueueFileUpload(
    hubId: String,
    composerKey: String,
    file: File,
    name: String,
    mime: String,
  ) {
    val hub = container.hubStore.list().firstOrNull { it.id == hubId } ?: return
    val item =
      PendingUpload(
        localId = UUID.randomUUID().toString(),
        composerKey = composerKey,
        name = FileNames.sanitize(name),
        mime = mime,
        sizeBytes = file.length().takeIf { it > 0L },
        status = PendingUpload.Status.UPLOADING,
        tempFilePath = file.absolutePath,
      )
    addOrUpdateUpload(composerKey, item)
    startUploadJob(hub, item)
  }

  fun cancelUpload(composerKey: String, localId: String) {
    uploadCalls.remove(localId)?.cancel()
    updateUpload(composerKey, localId) {
      it.copy(status = PendingUpload.Status.CANCELLED, error = "Cancelled")
    }
  }

  fun retryUpload(composerKey: String, localId: String) {
    val hub = activeHub.value ?: return
    val current = _uploadsByComposer.value[composerKey]?.firstOrNull { it.localId == localId } ?: return
    val reset = current.copy(status = PendingUpload.Status.UPLOADING, bytesSent = 0L, error = null)
    updateUpload(composerKey, localId) { reset }
    startUploadJob(hub, reset)
  }

  fun removeUpload(composerKey: String, localId: String) {
    uploadCalls.remove(localId)?.cancel()
    val current = _uploadsByComposer.value[composerKey]?.firstOrNull { it.localId == localId }
    current?.tempFilePath?.let { path ->
      try {
        File(path).delete()
      } catch (_: Exception) {
        // Ignore cleanup failure.
      }
    }
    _uploadsByComposer.update { map ->
      val list = map[composerKey].orEmpty().filterNot { it.localId == localId }
      if (list.isEmpty()) map - composerKey else map + (composerKey to list)
    }
  }

  private fun startUploadJob(hub: Hub, item: PendingUpload) {
    viewModelScope.launch {
      val token = container.secretStore.getSessionToken(hub.id)
      val cr = container.appContext.contentResolver
      val opener: () -> InputStream? = {
        when {
          item.tempFilePath != null -> {
            val f = File(item.tempFilePath)
            if (f.isFile) FileInputStream(f) else null
          }
          item.uriString != null -> cr.openInputStream(Uri.parse(item.uriString))
          else -> null
        }
      }
      val result =
        container.uploadClient.upload(
          origin = hub.origin,
          token = token,
          fileName = item.name,
          mimeType = item.mime,
          knownSizeBytes = item.sizeBytes,
          openStream = opener,
          onCallCreated = { call -> uploadCalls[item.localId] = call },
          onProgress = { sent, total ->
            updateUpload(item.composerKey, item.localId) {
              it.copy(bytesSent = sent, sizeBytes = total ?: it.sizeBytes)
            }
          },
        )
      uploadCalls.remove(item.localId)
      when (result) {
        is UploadResult.Success -> {
          item.tempFilePath?.let { path ->
            runCatching { File(path).delete() }
          }
          updateUpload(item.composerKey, item.localId) {
            it.copy(
              status = PendingUpload.Status.UPLOADED,
              attachment = result.attachment,
              bytesSent = result.attachment.size,
              sizeBytes = result.attachment.size,
              error = null,
            )
          }
        }
        UploadResult.Cancelled -> {
          updateUpload(item.composerKey, item.localId) {
            it.copy(status = PendingUpload.Status.CANCELLED, error = "Cancelled")
          }
        }
        UploadResult.TooLarge -> {
          updateUpload(item.composerKey, item.localId) {
            it.copy(status = PendingUpload.Status.FAILED, error = "File exceeds Hub size limit")
          }
        }
        UploadResult.SignedOut -> {
          updateUpload(item.composerKey, item.localId) {
            it.copy(status = PendingUpload.Status.FAILED, error = "Sign in required")
          }
        }
        UploadResult.Invalid -> {
          updateUpload(item.composerKey, item.localId) {
            it.copy(status = PendingUpload.Status.FAILED, error = "File cannot be uploaded")
          }
        }
        is UploadResult.Network -> {
          updateUpload(item.composerKey, item.localId) {
            it.copy(status = PendingUpload.Status.FAILED, error = result.message)
          }
        }
      }
    }
  }

  private fun addOrUpdateUpload(composerKey: String, item: PendingUpload) {
    _uploadsByComposer.update { map ->
      val prev = map[composerKey].orEmpty()
      map + (composerKey to (prev + item))
    }
  }

  private fun updateUpload(
    composerKey: String,
    localId: String,
    transform: (PendingUpload) -> PendingUpload,
  ) {
    _uploadsByComposer.update { map ->
      val list = map[composerKey] ?: return@update map
      val updated = list.map { if (it.localId == localId) transform(it) else it }
      map + (composerKey to updated)
    }
  }

  // ── Chat, Approvals, Secrets, Helps ───────────────────────────────────────────

  fun markConversationRead(conversationId: String) {
    activeClient.value?.markConversationRead(conversationId)
    val hub = activeHub.value ?: return
    container.notifier.clearConversation(hub, conversationId)
  }

  fun sendMessage(
    composerKey: String,
    conversationId: String?,
    botId: String?,
    onDone: (ChatSendResult?) -> Unit,
  ) {
    val hubId = activeClient.value?.hub?.id ?: run {
      showMessage("Not connected to Hub")
      onDone(null)
      return
    }
    chatSender.submit(hubId, composerKey, conversationId, botId) { result ->
      reconcileOutgoing(hubId)
      onDone(result)
    }
  }

  fun retryMessage(clientMessageId: String, onDone: (ChatSendResult?) -> Unit) {
    chatSender.retry(clientMessageId) { result ->
      activeHub.value?.id?.let { reconcileOutgoing(it) }
      onDone(result)
    }
  }

  private fun reconcileOutgoing(
    hubId: String,
    state: HubState? = activeClient.value?.takeIf { it.hub.id == hubId }?.hubState?.value,
  ) {
    if (state == null) return
    val conversationIds = chatSender.pending.value.filter { it.hubId == hubId }.mapNotNull { pending ->
      pending.result?.conversationId ?: pending.conversationId
        ?: pending.botId?.let { HubSelectors.mainConversationForBot(state, it)?.id }
    }.toSet()
    if (conversationIds.isEmpty()) return
    chatSender.reconcile(hubId, conversationIds.flatMap { state.messages[it].orEmpty() })
  }

  fun cancelRun(runId: String) {
    val client = activeClient.value ?: return
    viewModelScope.launch {
      runCatching { client.cancelRun(runId) }
    }
  }

  fun createTopic(
    botId: String,
    title: String?,
    extraBotIds: List<String>,
    firstPrompt: String? = null,
    onCreated: (String) -> Unit,
  ) {
    val client = activeClient.value ?: return
    viewModelScope.launch {
      try {
        if (extraBotIds.isNotEmpty() && !firstPrompt.isNullOrBlank()) {
          val sent =
            client.sendChat(
              botId = botId,
              botIds = extraBotIds,
              text = firstPrompt.trim(),
            )
          onCreated(sent.conversationId)
        } else {
          val created = client.createTopic(botId = botId, title = title)
          if (extraBotIds.isNotEmpty()) {
            client.setConversationBots(created.conversation.id, extraBotIds)
          }
          if (!firstPrompt.isNullOrBlank()) {
            client.sendChat(conversationId = created.conversation.id, text = firstPrompt.trim())
          }
          onCreated(created.conversation.id)
        }
      } catch (_: Exception) {
        showMessage("Could not create topic")
      }
    }
  }

  fun renameTopic(conversationId: String, title: String) {
    val client = activeClient.value ?: return
    viewModelScope.launch {
      try {
        client.updateConversation(conversationId, title)
      } catch (_: Exception) {
        showMessage("Could not rename topic")
      }
    }
  }

  fun deleteTopic(conversationId: String, onDeleted: () -> Unit = {}) {
    val client = activeClient.value ?: return
    viewModelScope.launch {
      try {
        client.deleteConversation(conversationId)
        onDeleted()
      } catch (_: Exception) {
        showMessage("Could not delete topic")
      }
    }
  }

  fun restartConversation(conversationId: String) {
    val client = activeClient.value ?: return
    viewModelScope.launch {
      try {
        client.restartConversation(conversationId)
      } catch (_: Exception) {
        showMessage("Could not restart conversation")
      }
    }
  }

  fun setConversationBots(conversationId: String, botIds: List<String>) {
    val client = activeClient.value ?: return
    viewModelScope.launch {
      try {
        client.setConversationBots(conversationId, botIds)
      } catch (_: Exception) {
        showMessage("Could not update group participants")
      }
    }
  }

  fun loadOlderMessages(conversationId: String) {
    val client = activeClient.value ?: return
    viewModelScope.launch {
      client.loadOlderMessages(conversationId)
    }
  }

  fun loadRunTraceSteps(runId: String) {
    val client = activeClient.value ?: return
    viewModelScope.launch {
      client.loadRunTraceSteps(runId)
    }
  }

  private fun approvalErrorText(code: Int): String =
    when (code) {
      ErrorCode.REAUTH_REQUIRED -> "Sign in again to answer this approval"
      ErrorCode.NOT_FOUND -> "This approval has expired or been answered"
      else -> "Could not submit decision"
    }

  private val approvalGuard = ApprovalRespondGuard()

  private fun canRespond(client: HubRpcClient, approval: Approval): Boolean =
    ApprovalRespondGuard.stillAnswerable(
      current = client.hubState.value.approvals[approval.id],
      original = approval,
      sameClient = activeClient.value === client && activeHub.value?.id == client.hub.id,
    )

  fun respondApproval(client: HubRpcClient, approval: Approval, decision: String, scope: String = "once") {
    // One decision per approval at a time (a double tap, or the same card mirrored into the
    // bot's main chat, sends once).
    if (!approvalGuard.tryBegin(approval.id)) return
    viewModelScope.launch {
      var parked = false
      try {
        if (!canRespond(client, approval)) {
          showMessage("This approval is no longer available")
          return@launch
        }
        client.respondApproval(approval.id, decision, approval.argsHash, scope)
      } catch (e: RpcCallException) {
        // Older Hubs can still request step-up. The normal path never opens a prompt.
        when {
          !canRespond(client, approval) -> return@launch
          e.code == ErrorCode.REAUTH_REQUIRED -> parked = parkApprovalStepUp(client, approval, decision, scope)
          else -> showMessage(approvalErrorText(e.code))
        }
      } catch (_: Exception) {
        showMessage("Could not submit approval")
      } finally {
        if (!parked) approvalGuard.end(approval.id)
      }
    }
  }

  /**
   * Waits for a recent sign-in, then sends this one decision once more. The prompt is bound
   * to this approval: while another approval waits on it, this one is not bundled in. The
   * retry is dropped when the active Hub changed or the approval is no longer pending for the
   * same call. Returns whether the decision was parked.
   */
  private fun parkApprovalStepUp(
    client: HubRpcClient,
    approval: Approval,
    decision: String,
    scope: String,
  ): Boolean {
    if (!approvalGuard.tryParkStepUp(approval.id)) {
      showMessage("Finish confirming the other approval first")
      return false
    }
    stepUp.requestStepUp(
      reason = ApprovalRespondGuard.stepUpReason(decision, scope),
      retry = {
        try {
          if (!canRespond(client, approval)) {
            showMessage("This approval is no longer available")
          } else {
            client.respondApproval(approval.id, decision, approval.argsHash, scope)
          }
        } catch (again: RpcCallException) {
          showMessage(approvalErrorText(again.code))
        } catch (_: Exception) {
          showMessage("Could not submit approval")
        } finally {
          approvalGuard.end(approval.id)
        }
      },
      onCancelled = { approvalGuard.end(approval.id) },
    )
    return true
  }

  fun submitPlainSecret(requestId: String, secret: String) {
    val client = activeClient.value ?: return
    viewModelScope.launch {
      try {
        client.submitPlainSecret(requestId, secret)
      } catch (e: RpcCallException) {
        showMessage(
          if (e.code == ErrorCode.NOT_FOUND) "Secret request expired or already answered"
          else "Could not submit secret",
        )
      } catch (_: Exception) {
        showMessage("Could not submit secret")
      }
    }
  }

  fun submitVaultSecret(
    requestId: String,
    values: JsonObject,
    name: String?,
    expiresInSeconds: Long?,
  ) {
    val client = activeClient.value ?: return
    viewModelScope.launch {
      try {
        client.submitVaultSecret(requestId, values, name, expiresInSeconds)
      } catch (_: Exception) {
        showMessage("Could not save vault item")
      }
    }
  }

  fun cancelSecret(requestId: String) {
    val client = activeClient.value ?: return
    viewModelScope.launch {
      runCatching { client.cancelSecret(requestId) }
    }
  }

  fun finishBrowserHelp(helpId: String, outcome: String) {
    val client = activeClient.value ?: return
    viewModelScope.launch {
      runCatching { client.finishBrowserHelp(helpId, outcome) }
    }
  }

  fun finishDesktopHelp(helpId: String, outcome: String) {
    val client = activeClient.value ?: return
    viewModelScope.launch {
      runCatching { client.finishDesktopHelp(helpId, outcome) }
    }
  }

  // ── Tasks & Routines ──────────────────────────────────────────────────────────

  fun refreshTasks() {
    val client = activeClient.value ?: return
    if (_tasksRefreshing.value) return
    _tasksRefreshing.value = true
    viewModelScope.launch {
      try {
        runCatching { client.listTasks() }
        val routinesResult = runCatching { client.listRoutines().routines }
        if (activeClient.value === client) {
          routinesResult
            .onSuccess { _routines.value = it }
            .onFailure { err ->
              val rpc = err as? dev.bokybot.app.rpc.RpcCallException
              if (
                rpc?.code == dev.bokybot.app.protocol.ErrorCode.FORBIDDEN ||
                  rpc?.code == dev.bokybot.app.protocol.ErrorCode.UNAUTHENTICATED
              ) {
                _routines.value = emptyList()
              }
            }
        }
      } finally {
        _tasksRefreshing.value = false
      }
    }
  }

  fun settleOrReopenTask(taskId: String, state: String) {
    val client = activeClient.value ?: return
    viewModelScope.launch {
      try {
        client.updateTask(taskId = taskId, state = state)
      } catch (_: Exception) {
        showMessage("Could not update task")
      }
    }
  }

  fun runTask(taskId: String) {
    val client = activeClient.value ?: return
    viewModelScope.launch {
      try {
        client.runTask(taskId)
      } catch (_: Exception) {
        showMessage("Could not run task")
      }
    }
  }

  fun deleteTask(taskId: String) {
    val client = activeClient.value ?: return
    viewModelScope.launch {
      try {
        client.deleteTask(taskId)
      } catch (_: Exception) {
        showMessage("Could not delete task")
      }
    }
  }

  fun toggleRoutine(routineId: String, enabled: Boolean) {
    val client = activeClient.value ?: return
    viewModelScope.launch {
      try {
        val saved = client.updateRoutine(routineId, enabled).routine
        _routines.value = _routines.value.map { if (it.id == saved.id) saved else it }
      } catch (_: Exception) {
        showMessage("Could not update routine")
      }
    }
  }

  fun deleteRoutine(routineId: String) {
    val client = activeClient.value ?: return
    viewModelScope.launch {
      try {
        val result = client.deleteRoutine(routineId)
        if (result.deleted) {
          _routines.value = _routines.value.filterNot { it.id == routineId }
        }
      } catch (_: Exception) {
        showMessage("Could not delete routine")
      }
    }
  }

  // ── Attachment Download & Share ───────────────────────────────────────────────

  fun downloadAttachment(attachment: Attachment) {
    val hub = activeHub.value ?: return
    val downloader = container.createDownloaderForActiveHub() ?: return
    val url = "${hub.origin}/api/attachments/${attachment.id}?download=1"
    downloader.start(
      url = url,
      mimeType = attachment.mediaType,
      publicDownloads = true,
      preferredName = attachment.name ?: attachment.id,
    )
    showMessage(container.appContext.getString(R.string.download_started, attachment.name ?: attachment.id))
  }

  fun shareAttachment(attachment: Attachment, onShareIntentReady: (Intent) -> Unit) {
    val hub = activeHub.value ?: return
    val url = "${hub.origin}/api/attachments/${attachment.id}"
    viewModelScope.launch {
      val uri =
        withContext(Dispatchers.IO) {
          val dir = File(container.appContext.cacheDir, "shared_images").apply { mkdirs() }
          val safeName = FileNames.sanitize(attachment.name ?: "${attachment.id}.png")
          val outFile = File(dir, safeName)
          val request = Request.Builder().url(url).build()
          try {
            container.authenticatedHttpClient.newCall(request).execute().use { resp ->
              if (!resp.isSuccessful) return@withContext null
              val body = resp.body ?: return@withContext null
              outFile.outputStream().use { sink ->
                body.byteStream().copyTo(sink)
              }
            }
            FileProvider.getUriForFile(
              container.appContext,
              "${container.appContext.packageName}.downloads",
              outFile,
            )
          } catch (_: Exception) {
            null
          }
        }
      if (uri != null) {
        val shareIntent =
          Intent(Intent.ACTION_SEND).apply {
            type = attachment.mediaType
            putExtra(Intent.EXTRA_STREAM, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
          }
        onShareIntentReady(Intent.createChooser(shareIntent, attachment.name ?: "Share"))
      } else {
        showMessage("Could not prepare attachment to share")
      }
    }
  }

  // ── Pin Widget & Push Registration ────────────────────────────────────────────

  fun pinBotWidget(botId: String) {
    val hub = activeHub.value ?: return
    val ctx = container.appContext
    val manager = AppWidgetManager.getInstance(ctx)
    if (!manager.isRequestPinAppWidgetSupported) {
      showMessage("Home screen pinning is not supported by this launcher")
      return
    }
    val provider = ComponentName(ctx, FavouriteBotWidget::class.java)
    val callback = WidgetPinReceiver.callback(ctx, hub.id, botId, botId.hashCode())
    manager.requestPinAppWidget(provider, null, callback)
  }

  fun registerPush(
    activity: Activity,
    permissionPrompt: PushRegistry.PermissionPrompt,
  ) {
    val hub = activeHub.value ?: return
    val client = activeClient.value ?: return
    container.prefs.put("$PREF_PUSH_USER_DISABLED_PREFIX${hub.id}", null)
    _pushBusy.value = true
    viewModelScope.launch {
      try {
        val vapid = client.pushConfig().publicKey
        PushBridge.expect(hub.id) { result ->
          when (result) {
            is PushRegistrationResult.Endpoint -> {
              viewModelScope.launch {
                try {
                  client.pushSubscribe(
                    endpoint = result.info.url,
                    p256dh = result.info.p256dh,
                    auth = result.info.auth,
                    content = "preview",
                  )
                  _pushEndpoint.value = result.info
                  val distStatus = PushRegistry.distributorStatus(container.appContext)
                  _pushDistributorStatus.value = distStatus
                  _pushDistributorAvailable.value = distStatus.available
                  showMessage("Push notifications enabled")
                } catch (_: Exception) {
                  showMessage("Could not subscribe push endpoint on Hub")
                } finally {
                  _pushBusy.value = false
                }
              }
            }
            PushRegistrationResult.Failed -> {
              _pushBusy.value = false
              showMessage("Push registration failed")
            }
            PushRegistrationResult.Unregistered -> {
              _pushEndpoint.value = null
              _pushBusy.value = false
            }
          }
        }
        PushRegistry.register(
          activity = activity,
          hub = hub,
          vapidKey = vapid,
          prompt = permissionPrompt,
          onRegistering = {},
          onFailure = { failure ->
            PushBridge.clear(hub.id)
            _pushBusy.value = false
            val msg =
              when (failure) {
                PushRegistry.Failure.NO_DISTRIBUTOR ->
                  "No distributor available (built-in background notifications remain active)"
                PushRegistry.Failure.PERMISSION_DENIED ->
                  "Notification permission denied"
                PushRegistry.Failure.FAILED ->
                  "Push registration failed"
              }
            showMessage(msg)
          },
        )
      } catch (_: Exception) {
        _pushBusy.value = false
        showMessage("Could not load Hub push config")
      }
    }
  }

  fun unregisterPush() {
    val hub = activeHub.value ?: return
    val client = activeClient.value
    val existing = PushRegistry.endpoint(container.appContext, hub.id)
    container.prefs.put("$PREF_PUSH_USER_DISABLED_PREFIX${hub.id}", "true")
    _pushBusy.value = true
    viewModelScope.launch {
      if (existing != null && client != null) {
        runCatching { client.pushUnsubscribe(existing.url) }
      }
      PushRegistry.unregister(container.appContext, hub)
      _pushEndpoint.value = null
      val distStatus = PushRegistry.distributorStatus(container.appContext)
      _pushDistributorStatus.value = distStatus
      _pushDistributorAvailable.value = distStatus.available
      _pushBusy.value = false
      showMessage("Push notifications disabled")
    }
  }

  /**
   * Silently activates built-in Google push / saved UnifiedPush distributor once per Hub session
   * when notification permission is granted and the user has not explicitly turned it off.
   * Failures stay silent because built-in background Hub notifications remain active.
   */
  fun maybeAutoRegisterPush() {
    val hub = activeHub.value ?: return
    val client = activeClient.value?.takeIf { it.hub.id == hub.id } ?: return
    if (connectionState.value != ConnectionState.Live) return
    if (!container.notifier.isEnabled()) return
    if (!androidx.core.app.NotificationManagerCompat.from(container.appContext).areNotificationsEnabled()) return
    if (container.prefs.get("$PREF_PUSH_USER_DISABLED_PREFIX${hub.id}") == "true") return
    if (_pushBusy.value || PushBridge.hasPending(hub.id)) return
    if (PushRegistry.endpoint(container.appContext, hub.id) != null) return
    if (!autoPushAttemptedHubs.add(hub.id)) return

    viewModelScope.launch {
      try {
        val vapid = client.pushConfig().publicKey
        PushBridge.expect(hub.id) { result ->
          when (result) {
            is PushRegistrationResult.Endpoint -> {
              viewModelScope.launch {
                runCatching {
                  client.pushSubscribe(
                    endpoint = result.info.url,
                    p256dh = result.info.p256dh,
                    auth = result.info.auth,
                    content = "preview",
                  )
                  _pushEndpoint.value = result.info
                  val distStatus = PushRegistry.distributorStatus(container.appContext)
                  _pushDistributorStatus.value = distStatus
                  _pushDistributorAvailable.value = distStatus.available
                }
              }
            }
            PushRegistrationResult.Failed, PushRegistrationResult.Unregistered -> Unit
          }
        }
        val started = PushRegistry.registerSilentIfUnambiguous(container.appContext, hub, vapid)
        if (!started) {
          PushBridge.clear(hub.id)
        }
      } catch (_: Exception) {
        PushBridge.clear(hub.id)
      }
    }
  }

  fun isSafeExternalUrl(url: String): Boolean = SafeLinks.isSafeExternalUrl(url)

  // ── Device Access Node ────────────────────────────────────────────────────────

  fun refreshDeviceAccess() {
    container.deviceAccess.refreshReadiness()
  }

  fun onDeviceApprovalPageOpened(url: String) {
    container.deviceAccess.onApprovalPageOpened(url)
  }

  fun checkDeviceApprovalOnResume() {
    container.deviceAccess.onAppResumed()
  }

  fun selectDeviceAccessLevel(level: DeviceAccessLevel) {
    val err = container.deviceAccess.selectLevel(level)
    if (err != null) {
      showMessage(err)
    }
  }

  fun pairDeviceNode() {
    container.deviceAccess.pairNow()
  }

  fun reconnectDeviceNode() {
    container.deviceAccess.reconnectNode()
  }

  fun stopDeviceNode() {
    container.deviceAccess.stopNode()
  }

  fun unpairDeviceNode() {
    container.deviceAccess.unpairDevice()
  }

  fun addSafFolder(uri: Uri) {
    container.deviceAccess.addSafFolder(uri)
  }

  fun removeSafFolder(uriString: String) {
    container.deviceAccess.removeSafFolder(uriString)
  }

  fun setAllFilesToggle(enabled: Boolean) {
    container.deviceAccess.setAllFilesToggle(enabled)
  }

  fun requestShizukuPermission() {
    container.deviceAccess.requestShizukuPermission()
  }

  fun reconnectShizuku() {
    container.deviceAccess.reconnectShizuku()
  }

  fun openManageAllFilesSettings() {
    container.deviceAccess.openManageAllFilesSettings()
  }

  fun openUsageAccessSettings() {
    container.deviceAccess.openUsageAccessSettings()
  }

  fun openNotificationListenerSettings() {
    container.deviceAccess.openNotificationListenerSettings()
  }

  fun openAccessibilitySettings() {
    container.deviceAccess.openAccessibilitySettings()
  }

  fun openAppDetailsSettings() {
    container.deviceAccess.openAppDetailsSettings()
  }

  fun clearDeviceAuditLog() {
    container.deviceAccess.clearAuditLog()
  }

  // ── Background Connection & In-App Self-Updates ──────────────────────────────

  fun setBackgroundConnectionEnabled(enabled: Boolean) {
    container.backgroundConnection.setEnabled(enabled)
  }

  fun refreshBackgroundConnection() {
    container.backgroundConnection.refreshBatteryOptimizationState()
  }

  fun onAppForegrounded(activity: Activity) {
    container.backgroundConnection.onAppForegrounded()
    container.appUpdater.onActivityResumed(activity)
    activeHub.value?.let { container.appUpdater.checkIfDue(it) }
  }

  fun checkForUpdates(manual: Boolean = true) {
    val hub = activeHub.value ?: run {
      if (manual) showMessage("Select or add a Hub first")
      return
    }
    container.appUpdater.checkForUpdates(hub, manual = manual)
  }

  fun installOrDownloadUpdate(activity: Activity) {
    when (val current = updateState.value) {
      is AppUpdateState.ReadyToInstall ->
        container.appUpdater.installReadyApk(activity, current.release, current.apkPath)
      is AppUpdateState.PermissionRequired ->
        container.appUpdater.installReadyApk(activity, current.release, current.apkPath)
      is AppUpdateState.Available ->
        container.appUpdater.downloadAndInstall(activity, current.release)
      is AppUpdateState.Error ->
        current.release?.let { container.appUpdater.downloadAndInstall(activity, it) }
          ?: checkForUpdates(manual = true)
      AppUpdateState.Checking, is AppUpdateState.Downloading -> Unit
      AppUpdateState.Idle, is AppUpdateState.UpToDate -> checkForUpdates(manual = true)
    }
  }

  fun setAutoDownloadOnWifi(enabled: Boolean) {
    container.appUpdater.setAutoDownloadOnWifi(enabled)
  }

  fun dismissUpdateBanner(versionCode: Int) {
    container.appUpdater.dismissBanner(versionCode)
  }

  fun requestBatteryOptimizationExemption(activity: Activity) {
    val intent = container.backgroundConnection.requestIgnoreBatteryOptimizationsIntent() ?: return
    val started =
      runCatching {
        activity.startActivity(intent)
        true
      }.getOrDefault(false)
    if (!started) {
      val openedSettings =
        runCatching {
          activity.startActivity(
            Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS),
          )
          true
        }.getOrDefault(false)
      if (!openedSettings) {
        showMessage("Open Android battery settings to allow unrestricted background usage")
      }
    }
  }
}
