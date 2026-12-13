package dev.bokybot.app.network

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NetworkAvailabilityTest {
  @Test fun `initial unvalidated network wakes when internet is validated`() {
    val network = NetworkAvailability<String>()
    network.available("wifi")
    assertFalse(network.capabilities("wifi", false))
    assertTrue(network.capabilities("wifi", true))
  }
  @Test fun `capability noise never wakes a healthy network`() {
    val network = NetworkAvailability<String>()
    network.available("wifi")
    assertTrue(network.capabilities("wifi", true))
    repeat(20) { assertFalse(network.capabilities("wifi", true)) }
    assertFalse(network.capabilities("old", true))
  }

  @Test fun `restoration and validated handover wake exactly once`() {
    val network = NetworkAvailability<String>()
    network.available("wifi")
    network.capabilities("wifi", true)
    assertFalse(network.capabilities("wifi", false))
    assertTrue(network.capabilities("wifi", true))
    network.available("mobile")
    assertFalse(network.capabilities("mobile", false))
    network.lost("wifi") // Late onLost must not discard the new default.
    assertTrue(network.capabilities("mobile", true))
    assertFalse(network.capabilities("mobile", true))
    network.lost("mobile")
    network.available("wifi")
    assertTrue(network.capabilities("wifi", true))
    network.reset()
    network.available("wifi")
    assertTrue(network.capabilities("wifi", true))
  }
}
