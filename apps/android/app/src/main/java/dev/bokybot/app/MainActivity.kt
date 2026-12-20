package dev.bokybot.app

import android.Manifest
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import android.provider.Settings
import android.view.View
import android.webkit.MimeTypeMap
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebStorage
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.appcompat.app.AppCompatActivity
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color as ComposeColor
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import dev.bokybot.app.core.Bridge
import dev.bokybot.app.core.DeepLink
import dev.bokybot.app.core.Hub
import dev.bokybot.app.core.HubUrl
import dev.bokybot.app.core.OwnProviders
import dev.bokybot.app.core.SafeLinks
import dev.bokybot.app.core.SharePolicy
import dev.bokybot.app.push.PushBridge
import dev.bokybot.app.push.PushRegistrationResult
import dev.bokybot.app.push.PushRegistry
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.ui.AppViewModel
import dev.bokybot.app.ui.onboarding.OnboardingScreen
import dev.bokybot.app.ui.phone.OfflineScreen
import dev.bokybot.app.ui.phone.PhoneControlsActions
import dev.bokybot.app.ui.phone.PhoneControlsScreen
import dev.bokybot.app.ui.phone.PhoneControlsState
import dev.bokybot.app.ui.settings.DeviceAccessActions
import dev.bokybot.app.ui.theme.BokyBotTheme
import dev.bokybot.app.ui.theme.ThemeMode
import dev.bokybot.app.web.AndroidCookieJar
import dev.bokybot.app.web.FileUploadNormalizerHelper
import dev.bokybot.app.web.HubWebViewHost
import dev.bokybot.app.web.MicPermissionPolicy
import dev.bokybot.app.web.NormalizedUploadFiles
import dev.bokybot.app.web.WebViewInsetContainer
import dev.bokybot.app.web.WebViewSessionSync
import dev.bokybot.app.widget.FavouriteBotWidget
import dev.bokybot.app.widget.WidgetPinReceiver
import java.io.File
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * The Hub WebView shell's single activity.
 *
 * When a Hub is configured the screen *is* the Hub's live web UI ([HubWebViewHost]). Native
 * Compose is used only for first-run onboarding, the offline/recovery screen and the Phone
 * Controls screen (Hub connection, phone notifications, phone device control, updates).
 * singleTop keeps PKCE callbacks, notification/widget taps, shortcuts and share handoffs in one
 * instance.
 */
class MainActivity : AppCompatActivity(), HubWebViewHost.Callbacks {
  companion object {
    const val EXTRA_HUB_ID = "dev.bokybot.app.extra.HUB_ID"
    const val EXTRA_FRAGMENT = "dev.bokybot.app.extra.FRAGMENT"
    const val EXTRA_CALLBACK = "dev.bokybot.app.extra.CALLBACK"
    const val EXTRA_SIGN_IN = "dev.bokybot.app.extra.SIGN_IN"
    const val EXTRA_SHARE = "dev.bokybot.app.extra.SHARE"

    /** Opens the Phone Controls screen (kept for the node service and the updater). */
    const val EXTRA_OPEN_SETTINGS = "dev.bokybot.app.extra.OPEN_SETTINGS"
    const val EXTRA_OPEN_PHONE_CONTROLS = "dev.bokybot.app.extra.OPEN_PHONE_CONTROLS"

    /** The static launcher shortcut (`res/xml/shortcuts.xml`): always reaches Phone Controls. */
    const val ACTION_OPEN_PHONE_CONTROLS = "dev.bokybot.app.action.OPEN_PHONE_CONTROLS"

    private const val PREF_NOTIFICATIONS_PROMPTED = "notifications.prompted"
    private const val PREF_DOWNLOAD_NOTIFICATIONS_ASKED = "downloads.notifications_asked"
    private const val PREF_PUSH_USER_DISABLED_PREFIX = "push.user_disabled."
    private const val PREF_WEB_THEME_BG = "web.theme.bg"
    private const val PREF_WEB_THEME_DARK = "web.theme.isDark"
    private const val PUSH_REGISTER_TIMEOUT_MS = 30_000L
  }

  private val viewModel: AppViewModel by viewModels()
  private val container: AppContainer get() = viewModel.container
  private lateinit var host: HubWebViewHost

  private var showPhoneControls by mutableStateOf(false)
  private var webThemeBg by mutableStateOf<androidx.compose.ui.graphics.Color?>(null)
  private var webThemeIsDark by mutableStateOf<Boolean?>(null)

  /** A deep link for a Hub the WebView is not showing yet; the bind for that Hub uses it. */
  private var pendingFragment: Pair<String, String>? = null

  private val main = Handler(Looper.getMainLooper())
  private val uploads = FileUploadNormalizerHelper()
  private val downloaders = ConcurrentHashMap<String, Downloader>()

  /** The WebView cookie token at the last download start, per Hub (a fallback for Bearer). */
  private val downloadCookieTokens = ConcurrentHashMap<String, String>()
  private val pinRequests = AtomicInteger(0xD0)

  private var fileCallback: ValueCallback<Array<Uri>>? = null
  private val micRequests = MicPermissionPolicy.PendingSlot<PermissionRequest>()
  private var micPromptInFlight = false
  private var micAskedBeforeLaunch = false
  private var pendingDownload: PendingDownload? = null
  private var notificationPermissionWait: ((Boolean) -> Unit)? = null
  /** Hub ID with a Custom Tab step-up passkey prompt open; cancelled if user returns without callback. */
  private var stepUpHubId: String? = null
  private var stepUpLeftActivity = false

  /** The strong reference behind [PushBridge]'s weak one while the page's push.register waits. */
  private var pagePushCallback: ((PushRegistrationResult) -> Unit)? = null
  private var pagePushHubId: String? = null
  private val pagePushTimeout =
    Runnable {
      val hubId = pagePushHubId ?: return@Runnable
      if (PushBridge.hasPending(hubId)) PushBridge.complete(hubId, PushRegistrationResult.Failed)
      pagePushCallback = null
    }

  private data class PendingDownload(
    val hub: Hub,
    val url: String,
    val userAgent: String?,
    val contentDisposition: String?,
    val mimeType: String?,
  )

  // ── Activity results ────────────────────────────────────────────────────────────

  private val pickFiles =
    registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris -> onFilesPicked(uris.orEmpty()) }

  private val pickFile =
    registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri -> onFilesPicked(listOfNotNull(uri)) }

  private val micPermission =
    registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      micPromptInFlight = false
      val request = micRequests.take() ?: return@registerForActivityResult
      val rationale = shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO)
      if (!granted && rationale) markMicPermissionAsked()
      when (MicPermissionPolicy.outcome(granted, rationale, askedBefore = micAskedBeforeLaunch)) {
        MicPermissionPolicy.Outcome.GRANT ->
          request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
        MicPermissionPolicy.Outcome.DENY -> {
          request.deny()
          toast(getString(R.string.mic_denied))
        }
        MicPermissionPolicy.Outcome.DENY_OPEN_SETTINGS -> {
          request.deny()
          showMicSettingsDialog()
        }
      }
    }

  private val storagePermission =
    registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      val download = pendingDownload
      pendingDownload = null
      if (download == null) return@registerForActivityResult
      if (!granted) toast(getString(R.string.download_needs_storage))
      startDownload(download, publicDownloads = granted)
    }

  private val notificationPermission =
    registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      val wait = notificationPermissionWait
      notificationPermissionWait = null
      wait?.invoke(granted)
    }

  private val openDocumentTree =
    registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
      if (uri == null) return@registerForActivityResult
      try {
        contentResolver.takePersistableUriPermission(
          uri,
          Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
        )
      } catch (_: Exception) {
        try {
          contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } catch (_: Exception) {
          // The provider may not grant persistable permissions; the controller validates access.
        }
      }
      viewModel.addSafFolder(uri)
    }

  private val backCallback =
    object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        when {
          showPhoneControls -> showPhoneControls = false
          host.canGoBack() -> host.goBack()
          else -> moveTaskToBack(true)
        }
      }
    }

  /** Asks for POST_NOTIFICATIONS on API 33+ (granted implicitly below), one prompt at a time. */
  private val permissionPrompt =
    PushRegistry.PermissionPrompt { onResult ->
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
        onResult(true)
      } else if (notificationPermissionWait != null) {
        onResult(false)
      } else {
        notificationPermissionWait = onResult
        notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
      }
    }

  // ── Lifecycle ───────────────────────────────────────────────────────────────────

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    applySavedWebTheme()
    container.notifier.ensureChannels()
    host = HubWebViewHost(this, container, this)
    onBackPressedDispatcher.addCallback(this, backCallback)

    lifecycleScope.launch(Dispatchers.IO) {
      NormalizedUploadFiles.cleanStale(File(cacheDir, FileUploadNormalizerHelper.CACHE_DIR))
    }
    lifecycleScope.launch {
      repeatOnLifecycle(Lifecycle.State.STARTED) { viewModel.messages.collect { toast(it) } }
    }

    // Intents first, so a deep link for another Hub is waiting when that Hub is bound.
    if (savedInstanceState == null) handleIntent(intent)

    lifecycleScope.launch {
      viewModel.activeHub.collect { hub ->
        val fragment = pendingFragment?.takeIf { hub != null && it.first == hub.id }?.second
        if (fragment != null) pendingFragment = null
        host.bind(hub, fragment)
        viewModel.refreshSignedIn()
      }
    }

    val composeView =
      ComposeView(this).apply {
        // Keep Android View WindowInsets and WindowInsetsAnimationCompat flowing down to
        // WebViewInsetContainer so the WebView resizes once per keyboard transition instead of
        // thrashing at 60/120 fps through Compose's per-frame WindowInsets.ime updates.
        consumeWindowInsets = false
        setContent {
          val themeMode by viewModel.themeMode.collectAsStateWithLifecycle()
          val darkTheme =
            when (themeMode) {
              ThemeMode.SYSTEM -> isSystemInDarkTheme()
              ThemeMode.LIGHT -> false
              ThemeMode.DARK -> true
            }
          BokyBotTheme(themeMode = themeMode) { ShellContent(darkTheme = darkTheme) }
        }
      }
    setContentView(composeView)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleIntent(intent)
  }

  override fun onResume() {
    super.onResume()
    viewModel.refreshDeviceAccess()
    viewModel.checkDeviceApprovalOnResume()
    viewModel.refreshNotificationSettings()
    viewModel.refreshBackgroundConnection()
    viewModel.onAppForegrounded(this)
    viewModel.refreshSignedIn()
    container.activeClient.value?.reconnectNow()
    host.onResume()
    val pendingStepUp = stepUpHubId
    if (pendingStepUp != null && stepUpLeftActivity) {
      stepUpHubId = null
      stepUpLeftActivity = false
      if (viewModel.cancelPendingStepUp(pendingStepUp)) {
        host.deliverReauthResult(pendingStepUp, ok = false, reason = "cancelled")
      }
    }
  }

  override fun onPause() {
    if (stepUpHubId != null) stepUpLeftActivity = true
    host.onPause()
    super.onPause()
  }

  override fun onDestroy() {
    main.removeCallbacksAndMessages(null)
    pagePushHubId?.let { PushBridge.clear(it) }
    pagePushCallback = null
    fileCallback?.onReceiveValue(null)
    fileCallback = null
    micPromptInFlight = false
    micRequests.take()?.deny()
    notificationPermissionWait = null
    if (::host.isInitialized) host.destroy()
    downloaders.values.forEach { it.shutdown() }
    downloaders.clear()
    super.onDestroy()
  }

  // ── Compose ─────────────────────────────────────────────────────────────────────

  @Composable
  private fun ShellContent(darkTheme: Boolean) {
    val hubs by viewModel.hubs.collectAsStateWithLifecycle()
    val activeHub by viewModel.activeHub.collectAsStateWithLifecycle()
    val webView by host.webView.collectAsStateWithLifecycle()
    val page by host.pageState.collectAsStateWithLifecycle()
    val signedIn by viewModel.signedIn.collectAsStateWithLifecycle()
    val connection by viewModel.connectionState.collectAsStateWithLifecycle()
    val webSurfaceArgb = webThemeBg?.toArgb() ?: HubWebViewHost.surfaceBackgroundColor(darkTheme)

    // First signed-in connection: ask for notifications once (API 33+), as the native app did.
    LaunchedEffect(activeHub?.id, signedIn, connection == ConnectionState.Live) {
      if (activeHub != null && signedIn && connection == ConnectionState.Live &&
        lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) &&
        container.prefs.get(PREF_NOTIFICATIONS_PROMPTED) != "true"
      ) {
        container.prefs.put(PREF_NOTIFICATIONS_PROMPTED, "true")
        setAppNotifications(true)
      }
    }

    // The background connection saw the Hub's identity key change: the page must stop too.
    LaunchedEffect(connection, activeHub?.id) {
      val changed = connection as? ConnectionState.HubKeyChanged
      val hub = activeHub
      if (changed != null && hub != null) host.showKeyChanged(hub, changed.pinnedKeyId, changed.offeredKeyId)
    }

    // The WebView under the Phone Controls screen must not be read by TalkBack.
    LaunchedEffect(webView, showPhoneControls) {
      webView?.importantForAccessibility =
        if (showPhoneControls) View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS else View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
    }

    val hub = activeHub
    val showingWeb = hubs.isNotEmpty() && hub != null && !showPhoneControls && page.status != HubWebViewHost.PageStatus.ERROR
    val systemBackground = MaterialTheme.colorScheme.background
    val backdropColor = if (showingWeb && webThemeBg != null) webThemeBg!! else systemBackground

    LaunchedEffect(showingWeb, webThemeIsDark, systemBackground) {
      val dark = webThemeIsDark
      if (showingWeb && dark != null) {
        Insets.applyBarAppearance(this@MainActivity, window.decorView, dark)
      } else {
        Insets.applyBarAppearance(this@MainActivity, window.decorView)
      }
    }

    Box(modifier = Modifier.fillMaxSize().background(backdropColor)) {
      if (hubs.isEmpty() || hub == null) {
        OnboardingScreen(
          onConnect = { url, label -> viewModel.addHub(url, label) },
          onOpenPhoneControls = { showPhoneControls = true },
        )
      } else {
        Box(modifier = Modifier.fillMaxSize().background(ComposeColor(webSurfaceArgb))) {
          webView?.let { view ->
            key(view) {
              AndroidView(
                factory = { context ->
                  WebViewInsetContainer(context).apply {
                    setSurfaceColor(webSurfaceArgb)
                    attachWebView(view)
                  }
                },
                update = { container ->
                  container.setSurfaceColor(webSurfaceArgb)
                  container.attachWebView(view)
                },
                modifier = Modifier.fillMaxSize(),
              )
            }
          }
          if (page.status == HubWebViewHost.PageStatus.LOADING) {
            LinearProgressIndicator(
              modifier =
                Modifier
                  .fillMaxWidth()
                  .windowInsetsPadding(WindowInsets.statusBars.union(WindowInsets.displayCutout))
                  .align(Alignment.TopCenter),
            )
          }
        }
        if (page.status == HubWebViewHost.PageStatus.ERROR) {
          OfflineScreen(
            hubName = hub.name,
            tlsError = page.tlsError,
            crashed = page.crashed,
            keyChanged = page.keyChanged != null,
            onRetry = { host.reload() },
            onOpenPhoneControls = { showPhoneControls = true },
            onSwitchHub = { showPhoneControls = true },
            modifier = Modifier.windowInsetsPadding(WindowInsets.safeDrawing),
          )
        }
      }
      if (showPhoneControls) PhoneControls(page)
    }
  }

  @Composable
  private fun PhoneControls(page: HubWebViewHost.PageState) {
    val hubs by viewModel.hubs.collectAsStateWithLifecycle()
    val activeHub by viewModel.activeHub.collectAsStateWithLifecycle()
    val signedIn by viewModel.signedIn.collectAsStateWithLifecycle()
    val connection by viewModel.connectionState.collectAsStateWithLifecycle()
    val background by viewModel.backgroundConnectionState.collectAsStateWithLifecycle()
    val notifications by viewModel.appNotificationsEnabled.collectAsStateWithLifecycle()
    val distributor by viewModel.pushDistributorStatus.collectAsStateWithLifecycle()
    val update by viewModel.updateState.collectAsStateWithLifecycle()
    val autoDownload by viewModel.autoDownloadOnWifi.collectAsStateWithLifecycle()
    val deviceAccess by viewModel.deviceAccessState.collectAsStateWithLifecycle()

    PhoneControlsScreen(
      state =
        PhoneControlsState(
          hubs = hubs,
          activeHub = activeHub,
          signedIn = signedIn,
          pageStatus = page.status,
          connectionState = connection,
          background = background,
          notificationsEnabled = notifications,
          distributor = distributor,
          updateState = update,
          autoDownloadOnWifi = autoDownload,
          pageKeyChange = page.keyChanged,
        ),
      actions = phoneControlsActions(),
      deviceAccess = deviceAccess,
      deviceAccessActions = deviceAccessActions(),
    )
  }

  private fun phoneControlsActions() =
    PhoneControlsActions(
      onBack = { showPhoneControls = false },
      onReloadHub = {
        showPhoneControls = false
        host.reload()
      },
      onReconnect = { viewModel.reconnectBackground() },
      onTrustNewHubKey = { keyId ->
        viewModel.trustNewHubKey(keyId)
        // The load gate checks the (now updated) pin again before anything is sent.
        showPhoneControls = false
        host.reload()
      },
      onSwitchHub = { hubId ->
        showPhoneControls = false
        viewModel.switchHub(hubId)
      },
      onAddHub = { url, label ->
        viewModel.addHub(url, label).also { error -> if (error == null) showPhoneControls = false }
      },
      onRemoveHub = { hub -> removeHub(hub) },
      onSignOut = {
        viewModel.activeHub.value?.let { hub ->
          viewModel.signOutHub(hub.id)
          host.clearSessionAndReload(hub)
          showPhoneControls = false
        }
      },
      onSignInWithPasskey = { viewModel.activeHub.value?.let { startCustomTabSignIn(it) } },
      onToggleNotifications = ::setAppNotifications,
      onToggleBackground = { enabled -> viewModel.setBackgroundConnectionEnabled(enabled) },
      onRequestBatteryExemption = { viewModel.requestBatteryOptimizationExemption(this) },
      onOpenNotificationSettings = {
        runCatching {
          startActivity(
            Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName),
          )
        }
      },
      onCheckForUpdates = { viewModel.checkForUpdates() },
      onInstallOrDownloadUpdate = { viewModel.installOrDownloadUpdate(this) },
      onSetAutoDownloadOnWifi = { enabled -> viewModel.setAutoDownloadOnWifi(enabled) },
    )

  private fun deviceAccessActions() =
    DeviceAccessActions(
      onSelectLevel = { level -> viewModel.selectDeviceAccessLevel(level) },
      onPairNow = { viewModel.pairDeviceNode() },
      onReconnectNode = { viewModel.reconnectDeviceNode() },
      onStopNode = { viewModel.stopDeviceNode() },
      onUnpairDevice = { viewModel.unpairDeviceNode() },
      onPickSafFolder = {
        try {
          openDocumentTree.launch(null)
        } catch (_: Exception) {
          toast(getString(R.string.folder_picker_unavailable))
        }
      },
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
        viewModel.activeHub.value?.let { viewModel.startSignIn(it, ::launchAuthCustomTab, pairingCode) }
      },
      onOpenVerificationUri = { url ->
        if (launchAuthCustomTab(url)) {
          viewModel.onDeviceApprovalPageOpened(url)
        } else {
          toast(getString(R.string.signin_unavailable))
        }
      },
    )

  // ── Intents (notifications, widgets, shortcuts, PKCE, shares) ───────────────────

  private fun handleIntent(intent: Intent?) {
    if (intent == null) return
    val hubs = container.hubStore.list()
    val hubId = intent.getStringExtra(EXTRA_HUB_ID)?.takeIf { id -> hubs.any { it.id == id } }

    val callback = intent.getStringExtra(EXTRA_CALLBACK)
    if (callback != null) {
      intent.removeExtra(EXTRA_CALLBACK)
      if (hubId != null) {
        if (stepUpHubId == hubId) {
          stepUpHubId = null
          stepUpLeftActivity = false
        }
        if (viewModel.activeHub.value?.id != hubId) viewModel.switchHub(hubId)
        viewModel.handleAuthCallback(
          hubId,
          callback,
          onSessionReady = { hub, token -> host.injectSessionAndReload(hub, token) },
          onStepUpResult = { targetHubId, ok, reason ->
            host.deliverReauthResult(targetHubId, ok, reason)
          },
        )
      }
      return
    }

    val fragment = intent.getStringExtra(EXTRA_FRAGMENT)?.takeIf { DeepLink.valid(it) }
    intent.removeExtra(EXTRA_FRAGMENT)
    var fragmentQueued = false
    if (hubId != null && viewModel.activeHub.value?.id != hubId) {
      // The WebView is rebuilt for that Hub; its first load carries the deep link.
      if (fragment != null) {
        pendingFragment = hubId to fragment
        fragmentQueued = true
      }
      viewModel.switchHub(hubId)
    }

    if (intent.getBooleanExtra(EXTRA_OPEN_SETTINGS, false) ||
      intent.getBooleanExtra(EXTRA_OPEN_PHONE_CONTROLS, false) ||
      intent.action == ACTION_OPEN_PHONE_CONTROLS
    ) {
      intent.removeExtra(EXTRA_OPEN_SETTINGS)
      intent.removeExtra(EXTRA_OPEN_PHONE_CONTROLS)
      if (intent.action == ACTION_OPEN_PHONE_CONTROLS) intent.action = Intent.ACTION_MAIN
      showPhoneControls = true
    }

    if (intent.getBooleanExtra(EXTRA_SIGN_IN, false)) {
      // A signed-out widget asked to sign in: the Hub page is the sign-in screen.
      intent.removeExtra(EXTRA_SIGN_IN)
      showPhoneControls = false
    }

    if (fragment != null) {
      showPhoneControls = false
      val target = hubId ?: viewModel.activeHub.value?.id
      when {
        fragmentQueued || target == null -> Unit
        host.hub?.id == target -> host.openFragment(fragment)
        else -> pendingFragment = target to fragment
      }
    }

    if (intent.getBooleanExtra(EXTRA_SHARE, false)) {
      intent.removeExtra(EXTRA_SHARE)
      showPhoneControls = false
      host.deliverShareIfReady()
    }
  }

  // ── HubWebViewHost.Callbacks ────────────────────────────────────────────────────

  override fun openPhoneControls() {
    showPhoneControls = true
  }

  override fun startCustomTabSignIn(hub: Hub) {
    viewModel.startSignIn(hub, ::launchAuthCustomTab)
  }

  override fun startCustomTabReauth(hub: Hub) {
    stepUpLeftActivity = false
    val launched = viewModel.startSignIn(hub, ::launchAuthCustomTab, stepUp = true)
    if (launched) {
      stepUpHubId = hub.id
    } else {
      stepUpHubId = null
      host.deliverReauthResult(hub.id, ok = false, reason = "unavailable")
    }
  }

  override fun handleAuthCallback(hub: Hub, callbackUrl: String) {
    if (stepUpHubId == hub.id) {
      stepUpHubId = null
      stepUpLeftActivity = false
    }
    viewModel.handleAuthCallback(
      hub.id,
      callbackUrl,
      onSessionReady = { signedIn, token -> host.injectSessionAndReload(signedIn, token) },
      onStepUpResult = { targetHubId, ok, reason ->
        host.deliverReauthResult(targetHubId, ok, reason)
      },
    )
  }

  override fun openExternal(url: String) {
    val safe = SafeLinks.parseSafeExternalUrl(url)
    if (safe == null) {
      toast(getString(R.string.link_blocked))
      return
    }
    if (!launchCustomTab(Uri.parse(safe))) toast(getString(R.string.no_browser))
  }

  override fun showFileChooser(
    callback: ValueCallback<Array<Uri>>,
    params: WebChromeClient.FileChooserParams,
  ): Boolean {
    // A chooser the page abandoned must still be answered, or its <input> stays wedged.
    fileCallback?.onReceiveValue(null)
    fileCallback = callback
    val mimeTypes = acceptMimeTypes(params.acceptTypes)
    return try {
      if (params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
        pickFiles.launch(mimeTypes)
      } else {
        pickFile.launch(mimeTypes)
      }
      true
    } catch (_: Exception) {
      // Returning false hands the callback back to the WebView, which cancels it itself.
      fileCallback = null
      toast(getString(R.string.file_chooser_unavailable))
      false
    }
  }

  private fun wasMicPermissionAsked(): Boolean =
    getSharedPreferences("boky_mic_prefs", MODE_PRIVATE).getBoolean("asked_record_audio", false)

  private fun markMicPermissionAsked() {
    getSharedPreferences("boky_mic_prefs", MODE_PRIVATE)
      .edit()
      .putBoolean("asked_record_audio", true)
      .apply()
  }

  override fun requestMicrophone(request: PermissionRequest) {
    micRequests.replace(request)?.deny()
    if (micPromptInFlight) return
    micAskedBeforeLaunch =
      wasMicPermissionAsked() ||
      shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO)
    markMicPermissionAsked()
    micPromptInFlight = true
    try {
      micPermission.launch(Manifest.permission.RECORD_AUDIO)
    } catch (_: Exception) {
      micPromptInFlight = false
      micRequests.cancel(request)
      request.deny()
    }
  }

  override fun cancelMicrophone(request: PermissionRequest) {
    micRequests.cancel(request)
  }

  /**
   * Voice dictation: Android will not ask for the microphone again ("Don't allow" twice, or
   * "Don't ask again"), so say how to turn it back on and open this app's system settings.
   */
  private fun showMicSettingsDialog() {
    if (isFinishing || isDestroyed) return
    MaterialAlertDialogBuilder(this)
      .setTitle(R.string.mic_blocked_title)
      .setMessage(R.string.mic_blocked_message)
      .setPositiveButton(R.string.mic_open_settings) { _, _ -> openAppSettings() }
      .setNegativeButton(R.string.mic_not_now, null)
      .show()
  }

  private fun openAppSettings() {
    val intent =
      Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null))
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    try {
      startActivity(intent)
    } catch (_: Exception) {
      toast(getString(R.string.mic_denied))
    }
  }

  override fun download(hub: Hub, url: String, userAgent: String?, contentDisposition: String?, mimeType: String?) {
    if (!HubUrl.isSameOrigin(url, hub.origin)) {
      toast(getString(R.string.download_refused))
      return
    }
    val cookieToken = AndroidCookieJar.sessionToken(hub.origin)
    if (cookieToken != null) downloadCookieTokens[hub.id] = cookieToken else downloadCookieTokens.remove(hub.id)
    requestNotificationsOnce()
    val download = PendingDownload(hub, url, userAgent, contentDisposition, mimeType)
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q &&
      ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED
    ) {
      pendingDownload = download
      storagePermission.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE)
      return
    }
    startDownload(download, publicDownloads = true)
  }

  override fun registerPush(hub: Hub, vapidKey: String, reply: (String) -> Unit) {
    container.prefs.put("$PREF_PUSH_USER_DISABLED_PREFIX${hub.id}", null)
    PushRegistry.endpoint(this, hub.id)?.let { existing ->
      reply(Bridge.pushEndpoint(existing.url, existing.p256dh, existing.auth) ?: Bridge.pushError("failed"))
      return
    }
    main.removeCallbacks(pagePushTimeout)
    val callback: (PushRegistrationResult) -> Unit = { result ->
      pagePushCallback = null
      main.removeCallbacks(pagePushTimeout)
      reply(
        when (result) {
          is PushRegistrationResult.Endpoint ->
            Bridge.pushEndpoint(result.info.url, result.info.p256dh, result.info.auth) ?: Bridge.pushError("failed")
          PushRegistrationResult.Failed -> Bridge.pushError("failed")
          PushRegistrationResult.Unregistered -> Bridge.pushUnregistered()
        },
      )
    }
    pagePushCallback = callback
    pagePushHubId = hub.id
    PushBridge.expect(hub.id, callback)
    PushRegistry.register(
      activity = this,
      hub = hub,
      vapidKey = vapidKey,
      prompt = permissionPrompt,
      // The timeout covers the distributor's answer only, after any permission prompt and
      // distributor picker.
      onRegistering = {
        main.removeCallbacks(pagePushTimeout)
        main.postDelayed(pagePushTimeout, PUSH_REGISTER_TIMEOUT_MS)
      },
      onFailure = { failure ->
        PushBridge.clear(hub.id)
        pagePushCallback = null
        main.removeCallbacks(pagePushTimeout)
        reply(Bridge.pushError(failure.reason))
      },
    )
  }

  override fun unregisterPush(hub: Hub) {
    main.removeCallbacks(pagePushTimeout)
    pagePushCallback = null
    PushBridge.clear(hub.id)
    container.prefs.put("$PREF_PUSH_USER_DISABLED_PREFIX${hub.id}", "true")
    PushRegistry.unregister(this, hub)
  }

  override fun pinWidget(hub: Hub, botId: String): Boolean {
    val bot = container.botCache.find(hub.id, botId) ?: return false
    val manager = AppWidgetManager.getInstance(this)
    if (!manager.isRequestPinAppWidgetSupported) return false
    val callback = WidgetPinReceiver.callback(this, hub.id, bot.id, pinRequests.incrementAndGet()) ?: return false
    return try {
      manager.requestPinAppWidget(ComponentName(this, FavouriteBotWidget::class.java), null, callback)
    } catch (_: RuntimeException) {
      // The launcher can throw when pinning turns out not to be supported.
      false
    }
  }

  override fun onSessionChanged() {
    viewModel.refreshSignedIn()
  }

  override fun onThemeChanged(bgHex: String, surfaceHex: String, isDark: Boolean) {
    container.prefs.put(PREF_WEB_THEME_BG, bgHex)
    container.prefs.put(PREF_WEB_THEME_DARK, if (isDark) "true" else "false")
    applyWebTheme(bgHex, isDark)
  }

  private fun applySavedWebTheme() {
    val bgHex = container.prefs.get(PREF_WEB_THEME_BG) ?: return
    val isDark = container.prefs.get(PREF_WEB_THEME_DARK) == "true"
    applyWebTheme(bgHex, isDark)
  }

  private fun applyWebTheme(bgHex: String, isDark: Boolean) {
    if (isFinishing || isDestroyed) return
    val argb =
      try {
        Color.parseColor(bgHex)
      } catch (_: IllegalArgumentException) {
        return
      }
    webThemeBg = androidx.compose.ui.graphics.Color(argb)
    webThemeIsDark = isDark
    window.decorView.setBackgroundColor(argb)
    if (!showPhoneControls) {
      Insets.applyBarAppearance(this, window.decorView, isDark)
    }
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────────

  private fun removeHub(hub: Hub) {
    // The page's session and storage for this Hub go with it.
    WebViewSessionSync.clearCookie(hub.origin, AndroidCookieJar)
    try {
      WebStorage.getInstance().deleteOrigin(hub.origin)
    } catch (_: Exception) {
      // No storage for that origin.
    }
    downloaders.remove(hub.id)?.shutdown()
    downloadCookieTokens.remove(hub.id)
    viewModel.removeHub(hub)
  }

  private fun setAppNotifications(enabled: Boolean) {
    if (!enabled) {
      container.notifier.setEnabled(false)
      viewModel.refreshNotificationSettings()
      return
    }
    permissionPrompt.request { granted ->
      container.notifier.setEnabled(granted)
      viewModel.refreshNotificationSettings()
      if (granted && viewModel.appNotificationsEnabled.value) {
        viewModel.maybeAutoRegisterPush()
      } else if (!viewModel.appNotificationsEnabled.value) {
        toast(getString(R.string.notifications_blocked_hint))
      }
    }
  }

  /** API 33 asks for notifications once, on the first download; a refusal still saves the file. */
  private fun requestNotificationsOnce() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
    if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
      return
    }
    if (container.prefs.get(PREF_DOWNLOAD_NOTIFICATIONS_ASKED) == "true") return
    if (notificationPermissionWait != null) return
    container.prefs.put(PREF_DOWNLOAD_NOTIFICATIONS_ASKED, "true")
    notificationPermissionWait = { }
    notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
  }

  /** Hands the request to [Downloader]; it checks every hop against the Hub again. */
  private fun startDownload(download: PendingDownload, publicDownloads: Boolean) {
    val hub = download.hub
    val downloader =
      downloaders.getOrPut(hub.id) {
        Downloader(this, hub.origin, BuildConfig.DEBUG) {
          container.secretStore.getSessionToken(hub.id) ?: downloadCookieTokens[hub.id]
        }
      }
    downloader.start(download.url, download.userAgent, download.contentDisposition, download.mimeType, publicDownloads)
  }

  /**
   * Answers the page's `<input type=file>`. Every returned URI is checked first (a `content:`
   * URI of another app's provider, never one of ours, and actually readable), and the callback
   * is always resolved, whatever fails, so the input can never stay wedged.
   */
  private fun onFilesPicked(uris: List<Uri>) {
    val callback = fileCallback ?: return
    lifecycleScope.launch {
      var result: Array<Uri>? = null
      try {
        if (uris.isNotEmpty()) {
          val own = OwnProviders.authorities(this@MainActivity)
          val accepted =
            withContext(Dispatchers.IO) { uris.mapNotNull { uri -> acceptPicked(uri, own) } }
          if (accepted.size < uris.size) toast(getString(R.string.file_refused))
          result = accepted.toTypedArray().takeIf { it.isNotEmpty() }
        }
      } catch (e: CancellationException) {
        result = null
        throw e
      } catch (_: Exception) {
        result = null
      } finally {
        // Another chooser may have replaced (and already answered) this one meanwhile.
        if (fileCallback === callback) {
          fileCallback = null
          callback.onReceiveValue(result)
        }
      }
    }
  }

  /** [uri] (or its repaired copy) when the page may have it, `null` when it is refused. */
  private fun acceptPicked(uri: Uri, ownAuthorities: Set<String>): Uri? {
    if (SharePolicy.uriRefusal(uri.scheme, uri.authority, ownAuthorities) != null) return null
    val readable =
      try {
        contentResolver.openInputStream(uri)?.use { true } ?: false
      } catch (_: Exception) {
        false
      }
    if (!readable) return null
    return normalizeUpload(uri)
  }

  /** A picked document, or a repaired copy of it when it is a JPEG missing its end marker. */
  private fun normalizeUpload(uri: Uri): Uri =
    try {
      val (size, name) = queryDocument(uri)
      when (val outcome = uploads.evaluate(size) { contentResolver.openInputStream(uri) }) {
        is FileUploadNormalizerHelper.Outcome.PassThrough -> uri
        is FileUploadNormalizerHelper.Outcome.Repaired -> {
          val dir = File(File(cacheDir, FileUploadNormalizerHelper.CACHE_DIR), UUID.randomUUID().toString())
          if (!dir.mkdirs() && !dir.isDirectory) {
            uri
          } else {
            val file = File(dir, NormalizedUploadFiles.displayName(name))
            file.writeBytes(outcome.bytes)
            FileProvider.getUriForFile(this, Downloader.providerAuthority(this), file)
          }
        }
      }
    } catch (_: Exception) {
      uri
    }

  private fun queryDocument(uri: Uri): Pair<Long?, String?> =
    try {
      contentResolver.query(uri, arrayOf(OpenableColumns.SIZE, OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
        if (!cursor.moveToFirst()) return@use null to null
        val sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE)
        val nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
        val size = if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) cursor.getLong(sizeIndex) else null
        val name = if (nameIndex >= 0 && !cursor.isNull(nameIndex)) cursor.getString(nameIndex) else null
        size to name
      } ?: (null to null)
    } catch (_: Exception) {
      null to null
    }

  /**
   * The page's `<input type=file>` accept list, as MIME types for the documents picker. An
   * extension is mapped through the platform table; anything unknown widens to `*`/`*`,
   * which is what a browser does, rather than refusing the pick.
   */
  private fun acceptMimeTypes(acceptTypes: Array<String>?): Array<String> {
    val out = LinkedHashSet<String>()
    for (entry in acceptTypes.orEmpty()) {
      @Suppress("USELESS_CAST")
      val type = (entry as String?)?.trim().orEmpty()
      if (type.isEmpty()) continue
      when {
        type == "*/*" || type == "*" -> return arrayOf("*/*")
        type.startsWith(".") -> {
          val mapped = MimeTypeMap.getSingleton().getMimeTypeFromExtension(type.substring(1).lowercase(Locale.ROOT))
          out.add(mapped ?: "*/*")
        }
        type.count { it == '/' } == 1 -> out.add(type.lowercase(Locale.ROOT))
        else -> out.add("*/*")
      }
      if (out.size >= 16) break
    }
    return if (out.isEmpty()) arrayOf("*/*") else out.toTypedArray()
  }

  private fun launchAuthCustomTab(url: String): Boolean {
    if (HubUrl.parseHubOrigin(url, BuildConfig.DEBUG) !is HubUrl.Result.Valid) return false
    return launchCustomTab(Uri.parse(url))
  }

  private fun launchCustomTab(uri: Uri): Boolean {
    try {
      CustomTabsIntent.Builder().setShowTitle(true).build().launchUrl(this, uri)
      return true
    } catch (_: Exception) {
      // Fall back to a plain browser intent.
    }
    return try {
      startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
      true
    } catch (_: Exception) {
      false
    }
  }

  private fun toast(message: String) {
    Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
  }
}
