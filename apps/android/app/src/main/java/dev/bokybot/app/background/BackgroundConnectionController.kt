package dev.bokybot.app.background

import android.content.Intent
import dev.bokybot.app.rpc.ConnectionState
import kotlinx.coroutines.flow.StateFlow

interface BackgroundConnectionController {
  val state: StateFlow<BackgroundConnectionState>

  fun setEnabled(enabled: Boolean)

  fun sync(
    hubName: String?,
    hasToken: Boolean,
    connectionState: ConnectionState?,
  )

  fun refreshBatteryOptimizationState()

  fun onAppForegrounded()

  fun requestIgnoreBatteryOptimizationsIntent(): Intent?

  fun onServiceRunningChanged(running: Boolean)
}
