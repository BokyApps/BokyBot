package dev.bokybot.app.background

import dev.bokybot.app.rpc.ConnectionState

/**
 * Pure JVM-testable rules for whether the persistent FOSS Hub WebSocket service should be
 * running and how its status notification reads.
 */
object BackgroundConnectionPolicy {
  fun shouldRun(
    supported: Boolean,
    enabled: Boolean,
    hasSignedInActiveHub: Boolean,
  ): Boolean = supported && enabled && hasSignedInActiveHub

  fun shouldPromptBatteryOptimization(
    supported: Boolean,
    enabled: Boolean,
    batteryOptimizationIgnored: Boolean,
  ): Boolean = supported && enabled && !batteryOptimizationIgnored

  fun statusSummary(connectionState: ConnectionState?): String =
    when (connectionState) {
      ConnectionState.Live -> "Connected — instant notifications active"
      is ConnectionState.Syncing -> "Syncing recent activity…"
      ConnectionState.Connecting -> "Connecting to Hub…"
      ConnectionState.Authenticating -> "Authenticating…"
      is ConnectionState.Reconnecting -> "Reconnecting to Hub…"
      is ConnectionState.AuthRequired -> "Sign in required"
      is ConnectionState.HubKeyChanged -> "Key verification required"
      is ConnectionState.UnsupportedProtocol -> "Update required"
      ConnectionState.Closed -> "Disconnected"
      ConnectionState.Disconnected, null -> "Waiting for connection…"
    }
}
