package dev.bokybot.app.node

import android.app.AppOpsManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.DocumentsContract
import android.provider.Settings
import androidx.documentfile.provider.DocumentFile
import dev.bokybot.app.core.Hub
import dev.bokybot.app.core.HubStore
import dev.bokybot.app.core.KeyValue
import dev.bokybot.app.node.accessibility.BokyAccessibilityService
import dev.bokybot.app.node.notifications.BokyNotificationListenerService
import dev.bokybot.app.node.root.RootBridge
import dev.bokybot.app.node.shizuku.ShizukuBridge
import dev.bokybot.app.node.tools.AndroidAppOpenTool
import dev.bokybot.app.node.tools.AndroidDiagnosticsTool
import dev.bokybot.app.node.tools.AndroidFilesTools
import dev.bokybot.app.node.tools.AndroidGuiTools
import dev.bokybot.app.node.tools.AndroidShellTool
import dev.bokybot.app.node.tools.AndroidToolDispatcher
import dev.bokybot.app.protocol.RpcFrameCodec
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.rpc.HubRpcClient
import dev.bokybot.app.rpc.OkHttpWsTransport
import dev.bokybot.app.security.AesGcmSecretCipher
import dev.bokybot.app.security.AndroidKeyStoreSecretKeyProvider
import dev.bokybot.app.security.HubSecretStore
import dev.bokybot.app.security.StoredNodeIdentity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.builtins.ListSerializer
import okhttp3.OkHttpClient

/**
 * Full 4-level Android Device Access controller (FOSS flavor).
 */
class FossDeviceAccessController(
  private val context: Context,
  private val prefs: KeyValue,
  @Suppress("UNUSED_PARAMETER") private val hubStore: HubStore,
  private val secretStore: HubSecretStore,
  baseHttpClient: OkHttpClient,
  private val allowLoopbackHttp: Boolean,
) : DeviceAccessController {
  companion object {
    private const val KEY_LEVEL_PREFIX = "device_access.level."
    private const val KEY_SAF_PREFIX = "device_access.saf."
    private const val KEY_ALL_FILES_PREFIX = "device_access.all_files."
    private const val KEY_AUDIT_PREFIX = "device_access.audit."
    private const val MAX_AUDIT_ENTRIES = 40
  }

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val transport = OkHttpWsTransport(baseHttpClient)
  private val pairingClient = NodePairingClient(transport, secretStore, allowLoopbackHttp)
  private val pairingRequests = FossPairingRequests(prefs, AesGcmSecretCipher(AndroidKeyStoreSecretKeyProvider()))

  private val shizukuBridge =
    ShizukuBridge(
      context = context,
      applicationId = context.packageName,
      onStatusChanged = { shizukuStatus ->
        _state.update { it.copy(shizukuStatus = shizukuStatus) }
        reconcileNodeRuntime()
      },
    )

  private val filesTools =
    AndroidFilesTools(
      context = context,
      grantsProvider = { _state.value.safFolders },
      allFilesEnabledProvider = { _state.value.allFilesToggleEnabled },
    )
  private val appOpenTool = AndroidAppOpenTool(context, shizukuBridge)
  private val diagnosticsTool = AndroidDiagnosticsTool(context, shizukuBridge)
  private val shellTool = AndroidShellTool(shizukuBridge)
  private val guiTools = AndroidGuiTools(shizukuBridge)

  private val dispatcher =
    AndroidToolDispatcher(
      files = filesTools,
      appOpen = appOpenTool,
      diagnostics = diagnosticsTool,
      shell = shellTool,
      gui = guiTools,
      onActivityChange = { toolName ->
        _state.update { it.copy(activeToolCall = toolName) }
        updateForegroundNotificationIfNeeded()
      },
      onAuditEntry = { entry -> appendAudit(entry) },
    )

  private val _state = MutableStateFlow(DeviceAccessSnapshot(isSupportedFlavor = true))
  override val state: StateFlow<DeviceAccessSnapshot> = _state.asStateFlow()

  private var activeHub: Hub? = null
  private var activeClient: HubRpcClient? = null
  private var nodeWsClient: NodeWsClient? = null
  private var pairingJob: Job? = null
  private var pendingPairing: NodePairingClient.PendingPairing? = null
  private var retryAfterPairingCheck = false
  private var fgsRunningState: Boolean = NodeForegroundService.isRunning

  init {
    NodeForegroundService.onFgsStateChanged = { running ->
      fgsRunningState = running
      _state.update { it.copy(fgsRunning = running) }
      reconcileNodeRuntime()
    }
    NodeForegroundService.onStopRequested = {
      stopNode()
    }
    NodeForegroundService.onReconnectShizukuRequested = {
      reconnectShizuku()
    }
    shizukuBridge.register()
    scope.launch {
      BokyAccessibilityService.connected.collect { connected ->
        _state.update { it.copy(accessibilityEnabled = connected) }
        reconcileNodeRuntime()
      }
    }
    refreshReadiness()
  }

  @Synchronized
  override fun onActiveHubChanged(hub: Hub?, client: HubRpcClient?) {
    val hubChanged = activeHub?.id != hub?.id
    if (hubChanged) {
      pairingJob?.cancel()
      pairingJob = null
      retryAfterPairingCheck = false
      pendingPairing = hub?.let { pairingRequests.load(it.id) }
      tearDownWsClient()
    }
    activeHub = hub
    activeClient = client

    if (hub == null) {
      NodeForegroundService.stop(context)
      _state.update {
        DeviceAccessSnapshot(
          isSupportedFlavor = true,
          shizukuStatus = shizukuBridge.currentStatus(),
          accessibilityEnabled = BokyAccessibilityService.isServiceEnabled(context),
          rootStatus = it.rootStatus,
        )
      }
      return
    }

    val storedLevel = loadSelectedLevel(hub.id)
    val safFolders = loadSafFolders(hub.id)
    val allFiles = loadAllFilesToggle(hub.id)
    val audit = loadAudit(hub.id)
    val identity = secretStore.getNodeIdentity(hub.id)
    val hasToken = secretStore.getSessionToken(hub.id) != null
    if (!hasToken || identity != null || pendingPairing?.let(pairingClient::isExpired) == true) {
      clearPendingPairing(hub.id)
    }

    _state.update { prev ->
      prev.copy(
        isSupportedFlavor = true,
        activeHubId = hub.id,
        activeHubName = hub.name,
        hasSessionToken = hasToken,
        selectedLevel = storedLevel,
        connectionStatus = if (hubChanged) pendingPairing?.status() ?: NodeConnectionStatus.Stopped else prev.connectionStatus,
        safFolders = safFolders,
        allFilesToggleEnabled = allFiles,
        auditLog = audit,
        pairedDeviceId = identity?.deviceId,
        pairedDeviceName = identity?.deviceName,
        lastActionError = null,
      )
    }
    refreshReadiness()
    reconcileNodeRuntime()
  }

  @Synchronized
  override fun onHubSignedOut(hubId: String) {
    clearPendingPairing(hubId)
    if (activeHub?.id != hubId) return
    saveSelectedLevel(hubId, DeviceAccessLevel.LEVEL_1_NONE)
    tearDownWsClient()
    NodeForegroundService.stop(context)
    _state.update {
      it.copy(
        hasSessionToken = false,
        selectedLevel = DeviceAccessLevel.LEVEL_1_NONE,
        connectionStatus = NodeConnectionStatus.Stopped,
      )
    }
    reconcileNodeRuntime()
  }

  @Synchronized
  override fun onHubRemoved(hubId: String) {
    clearPendingPairing(hubId)
    prefs.put("$KEY_LEVEL_PREFIX$hubId", null)
    prefs.put("$KEY_SAF_PREFIX$hubId", null)
    prefs.put("$KEY_ALL_FILES_PREFIX$hubId", null)
    prefs.put("$KEY_AUDIT_PREFIX$hubId", null)
    secretStore.clearNodeIdentity(hubId)
    if (activeHub?.id == hubId) {
      onActiveHubChanged(null, null)
    }
  }

  override fun refreshReadiness() {
    val shizuku = shizukuBridge.currentStatus()
    val a11y = BokyAccessibilityService.isServiceEnabled(context)
    val allFilesGranted =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        Environment.isExternalStorageManager()
      } else {
        false
      }
    val usageGranted = hasUsageStatsPermission()
    val notifEnabled = BokyNotificationListenerService.isEnabled(context)
    val hub = activeHub
    val hasToken = hub != null && secretStore.getSessionToken(hub.id) != null
    val identity = hub?.let { secretStore.getNodeIdentity(it.id) }

    _state.update {
      it.copy(
        shizukuStatus = shizuku,
        accessibilityEnabled = a11y,
        allFilesPermissionGranted = allFilesGranted,
        usageStatsGranted = usageGranted,
        notificationListenerEnabled = notifEnabled,
        hasSessionToken = hasToken,
        pairedDeviceId = identity?.deviceId,
        pairedDeviceName = identity?.deviceName,
        fgsRunning = fgsRunningState,
      )
    }
    reconcileNodeRuntime()

    scope.launch {
      val root = RootBridge.detectRoot()
      _state.update { it.copy(rootStatus = root) }
      reconcileNodeRuntime()
    }
  }

  @Synchronized
  override fun selectLevel(level: DeviceAccessLevel): String? {
    val hub = activeHub ?: return "Select or add a Hub first."
    if (level == DeviceAccessLevel.LEVEL_4_FULL_ROOT) {
      val root = RootBridge.detectRoot()
      _state.update { it.copy(rootStatus = root) }
      if (!root.detected) {
        val msg = "Root not detected — Level 4 requires a rooted device."
        _state.update { it.copy(lastActionError = msg) }
        return msg
      }
    }

    saveSelectedLevel(hub.id, level)
    _state.update { it.copy(selectedLevel = level, lastActionError = null) }

    if (level == DeviceAccessLevel.LEVEL_1_NONE) {
      clearPendingPairing(hub.id)
      tearDownWsClient()
      NodeForegroundService.stop(context)
      _state.update {
        it.copy(fgsRunning = false, connectionStatus = NodeConnectionStatus.Stopped)
      }
      reconcileNodeRuntime()
      return null
    }

    if (level.levelNumber >= 3) {
      shizukuBridge.reconnect()
    }

    ensureFgsStarted()
    reconcileNodeRuntime()

    if (secretStore.getNodeIdentity(hub.id) == null) {
      pairNow()
    }
    return null
  }

  @Synchronized
  override fun pairNow() {
    val hub = activeHub ?: return
    if (pairingJob?.isActive == true || secretStore.getNodeIdentity(hub.id) != null) return
    if (pendingPairing?.let(pairingClient::isExpired) == true) clearPendingPairing(hub.id)
    startPairing(hub, browserOnly = false)
  }

  @Synchronized
  override fun onPairingReauthenticated(hubId: String, userCode: String) {
    val pending = pendingPairing ?: return
    if (!pending.matches(hubId, userCode)) return
    // The browser receipt check may already be claiming a certificate on return.
    // Let it finish before retrying approval with the renewed session.
    if (pairingJob?.isActive == true) {
      retryAfterPairingCheck = true
    } else {
      pairNow()
    }
  }

  @Synchronized
  override fun onApprovalPageOpened(url: String) {
    val pending = pendingPairing ?: return
    if (pending.verificationUri == url) pairingRequests.openedApprovalPage(pending)
  }

  @Synchronized
  override fun onAppResumed() {
    val hub = activeHub ?: return
    val pending = pendingPairing ?: return
    if (pairingRequests.awaitsBrowserApproval(pending)) startPairing(hub, browserOnly = true)
  }

  /** Called with the controller lock held, so only one run can claim a certificate. */
  private fun startPairing(hub: Hub, browserOnly: Boolean) {
    if (pairingJob?.isActive == true) return
    val client = activeClient ?: return
    if (secretStore.getSessionToken(hub.id) == null) return
    val pending = pendingPairing
    _state.update { it.copy(connectionStatus = NodeConnectionStatus.Pairing, lastActionError = null) }
    val job = scope.launch(start = CoroutineStart.LAZY) {
      val userId = withTimeoutOrNull(15_000L) {
        client.connectionState.first {
          it is ConnectionState.Syncing || it is ConnectionState.Live ||
            it is ConnectionState.AuthRequired || it is ConnectionState.Closed ||
            it is ConnectionState.HubKeyChanged || it is ConnectionState.UnsupportedProtocol
        }.let { connection ->
          if (connection is ConnectionState.Syncing || connection is ConnectionState.Live) {
            client.hubState.value.user?.id
          } else {
            null
          }
        }
      }
      val activeTools = computePlan().activeTools
      val approve: suspend (NodePairingClient.PendingPairing) -> Unit = {
        client.approveDevice(it.userCode, it.checkCode, it.deviceName)
      }
      val outcome =
        when {
          userId == null -> NodePairingClient.PairOutcome.Failed("Connect to the Hub to finish pairing", pending)
          pending != null -> pairingClient.resume(hub, userId, pending, activeTools, approve.takeUnless { browserOnly })
          else -> {
            val name = "${Build.MANUFACTURER.orEmpty()} ${Build.MODEL.orEmpty()}".trim()
            pairingClient.autoPair(hub, userId, name, activeTools, approve)
          }
        }
      synchronized(this@FossDeviceAccessController) {
        if (pairingJob == coroutineContext.job) {
          finishPairing(hub, pending, outcome)
        }
      }
    }
    pairingJob = job
    job.start()
  }

  private fun finishPairing(
    hub: Hub,
    previous: NodePairingClient.PendingPairing?,
    outcome: NodePairingClient.PairOutcome,
  ) {
    pairingJob = null
    val retry = retryAfterPairingCheck
    retryAfterPairingCheck = false
    when (outcome) {
      is NodePairingClient.PairOutcome.Paired -> {
        clearPendingPairing(hub.id)
        savePairedIdentity(hub.id, outcome.identity)
      }
      is NodePairingClient.PairOutcome.NeedsReauth -> {
        pendingPairing = outcome.pending
        val saved = pairingRequests.save(outcome.pending)
        _state.update {
          it.copy(
            connectionStatus = outcome.pending.status(),
            lastActionError = if (saved) null else "Keep BokyBot open to finish this pairing",
          )
        }
      }
      is NodePairingClient.PairOutcome.Failed -> {
        if (outcome.pending == null) {
          clearPendingPairing(hub.id)
        } else {
          pendingPairing = outcome.pending
          pairingRequests.save(outcome.pending)
        }
        val error = NodeConnectionStatus.Error(outcome.message)
        _state.update {
          it.copy(
            connectionStatus = if (outcome.pending != null && previous != null) previous.status() else error,
            lastActionError = outcome.message,
          )
        }
      }
    }
    if (retry && pendingPairing != null) pairNow()
  }

  private fun savePairedIdentity(hubId: String, identity: StoredNodeIdentity) {
    if (!secretStore.setNodeIdentity(hubId, identity)) {
      val error = "Failed to persist encrypted node identity"
      _state.update { it.copy(connectionStatus = NodeConnectionStatus.Error(error), lastActionError = error) }
      return
    }
    _state.update {
      it.copy(
        pairedDeviceId = identity.deviceId,
        pairedDeviceName = identity.deviceName,
        connectionStatus = NodeConnectionStatus.Stopped,
        lastActionError = null,
      )
    }
    reconcileNodeRuntime()
  }

  private fun clearPendingPairing(hubId: String) {
    pairingRequests.clear(hubId)
    if (activeHub?.id != hubId) return
    pairingJob?.cancel()
    pairingJob = null
    pendingPairing = null
    retryAfterPairingCheck = false
  }

  private fun NodePairingClient.PendingPairing.status() =
    NodeConnectionStatus.PairingNeedsReauth(userCode, checkCode, verificationUri)

  override fun reconnectNode() {
    if (_state.value.selectedLevel == DeviceAccessLevel.LEVEL_1_NONE) return
    val hub = activeHub ?: return
    if (secretStore.getNodeIdentity(hub.id) == null) {
      pairNow()
    } else {
      ensureFgsStarted()
      reconcileNodeRuntime()
      nodeWsClient?.reconnectNow()
    }
  }

  @Synchronized
  override fun stopNode() {
    val hub = activeHub
    if (hub != null) {
      saveSelectedLevel(hub.id, DeviceAccessLevel.LEVEL_1_NONE)
      clearPendingPairing(hub.id)
    }
    tearDownWsClient()
    fgsRunningState = false
    NodeForegroundService.stop(context)
    _state.update {
      it.copy(
        selectedLevel = DeviceAccessLevel.LEVEL_1_NONE,
        fgsRunning = false,
        connectionStatus = NodeConnectionStatus.Stopped,
        activeToolCall = null,
      )
    }
    reconcileNodeRuntime()
  }

  @Synchronized
  override fun unpairDevice() {
    val hub = activeHub ?: return
    clearPendingPairing(hub.id)
    tearDownWsClient()
    secretStore.clearNodeIdentity(hub.id)
    saveSelectedLevel(hub.id, DeviceAccessLevel.LEVEL_1_NONE)
    fgsRunningState = false
    NodeForegroundService.stop(context)
    _state.update {
      it.copy(
        selectedLevel = DeviceAccessLevel.LEVEL_1_NONE,
        pairedDeviceId = null,
        pairedDeviceName = null,
        fgsRunning = false,
        connectionStatus = NodeConnectionStatus.Unpaired,
      )
    }
    reconcileNodeRuntime()
  }

  override fun addSafFolder(uri: Uri) {
    val hub = activeHub ?: return
    val doc = runCatching { DocumentFile.fromTreeUri(context, uri) }.getOrNull()
    val rawName = doc?.name ?: DocumentsContract.getTreeDocumentId(uri).substringAfterLast(':')
    val current = loadSafFolders(hub.id)
    if (current.any { it.uriString == uri.toString() }) return
    val slug = SafPathBoundary.slugifyDisplayName(rawName, current.map { it.slug }.toSet())
    val updated =
      current +
        SafFolderGrant(
          uriString = uri.toString(),
          displayName = rawName.ifBlank { slug },
          slug = slug,
          addedAtMs = System.currentTimeMillis(),
        )
    saveSafFolders(hub.id, updated)
    _state.update { it.copy(safFolders = updated) }
  }

  override fun removeSafFolder(uriString: String) {
    val hub = activeHub ?: return
    runCatching {
      context.contentResolver.releasePersistableUriPermission(
        Uri.parse(uriString),
        Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
      )
    }
    val updated = loadSafFolders(hub.id).filterNot { it.uriString == uriString }
    saveSafFolders(hub.id, updated)
    _state.update { it.copy(safFolders = updated) }
  }

  override fun setAllFilesToggle(enabled: Boolean) {
    val hub = activeHub ?: return
    prefs.put("$KEY_ALL_FILES_PREFIX${hub.id}", enabled.toString())
    _state.update { it.copy(allFilesToggleEnabled = enabled) }
    if (enabled && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && !Environment.isExternalStorageManager()) {
      openManageAllFilesSettings()
    }
  }

  override fun requestShizukuPermission() {
    shizukuBridge.requestPermission()
  }

  override fun reconnectShizuku() {
    shizukuBridge.reconnect()
    refreshReadiness()
  }

  override fun openManageAllFilesSettings() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      val intent =
        Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION).apply {
          data = Uri.parse("package:${context.packageName}")
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
      launchSettingsIntent(intent, Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
    }
  }

  override fun openUsageAccessSettings() {
    launchSettingsIntent(
      Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      },
    )
  }

  override fun openNotificationListenerSettings() {
    launchSettingsIntent(
      Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      },
    )
  }

  override fun openAccessibilitySettings() {
    launchSettingsIntent(
      Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      },
    )
  }

  override fun openAppDetailsSettings() {
    launchSettingsIntent(
      Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
        data = Uri.parse("package:${context.packageName}")
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      },
    )
  }

  override fun clearAuditLog() {
    val hub = activeHub ?: return
    prefs.put("$KEY_AUDIT_PREFIX${hub.id}", null)
    _state.update { it.copy(auditLog = emptyList()) }
  }

  // ── Internal Synchronization ──────────────────────────────────────────────────

  private fun computePlan(): AccessPlan {
    val snap = _state.value
    return DeviceAccessPlanner.plan(
      AccessPlanInput(
        selectedLevel = snap.selectedLevel,
        fgsRunning = fgsRunningState,
        shizukuReady = snap.shizukuStatus.isReady,
        accessibilityReady = snap.accessibilityEnabled,
        rootDetected = snap.rootStatus.detected,
      ),
    )
  }

  @Synchronized
  private fun reconcileNodeRuntime() {
    val snap = _state.value
    val plan = computePlan()
    _state.update {
      it.copy(
        effectiveLevel = plan.effectiveLevel,
        activeTiers = plan.grantedTiers.toSet(),
        activeCapabilities = plan.activeCapabilities,
        activeTools = plan.activeTools,
        shizukuNeedsReconnect = plan.shizukuNeedsReconnect,
      )
    }

    val hub = activeHub
    val identity = hub?.let { secretStore.getNodeIdentity(it.id) }
    val shouldRun =
      hub != null &&
        snap.selectedLevel != DeviceAccessLevel.LEVEL_1_NONE &&
        fgsRunningState &&
        identity != null &&
        secretStore.getSessionToken(hub.id) != null

    if (!shouldRun) {
      tearDownWsClient()
      if (snap.selectedLevel != DeviceAccessLevel.LEVEL_1_NONE && identity == null &&
        snap.connectionStatus !is NodeConnectionStatus.Pairing &&
        snap.connectionStatus !is NodeConnectionStatus.PairingNeedsReauth &&
        snap.connectionStatus !is NodeConnectionStatus.Error
      ) {
        _state.update { it.copy(connectionStatus = NodeConnectionStatus.Unpaired) }
      }
      updateForegroundNotificationIfNeeded()
      return
    }

    val existing = nodeWsClient
    if (existing == null) {
      val client =
        NodeWsClient(
          hub = hub!!,
          identity = identity!!,
          secretStore = secretStore,
          transport = transport,
          allowLoopbackHttp = allowLoopbackHttp,
          initialTools = plan.activeTools,
          onStatusChanged = { status ->
            _state.update { it.copy(connectionStatus = status) }
            updateForegroundNotificationIfNeeded()
          },
          onExecuteCall = { call ->
            val currentCaps = computePlan().activeCapabilities
            dispatcher.dispatch(call, currentCaps)
          },
          onAuthRejected = {
            secretStore.clearNodeIdentity(hub.id)
            _state.update {
              it.copy(pairedDeviceId = null, pairedDeviceName = null)
            }
          },
        )
      nodeWsClient = client
      client.start()
    } else {
      existing.updateActiveTools(plan.activeTools)
    }
    updateForegroundNotificationIfNeeded()
  }

  private fun tearDownWsClient() {
    nodeWsClient?.stop()
    nodeWsClient = null
  }

  private fun ensureFgsStarted() {
    val snap = _state.value
    val plan = computePlan()
    fgsRunningState = true
    _state.update { it.copy(fgsRunning = true) }
    NodeForegroundService.startOrUpdate(
      context = context,
      title = "BokyBot Node · Level ${plan.effectiveLevel.levelNumber}",
      body = buildNotificationBody(snap, plan),
      showReconnectShizuku = plan.shizukuNeedsReconnect,
    )
  }

  private fun updateForegroundNotificationIfNeeded() {
    val snap = _state.value
    if (snap.selectedLevel == DeviceAccessLevel.LEVEL_1_NONE || !fgsRunningState) return
    val plan = computePlan()
    NodeForegroundService.startOrUpdate(
      context = context,
      title = "BokyBot Node · Level ${plan.effectiveLevel.levelNumber}",
      body = buildNotificationBody(snap, plan),
      showReconnectShizuku = plan.shizukuNeedsReconnect,
    )
  }

  private fun buildNotificationBody(snap: DeviceAccessSnapshot, plan: AccessPlan): String {
    val conn =
      when (val s = snap.connectionStatus) {
        NodeConnectionStatus.Connected -> "Connected"
        NodeConnectionStatus.Connecting -> "Connecting…"
        NodeConnectionStatus.Pairing -> "Pairing…"
        is NodeConnectionStatus.PairingNeedsReauth -> "Approval needed (${s.userCode})"
        is NodeConnectionStatus.Reconnecting -> "Reconnecting (${s.attempt})…"
        NodeConnectionStatus.Unpaired -> "Not paired"
        NodeConnectionStatus.Stopped -> "Stopped"
        is NodeConnectionStatus.Error -> s.message
      }
    val tool = snap.activeToolCall
    val shizukuNote = if (plan.shizukuNeedsReconnect) " · Shizuku disconnected (Level 2)" else ""
    return if (tool != null) {
      "$conn · Running $tool$shizukuNote"
    } else {
      "$conn · ${plan.activeTools.size} tools active$shizukuNote"
    }
  }

  private fun appendAudit(entry: ToolAuditEntry) {
    val hub = activeHub ?: return
    val updated = (listOf(entry) + loadAudit(hub.id)).take(MAX_AUDIT_ENTRIES)
    saveAudit(hub.id, updated)
    _state.update { it.copy(auditLog = updated) }
  }

  @Suppress("DEPRECATION")
  private fun hasUsageStatsPermission(): Boolean {
    val appOps = context.getSystemService(AppOpsManager::class.java) ?: return false
    val mode =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        appOps.unsafeCheckOpNoThrow(
          AppOpsManager.OPSTR_GET_USAGE_STATS,
          android.os.Process.myUid(),
          context.packageName,
        )
      } else {
        appOps.checkOpNoThrow(
          AppOpsManager.OPSTR_GET_USAGE_STATS,
          android.os.Process.myUid(),
          context.packageName,
        )
      }
    return mode == AppOpsManager.MODE_ALLOWED
  }

  private fun launchSettingsIntent(primary: Intent, fallback: Intent? = null) {
    val ok =
      try {
        context.startActivity(primary)
        true
      } catch (_: Exception) {
        false
      }
    if (!ok && fallback != null) {
      runCatching {
        fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(fallback)
      }
    }
  }

  private fun loadSelectedLevel(hubId: String): DeviceAccessLevel =
    DeviceAccessLevel.fromNumber(prefs.get("$KEY_LEVEL_PREFIX$hubId")?.toIntOrNull() ?: 1)

  private fun saveSelectedLevel(hubId: String, level: DeviceAccessLevel) {
    prefs.put("$KEY_LEVEL_PREFIX$hubId", level.levelNumber.toString())
  }

  private fun loadAllFilesToggle(hubId: String): Boolean =
    prefs.get("$KEY_ALL_FILES_PREFIX$hubId") == "true"

  private fun loadSafFolders(hubId: String): List<SafFolderGrant> {
    val raw = prefs.get("$KEY_SAF_PREFIX$hubId") ?: return emptyList()
    return runCatching {
      RpcFrameCodec.JsonFormat.decodeFromString(ListSerializer(SafFolderGrant.serializer()), raw)
    }.getOrDefault(emptyList())
  }

  private fun saveSafFolders(hubId: String, grants: List<SafFolderGrant>) {
    val encoded =
      RpcFrameCodec.JsonFormat.encodeToString(ListSerializer(SafFolderGrant.serializer()), grants)
    prefs.put("$KEY_SAF_PREFIX$hubId", encoded)
  }

  private fun loadAudit(hubId: String): List<ToolAuditEntry> {
    val raw = prefs.get("$KEY_AUDIT_PREFIX$hubId") ?: return emptyList()
    return runCatching {
      RpcFrameCodec.JsonFormat.decodeFromString(ListSerializer(ToolAuditEntry.serializer()), raw)
    }.getOrDefault(emptyList())
  }

  private fun saveAudit(hubId: String, list: List<ToolAuditEntry>) {
    val encoded =
      RpcFrameCodec.JsonFormat.encodeToString(ListSerializer(ToolAuditEntry.serializer()), list)
    prefs.put("$KEY_AUDIT_PREFIX$hubId", encoded)
  }
}
