package dev.bokybot.app.rpc

import dev.bokybot.app.core.Hub
import dev.bokybot.app.protocol.RpcFrameCodec
import dev.bokybot.app.protocol.RpcInboundFrame
import dev.bokybot.app.security.InMemoryHubSecretStore
import java.io.IOException
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class HubIdentityProbeTest {
  private val hub = Hub("0123456789abcdef", "https://hub.example.com", "Home")
  private val token = "session_token_0123456789abcdef"
  private val key1 = "sha256:" + "a".repeat(64)
  private val key2 = "sha256:" + "b".repeat(64)

  private enum class Reply { HELLO, ERROR, SILENT, CLOSE }

  /** Answers `client.hello` with [offeredKey]; records every frame the probe sends. */
  private class FakeTransport(
    private val offeredKey: String?,
    private val reply: Reply = Reply.HELLO,
    private val failConnect: Boolean = false,
  ) : WsTransport {
    val sent = mutableListOf<String>()
    var connects = 0
    var closed = false

    override fun connect(url: String, listener: WsListener): WsSocket {
      connects++
      if (failConnect) throw IOException("offline")
      val socket =
        object : WsSocket {
          override fun send(text: String): Boolean {
            sent += text
            val request = RpcFrameCodec.decode(text, 1_048_576) as RpcInboundFrame.Request
            when (reply) {
              Reply.HELLO -> {
                val result = buildJsonObject {
                  put("protocolVersion", 0)
                  put("nonce", "nonce_0123456789abcdef")
                  offeredKey?.let { put("hubKeyId", it) }
                }
                listener.onMessage(RpcFrameCodec.encodeResult(request.id, result))
              }
              Reply.ERROR -> listener.onMessage(RpcFrameCodec.encodeError(request.id, -32000, "nope"))
              Reply.CLOSE -> listener.onClosed(1011, "bye")
              Reply.SILENT -> Unit
            }
            return true
          }

          override fun close(code: Int, reason: String) {
            closed = true
          }
        }
      listener.onOpen(socket)
      return socket
    }
  }

  private fun store(pinned: String? = key1) =
    InMemoryHubSecretStore().apply {
      setSessionToken(hub.id, token)
      pinned?.let { setPinnedHubKeyId(hub.id, it) }
    }

  @Test
  fun `the pinned key verifies, and only client hello is ever sent`() = runTest {
    val transport = FakeTransport(key1)
    val result = HubIdentityProbe(transport, store()).verify(hub)
    assertEquals(HubIdentityProbe.Result.Verified, result)
    assertEquals(1, transport.sent.size)
    val request = RpcFrameCodec.decode(transport.sent[0], 1_048_576) as RpcInboundFrame.Request
    assertEquals("client.hello", request.method)
    // No credential of any kind leaves the probe.
    assertFalse(transport.sent.any { it.contains(token) || it.contains("client.auth") })
    assertTrue(transport.closed)
  }

  @Test
  fun `another key, no key or an invalid key is a mismatch`() = runTest {
    assertEquals(
      HubIdentityProbe.Result.Mismatch(key1, key2),
      HubIdentityProbe(FakeTransport(key2), store()).verify(hub),
    )
    assertEquals(
      HubIdentityProbe.Result.Mismatch(key1, null),
      HubIdentityProbe(FakeTransport(null), store()).verify(hub),
    )
    assertEquals(
      HubIdentityProbe.Result.Mismatch(key1, "not-a-key"),
      HubIdentityProbe(FakeTransport("not-a-key"), store()).verify(hub),
    )
  }

  @Test
  fun `the probe never writes a pin`() = runTest {
    val secrets = store()
    HubIdentityProbe(FakeTransport(key2), secrets).verify(hub)
    assertEquals(key1, secrets.getPinnedHubKeyId(hub.id))
  }

  @Test
  fun `a Hub that was never pinned is not probed`() = runTest {
    val transport = FakeTransport(key1)
    assertEquals(HubIdentityProbe.Result.NotPinned, HubIdentityProbe(transport, store(pinned = null)).verify(hub))
    assertEquals(0, transport.connects)
  }

  @Test
  fun `an unreachable, erroring, closing or silent Hub is unreachable, never verified`() = runTest {
    assertEquals(
      HubIdentityProbe.Result.Unreachable,
      HubIdentityProbe(FakeTransport(key1, failConnect = true), store()).verify(hub),
    )
    assertEquals(
      HubIdentityProbe.Result.Unreachable,
      HubIdentityProbe(FakeTransport(key1, Reply.ERROR), store()).verify(hub),
    )
    assertEquals(
      HubIdentityProbe.Result.Unreachable,
      HubIdentityProbe(FakeTransport(key1, Reply.CLOSE), store()).verify(hub),
    )
    val silent = FakeTransport(key1, Reply.SILENT)
    assertEquals(HubIdentityProbe.Result.Unreachable, HubIdentityProbe(silent, store(), timeoutMs = 50).verify(hub))
    assertTrue(silent.closed)
  }

  @Test
  fun `decide compares strictly`() {
    assertEquals(HubIdentityProbe.Result.Verified, HubIdentityProbe.decide(key1, key1))
    assertTrue(HubIdentityProbe.decide(key1, key1.uppercase()) is HubIdentityProbe.Result.Mismatch)
    assertNotNull(HubIdentityProbe.decide(key1, "") as? HubIdentityProbe.Result.Mismatch)
  }
}
