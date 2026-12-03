package dev.bokybot.app

import android.Manifest
import android.annotation.SuppressLint
import android.appwidget.AppWidgetManager
import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.content.ContextCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import dev.bokybot.app.core.BotCache
import dev.bokybot.app.core.BotInfo
import dev.bokybot.app.core.Bridge
import dev.bokybot.app.core.BridgeMessage
import dev.bokybot.app.core.DeepLink
import dev.bokybot.app.core.Hub
import dev.bokybot.app.core.HubStore
import dev.bokybot.app.core.HubUrl
import dev.bokybot.app.core.Login
import dev.bokybot.app.core.SharePolicy
import dev.bokybot.app.push.ForegroundHub
import dev.bokybot.app.push.Notifier
import dev.bokybot.app.push.PushBridge
import dev.bokybot.app.push.PushRegistry
import dev.bokybot.app.share.PendingShares
import dev.bokybot.app.share.StagedShare
import dev.bokybot.app.widget.BotShortcuts
import dev.bokybot.app.widget.FavouriteBotWidget
import dev.bokybot.app.widget.WidgetPinReceiver
import dev.bokybot.app.widget.WidgetStores
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/**
 * One Hub, in one WebView, locked to that Hub's origin (AA-01).
 *
 * The page is the Hub's own UI, so everything it can do natively goes through the narrow
 * `BokyAndroid` bridge or the WebView's own file/mic/download surfaces, each of which is
 * checked against [HubUrl.isSameOrigin] and the Hub's origin. A URL that is not this Hub's
 * origin is never loaded here; links open in the browser, and other schemes are refused.
 */
class HubActivity : AppCompatActivity() {
  companion object {
    const val EXTRA_HUB_ID = "dev.bokybot.app.extra.HUB_ID"
    const val EXTRA_SIGN_IN = "dev.bokybot.app.extra.SIGN_IN"
    const val EXTRA_CALLBACK = "dev.bokybot.app.extra.CALLBACK"

    /** A deep-link fragment for AA-02: `chats&conversation=<id>` or `chats&bot=<id>`. */
    const val EXTRA_FRAGMENT = "dev.bokybot.app.extra.FRAGMENT"

    /**
     * AA-06: the Hub has a staged share in `PendingShares`. Only a flag travels: the share's
     * bytes stay in the holder, because an intent is capped at 1 MiB.
     */
    const val EXTRA_SHARE = "dev.bokybot.app.extra.SHARE"

    private const val EXCHANGE_TIMEOUT_MS = 10_000
    private const val EXCHANGE_MAX_BYTES = 16 * 1024
    private const val KEY_PENDING_STATE = "pending.state"
    private const val KEY_PENDING_VERIFIER = "pending.verifier"
    private const val KEY_PENDING_STARTED = "pending.started"
    private const val KEY_NOTIFICATION_ASKED = "notifications.asked"
    private const val PUSH_REGISTER_TIMEOUT_MS = 30_000L
  }

  private lateinit var store: HubStore
  private lateinit var hub: Hub
  private lateinit var botCache: BotCache
  private lateinit var root: View
  private lateinit var webView: WebView
  private lateinit var errorView: View
  private lateinit var errorTitle: TextView
  private lateinit var errorBody: TextView
  private lateinit var pendingStore: PendingSignIn
  private lateinit var downloader: Downloader

  private var pendingLogin: PendingLogin? = null
  private var replyProxy: JavaScriptReplyProxy? = null
  private var fileCallback: ValueCallback<Array<Uri>>? = null
  private var micRequest: PermissionRequest? = null
  private var pendingDownload: PendingDownload? = null
  private var pushPermissionWait: ((Boolean) -> Unit)? = null

  /** AA-06: the current page said `share.ready`; a new main-frame load clears it. */
  private var shareReady = false

  /** One delivery at a time: reading a 24 MiB share and building its base64 takes a moment. */
  private var deliveringShare = false

  /** The strong reference behind [PushBridge]'s weak one, while a registration is pending. */
  private var pushCallback: ((String) -> Unit)? = null

  /** Each pin request gets its own callback PendingIntent; see [pinWidget]. */
  private val pinRequests = AtomicInteger(0xD0)

  private val io = Executors.newSingleThreadExecutor()
  private val main = Handler(Looper.getMainLooper())

  /** A registration with no endpoint after [PUSH_REGISTER_TIMEOUT_MS] fails instead of hanging. */
  private val pushTimeout =
    Runnable {
      if (!PushBridge.hasPending(hub.id)) return@Runnable
      PushBridge.complete(hub.id, Bridge.pushError("failed"))
      pushCallback = null
    }

  private data class PendingLogin(val state: String, val verifier: String, val startedAt: Long)

  private data class PendingDownload(
    val url: String,
    val userAgent: String?,
    val contentDisposition: String?,
    val mimeType: String?,
  )

  private val pickFiles =
    registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
      finishFileChooser(if (uris.isNullOrEmpty()) null else uris.toTypedArray())
    }

  private val pickFile =
    registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
      finishFileChooser(if (uri == null) null else arrayOf(uri))
    }

  private val micPermission =
    registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      val request = micRequest
      micRequest = null
      if (request == null) return@registerForActivityResult
      if (granted) {
        request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
      } else {
        request.deny()
      }
    }

  private val storagePermission =
    registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      val download = pendingDownload
      pendingDownload = null
      if (download == null) return@registerForActivityResult
      if (granted) {
        startDownload(download, publicDownloads = true)
      } else {
        toast(getString(R.string.download_needs_storage))
        startDownload(download, publicDownloads = false)
      }
    }

  private val notificationPermission =
    registerForActivityResult(ActivityResultContracts.RequestPermission()) {
      // The download runs either way; only the progress and result notices are affected.
    }

  /** AA-04: `push.register` waits for this answer before it touches a distributor. */
  private val pushPermission =
    registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      val wait = pushPermissionWait
      pushPermissionWait = null
      wait?.invoke(granted)
    }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
    setContentView(R.layout.activity_hub)
    root = findViewById(R.id.root)
    Insets.applyEdgeToEdge(this, root)

    store = HubStore(PrefsKeyValue(this), BuildConfig.DEBUG)
    val hubId = intent.getStringExtra(EXTRA_HUB_ID)
    val found = hubId?.let { id -> store.list().firstOrNull { it.id == id } }
    if (found == null) {
      finish()
      return
    }
    hub = found
    botCache = WidgetStores.bots(this)
    store.setLastOpened(hub.id)
    pendingStore = PendingSignIn(this)
    downloader = Downloader(this, hub.origin, BuildConfig.DEBUG)

    val savedState = savedInstanceState
    val state = savedState?.getString(KEY_PENDING_STATE)
    val verifier = savedState?.getString(KEY_PENDING_VERIFIER)
    pendingLogin =
      if (state != null && verifier != null) {
        PendingLogin(state, verifier, savedState.getLong(KEY_PENDING_STARTED))
      } else {
        pendingStore.read(hub.id)?.let { attempt ->
          PendingLogin(attempt.state, attempt.verifier, attempt.startedAt)
        }
      }

    setupWebView()
    installBridge()
    load()
    handleIntent(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    // A widget, shortcut or notification tap reuses this singleTop activity (Sol, AA-05
    // review). Another Hub needs its own WebView, cookie origin and bridge allowlist, so the
    // activity is rebuilt for it; the same Hub just navigates.
    val target = intent.getStringExtra(EXTRA_HUB_ID)
    if (target != null && target != hub.id) {
      // The pending sign-in belongs to this Hub; it stays in `pendingStore` under this Hub's
      // id, so it must not be carried into the other Hub's saved state.
      pendingLogin = null
      setIntent(intent)
      recreate()
      return
    }
    setIntent(intent)
    handleIntent(intent)
  }

  override fun onSaveInstanceState(outState: Bundle) {
    super.onSaveInstanceState(outState)
    pendingLogin?.let {
      outState.putString(KEY_PENDING_STATE, it.state)
      outState.putString(KEY_PENDING_VERIFIER, it.verifier)
      outState.putLong(KEY_PENDING_STARTED, it.startedAt)
    }
  }

  override fun onResume() {
    super.onResume()
    if (::hub.isInitialized) ForegroundHub.enter(hub.id)
    if (::webView.isInitialized) webView.onResume()
  }

  override fun onPause() {
    if (::hub.isInitialized) {
      ForegroundHub.leave(hub.id)
      wipeWidgetCacheIfSignedOut()
    }
    if (::webView.isInitialized) webView.onPause()
    super.onPause()
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    if (::root.isInitialized) Insets.applyBarAppearance(this, root)
  }

  override fun onDestroy() {
    if (::hub.isInitialized) {
      ForegroundHub.leave(hub.id)
      PushBridge.clear(hub.id)
      pushCallback = null
    }
    io.shutdownNow()
    if (::downloader.isInitialized) downloader.shutdown()
    main.removeCallbacks(pushTimeout)
    main.removeCallbacksAndMessages(null)
    finishFileChooser(null)
    micRequest?.deny()
    micRequest = null
    pushPermissionWait = null
    replyProxy = null
    if (::webView.isInitialized) {
      if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
        try {
          WebViewCompat.removeWebMessageListener(webView, Bridge.NAME)
        } catch (_: IllegalArgumentException) {
          // The listener was never added; nothing to remove.
        }
      }
      (webView.parent as? ViewGroup)?.removeView(webView)
      webView.destroy()
    }
    super.onDestroy()
  }

  private fun load() {
    val fragment = intent.getStringExtra(EXTRA_FRAGMENT)?.takeIf { DeepLink.valid(it) }
    // `load` consumes the first fragment; a later tap delivers it through onNewIntent.
    intent.removeExtra(EXTRA_FRAGMENT)
    val conversationId = fragment?.let { DeepLink.conversationOf(it) }
    if (conversationId != null) Notifier(this).clearConversation(hub, conversationId)
    val base = hub.origin + "/"
    webView.loadUrl(if (fragment != null) "$base#$fragment" else base)
  }

  private fun handleIntent(callbackIntent: Intent?) {
    if (callbackIntent == null) return
    if (callbackIntent.getBooleanExtra(EXTRA_SHARE, false)) {
      callbackIntent.removeExtra(EXTRA_SHARE)
      deliverShare()
      return
    }
    val callback = callbackIntent.getStringExtra(EXTRA_CALLBACK)
    if (callback != null) {
      callbackIntent.removeExtra(EXTRA_CALLBACK)
      handleCallback(callback)
      return
    }
    val fragment = callbackIntent.getStringExtra(EXTRA_FRAGMENT)
    if (fragment != null) {
      callbackIntent.removeExtra(EXTRA_FRAGMENT)
      openFragment(fragment)
      return
    }
    if (callbackIntent.getBooleanExtra(EXTRA_SIGN_IN, false)) {
      callbackIntent.removeExtra(EXTRA_SIGN_IN)
      startSignIn()
    }
  }

  /**
   * A notification tap for a page that is already loaded (AA-04): the page gets `open` over
   * the bridge instead of a reload, so the WebView keeps its state. Without a page or a bridge,
   * the fragment rides on the URL, which is how the first load opens it.
   */
  private fun openFragment(fragment: String) {
    if (!DeepLink.valid(fragment)) return
    val conversationId = DeepLink.conversationOf(fragment)
    val botId = DeepLink.botOf(fragment)
    if (conversationId != null) Notifier(this).clearConversation(hub, conversationId)
    // A widget or shortcut (AA-05) names a bot; a notification (AA-04) a conversation.
    val json =
      when {
        conversationId != null -> Bridge.open(conversationId = conversationId)
        botId != null -> Bridge.open(botId = botId)
        else -> null
      }
    val proxy = replyProxy
    if (json != null && proxy != null) {
      post(proxy, json)
      return
    }
    val base = hub.origin + "/"
    webView.loadUrl("$base#$fragment")
  }

  @SuppressLint("SetJavaScriptEnabled")
  private fun setupWebView() {
    webView = findViewById(R.id.web)
    errorView = findViewById(R.id.error)
    errorTitle = findViewById(R.id.error_title)
    errorBody = findViewById(R.id.error_body)

    webView.settings.apply {
      javaScriptEnabled = true
      domStorageEnabled = true
      allowFileAccess = false
      allowContentAccess = false
      mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
      setSupportMultipleWindows(false)
      javaScriptCanOpenWindowsAutomatically = false
      safeBrowsingEnabled = true
      mediaPlaybackRequiresUserGesture = true
      // The UI has its own light/dark mode; algorithmic darkening would invert it.
      if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) {
        WebSettingsCompat.setAlgorithmicDarkeningAllowed(this, false)
      }
    }
    CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false)
    // Keep the theme's surface behind the page until it paints its first frame.
    webView.setBackgroundColor(Color.TRANSPARENT)

    webView.webViewClient = client
    webView.webChromeClient = chrome
    webView.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
      startDownload(url, userAgent, contentDisposition, mimeType)
    }

    findViewById<View>(R.id.error_retry).setOnClickListener {
      showContent()
      webView.reload()
    }
    findViewById<View>(R.id.error_hubs).setOnClickListener { openHubList() }

    onBackPressedDispatcher.addCallback(
      this,
      object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() {
          if (webView.canGoBack()) {
            webView.goBack()
          } else {
            openHubList()
          }
        }
      },
    )
  }

  private fun installBridge() {
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
    try {
      WebViewCompat.addWebMessageListener(webView, Bridge.NAME, setOf(hub.origin)) {
        _,
        message,
        sourceOrigin,
        isMainFrame,
        proxy,
        ->
        try {
          if (!isMainFrame) return@addWebMessageListener
          // An ArrayBuffer arrives here as a `data` that is not a String; reading it as a
          // message is what crashed the shell. Only the page's string messages are known.
          if (message.type != WebMessageCompat.TYPE_STRING) return@addWebMessageListener
          if (!HubUrl.isSameOrigin(sourceOrigin.toString(), hub.origin)) {
            return@addWebMessageListener
          }
          val data = message.data ?: return@addWebMessageListener
          replyProxy = proxy
          when (val parsed = Bridge.parse(data)) {
            BridgeMessage.Hello -> post(proxy, Bridge.helloReply())
            BridgeMessage.Signin -> startSignIn()
            is BridgeMessage.PushRegister -> registerPush(parsed.vapidKey)
            BridgeMessage.PushUnregister -> unregisterPush()
            is BridgeMessage.Bots -> cacheBots(parsed.bots)
            is BridgeMessage.WidgetPin -> pinWidget(parsed.botId, proxy)
            // AA-06: the page is signed in with the chat mounted; a staged share can go now.
            BridgeMessage.ShareReady -> {
              shareReady = true
              deliverShare()
            }
            BridgeMessage.Unknown, BridgeMessage.Invalid -> Unit
          }
        } catch (_: Exception) {
          // A page message is untrusted input and must never take the shell down.
        } catch (_: StackOverflowError) {
          // `org.json` is recursive; Bridge.parse guards the depth, this is the backstop.
        }
      }
    } catch (_: IllegalArgumentException) {
      // A broken origin rule is a programming error, but a missing bridge is safer than a
      // bridge that answers the wrong page.
      replyProxy = null
    }
  }

  private fun post(proxy: JavaScriptReplyProxy, json: String) {
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
    try {
      proxy.postMessage(json)
    } catch (_: IllegalStateException) {
      if (replyProxy === proxy) replyProxy = null
    }
  }

  /**
   * AA-06: hands the staged share for this Hub to the page, once it says `share.ready`.
   *
   * Reading up to 24 MiB and base64-encoding it is io work; only the finished message reaches
   * the WebView, on the main thread. A page that reloaded while the files were read has to
   * say `share.ready` again before it gets the share, and the staged files stay until then
   * (or their ten-minute expiry).
   */
  private fun deliverShare() {
    if (!shareReady || deliveringShare) return
    val pending = PendingShares.peek(hub.id) ?: return
    deliveringShare = true
    try {
      io.execute {
        val json = buildShareMessage(pending)
        main.post {
          deliveringShare = false
          if (isFinishing || isDestroyed) return@post
          if (json == null) {
            PendingShares.delivered(hub.id, pending)
            return@post
          }
          val proxy = replyProxy
          if (proxy == null || !shareReady) return@post
          post(proxy, json)
          PendingShares.delivered(hub.id, pending)
        }
      }
    } catch (_: Exception) {
      deliveringShare = false
      // The activity is going away; the holder's expiry deletes the staged files.
    }
  }

  /**
   * The staged files, re-checked against the caps and read into memory. `null` when the share
   * has nothing left to send (every file vanished and there is no text).
   */
  private fun buildShareMessage(pending: StagedShare): String? {
    val files = ArrayList<SharePolicy.OutFile>(pending.files.size)
    var total = 0L
    for (shared in pending.files) {
      try {
        val file = File(shared.path)
        if (!file.isFile) continue
        if (SharePolicy.sizeDecision(file.length(), total) == SharePolicy.SizeDecision.SKIP) continue
        val bytes = file.readBytes()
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

  /**
   * `push.register` (AA-04): remember where the page's reply goes, then register this Hub's
   * instance. The endpoint arrives in the UnifiedPush service, possibly after this activity is
   * gone; [PushBridge] carries the reply back without a static Activity reference.
   */
  @SuppressLint("InlinedApi") // PushRegistry only prompts on API 33+.
  private fun registerPush(vapidKey: String) {
    main.removeCallbacks(pushTimeout)
    // PushBridge holds the callback weakly, so this activity holds it strongly until the
    // reply, the timeout, an unregister or onDestroy (Sol, AA-04 review: a GC dropped it).
    val reply: (String) -> Unit = { json ->
      pushCallback = null
      main.removeCallbacks(pushTimeout)
      pushReply(json)
    }
    pushCallback = reply
    PushBridge.expect(hub.id, reply)
    PushRegistry.register(
      this,
      hub,
      vapidKey,
      prompt =
        PushRegistry.PermissionPrompt { onResult ->
          pushPermissionWait?.invoke(false)
          pushPermissionWait = onResult
          pushPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        },
      // The timeout covers the distributor's answer only: it starts once the person has
      // answered the permission prompt and the distributor picker (Sol, AA-04 review).
      onRegistering = {
        main.removeCallbacks(pushTimeout)
        main.postDelayed(pushTimeout, PUSH_REGISTER_TIMEOUT_MS)
      },
      onFailure = { failure -> PushBridge.complete(hub.id, Bridge.pushError(failure.reason)) },
    )
  }

  /** `push.unregister`: drop the instance and the notice, and answer the page at once. */
  private fun unregisterPush() {
    main.removeCallbacks(pushTimeout)
    pushPermissionWait = null
    pushCallback = null
    PushBridge.clear(hub.id)
    PushRegistry.unregister(this, hub)
    Notifier(this).cancelHub(hub)
    val proxy = replyProxy ?: return
    post(proxy, Bridge.pushUnregistered())
  }

  /** Hops to the UI thread: the connector's callbacks are not guaranteed to be on it. */
  private fun pushReply(json: String) {
    main.post {
      if (isFinishing || isDestroyed) return@post
      val proxy = replyProxy ?: return@post
      post(proxy, json)
    }
  }

  /**
   * The page's bot list (AA-05): the widget picker, the widgets on the home screen and the
   * launcher shortcuts all read the cache. Writing up to 64 avatars is disk work, so it runs
   * on the io thread and the redraws come back to the main thread.
   */
  private fun cacheBots(bots: List<BotInfo>) {
    val cache = botCache
    try {
      io.execute {
        val stored =
          try {
            cache.replace(hub.id, bots)
          } catch (_: Exception) {
            emptyList()
          }
        main.post {
          if (isFinishing || isDestroyed) return@post
          BotShortcuts(this).publish(hub, stored)
          FavouriteBotWidget.updateHub(this, hub.id)
        }
      }
    } catch (_: Exception) {
      // The activity is going away; a fresh page sends the list again.
    }
  }

  /**
   * `widget.pin` (AA-05): ask the launcher for a widget of this bot. The reply is `ok:false`
   * when the page named a bot this Hub never sent, or the launcher cannot pin one; `ok:true`
   * means the request was shown, not that the person has placed the widget yet.
   */
  private fun pinWidget(botId: String, proxy: JavaScriptReplyProxy) {
    val bot = botCache.find(hub.id, botId)
    val manager = AppWidgetManager.getInstance(this)
    if (bot == null || !manager.isRequestPinAppWidgetSupported) {
      post(proxy, Bridge.widgetResult(false))
      return
    }
    val callback = WidgetPinReceiver.callback(this, hub.id, bot.id, pinRequests.incrementAndGet())
    val shown =
      try {
        callback != null &&
          manager.requestPinAppWidget(ComponentName(this, FavouriteBotWidget::class.java), null, callback)
      } catch (_: RuntimeException) {
        // The launcher can throw when pinning turns out not to be supported.
        false
      }
    post(proxy, Bridge.widgetResult(shown))
  }

  private fun startSignIn() {
    val existing = pendingLogin
    if (existing != null && System.currentTimeMillis() - existing.startedAt <= PendingSignIn.MAX_AGE_MS) {
      toast(getString(R.string.signin_busy))
      return
    }
    if (existing != null) clearPending()
    val state = Login.newState()
    val verifier = Login.newVerifier()
    val url = Login.loginUrl(hub.origin, state, Login.challenge(verifier), BuildConfig.DEBUG)
    if (url == null) {
      toast(getString(R.string.signin_refused))
      return
    }
    val startedAt = System.currentTimeMillis()
    pendingLogin = PendingLogin(state, verifier, startedAt)
    pendingStore.save(hub.id, state, verifier, startedAt)
    try {
      CustomTabsIntent.Builder().setShowTitle(true).build().launchUrl(this, Uri.parse(url))
    } catch (_: ActivityNotFoundException) {
      clearPending()
      toast(getString(R.string.signin_unavailable))
    }
  }

  private fun handleCallback(raw: String) {
    val pending = pendingLogin ?: return
    if (System.currentTimeMillis() - pending.startedAt > PendingSignIn.MAX_AGE_MS) {
      clearPending()
      return
    }
    when (val parsed = Login.parseCallback(raw, pending.state)) {
      Login.CallbackResult.Ignored -> Unit
      is Login.CallbackResult.HubError -> {
        clearPending()
        toast(getString(R.string.signin_failed, parsed.code))
      }
      is Login.CallbackResult.Code -> {
        clearPending()
        exchange(pending, parsed.code)
      }
    }
  }

  private fun exchange(pending: PendingLogin, code: String) {
    val body = Login.exchangeBody(code, pending.verifier) ?: return
    io.execute {
      val token =
        try {
          postExchange(body)
        } catch (_: Exception) {
          null
        }
      main.post {
        if (isFinishing || isDestroyed) return@post
        if (token == null) {
          toast(getString(R.string.signin_refused))
          return@post
        }
        val cookie = Login.sessionCookie(token) ?: return@post
        CookieManager.getInstance().setCookie(hub.origin, cookie)
        CookieManager.getInstance().flush()
        toast(getString(R.string.signed_in))
        webView.reload()
      }
    }
  }

  /** The code exchange. Never redirects, never logs the code or the token. */
  private fun postExchange(body: String): String? {
    val url = URL(hub.origin + Login.EXCHANGE_PATH)
    val scheme = url.protocol.lowercase(Locale.ROOT)
    if (scheme != "https" && !(BuildConfig.DEBUG && scheme == "http")) return null
    val connection = url.openConnection() as? HttpURLConnection ?: return null
    return try {
      connection.instanceFollowRedirects = false
      connection.connectTimeout = EXCHANGE_TIMEOUT_MS
      connection.readTimeout = EXCHANGE_TIMEOUT_MS
      connection.requestMethod = "POST"
      connection.doOutput = true
      connection.setRequestProperty("Content-Type", "application/json")
      connection.setRequestProperty("Accept", "application/json")
      val bytes = body.toByteArray(Charsets.UTF_8)
      connection.setFixedLengthStreamingMode(bytes.size)
      connection.outputStream.use { it.write(bytes) }
      if (connection.responseCode != 200) return null
      val text = connection.inputStream.use { readCapped(it, EXCHANGE_MAX_BYTES) } ?: return null
      Login.parseToken(text)
    } finally {
      connection.disconnect()
    }
  }

  private fun readCapped(input: InputStream, max: Int): String? {
    val out = ByteArrayOutputStream()
    val buffer = ByteArray(4096)
    while (true) {
      val read = input.read(buffer)
      if (read < 0) break
      if (out.size() + read > max) return null
      out.write(buffer, 0, read)
    }
    return out.toString("UTF-8")
  }

  private fun clearPending() {
    pendingLogin = null
    pendingStore.clear()
  }

  /**
   * When the Hub session cookie is gone (after signing out in the WebView), wipe every
   * cached widget transcript and active notification for this Hub so a signed-out device
   * never keeps private chat lines on the home screen.
   */
  private fun wipeWidgetCacheIfSignedOut() {
    val cookie =
      try {
        CookieManager.getInstance().getCookie(hub.origin)
      } catch (_: Exception) {
        return
      }
    if (Login.hasSessionCookie(cookie)) return
    if (WidgetStores.transcripts(this).markHubSignedOut(hub.id)) {
      FavouriteBotWidget.updateHub(this, hub.id)
      Notifier(this).cancelHub(hub)
    }
  }

  private fun openHubList() {
    if (isTaskRoot) startActivity(Intent(this, HubListActivity::class.java))
    finish()
  }

  private fun openInBrowser(uri: Uri) {
    val scheme = uri.scheme?.lowercase(Locale.ROOT)
    if (scheme != "http" && scheme != "https") return
    try {
      startActivity(Intent(Intent.ACTION_VIEW, uri))
    } catch (_: ActivityNotFoundException) {
      // No browser is not an error worth a dialog; the link simply does nothing.
    }
  }

  private fun showContent() {
    if (!::errorView.isInitialized) return
    errorView.visibility = View.GONE
    webView.visibility = View.VISIBLE
  }

  private fun showError(message: String) {
    if (!::errorView.isInitialized) return
    errorTitle.text = getString(R.string.error_title, hub.name)
    errorBody.text = message
    errorView.visibility = View.VISIBLE
    webView.visibility = View.INVISIBLE
  }

  private fun toast(message: String) {
    Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
  }

  private fun finishFileChooser(result: Array<Uri>?) {
    val callback = fileCallback
    fileCallback = null
    callback?.onReceiveValue(result)
  }

  /**
   * The page's `<input type=file>` accept list, as MIME types for the documents picker. An
   * extension is mapped through the platform table; anything unknown widens to `*`/`*`,
   * which is what a browser does, rather than refusing the pick.
   */
  private fun acceptMimeTypes(acceptTypes: Array<String>?): Array<String> {
    val out = LinkedHashSet<String>()
    for (entry in acceptTypes.orEmpty()) {
      val type = (entry as String?)?.trim().orEmpty()
      if (type.isEmpty()) continue
      when {
        type == "*/*" || type == "*" -> return arrayOf("*/*")
        type.startsWith(".") -> {
          val mapped =
            android.webkit.MimeTypeMap.getSingleton()
              .getMimeTypeFromExtension(type.substring(1).lowercase(Locale.ROOT))
          out.add(mapped ?: "*/*")
        }
        type.count { it == '/' } == 1 -> out.add(type.lowercase(Locale.ROOT))
        else -> out.add("*/*")
      }
      if (out.size >= 16) break
    }
    return if (out.isEmpty()) arrayOf("*/*") else out.toTypedArray()
  }

  private val client =
    object : WebViewClient() {
      override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
        val uri = request.url
        val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return true
        val sameOrigin = HubUrl.isSameOrigin(uri.toString(), hub.origin)
        if (!request.isForMainFrame) {
          // A frame may only be the Hub itself; a cross-origin frame is refused without
          // handing it to the browser, so a page cannot open windows behind the person.
          return !sameOrigin
        }
        return when (scheme) {
          "http", "https" -> {
            if (sameOrigin) {
              false
            } else {
              openInBrowser(uri)
              true
            }
          }
          "bokybot" -> {
            handleCallback(uri.toString())
            true
          }
          // intent:, javascript:, file:, content:, data: and anything else: refused.
          else -> true
        }
      }

      override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
        if (url == null) return
        val lower = url.lowercase(Locale.ROOT)
        if (lower.startsWith("about:") || lower.startsWith("javascript:")) return
        // AA-06: a page load is a new page; it must say `share.ready` again before it gets a
        // share, because the composer it stages into was just replaced.
        shareReady = false
        if (!HubUrl.isSameOrigin(url, hub.origin)) {
          // Defensive: a redirect the override above did not see must not load here.
          view.stopLoading()
          if (lower.startsWith("http://") || lower.startsWith("https://")) {
            openInBrowser(Uri.parse(url))
          }
          return
        }
        showContent()
      }

      override fun onPageFinished(view: WebView, url: String?) {
        if (url != null && HubUrl.isSameOrigin(url, hub.origin)) {
          wipeWidgetCacheIfSignedOut()
        }
      }

      override fun onReceivedError(
        view: WebView,
        request: WebResourceRequest,
        error: WebResourceError,
      ) {
        if (!request.isForMainFrame) return
        showError(getString(R.string.error_body))
      }

      override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: android.net.http.SslError) {
        // Never proceed: a wrong certificate on the Hub is exactly the case to refuse.
        handler.cancel()
        showError(getString(R.string.error_tls))
      }

      override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        // The WebView is unusable; the Hub list is one Back away.
        toast(getString(R.string.page_crashed))
        finish()
        return true
      }
    }

  private val chrome =
    object : WebChromeClient() {
      override fun onShowFileChooser(
        view: WebView,
        callback: ValueCallback<Array<Uri>>,
        params: FileChooserParams,
      ): Boolean {
        finishFileChooser(null)
        fileCallback = callback
        val mimeTypes = acceptMimeTypes(params.acceptTypes)
        return try {
          if (params.mode == FileChooserParams.MODE_OPEN_MULTIPLE) {
            pickFiles.launch(mimeTypes)
          } else {
            pickFile.launch(mimeTypes)
          }
          true
        } catch (_: Exception) {
          finishFileChooser(null)
          false
        }
      }

      override fun onPermissionRequest(request: PermissionRequest) {
        val origin = request.origin ?: return request.deny()
        val resources = request.resources
        val audioOnly =
          resources.size == 1 && resources[0] == PermissionRequest.RESOURCE_AUDIO_CAPTURE
        if (!audioOnly || !HubUrl.isSameOrigin(origin.toString(), hub.origin)) {
          request.deny()
          return
        }
        if (ContextCompat.checkSelfPermission(this@HubActivity, Manifest.permission.RECORD_AUDIO) ==
          PackageManager.PERMISSION_GRANTED
        ) {
          request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
        } else {
          micRequest?.deny()
          micRequest = request
          micPermission.launch(Manifest.permission.RECORD_AUDIO)
        }
      }
    }

  private fun startDownload(
    url: String,
    userAgent: String?,
    contentDisposition: String?,
    mimeType: String?,
  ) {
    if (!HubUrl.isSameOrigin(url, hub.origin)) {
      toast(getString(R.string.download_refused))
      return
    }
    requestNotificationsOnce()
    val download = PendingDownload(url, userAgent, contentDisposition, mimeType)
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q &&
      ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE) !=
        PackageManager.PERMISSION_GRANTED
    ) {
      pendingDownload = download
      storagePermission.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE)
      return
    }
    startDownload(download, publicDownloads = true)
  }

  /** Hands the request to [Downloader]; it checks every hop against the Hub again. */
  private fun startDownload(download: PendingDownload, publicDownloads: Boolean) {
    downloader.start(
      download.url,
      download.userAgent,
      download.contentDisposition,
      download.mimeType,
      publicDownloads,
    )
  }

  /** API 33 asks for notifications once, on the first download; a refusal saves the file. */
  private fun requestNotificationsOnce() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
    if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) ==
      PackageManager.PERMISSION_GRANTED
    ) {
      return
    }
    val prefs = getSharedPreferences("downloads", MODE_PRIVATE)
    if (prefs.getBoolean(KEY_NOTIFICATION_ASKED, false)) return
    prefs.edit().putBoolean(KEY_NOTIFICATION_ASKED, true).apply()
    notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
  }
}
