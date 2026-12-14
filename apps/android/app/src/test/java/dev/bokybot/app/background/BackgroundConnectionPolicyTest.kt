package dev.bokybot.app.background

import dev.bokybot.app.rpc.ConnectionState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BackgroundConnectionPolicyTest {
  @Test
  fun `service runs only when supported, enabled, and active hub is signed in`() {
    assertTrue(
      BackgroundConnectionPolicy.shouldRun(
        supported = true,
        enabled = true,
        hasSignedInActiveHub = true,
      ),
    )
    assertFalse(
      BackgroundConnectionPolicy.shouldRun(
        supported = false,
        enabled = true,
        hasSignedInActiveHub = true,
      ),
    )
    assertFalse(
      BackgroundConnectionPolicy.shouldRun(
        supported = true,
        enabled = false,
        hasSignedInActiveHub = true,
      ),
    )
    assertFalse(
      BackgroundConnectionPolicy.shouldRun(
        supported = true,
        enabled = true,
        hasSignedInActiveHub = false,
      ),
    )
  }

  @Test
  fun `battery optimization prompt only appears when supported, enabled, and still restricted`() {
    assertTrue(
      BackgroundConnectionPolicy.shouldPromptBatteryOptimization(
        supported = true,
        enabled = true,
        batteryOptimizationIgnored = false,
      ),
    )
    assertFalse(
      BackgroundConnectionPolicy.shouldPromptBatteryOptimization(
        supported = true,
        enabled = true,
        batteryOptimizationIgnored = true,
      ),
    )
    assertFalse(
      BackgroundConnectionPolicy.shouldPromptBatteryOptimization(
        supported = false,
        enabled = true,
        batteryOptimizationIgnored = false,
      ),
    )
  }

  @Test
  fun `status summary reflects connection states cleanly`() {
    assertEquals(
      "Connected — instant notifications active",
      BackgroundConnectionPolicy.statusSummary(ConnectionState.Live),
    )
    assertEquals(
      "Reconnecting to Hub…",
      BackgroundConnectionPolicy.statusSummary(ConnectionState.Reconnecting(1, 1000L)),
    )
    assertEquals(
      "Sign in required",
      BackgroundConnectionPolicy.statusSummary(ConnectionState.AuthRequired("expired")),
    )
  }
}
