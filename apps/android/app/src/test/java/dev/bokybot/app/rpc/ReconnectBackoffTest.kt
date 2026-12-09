package dev.bokybot.app.rpc

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ReconnectBackoffTest {
  @Test
  fun `computes exponential delays capped at maxDelayMs with jitter bounds`() {
    val backoff = ReconnectBackoff()
    assertEquals(500L, backoff.delayMs(0, randomSample = 0.0))
    assertEquals(250L, backoff.delayMs(0, randomSample = 1.0))
    assertEquals(1000L, backoff.delayMs(1, randomSample = 0.0))
    assertEquals(500L, backoff.delayMs(1, randomSample = 1.0))
    assertEquals(2000L, backoff.delayMs(2, randomSample = 0.0))
    assertEquals(30_000L, backoff.delayMs(10, randomSample = 0.0))
    assertEquals(15_000L, backoff.delayMs(10, randomSample = 1.0))
  }

  @Test
  fun `HubWsUrl maps valid hub origins to ws_client path`() {
    assertEquals(
      "wss://hub.example.com/ws/client",
      HubWsUrl.fromOrigin("https://hub.example.com:443/chat"),
    )
    assertEquals(
      "wss://hub.example.com:8443/ws/client",
      HubWsUrl.fromOrigin("https://hub.example.com:8443"),
    )
    assertNull(HubWsUrl.fromOrigin("http://localhost:8086", allowLoopbackHttp = false))
    assertEquals(
      "ws://localhost:8086/ws/client",
      HubWsUrl.fromOrigin("http://localhost:8086", allowLoopbackHttp = true),
    )
  }
}
