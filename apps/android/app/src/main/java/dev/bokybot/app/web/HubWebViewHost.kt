package dev.bokybot.app.web

import android.Manifest
import android.annotation.SuppressLint
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.net.Uri
import android.net.http.SslError
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.lifecycleScope
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.ScriptHandler
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import dev.bokybot.app.AppContainer
import dev.bokybot.app.BuildConfig
import dev.bokybot.app.core.Bridge
import dev.bokybot.app.core.BridgeMessage
import dev.bokybot.app.core.DeepLink
import dev.bokybot.app.core.Hub
import dev.bokybot.app.core.SharePolicy
import dev.bokybot.app.network.ImageUploadNormalizer
import dev.bokybot.app.network.JpegInspector
import dev.bokybot.app.push.ForegroundHub
import dev.bokybot.app.rpc.HubIdentityProbe
import dev.bokybot.app.share.PendingShares
import dev.bokybot.app.share.StagedShare
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * One Hub, in one WebView, locked to that Hub's origin (AA-01): the primary UI of the app.
 *
 * Every Hub feature is the Hub's own live web UI, so a Hub update shows up without a new APK.
 * What the page can do natively goes through the narrow `BokyAndroid` bridge (a
 * [WebViewCompat.addWebMessageListener] pinned by Chromium to the Hub origin, re-checked here for
 * the top frame and the origin) or the WebView's own file/mic/download surfaces, each checked
 * by [WebViewNavigationPolicy]. No `@JavascriptInterface` is ever exposed.
 *
 * The WebView is rebuilt when the active Hub changes: the bridge allowlist, the document-start
 * script and the cookie origin all belong to one Hub.
 */
class HubWebViewHost(
  private val activity: AppCompatActivity,
  private val container: AppContainer,
  private val callbacks: Callbacks,
) {
  /** Activity-owned surfaces (launchers, permission prompts, Custom Tabs, Compose state). */
  interface Callbacks {
    fun openPhoneControls()

    fun startCustomTabSignIn(hub: Hub)

    fun startCustomTabReauth(hub: Hub)

    fun handleAuthCallback(hub: Hub, callbackUrl: String)

    fun openExternal(url: String)

    fun showFileChooser(callback: ValueCallback<Array<Uri>>, params: WebChromeClient.FileChooserParams): Boolean

    fun requestMicrophone(request: PermissionRequest)

    /** The page withdrew a microphone request (navigated away, or the recording was cancelled). */
    fun cancelMicrophone(request: PermissionRequest)

    fun download(hub: Hub, url: String, userAgent: String?, contentDisposition: String?, mimeType: String?)

    fun registerPush(hub: Hub, vapidKey: String, reply: (String) -> Unit)

    fun unregisterPush(hub: Hub)

    fun pinWidget(hub: Hub, botId: String): Boolean

    fun onSessionChanged()

    fun onThemeChanged(bgHex: String, surfaceHex: String, isDark: Boolean)
  }

  enum class PageStatus { IDLE, LOADING, READY, ERROR }

  /** The Hub offered another identity key than the pinned one (or none, or an invalid one). */
  data class KeyChange(val pinnedKeyId: String, val offeredKeyId: String?)

  data class PageState(
    val status: PageStatus = PageStatus.IDLE,
    val hubId: String? = null,
    val tlsError: Boolean = false,
    val crashed: Boolean = false,
    /** Set with [PageStatus.ERROR]: the page was not loaded because the Hub key changed. */
    val keyChanged: KeyChange? = null,
  )

  private val _webView = MutableStateFlow<WebView?>(null)

  /** The WebView for the bound Hub (Compose embeds it), or `null` before a Hub is bound. */
  val webView: StateFlow<WebView?> = _webView.asStateFlow()

  private val _pageState = MutableStateFlow(PageState())
  val pageState: StateFlow<PageState> = _pageState.asStateFlow()

  /** The Hub the current WebView belongs to. */
  var hub: Hub? = null
    private set

  private var replyProxy: JavaScriptReplyProxy? = null
  private var documentStartScript: ScriptHandler? = null

  /** AA-06: the current page said `share.ready`; a new main-frame load clears it. */
  private var shareReady = false
  private var deliveringShare = false

  /** The current page said `hello`: its bridge is listening. A new main-frame load clears it. */
  private var helloSeen = false

  /** A notification/widget deep link waiting for the loading page's `hello`. */
  private var pendingOpen: String? = null

  /** The Hub identity check that gates the next load (see [gatedLoad]). */
  private var gateJob: Job? = null

  private val shareNormalizer = ImageUploadNormalizer()

  /** What went wrong with the main-frame load of [errorUrl], if anything. */
  private enum class LoadError { NONE, HTTP, NETWORK }

  private var loadError = LoadError.NONE
  private var errorUrl: String? = null
  private var lastLoadClean = false
  private var resumed = false
  private var reportedConversationId: String? = null
  private var bridgeConversationReported = false

  private val main = Handler(Looper.getMainLooper())

  /**
   * A sign-in or sign-out inside the single-page Hub UI is a `fetch`, not a navigation, so
   * the cookie is also re-read on a short timer while the app is in front.
   */
  private val sessionPoll =
    object : Runnable {
      override fun run() {
        if (!resumed) return
        if (_pageState.value.status == PageStatus.READY) syncSession(WebViewSessionSync.Phase.PAGE_SETTLED)
        main.postDelayed(this, SESSION_POLL_MS)
      }
    }

  /** A page without a bridge never says `hello`: open the queued deep link by hash instead. */
  private val openFallback =
    Runnable {
      val bound = hub ?: return@Runnable
      val fragment = pendingOpen ?: return@Runnable
      if (helloSeen || _pageState.value.status != PageStatus.READY) return@Runnable
      pendingOpen = null
      _webView.value?.loadUrl(WebViewNavigationPolicy.hubUrl(bound.origin, fragment))
    }

  // ── Lifecycle ───────────────────────────────────────────────────────────────────

  /**
   * Shows [target] (rebuilding the WebView for a different Hub). [fragment] is a validated
   * deep link; for the same Hub it is delivered over the bridge when the page is ready.
   */
  fun bind(target: Hub?, fragment: String? = null) {
    if (target == null) {
      hub?.let { handOff(it) }
      destroyWebView()
      hub = null
      pendingOpen = null
      _pageState.value = PageState()
      return
    }
    val current = hub
    if (current != null && current.id == target.id && current.origin == target.origin && _webView.value != null) {
      hub = target
      if (fragment != null) openFragment(fragment)
      return
    }
    if (current != null) handOff(current)
    destroyWebView()
    hub = target
    pendingOpen = null
    reportedConversationId = null
    bridgeConversationReported = false
    if (resumed) ForegroundHub.enter(target.id, null)
    createWebView(target)
    load(target, fragment)
  }

  /**
   * Leaves [outgoing] before another Hub (or none) is shown: its latest cookie is copied to the
   * native store, then removed from the shared jar (which ignores ports, RFC 6265 §8.5) so the
   * next Hub can neither read nor overwrite it; its next load re-injects the native token.
   */
  private fun handOff(outgoing: Hub) {
    gateJob?.cancel()
    if (_pageState.value.status == PageStatus.READY && _pageState.value.hubId == outgoing.id) {
      syncSession(WebViewSessionSync.Phase.PAGE_SETTLED)
    }
    WebViewSessionSync.handOff(outgoing.id, outgoing.origin, AndroidCookieJar, container.webViewCookieSeen)
    ForegroundHub.leave(outgoing.id)
  }

  fun onResume() {
    resumed = true
    _webView.value?.onResume()
    hub?.let { bound ->
      val activeConversation =
        if (bridgeConversationReported) reportedConversationId else activeConversationOf(_webView.value?.url)
      ForegroundHub.enter(bound.id, activeConversation)
      container.notifier.cancelActivity(bound.id)
      if (activeConversation != null) {
        container.notifier.clearConversation(bound, activeConversation)
      }
    }
    if (_pageState.value.status == PageStatus.READY) syncSession(WebViewSessionSync.Phase.PAGE_SETTLED)
    main.removeCallbacks(sessionPoll)
    main.postDelayed(sessionPoll, SESSION_POLL_MS)
  }

  fun onPause() {
    resumed = false
    main.removeCallbacks(sessionPoll)
    if (_pageState.value.status == PageStatus.READY) syncSession(WebViewSessionSync.Phase.PAGE_SETTLED)
    hub?.let { ForegroundHub.leave(it.id) }
    _webView.value?.onPause()
    try {
      CookieManager.getInstance().flush()
    } catch (_: Exception) {
      // Flushing is best effort; the jar persists on its own schedule too.
    }
  }

  fun destroy() {
    gateJob?.cancel()
    main.removeCallbacksAndMessages(null)
    destroyWebView()
    hub?.let { ForegroundHub.leave(it.id) }
  }

  // ── Navigation ──────────────────────────────────────────────────────────────────

  fun canGoBack(): Boolean = _webView.value?.canGoBack() == true

  fun goBack() {
    _webView.value?.goBack()
  }

  /** Retry from the offline screen: rebuild a crashed WebView, otherwise reload. */
  fun reload() {
    val bound = hub ?: return
    val view = _webView.value
    if (view == null || _pageState.value.crashed) {
      destroyWebView()
      createWebView(bound)
      load(bound, null)
      return
    }
    val current = view.url
    val canReload =
      current != null && !current.startsWith("about:", ignoreCase = true) &&
        WebViewNavigationPolicy.decide(current, bound.origin) == WebViewNavigationPolicy.Decision.STAY
    val fragment = pendingOpen?.also { pendingOpen = null }
    if (canReload && fragment == null) {
      gatedLoad(bound) { it.reload() }
    } else {
      val url = WebViewNavigationPolicy.hubUrl(bound.origin, fragment)
      gatedLoad(bound) { it.loadUrl(url) }
    }
  }

  /**
   * Runs [start] (the actual load) only once a previously pinned Hub has proved its identity
   * ([HubIdentityProbe], `client.hello` only, no credential). Until then nothing is loaded and
   * no cookie is injected, so neither the injected `boky_session` nor one the page set itself
   * can reach a different Hub at the same origin. A key mismatch shows the key-changed screen;
   * an unreachable Hub shows the offline screen (Retry runs the check again).
   */
  private fun gatedLoad(target: Hub, start: (WebView) -> Unit) {
    gateJob?.cancel()
    resetLoadError()
    _pageState.value = PageState(PageStatus.LOADING, target.id)
    gateJob =
      activity.lifecycleScope.launch {
        val verdict =
          try {
            withContext(Dispatchers.IO) { container.hubIdentityProbe.verify(target) }
          } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
          } catch (_: Exception) {
            HubIdentityProbe.Result.Unreachable
          }
        if (hub?.id != target.id) return@launch
        val view = _webView.value ?: return@launch
        when (verdict) {
          HubIdentityProbe.Result.NotPinned, HubIdentityProbe.Result.Verified -> {
            syncSession(WebViewSessionSync.Phase.BEFORE_LOAD)
            resetLoadError()
            _pageState.value = PageState(PageStatus.LOADING, target.id)
            start(view)
          }
          is HubIdentityProbe.Result.Mismatch -> showKeyChanged(target, verdict.pinnedKeyId, verdict.offeredKeyId)
          HubIdentityProbe.Result.Unreachable -> {
            lastLoadClean = false
            _pageState.value = PageState(PageStatus.ERROR, target.id)
          }
        }
      }
  }

  /**
   * The Hub's identity no longer matches its pin (seen by the load gate or by the background
   * connection): the page is unloaded, so it sends nothing more, and the key-changed screen is
   * shown with Phone Controls (to review and trust the new key) and Switch Hub.
   */
  fun showKeyChanged(target: Hub, pinnedKeyId: String, offeredKeyId: String?) {
    if (hub?.id != target.id) return
    gateJob?.cancel()
    replyProxy = null
    helloSeen = false
    shareReady = false
    lastLoadClean = false
    _webView.value?.let { view ->
      view.stopLoading()
      view.loadUrl("about:blank")
    }
    _pageState.value = PageState(PageStatus.ERROR, target.id, keyChanged = KeyChange(pinnedKeyId, offeredKeyId))
  }

  /**
   * A notification, widget or shortcut tap for the loaded Hub (AA-04): the page gets `open`
   * over the bridge so it keeps its state; without a ready bridge the fragment rides on the
   * URL hash, which is how the first load opens it.
   */
  fun openFragment(fragment: String) {
    if (!DeepLink.valid(fragment)) return
    val bound = hub ?: return
    DeepLink.conversationOf(fragment)?.let { container.notifier.clearConversation(bound, it) }
    val json = Bridge.openForFragment(fragment)
    val proxy = replyProxy
    val status = _pageState.value.status
    when {
      // The loaded page's bridge said hello: it opens the chat and keeps its state.
      json != null && proxy != null && helloSeen && status == PageStatus.READY && post(proxy, json) -> Unit
      // A page is loading (or the gate is checking the Hub): deliver after its `hello`.
      status == PageStatus.LOADING -> pendingOpen = fragment
      // Offline or key-changed: nothing loads now; Retry opens it.
      status == PageStatus.ERROR || _webView.value == null -> pendingOpen = fragment
      // A verified page without a bridge: same-origin navigation by hash.
      else -> _webView.value?.loadUrl(WebViewNavigationPolicy.hubUrl(bound.origin, fragment))
    }
  }

  /** Sends a queued deep link once the new page's bridge is listening. */
  private fun flushPendingOpen(proxy: JavaScriptReplyProxy) {
    val fragment = pendingOpen ?: return
    val json = Bridge.openForFragment(fragment)
    if (json == null) {
      pendingOpen = null
      return
    }
    if (post(proxy, json)) pendingOpen = null
  }

  // ── Session (sign in once) ──────────────────────────────────────────────────────

  /** After a PKCE Custom Tab sign-in: give the page the same session and reload it. */
  fun injectSessionAndReload(target: Hub, token: String) {
    if (!WebViewSessionSync.injectCookie(token, target.origin, AndroidCookieJar)) return
    if (hub?.id == target.id) reload()
  }

  /** After the native Sign out: drop the cookie too and show the Hub's sign-in page. */
  fun clearSessionAndReload(target: Hub) {
    // The cookie must really be gone; one retry covers a provider that was mid-update. If it
    // still lingers, AppContainer refuses to adopt that signed-out token again.
    if (!WebViewSessionSync.clearCookie(target.origin, AndroidCookieJar)) {
      WebViewSessionSync.clearCookie(target.origin, AndroidCookieJar)
    }
    container.webViewCookieSeen.setCookieSeen(target.id, false)
    // Drafts, caches and other page storage of the signed-out account go too, and so does a
    // share that was waiting for that account's chat.
    try {
      WebStorage.getInstance().deleteOrigin(target.origin)
    } catch (_: Exception) {
      // No storage for that origin.
    }
    PendingShares.drop(target.id)
    if (hub?.id == target.id && _webView.value != null) {
      pendingOpen = null
      val url = WebViewNavigationPolicy.hubUrl(target.origin)
      gatedLoad(target) { it.loadUrl(url) }
    }
  }

  private fun syncSession(phase: WebViewSessionSync.Phase, cleanLoad: Boolean = lastLoadClean) {
    val bound = hub ?: return
    val action =
      WebViewSessionSync.sync(
        phase = phase,
        hubId = bound.id,
        origin = bound.origin,
        storedToken = container.secretStore.getSessionToken(bound.id),
        jar = AndroidCookieJar,
        seen = container.webViewCookieSeen,
        effects = container.webViewSessionEffects,
        cleanLoad = cleanLoad,
      )
    if (action is WebViewSessionSync.Action.StoreToken || action == WebViewSessionSync.Action.ClearToken) {
      callbacks.onSessionChanged()
    }
  }

  // ── Share (AA-06) ───────────────────────────────────────────────────────────────

  /**
   * Hands the staged share for this Hub to the page once it says `share.ready`. Reading up to
   * 24 MiB and base64-encoding it is io work; only the finished message reaches the WebView.
   */
  fun deliverShareIfReady() {
    if (!shareReady || deliveringShare) return
    val bound = hub ?: return
    val pending = PendingShares.peek(bound.id) ?: return
    deliveringShare = true
    activity.lifecycleScope.launch {
      val json = withContext(Dispatchers.IO) { buildShareMessage(pending) }
      deliveringShare = false
      if (hub?.id != bound.id) return@launch
      if (json == null) {
        PendingShares.delivered(bound.id, pending)
        return@launch
      }
      val proxy = replyProxy
      if (proxy == null || !shareReady) return@launch
      if (post(proxy, json)) PendingShares.delivered(bound.id, pending)
    }
  }

  private fun buildShareMessage(pending: StagedShare): String? {
    val files = ArrayList<SharePolicy.OutFile>(pending.files.size)
    var total = 0L
    for (shared in pending.files) {
      try {
        val file = File(shared.path)
        if (!file.isFile) continue
        if (SharePolicy.sizeDecision(file.length(), total) == SharePolicy.SizeDecision.SKIP) continue
        val bytes = repairJpeg(file.readBytes())
        // Checked again: a repaired JPEG is re-encoded and can be larger than the original.
        if (SharePolicy.sizeDecision(bytes.size.toLong(), total) == SharePolicy.SizeDecision.SKIP) continue
        total += bytes.size
        files.add(SharePolicy.OutFile(shared.name, shared.mime, bytes))
      } catch (_: Exception) {
        // A file the expiry already deleted is simply left out of the message.
      }
    }
    if (pending.text == null && files.isEmpty()) return null
    return SharePolicy.message(pending.text, files)
  }

  /** A shared JPEG without its `FF D9` end marker is repaired, like a picked one. */
  private fun repairJpeg(bytes: ByteArray): ByteArray =
    if (JpegInspector.needsRepair(bytes)) shareNormalizer.normalizeIfNeeded(bytes) else bytes

  // ── WebView construction ────────────────────────────────────────────────────────

  @SuppressLint("SetJavaScriptEnabled")
  private fun createWebView(target: Hub) {
    WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
    val view = WebView(activity)
    view.layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
    view.settings.apply {
      javaScriptEnabled = true
      domStorageEnabled = true
      @Suppress("DEPRECATION")
      databaseEnabled = true
      mediaPlaybackRequiresUserGesture = false
      allowFileAccess = false
      // Needed for the page to read the documents the file chooser returns (content://).
      allowContentAccess = true
      @Suppress("DEPRECATION")
      allowFileAccessFromFileURLs = false
      @Suppress("DEPRECATION")
      allowUniversalAccessFromFileURLs = false
      mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
      // target=_blank and window.open become a normal navigation, which the client below
      // keeps in the WebView (same origin) or sends to the browser (anything else).
      setSupportMultipleWindows(false)
      javaScriptCanOpenWindowsAutomatically = false
      safeBrowsingEnabled = true
      setGeolocationEnabled(false)
    }
    // The UI has its own light/dark mode; algorithmic darkening would invert it.
    if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) {
      WebSettingsCompat.setAlgorithmicDarkeningAllowed(view.settings, false)
    }
    // Passkeys inside the WebView (Credential Manager), for the app's own Hub page.
    if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_AUTHENTICATION)) {
      WebSettingsCompat.setWebAuthenticationSupport(view.settings, WebSettingsCompat.WEB_AUTHENTICATION_SUPPORT_FOR_APP)
    }
    CookieManager.getInstance().setAcceptCookie(true)
    CookieManager.getInstance().setAcceptThirdPartyCookies(view, false)
    // Keep the WebView opaque and matched to the Hub UI's `--bg` token so Chromium skips
    // per-frame alpha compositing over the Compose layer and never flashes a mismatched
    // wallpaper tint while resizing for the keyboard.
    val night =
      activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK ==
        Configuration.UI_MODE_NIGHT_YES
    view.setBackgroundColor(surfaceBackgroundColor(night))
    // WebViewInsetContainer pads the host container by system bars, cutouts, and settled IME
    // height; the WebView itself must not apply the same insets a second time.
    ViewCompat.setOnApplyWindowInsetsListener(view) { _, _ -> WindowInsetsCompat.CONSUMED }
    view.webViewClient = client
    view.webChromeClient = chrome
    view.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
      val bound = hub ?: return@setDownloadListener
      if (!WebViewNavigationPolicy.downloadAllowed(url, bound.origin)) return@setDownloadListener
      callbacks.download(bound, url, userAgent, contentDisposition, mimeType)
    }
    installBridge(view, target)
    _webView.value = view
  }

  private fun load(target: Hub, fragment: String?) {
    if (_webView.value == null) return
    val valid = fragment?.takeIf { DeepLink.valid(it) }
    valid?.let { DeepLink.conversationOf(it) }?.let { container.notifier.clearConversation(target, it) }
    val url = WebViewNavigationPolicy.hubUrl(target.origin, valid)
    gatedLoad(target) { it.loadUrl(url) }
  }

  private fun resetLoadError() {
    errorUrl = null
    loadError = LoadError.NONE
  }

  private fun destroyWebView() {
    val view = _webView.value ?: return
    _webView.value = null
    replyProxy = null
    shareReady = false
    helloSeen = false
    try {
      documentStartScript?.remove()
    } catch (_: Exception) {
      // The script dies with the WebView anyway.
    }
    documentStartScript = null
    if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
      try {
        WebViewCompat.removeWebMessageListener(view, Bridge.NAME)
      } catch (_: Exception) {
        // The listener was never added; nothing to remove.
      }
    }
    try {
      view.stopLoading()
      (view.parent as? ViewGroup)?.removeView(view)
      view.destroy()
    } catch (_: Exception) {
      // A WebView whose renderer is gone can throw here; it is unreachable either way.
    }
  }

  // ── Bridge ──────────────────────────────────────────────────────────────────────

  private fun installBridge(view: WebView, target: Hub) {
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
    val allowed = setOf(target.origin)
    try {
      WebViewCompat.addWebMessageListener(view, Bridge.NAME, allowed) { source, message, sourceOrigin, isMainFrame, proxy ->
        try {
          onBridgeMessage(target, source.url, message, sourceOrigin, isMainFrame, proxy)
        } catch (_: Exception) {
          // A page message is untrusted input and must never take the shell down.
        } catch (_: StackOverflowError) {
          // `org.json` is recursive; Bridge.parse guards the depth, this is the backstop.
        }
      }
    } catch (_: IllegalArgumentException) {
      // A missing bridge is safer than a bridge that answers the wrong page.
      return
    }
    if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
      documentStartScript =
        try {
          WebViewCompat.addDocumentStartJavaScript(view, Bridge.DOCUMENT_START_SCRIPT, allowed)
        } catch (_: Exception) {
          null
        }
    }
  }

  private fun onBridgeMessage(
    target: Hub,
    currentUrl: String?,
    message: WebMessageCompat,
    sourceOrigin: Uri,
    isMainFrame: Boolean,
    proxy: JavaScriptReplyProxy,
  ) {
    if (hub?.id != target.id) return
    if (_pageState.value.keyChanged != null) return
    if (!WebViewNavigationPolicy.bridgeMessageAllowed(sourceOrigin.toString(), target.origin, isMainFrame, currentUrl)) return
    // An ArrayBuffer arrives with a non-string type; only the page's string messages are known.
    if (message.type != WebMessageCompat.TYPE_STRING) return
    val data = message.data ?: return
    replyProxy = proxy
    when (val parsed = Bridge.parse(data)) {
      BridgeMessage.Hello -> {
        helloSeen = true
        post(proxy, Bridge.helloReply())
        flushPendingOpen(proxy)
      }
      BridgeMessage.Signin -> callbacks.startCustomTabSignIn(target)
      BridgeMessage.Reauth -> callbacks.startCustomTabReauth(target)
      is BridgeMessage.PushRegister ->
        callbacks.registerPush(target, parsed.vapidKey) { reply ->
          main.post {
            val current = replyProxy
            if (hub?.id == target.id && current != null) post(current, reply)
          }
        }
      BridgeMessage.PushUnregister -> {
        callbacks.unregisterPush(target)
        post(proxy, Bridge.pushUnregistered())
      }
      is BridgeMessage.Bots ->
        activity.lifecycleScope.launch(Dispatchers.IO) { container.cacheBotsFromWebView(target, parsed.bots) }
      is BridgeMessage.WidgetPin -> post(proxy, Bridge.widgetResult(callbacks.pinWidget(target, parsed.botId)))
      BridgeMessage.ShareReady -> {
        shareReady = true
        deliverShareIfReady()
      }
      BridgeMessage.PhoneControlsOpen -> callbacks.openPhoneControls()
      is BridgeMessage.ThemeChanged ->
        main.post { callbacks.onThemeChanged(parsed.bgHex, parsed.surfaceHex, parsed.isDark) }
      is BridgeMessage.ConversationActive -> {
        main.post {
          if (hub?.id != target.id) return@post
          bridgeConversationReported = true
          reportedConversationId = parsed.conversationId
          if (resumed) {
            ForegroundHub.setActiveConversation(target.id, parsed.conversationId)
            if (parsed.conversationId != null) {
              container.notifier.clearConversation(target, parsed.conversationId)
            }
          }
        }
      }
      is BridgeMessage.NotificationsClear -> {
        main.post {
          if (hub?.id != target.id) return@post
          parsed.approvalId?.let { container.notifier.clearApproval(target, "approval:$it") }
          parsed.secretRequestId?.let { container.notifier.clearApproval(target, "secret:$it") }
          parsed.browserHelpId?.let { container.notifier.clearApproval(target, "browser_help:$it") }
          parsed.desktopHelpId?.let { container.notifier.clearApproval(target, "desktop_help:$it") }
          if (parsed.conversationId != null && parsed.scope != "approval") {
            container.notifier.clearConversation(
              target,
              parsed.conversationId,
              includeApprovals = parsed.scope == "all",
            )
          }
        }
      }
      BridgeMessage.Unknown, BridgeMessage.Invalid -> Unit
    }
  }

  /** Delivers the outcome of a Custom Tab step-up passkey check back to the active Hub page. */
  fun deliverReauthResult(hubId: String, ok: Boolean, reason: String? = null) {
    main.post {
      val current = replyProxy
      if (hub?.id == hubId && current != null) {
        post(current, Bridge.reauthResult(ok, reason))
      }
    }
  }

  private fun post(proxy: JavaScriptReplyProxy, json: String): Boolean {
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return false
    return try {
      proxy.postMessage(json)
      true
    } catch (_: Exception) {
      if (replyProxy === proxy) replyProxy = null
      false
    }
  }

  private fun activeConversationOf(url: String?): String? {
    val fragment = url?.substringAfter('#', missingDelimiterValue = "")?.takeIf { it.isNotEmpty() } ?: return null
    return if (DeepLink.valid(fragment)) DeepLink.conversationOf(fragment) else null
  }

  // ── Clients ─────────────────────────────────────────────────────────────────────

  private val client =
    object : WebViewClient() {
      override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
        val bound = hub ?: return true
        val url = request.url?.toString()
        return when (WebViewNavigationPolicy.decide(url, bound.origin, request.isForMainFrame)) {
          WebViewNavigationPolicy.Decision.STAY -> false
          WebViewNavigationPolicy.Decision.EXTERNAL -> {
            url?.let { callbacks.openExternal(it) }
            true
          }
          WebViewNavigationPolicy.Decision.AUTH_CALLBACK -> {
            url?.let { callbacks.handleAuthCallback(bound, it) }
            true
          }
          WebViewNavigationPolicy.Decision.BLOCK -> true
        }
      }

      override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
        val bound = hub ?: return
        if (url == null || url.startsWith("about:", ignoreCase = true)) return
        if (_pageState.value.keyChanged != null) {
          // Nothing may load for a Hub whose identity no longer matches its pin.
          view.stopLoading()
          return
        }
        // AA-06: a page load is a new page; it must say `share.ready` again before a share,
        // and `hello` again before a deep link: the previous page's reply proxy is dead.
        shareReady = false
        helloSeen = false
        replyProxy = null
        reportedConversationId = null
        bridgeConversationReported = false
        val decision = WebViewNavigationPolicy.decide(url, bound.origin)
        if (decision != WebViewNavigationPolicy.Decision.STAY) {
          // Defensive: a redirect the override above did not see must not load here.
          view.stopLoading()
          if (decision == WebViewNavigationPolicy.Decision.EXTERNAL) callbacks.openExternal(url)
          return
        }
        // An HTTP or network error can be reported before the page starts; keep it for the
        // URL it belongs to, forget it for any other.
        if (errorUrl != url) {
          errorUrl = null
          loadError = LoadError.NONE
        }
        if (loadError != LoadError.NETWORK && _pageState.value.status != PageStatus.READY) {
          _pageState.value = PageState(PageStatus.LOADING, bound.id)
        }
      }

      override fun onPageFinished(view: WebView, url: String?) {
        val bound = hub ?: return
        if (url == null || url.startsWith("about:", ignoreCase = true)) return
        if (_pageState.value.keyChanged != null) return
        if (WebViewNavigationPolicy.decide(url, bound.origin) != WebViewNavigationPolicy.Decision.STAY) return
        val error = if (errorUrl == null || errorUrl == url) loadError else LoadError.NONE
        errorUrl = null
        loadError = LoadError.NONE
        when (error) {
          LoadError.NETWORK -> {
            lastLoadClean = false
            _pageState.value = PageState(PageStatus.ERROR, bound.id, tlsError = _pageState.value.tlsError)
          }
          LoadError.HTTP -> {
            // The Hub's (or a proxy's) error page is shown, but it is not a clean load: a 502
            // must never be read as "the session cookie is gone, sign out".
            lastLoadClean = false
            _pageState.value = PageState(PageStatus.READY, bound.id)
          }
          LoadError.NONE -> {
            lastLoadClean = true
            _pageState.value = PageState(PageStatus.READY, bound.id)
            syncSession(WebViewSessionSync.Phase.PAGE_SETTLED, cleanLoad = true)
            if (resumed) {
              val activeConversation =
                if (bridgeConversationReported) reportedConversationId else activeConversationOf(url)
              ForegroundHub.setActiveConversation(bound.id, activeConversation)
              if (activeConversation != null) container.notifier.clearConversation(bound, activeConversation)
            }
            if (pendingOpen != null) {
              main.removeCallbacks(openFallback)
              main.postDelayed(openFallback, HELLO_GRACE_MS)
            }
          }
        }
      }

      override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
        val bound = hub ?: return
        if (url == null || !resumed) return
        // When the Hub UI reports the exact resolved conversation via `conversation.active`,
        // keep that authoritative value (covers `#chats&bot=...` and `#tasks&task=...`).
        // Fall back to URL hash parsing for older Hubs before the bridge message arrives.
        if (!bridgeConversationReported) {
          val conversationId = activeConversationOf(url)
          ForegroundHub.setActiveConversation(bound.id, conversationId)
          if (conversationId != null) container.notifier.clearConversation(bound, conversationId)
        }
        if (_pageState.value.status == PageStatus.READY) syncSession(WebViewSessionSync.Phase.PAGE_SETTLED)
      }

      override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
        if (!request.isForMainFrame) return
        if (_pageState.value.keyChanged != null) return
        val bound = hub ?: return
        errorUrl = request.url?.toString()
        loadError = LoadError.NETWORK
        lastLoadClean = false
        _pageState.value = PageState(PageStatus.ERROR, bound.id)
      }

      override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, errorResponse: WebResourceResponse) {
        if (!request.isForMainFrame) return
        if (_pageState.value.keyChanged != null) return
        if (loadError == LoadError.NETWORK) return
        errorUrl = request.url?.toString()
        loadError = LoadError.HTTP
        lastLoadClean = false
      }

      override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
        // Never proceed: a wrong certificate on the Hub is exactly the case to refuse.
        handler.cancel()
        val bound = hub ?: return
        if (_pageState.value.keyChanged != null) return
        val url = error.url
        if (url != null && WebViewNavigationPolicy.decide(url, bound.origin) != WebViewNavigationPolicy.Decision.STAY) return
        errorUrl = url
        loadError = LoadError.NETWORK
        lastLoadClean = false
        _pageState.value = PageState(PageStatus.ERROR, bound.id, tlsError = true)
      }

      override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        // The WebView is unusable; it is rebuilt on Retry. Returning true keeps the app alive.
        val bound = hub
        if (_webView.value === view) {
          _webView.value = null
          replyProxy = null
          try {
            (view.parent as? ViewGroup)?.removeView(view)
            view.destroy()
          } catch (_: Exception) {
            // Already gone.
          }
        }
        lastLoadClean = false
        _pageState.value = PageState(PageStatus.ERROR, bound?.id, crashed = true)
        return true
      }
    }

  private val chrome =
    object : WebChromeClient() {
      override fun onShowFileChooser(
        view: WebView,
        callback: ValueCallback<Array<Uri>>,
        params: FileChooserParams,
      ): Boolean = callbacks.showFileChooser(callback, params)

      override fun onPermissionRequest(request: PermissionRequest) {
        val bound = hub
        val origin = request.origin?.toString()
        if (bound == null ||
          !WebViewNavigationPolicy.audioCaptureAllowed(origin, bound.origin, request.resources.toList())
        ) {
          request.deny()
          return
        }
        if (ContextCompat.checkSelfPermission(activity, Manifest.permission.RECORD_AUDIO) ==
          PackageManager.PERMISSION_GRANTED
        ) {
          request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
        } else {
          callbacks.requestMicrophone(request)
        }
      }

      // Voice dictation: a request the page gave up on must not be answered later (a stale
      // grant would be an error); the activity forgets it.
      override fun onPermissionRequestCanceled(request: PermissionRequest) {
        callbacks.cancelMicrophone(request)
      }
    }

  companion object {
    private const val SESSION_POLL_MS = 4_000L

    /** How long a loaded page has to say `hello` before a queued deep link uses the URL hash. */
    private const val HELLO_GRACE_MS = 3_000L

    /** Matches `packages/ui/src/styles.css` `--bg` in light and dark themes (fully opaque). */
    const val LIGHT_SURFACE_BG: Int = 0xFFFAFAF9.toInt()
    const val DARK_SURFACE_BG: Int = 0xFF111110.toInt()

    fun surfaceBackgroundColor(darkTheme: Boolean): Int =
      if (darkTheme) DARK_SURFACE_BG else LIGHT_SURFACE_BG
  }
}
