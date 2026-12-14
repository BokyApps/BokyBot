package dev.bokybot.app.background

data class BackgroundConnectionState(
  val supported: Boolean = false,
  val enabled: Boolean = false,
  val running: Boolean = false,
  val hubName: String? = null,
  val statusSummary: String = "",
  val batteryOptimizationIgnored: Boolean = true,
)
