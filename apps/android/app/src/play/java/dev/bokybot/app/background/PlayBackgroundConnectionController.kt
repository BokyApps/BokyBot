package dev.bokybot.app.background

import android.content.Intent
import dev.bokybot.app.rpc.ConnectionState
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** Play flavor stub: Google Play uses FCM via UnifiedPush without background foreground services. */
class PlayBackgroundConnectionController : BackgroundConnectionController {
  private val _state = MutableStateFlow(BackgroundConnectionState(supported = false))
  override val state: StateFlow<BackgroundConnectionState> = _state.asStateFlow()

  override fun setEnabled(enabled: Boolean) = Unit

  override fun sync(
    hubName: String?,
    hasToken: Boolean,
    connectionState: ConnectionState?,
  ) = Unit

  override fun refreshBatteryOptimizationState() = Unit

  override fun requestIgnoreBatteryOptimizationsIntent(): Intent? = null

  override fun onServiceRunningChanged(running: Boolean) = Unit
}
