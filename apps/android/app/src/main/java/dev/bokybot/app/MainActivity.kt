package dev.bokybot.app

import android.Manifest
import android.app.KeyguardManager
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.appcompat.app.AppCompatActivity
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.getValue
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.bokybot.app.core.DeepLink
import dev.bokybot.app.core.HubUrl
import dev.bokybot.app.core.SafeLinks
import dev.bokybot.app.protocol.Approval
import dev.bokybot.app.push.ForegroundHub
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.push.PushRegistry
import dev.bokybot.app.share.PendingShares
import dev.bokybot.app.ui.AppViewModel
import dev.bokybot.app.ui.NavEvent
import dev.bokybot.app.ui.navigation.BokyNavHost
import dev.bokybot.app.ui.theme.BokyBotTheme

private data class DestructiveDialogState(
  val approval: Approval,
  val onConfirmed: () -> Unit,
)

class MainActivity : AppCompatActivity() {
  companion object {
    const val EXTRA_HUB_ID = "dev.bokybot.app.extra.HUB_ID"
    const val EXTRA_FRAGMENT = "dev.bokybot.app.extra.FRAGMENT"
    const val EXTRA_CALLBACK = "dev.bokybot.app.extra.CALLBACK"
    const val EXTRA_SIGN_IN = "dev.bokybot.app.extra.SIGN_IN"
    const val EXTRA_SHARE = "dev.bokybot.app.extra.SHARE"
    const val EXTRA_OPEN_SETTINGS = "dev.bokybot.app.extra.OPEN_SETTINGS"
  }

  private val viewModel: AppViewModel by viewModels()

  private var pendingOpenChat by mutableStateOf<NavEvent.OpenChat?>(null)
  private var pendingOpenSettings by mutableStateOf(false)
  private var destructiveDialog by mutableStateOf<DestructiveDialogState?>(null)

  private var isResumedState = false
  private var currentActiveHubId: String? = null
  private var currentActiveConvId: String? = null
  private var currentChatComposerKey: String? = null

  private var pendingPermissionCallback: ((Boolean) -> Unit)? = null
  private val notificationPermissionLauncher =
    registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      pendingPermissionCallback?.invoke(granted)
      pendingPermissionCallback = null
    }

  private val openDocumentTreeLauncher =
    registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
      if (uri != null) {
        try {
          contentResolver.takePersistableUriPermission(
            uri,
            Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
          )
        } catch (_: Exception) {
          try {
            contentResolver.takePersistableUriPermission(
              uri,
              Intent.FLAG_GRANT_READ_URI_PERMISSION,
            )
          } catch (_: Exception) {
            // Provider may not grant persistable permissions; controller validates access.
          }
        }
        viewModel.addSafFolder(uri)
      }
    }

  private val permissionPrompt =
    PushRegistry.PermissionPrompt { onResult ->
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
        onResult(true)
      } else if (pendingPermissionCallback != null) {
        onResult(false)
      } else {
        pendingPermissionCallback = onResult
        notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
      }
    }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    viewModel.container.notifier.ensureChannels()

    if (savedInstanceState == null) {
      handleIntent(intent)
    }

    setContent {
      val themeMode by viewModel.themeMode.collectAsStateWithLifecycle()
      val activeHub by viewModel.activeHub.collectAsStateWithLifecycle()
      val connectionState by viewModel.connectionState.collectAsStateWithLifecycle()
      LaunchedEffect(activeHub?.id, connectionState) {
        if (activeHub != null && connectionState == ConnectionState.Live) {
          if (
            isResumedState &&
              viewModel.container.prefs.get("notifications.prompted") != "true"
          ) {
            viewModel.container.prefs.put("notifications.prompted", "true")
            setAppNotifications(true)
          } else {
            viewModel.maybeAutoRegisterPush()
          }
        }
      }
      BokyBotTheme(themeMode = themeMode) {
        BokyNavHost(
          viewModel = viewModel,
          pendingOpenChat = pendingOpenChat,
          onConsumedPendingOpenChat = { pendingOpenChat = null },
          pendingOpenSettings = pendingOpenSettings,
          onConsumedPendingOpenSettings = { pendingOpenSettings = false },
          onPickSafFolder = {
            try {
              openDocumentTreeLauncher.launch(null)
            } catch (_: Exception) {
              viewModel.showMessage("No folder picker available on this device")
            }
          },
          onLaunchCustomTab = ::launchAuthCustomTab,
          onOpenExternalUrl = ::openExternalUrl,
          onStartShareIntent = { shareIntent ->
            try {
              startActivity(shareIntent)
            } catch (_: Exception) {
              viewModel.showMessage("No app available to share this item")
            }
          },
          onConfirmDestructiveApproval = { approval, _, _, onConfirmed ->
            confirmDestructiveApproval(approval, onConfirmed)
          },
          onTogglePush = { enable ->
            if (enable) {
              viewModel.registerPush(this@MainActivity, permissionPrompt)
            } else {
              viewModel.unregisterPush()
            }
          },
          onToggleAppNotifications = ::setAppNotifications,
          onOpenNotificationSettings = {
            startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
              .putExtra(Settings.EXTRA_APP_PACKAGE, packageName))
          },
          onToggleBackgroundConnection = { enabled ->
            viewModel.setBackgroundConnectionEnabled(enabled)
          },
          onRequestBatteryOptimizationExemption = {
            viewModel.requestBatteryOptimizationExemption(this@MainActivity)
          },
          onCheckForUpdates = { viewModel.checkForUpdates(manual = true) },
          onInstallOrDownloadUpdate = { viewModel.installOrDownloadUpdate(this@MainActivity) },
          onSetAutoDownloadOnWifi = { enabled -> viewModel.setAutoDownloadOnWifi(enabled) },
          onDismissUpdateBanner = { versionCode -> viewModel.dismissUpdateBanner(versionCode) },
          onActiveConversationChanged = { hubId, conversationId, composerKey ->
            updateForegroundTracking(hubId, conversationId, composerKey)
          },
        )

        destructiveDialog?.let { dialog ->
          AlertDialog(
            onDismissRequest = { destructiveDialog = null },
            title = { Text("Confirm destructive action") },
            text = {
              Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                  text = dialog.approval.tool,
                  style = MaterialTheme.typography.titleSmall.copy(fontFamily = FontFamily.Monospace),
                  fontWeight = FontWeight.Bold,
                )
                Text(
                  text = dialog.approval.summary,
                  style = MaterialTheme.typography.bodyMedium,
                )
              }
            },
            confirmButton = {
              Button(
                colors =
                  ButtonDefaults.buttonColors(
                    containerColor = MaterialTheme.colorScheme.error,
                    contentColor = MaterialTheme.colorScheme.onError,
                  ),
                onClick = {
                  val callback = dialog.onConfirmed
                  destructiveDialog = null
                  callback()
                },
              ) {
                Text("Allow")
              }
            },
            dismissButton = {
              TextButton(onClick = { destructiveDialog = null }) { Text("Cancel") }
            },
          )
        }
      }
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleIntent(intent)
  }

  override fun onResume() {
    super.onResume()
    isResumedState = true
    viewModel.refreshDeviceAccess()
    viewModel.checkDeviceApprovalOnResume()
    viewModel.refreshNotificationSettings()
    viewModel.onAppForegrounded(this)
    viewModel.container.activeClient.value?.reconnectNow()
    val hubId = currentActiveHubId ?: viewModel.activeHub.value?.id
    currentActiveHubId = hubId
    if (hubId != null) {
      ForegroundHub.enter(hubId, currentActiveConvId)
      viewModel.container.notifier.cancelActivity(hubId)
      val hub = viewModel.hubs.value.firstOrNull { it.id == hubId }
      if (hub != null && currentActiveConvId != null) {
        viewModel.container.notifier.clearConversation(hub, currentActiveConvId)
      }
    }
  }

  private fun setAppNotifications(enabled: Boolean) {
    if (!enabled) {
      viewModel.container.notifier.setEnabled(false)
      viewModel.refreshNotificationSettings()
      return
    }
    permissionPrompt.request { granted ->
      viewModel.container.notifier.setEnabled(granted)
      viewModel.refreshNotificationSettings()
      if (granted && viewModel.appNotificationsEnabled.value) {
        viewModel.maybeAutoRegisterPush()
      } else if (!viewModel.appNotificationsEnabled.value) {
        viewModel.showMessage("Allow notifications in Android notification settings")
      }
    }
  }

  override fun onPause() {
    isResumedState = false
    ForegroundHub.clearAll()
    super.onPause()
  }

  private fun updateForegroundTracking(
    hubId: String?,
    conversationId: String?,
    composerKey: String?,
  ) {
    val previousHubId = currentActiveHubId
    currentActiveHubId = hubId
    currentActiveConvId = conversationId
    currentChatComposerKey = composerKey

    if (!isResumedState) return
    if (previousHubId != null && previousHubId != hubId) {
      ForegroundHub.leave(previousHubId)
    }
    if (hubId != null) {
      ForegroundHub.enter(hubId, conversationId)
      val hub = viewModel.hubs.value.firstOrNull { it.id == hubId }
      if (hub != null && conversationId != null) {
        viewModel.container.notifier.clearConversation(hub, conversationId)
      }
    }
  }

  private fun handleIntent(intent: Intent?) {
    if (intent == null) return
    val hubId = intent.getStringExtra(EXTRA_HUB_ID)
    val callbackUri = intent.getStringExtra(EXTRA_CALLBACK)
    val fragment = intent.getStringExtra(EXTRA_FRAGMENT)
    val signInRequested = intent.getBooleanExtra(EXTRA_SIGN_IN, false)
    val shareRequested = intent.getBooleanExtra(EXTRA_SHARE, false)
    val openSettingsRequested = intent.getBooleanExtra(EXTRA_OPEN_SETTINGS, false)

    if (!callbackUri.isNullOrBlank() && !hubId.isNullOrBlank()) {
      viewModel.handleAuthCallback(hubId, callbackUri)
      return
    }

    if (signInRequested && !hubId.isNullOrBlank()) {
      val hub = viewModel.container.hubStore.list().firstOrNull { it.id == hubId }
      if (hub != null) {
        viewModel.switchHub(hub.id)
        viewModel.startSignIn(hub, ::launchAuthCustomTab)
      }
      return
    }

    if (!hubId.isNullOrBlank() && viewModel.container.hubStore.list().any { it.id == hubId }) {
      if (viewModel.activeHub.value?.id != hubId) {
        viewModel.switchHub(hubId)
      }
    }

    if (openSettingsRequested) {
      pendingOpenSettings = true
    }

    if (!fragment.isNullOrBlank()) {
      val conversationId = DeepLink.conversationOf(fragment)
      val botId = DeepLink.botOf(fragment)
      if (conversationId != null || botId != null) {
        pendingOpenChat = NavEvent.OpenChat(conversationId = conversationId, botId = botId)
      }
    }

    val targetShareHubId = hubId ?: viewModel.activeHub.value?.id
    if (shareRequested && targetShareHubId != null) {
      val staged = PendingShares.peek(targetShareHubId)
      if (staged != null) {
        val openComposerKey = currentChatComposerKey
        val viewingSameHubChat = openComposerKey != null && currentActiveHubId == targetShareHubId
        if (viewingSameHubChat) {
          viewModel.stageShareIntoComposer(openComposerKey, staged)
        } else {
          viewModel.checkPendingShare(targetShareHubId)
        }
      }
    } else if (targetShareHubId != null && fragment.isNullOrBlank() && !openSettingsRequested) {
      viewModel.checkPendingShare(targetShareHubId)
    }
  }

  private fun launchAuthCustomTab(url: String): Boolean {
    val parsed = HubUrl.parseHubOrigin(url, BuildConfig.DEBUG)
    if (parsed !is HubUrl.Result.Valid) return false
    return launchCustomTabUri(Uri.parse(url))
  }

  private fun openExternalUrl(url: String) {
    val safe = SafeLinks.parseSafeExternalUrl(url)
    if (safe == null) {
      viewModel.showMessage("Blocked unsafe link")
      return
    }
    if (!launchCustomTabUri(Uri.parse(safe))) {
      viewModel.showMessage("No browser found to open link")
    }
  }

  private fun launchCustomTabUri(uri: Uri): Boolean {
    try {
      val customTabs = CustomTabsIntent.Builder().setShowTitle(true).build()
      customTabs.launchUrl(this, uri)
      return true
    } catch (_: Exception) {
      // Fall back to standard external browser view intent.
    }
    return try {
      startActivity(Intent(Intent.ACTION_VIEW, uri))
      true
    } catch (_: Exception) {
      false
    }
  }

  private fun confirmDestructiveApproval(approval: Approval, onConfirmed: () -> Unit) {
    val executor = ContextCompat.getMainExecutor(this)
    val canBiometric = canUseBiometricOrDeviceCredential()
    if (!canBiometric) {
      destructiveDialog = DestructiveDialogState(approval, onConfirmed)
      return
    }

    val prompt =
      BiometricPrompt(
        this,
        executor,
        object : BiometricPrompt.AuthenticationCallback() {
          override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
            onConfirmed()
          }

          override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
            if (errorCode == BiometricPrompt.ERROR_NO_BIOMETRICS ||
              errorCode == BiometricPrompt.ERROR_HW_NOT_PRESENT ||
              errorCode == BiometricPrompt.ERROR_HW_UNAVAILABLE ||
              errorCode == BiometricPrompt.ERROR_NO_DEVICE_CREDENTIAL
            ) {
              destructiveDialog = DestructiveDialogState(approval, onConfirmed)
            }
          }
        },
      )

    val builder =
      BiometricPrompt.PromptInfo.Builder()
        .setTitle("Confirm destructive tool action")
        .setSubtitle("${approval.tool}: ${approval.summary}")
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      builder.setAllowedAuthenticators(
        BiometricManager.Authenticators.BIOMETRIC_WEAK or
          BiometricManager.Authenticators.DEVICE_CREDENTIAL,
      )
    } else {
      @Suppress("DEPRECATION")
      builder.setDeviceCredentialAllowed(true)
    }
    try {
      prompt.authenticate(builder.build())
    } catch (_: Exception) {
      destructiveDialog = DestructiveDialogState(approval, onConfirmed)
    }
  }

  private fun canUseBiometricOrDeviceCredential(): Boolean {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      val status =
        BiometricManager.from(this).canAuthenticate(
          BiometricManager.Authenticators.BIOMETRIC_WEAK or
            BiometricManager.Authenticators.DEVICE_CREDENTIAL,
        )
      return status == BiometricManager.BIOMETRIC_SUCCESS
    }
    val keyguard = getSystemService(KeyguardManager::class.java)
    return keyguard?.isDeviceSecure == true
  }
}
