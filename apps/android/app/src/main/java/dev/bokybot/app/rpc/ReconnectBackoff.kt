package dev.bokybot.app.rpc

import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToLong

data class ReconnectBackoff(
  val initialDelayMs: Long = 500L,
  val maxDelayMs: Long = 30_000L,
  val factor: Double = 2.0,
  val jitter: Double = 0.5,
  val stableAfterMs: Long = 5_000L,
) {
  fun delayMs(attempt: Int, randomSample: Double): Long {
    val safeAttempt = attempt.coerceAtLeast(0)
    val sample = randomSample.coerceIn(0.0, 1.0)
    val cap = min(maxDelayMs.toDouble(), initialDelayMs.toDouble() * factor.pow(safeAttempt))
    return (cap * (1.0 - jitter.coerceIn(0.0, 1.0) * sample)).roundToLong().coerceAtLeast(0L)
  }
}
