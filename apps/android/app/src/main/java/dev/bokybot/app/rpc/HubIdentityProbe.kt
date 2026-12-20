package dev.bokybot.app.rpc

import dev.bokybot.app.core.Hub
import dev.bokybot.app.protocol.HelloResult
import dev.bokybot.app.protocol.ProtocolLimits
import dev.bokybot.app.protocol.RpcFrameCodec
import dev.bokybot.app.protocol.RpcInboundFrame
import dev.bokybot.app.security.HubSecretFormats
import dev.bokybot.app.security.HubSecretStore
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/**
 * Checks a previously pinned Hub's identity before the WebView is allowed to send it anything
 * that carries the session (the injected `boky_session` cookie, or one the page set itself).
 *
 * It opens `/ws/client`, sends only `client.hello` (no `Origin`, no `Cookie`, never
 * `client.auth`), compares the offered `hubKeyId` with the encrypted pin and closes. A Hub that
 * was never pinned is not probed: the background connection pins it on first use (TOFU).
 */
class HubIdentityProbe(
  private val transport: WsTransport,
  private val secretStore: HubSecretStore,
  private val allowLoopbackHttp: Boolean = false,
  private val clientVersion: String = "0.1.0",
  private val timeoutMs: Long = 10_000L,
) {
  sealed interface Result {
    /** No pin yet: nothing to verify against. */
    data object NotPinned : Result

    /** The Hub offered the pinned key. */
    data object Verified : Result

    /** The Hub offered another key, an invalid one, or none at all. Fail closed. */
    data class Mismatch(val pinnedKeyId: String, val offeredKeyId: String?) : Result

    /** No usable `client.hello` answer in time (offline, TLS failure, not a Hub). */
    data object Unreachable : Result
  }

  companion object {
    private const val HELLO_ID = 1L

    /** The verdict for [offeredKeyId] against [pinnedKeyId]; never writes a pin. */
    fun decide(pinnedKeyId: String, offeredKeyId: String?): Result =
      if (offeredKeyId != null && HubSecretFormats.isValidKeyFingerprint(offeredKeyId) && offeredKeyId == pinnedKeyId) {
        Result.Verified
      } else {
        Result.Mismatch(pinnedKeyId, offeredKeyId)
      }
  }

  suspend fun verify(hub: Hub): Result {
    val pinned = secretStore.getPinnedHubKeyId(hub.id) ?: return Result.NotPinned
    val wsUrl = HubWsUrl.fromOrigin(hub.origin, allowLoopbackHttp) ?: return Result.Unreachable
    val hello = fetchHello(wsUrl) ?: return Result.Unreachable
    return decide(pinned, hello.hubKeyId)
  }

  private suspend fun fetchHello(wsUrl: String): HelloResult? {
    val answer = CompletableDeferred<HelloResult?>()
    val request =
      RpcFrameCodec.encodeRequest(
        HELLO_ID,
        "client.hello",
        buildJsonObject {
          put("protocolVersion", ProtocolLimits.PROTOCOL_VERSION)
          putJsonObject("client") {
            put("name", "bokybot-android")
            put("version", clientVersion)
          }
          put("features", JsonArray(emptyList()))
        },
      )
    val listener =
      object : WsListener {
        override fun onOpen(socket: WsSocket) {
          if (!socket.send(request)) answer.complete(null)
        }

        override fun onMessage(text: String) {
          val frame =
            try {
              RpcFrameCodec.decode(text, ProtocolLimits.PRE_AUTH_FRAME_BYTES)
            } catch (_: Exception) {
              RpcInboundFrame.Invalid
            }
          when (frame) {
            is RpcInboundFrame.SuccessResponse -> {
              if (RpcFrameCodec.idKey(frame.id) != "n:$HELLO_ID") return
              answer.complete(
                try {
                  RpcFrameCodec.JsonFormat.decodeFromJsonElement(HelloResult.serializer(), frame.result)
                } catch (_: Exception) {
                  null
                },
              )
            }
            is RpcInboundFrame.ErrorResponse -> answer.complete(null)
            else -> Unit
          }
        }

        override fun onFailure(error: Throwable?) {
          answer.complete(null)
        }

        override fun onClosed(code: Int, reason: String) {
          answer.complete(null)
        }
      }
    val socket =
      try {
        transport.connect(wsUrl, listener)
      } catch (_: Exception) {
        return null
      }
    return try {
      withTimeoutOrNull(timeoutMs) { answer.await() }
    } finally {
      try {
        socket.close(1000, "identity checked")
      } catch (_: Exception) {
        // Already gone.
      }
    }
  }
}
