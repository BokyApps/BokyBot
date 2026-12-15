package dev.bokybot.app.background

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import dev.bokybot.app.core.KeyValue
import dev.bokybot.app.rpc.ConnectionState
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

class AndroidBackgroundConnectionController(
  context: Context,
  private val prefs: KeyValue,
) : BackgroundConnectionController {
  private val appContext = context.applicationContext

  private var lastHubName: String? = null
  private var lastHasToken: Boolean = false
  private var lastConnectionState: ConnectionState? = null

  private val _state =
    MutableStateFlow(
      BackgroundConnectionState(
        supported = true,
        enabled = readEnabled(),
        running = HubConnectionService.isRunning,
        batteryOptimizationIgnored = isIgnoringBatteryOptimizations(),
      ),
    )
  override val state: StateFlow<BackgroundConnectionState> = _state.asStateFlow()

  init {
    HubConnectionService.onServiceStateChanged = { running ->
      onServiceRunningChanged(running)
    }
    HubConnectionService.onDisconnectRequested = {
      setEnabled(false)
    }
  }

  override fun setEnabled(enabled: Boolean) {
    prefs.put(PREF_ENABLED, enabled.toString())
    _state.update { it.copy(enabled = enabled) }
    applyServiceState()
  }

  override fun sync(
    hubName: String?,
    hasToken: Boolean,
    connectionState: ConnectionState?,
  ) {
    lastHubName = hubName
    lastHasToken = hasToken
    lastConnectionState = connectionState
    _state.update {
      it.copy(
        hubName = hubName,
        statusSummary = BackgroundConnectionPolicy.statusSummary(connectionState),
        batteryOptimizationIgnored = isIgnoringBatteryOptimizations(),
      )
    }
    applyServiceState()
  }

  override fun refreshBatteryOptimizationState() {
    _state.update {
      it.copy(batteryOptimizationIgnored = isIgnoringBatteryOptimizations())
    }
  }

  override fun onAppForegrounded() {
    refreshBatteryOptimizationState()
    applyServiceState()
  }

  @SuppressLint("BatteryLife")
  override fun requestIgnoreBatteryOptimizationsIntent(): Intent {
    val packageName = appContext.packageName
    return Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
      data = Uri.parse("package:$packageName")
    }
  }

  override fun onServiceRunningChanged(running: Boolean) {
    _state.update { it.copy(running = running) }
  }

  private fun applyServiceState() {
    val current = _state.value
    val hasSignedInActiveHub = lastHubName != null && lastHasToken
    if (hasSignedInActiveHub) {
      HubWatchdogJobService.schedule(appContext)
    } else {
      HubWatchdogJobService.cancel(appContext)
    }

    val shouldRun =
      BackgroundConnectionPolicy.shouldRun(
        supported = true,
        enabled = current.enabled,
        hasSignedInActiveHub = hasSignedInActiveHub,
      )
    if (shouldRun) {
      val title = lastHubName ?: "BokyBot"
      val body = BackgroundConnectionPolicy.statusSummary(lastConnectionState)
      runCatching {
        HubConnectionService.startOrUpdate(appContext, title, body)
      }
    } else if (HubConnectionService.isRunning || current.running) {
      HubConnectionService.stop(appContext)
    }
  }

  private fun readEnabled(): Boolean = prefs.get(PREF_ENABLED) != "false"

  private fun isIgnoringBatteryOptimizations(): Boolean {
    val pm = appContext.getSystemService(PowerManager::class.java) ?: return true
    return runCatching { pm.isIgnoringBatteryOptimizations(appContext.packageName) }
      .getOrDefault(true)
  }

  private companion object {
    const val PREF_ENABLED = "bg_connection_enabled"
  }
}
