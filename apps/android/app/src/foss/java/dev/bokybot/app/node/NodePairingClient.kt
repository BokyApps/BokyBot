package dev.bokybot.app.node

import android.os.Build
import dev.bokybot.app.core.Hub
import dev.bokybot.app.core.HubUrl
import dev.bokybot.app.protocol.ErrorCode
import dev.bokybot.app.protocol.ProtocolLimits
import dev.bokybot.app.protocol.RpcFrameCodec
import dev.bokybot.app.protocol.RpcInboundFrame
import dev.bokybot.app.rpc.HubKeyPinning
import dev.bokybot.app.rpc.HubWsUrl
import dev.bokybot.app.rpc.RpcCallException
import dev.bokybot.app.rpc.WsListener
import dev.bokybot.app.rpc.WsSocket
import dev.bokybot.app.rpc.WsTransport
import dev.bokybot.app.security.HubSecretStore
import dev.bokybot.app.security.StoredNodeIdentity
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/** Registers an Ed25519 key and claims the Hub-signed certificate for that same request. */
class NodePairingClient(
  private val transport: WsTransport,
  private val secretStore: HubSecretStore,
  private val allowLoopbackHttp: Boolean = false,
  private val requestTimeoutMs: Long = 15_000L,
  private val clockMs: () -> Long = { System.currentTimeMillis() },
) {
  @Serializable
  class PendingPairing internal constructor(
    val hubId: String,
    val userCode: String,
    val checkCode: String,
    val verificationUri: String,
    val expiresAt: Long,
    internal val intervalMs: Long,
    internal val deviceName: String,
    internal val publicKey: String,
    internal val privateKeySeed: String,
    internal val hubKeyId: String,
    internal val hubPublicKey: String,
    internal val userId: String,
  ) {
    internal fun matches(hubId: String, userCode: String): Boolean =
      this.hubId == hubId && this.userCode == userCode
  }

  sealed interface PairOutcome {
    data class Paired(val identity: StoredNodeIdentity) : PairOutcome

    data class NeedsReauth(val pending: PendingPairing) : PairOutcome

    data class Failed(val message: String, val pending: PendingPairing? = null) : PairOutcome
  }

  suspend fun autoPair(
    hub: Hub,
    userId: String,
    deviceName: String,
    activeTools: List<String>,
    approve: suspend (PendingPairing) -> Unit,
  ): PairOutcome {
    val origin = (HubUrl.parseHubOrigin(hub.origin, allowLoopbackHttp) as? HubUrl.Result.Valid)?.origin
      ?: return PairOutcome.Failed("Invalid Hub address")
    val wsUrl = HubWsUrl.nodeUrlFromOrigin(origin, allowLoopbackHttp)
      ?: return PairOutcome.Failed("Invalid Hub address")
    val session = openHelloSession(wsUrl, hub.id, activeTools)
      ?: return PairOutcome.Failed("Could not connect to Hub /ws/node")
    try {
      val hubKeyId = session.hubKeyId
        ?: return PairOutcome.Failed("Hub did not present a signing key for pairing")
      val keyPair = Ed25519Crypto.generateKeyPair()
      val cleanName = sanitizeLabel(deviceName, "Android Phone")
      val nodeNonce = Ed25519Crypto.newNonce()
      val regInput =
        NodeProtocolSigning.deviceRegisterSigningInput(
          session.hubNonce, nodeNonce, hubKeyId, keyPair.publicKey, cleanName,
        )
      val sig = Ed25519Crypto.sign(keyPair.privateKeySeed, regInput)
        ?: return PairOutcome.Failed("Could not sign pairing request")
      val registered =
        session.call(
          "device.register",
          buildJsonObject {
            put("publicKey", keyPair.publicKey)
            put("nodeNonce", nodeNonce)
            put("name", cleanName)
            put("sig", sig)
          },
        )
      val userCode = str(registered, "userCode")?.takeIf { USER_CODE.matches(it) }
        ?: return PairOutcome.Failed("Hub omitted a valid pairing code")
      val hubInfo = registered["hub"] as? JsonObject
        ?: return PairOutcome.Failed("Hub omitted identity info")
      val hubPublicKey = str(hubInfo, "publicKey")
      if (hubPublicKey == null || str(hubInfo, "keyId") != hubKeyId ||
        Ed25519Crypto.keyFingerprint(hubPublicKey) != hubKeyId
      ) {
        return PairOutcome.Failed("Hub key fingerprint verification failed")
      }
      val checkCode = NodeProtocolSigning.deviceCheckCode(keyPair.publicKey)
      val pending =
        PendingPairing(
          hubId = hub.id,
          userCode = userCode,
          checkCode = checkCode,
          verificationUri = "$origin/device#code=$userCode&check=$checkCode",
          expiresAt = long(registered, "expiresAt") ?: (clockMs() + 10 * 60_000L),
          intervalMs = (long(registered, "intervalMs") ?: 5_000L).coerceIn(1_000L, 15_000L),
          deviceName = cleanName,
          publicKey = keyPair.publicKey,
          privateKeySeed = keyPair.privateKeySeed,
          hubKeyId = hubKeyId,
          hubPublicKey = hubPublicKey,
          userId = userId,
        )
      return complete(wsUrl, activeTools, pending, approve, session)
    } catch (e: CancellationException) {
      throw e
    } catch (e: Exception) {
      return PairOutcome.Failed(e.message ?: "Pairing registration failed")
    } finally {
      session.close()
    }
  }

  /** With no approval callback, just check the same request after returning from the browser. */
  suspend fun resume(
    hub: Hub,
    userId: String,
    pending: PendingPairing,
    activeTools: List<String>,
    approve: (suspend (PendingPairing) -> Unit)?,
  ): PairOutcome {
    if (pending.hubId != hub.id || pending.userId != userId) {
      return PairOutcome.Failed("This pairing request belongs to a different Hub or account")
    }
    val wsUrl = HubWsUrl.nodeUrlFromOrigin(hub.origin, allowLoopbackHttp)
      ?: return PairOutcome.Failed("Invalid Hub address")
    return complete(wsUrl, activeTools, pending, approve)
  }

  fun isExpired(pending: PendingPairing): Boolean = clockMs() >= pending.expiresAt

  private suspend fun complete(
    wsUrl: String,
    activeTools: List<String>,
    pending: PendingPairing,
    approve: (suspend (PendingPairing) -> Unit)?,
    registeredSession: HelloSession? = null,
  ): PairOutcome {
    if (isExpired(pending)) return PairOutcome.Failed("Pairing request expired")
    var waitingForVerification = approve == null
    if (approve != null) {
      try {
        approve(pending)
      } catch (e: RpcCallException) {
        when (e.code) {
          ErrorCode.REAUTH_REQUIRED -> waitingForVerification = true
          // The browser may already have approved the request. Its signed receipt can still be polled.
          ErrorCode.NOT_FOUND -> waitingForVerification = true
          else -> return PairOutcome.Failed(e.message ?: "Pairing approval failed", pending)
        }
      } catch (e: CancellationException) {
        throw e
      } catch (e: Exception) {
        return PairOutcome.Failed(e.message ?: "Could not reach the Hub to approve pairing", pending)
      }
    }

    var session = registeredSession
    var pollParams = JsonObject(emptyMap())
    try {
      while (!isExpired(pending)) {
        if (session == null || session.isClosed) {
          session?.close()
          val resumed = openHelloSession(wsUrl, pending.hubId, activeTools)
            ?: return PairOutcome.Failed("Could not reconnect to the Hub to finish pairing", pending)
          session = resumed
          if (resumed.hubKeyId != pending.hubKeyId) {
            return PairOutcome.Failed("Hub key changed during pairing")
          }
          pollParams = pollProof(resumed, pending)
            ?: return PairOutcome.Failed("Could not sign device.poll proof")
        }

        val result =
          try {
            session.call("device.poll", pollParams)
          } catch (e: RpcCallException) {
            when (e.code) {
              ErrorCode.NOT_FOUND -> return PairOutcome.Failed("Pairing request was not found or expired")
              ErrorCode.RATE_LIMITED -> {
                delay(pending.intervalMs)
                continue
              }
              else -> return PairOutcome.Failed(e.message ?: "Could not check the pairing request", pending)
            }
          } catch (e: CancellationException) {
            throw e
          } catch (_: Exception) {
            if (session === registeredSession) {
              session.close()
              session = null
              continue
            }
            return PairOutcome.Failed("Could not check the pairing request", pending)
          }

        when (str(result, "status")) {
          "pending" -> {
            if (waitingForVerification) return PairOutcome.NeedsReauth(pending)
            delay(pending.intervalMs)
          }
          "denied" -> return PairOutcome.Failed("Pairing request was denied")
          "expired" -> return PairOutcome.Failed("Pairing request expired")
          "approved" -> return readIdentity(result, pending)
          else -> return PairOutcome.Failed("Hub returned an invalid pairing status")
        }
      }
      return PairOutcome.Failed("Pairing timed out")
    } finally {
      if (session !== registeredSession) session?.close()
    }
  }

  private fun pollProof(session: HelloSession, pending: PendingPairing): JsonObject? {
    val nodeNonce = Ed25519Crypto.newNonce()
    val input =
      NodeProtocolSigning.devicePollSigningInput(session.hubNonce, nodeNonce, pending.hubKeyId, pending.publicKey)
    val sig = Ed25519Crypto.sign(pending.privateKeySeed, input) ?: return null
    return buildJsonObject {
      putJsonObject("proof") {
        put("publicKey", pending.publicKey)
        put("nodeNonce", nodeNonce)
        put("sig", sig)
      }
    }
  }

  private fun readIdentity(result: JsonObject, pending: PendingPairing): PairOutcome {
    val cert = result["certificate"] as? JsonObject
      ?: return PairOutcome.Failed("Approved response omitted certificate")
    if (!NodeProtocolSigning.verifyDeviceCertificate(
        cert = cert,
        hubPublicKey = pending.hubPublicKey,
        expectedHubKeyId = pending.hubKeyId,
        expectedDevicePublicKey = pending.publicKey,
      )
    ) {
      return PairOutcome.Failed("Hub device certificate signature verification failed")
    }
    val deviceId = str(cert, "deviceId")
    if (deviceId == null || deviceId != str(result, "deviceId")) {
      return PairOutcome.Failed("Approved response did not match the device certificate")
    }
    if (str(cert, "userId") != pending.userId || str(result, "userId") != pending.userId) {
      return PairOutcome.Failed("The browser approved pairing from a different Hub account")
    }
    return PairOutcome.Paired(
      StoredNodeIdentity(
        deviceId = deviceId,
        deviceName = str(result, "deviceName") ?: pending.deviceName,
        userId = pending.userId,
        privateKeySeed = pending.privateKeySeed,
        publicKey = pending.publicKey,
        hubPublicKey = pending.hubPublicKey,
        hubKeyId = pending.hubKeyId,
        certSerial = str(cert, "serial"),
      ),
    )
  }

  private suspend fun openHelloSession(
    wsUrl: String,
    hubId: String,
    activeTools: List<String>,
  ): HelloSession? {
    val opened = CompletableDeferred<WsSocket>()
    val pending = ConcurrentHashMap<String, CompletableDeferred<JsonObject>>()
    val nextId = AtomicLong(1L)
    var closed = false

    val listener =
      object : WsListener {
        override fun onOpen(socket: WsSocket) {
          opened.complete(socket)
        }

        override fun onMessage(text: String) {
          when (val frame = RpcFrameCodec.decode(text, ProtocolLimits.PRE_AUTH_FRAME_BYTES)) {
            is RpcInboundFrame.SuccessResponse -> {
              pending.remove(RpcFrameCodec.idKey(frame.id))?.complete(frame.result)
            }
            is RpcInboundFrame.ErrorResponse -> {
              val id = frame.id ?: return
              pending.remove(RpcFrameCodec.idKey(id))?.completeExceptionally(
                RpcCallException(frame.error.code, frame.error.message),
              )
            }
            else -> Unit
          }
        }

        override fun onFailure(error: Throwable?) {
          closed = true
          if (!opened.isCompleted) {
            opened.completeExceptionally(error ?: IllegalStateException("WebSocket failed"))
          }
          for (d in pending.values) {
            d.completeExceptionally(error ?: IllegalStateException("WebSocket failed"))
          }
          pending.clear()
        }

        override fun onClosed(code: Int, reason: String) {
          closed = true
          if (!opened.isCompleted) {
            opened.completeExceptionally(IllegalStateException("WebSocket closed ($code)"))
          }
          for (d in pending.values) {
            d.completeExceptionally(IllegalStateException("WebSocket closed ($code)"))
          }
          pending.clear()
        }
      }

    val sock =
      try {
        transport.connect(wsUrl, listener)
      } catch (_: Exception) {
        return null
      }

    return try {
      withTimeoutOrNull(requestTimeoutMs) { opened.await() } ?: error("Pairing socket did not open")
      val session = HelloSession(sock, pending, nextId, { closed }, requestTimeoutMs)
      val helloRes =
        session.call(
          "node.hello",
          buildJsonObject {
            put("protocolVersion", ProtocolLimits.PROTOCOL_VERSION)
            put("device", buildAndroidDeviceInfo())
            put("tools", JsonArray(activeTools.map { JsonPrimitive(it) }))
          },
        )
      val protoVer = (helloRes["protocolVersion"] as? JsonPrimitive)?.intOrNull
      if (protoVer != ProtocolLimits.PROTOCOL_VERSION) {
        session.close()
        return null
      }
      val hubKeyId = str(helloRes, "hubKeyId")
      when (HubKeyPinning.verify(secretStore, hubId, hubKeyId)) {
        is HubKeyPinning.Result.Matched,
        is HubKeyPinning.Result.Pinned,
        HubKeyPinning.Result.NoKey,
        -> Unit
        else -> {
          session.close()
          return null
        }
      }
      val hubNonce = str(helloRes, "nonce") ?: run {
        session.close()
        return null
      }
      session.hubNonce = hubNonce
      session.hubKeyId = hubKeyId
      session
    } catch (e: CancellationException) {
      sock.close(1000, "pairing cleanup")
      throw e
    } catch (_: Exception) {
      sock.close(1000, "pairing cleanup")
      null
    }
  }

  private class HelloSession(
    private val socket: WsSocket,
    private val pending: ConcurrentHashMap<String, CompletableDeferred<JsonObject>>,
    private val nextId: AtomicLong,
    private val closedCheck: () -> Boolean,
    private val timeoutMs: Long,
  ) {
    var hubNonce: String = ""
    var hubKeyId: String? = null
    val isClosed: Boolean get() = closedCheck()

    suspend fun call(method: String, params: JsonObject): JsonObject {
      val id = nextId.getAndIncrement()
      val key = "n:$id"
      val deferred = CompletableDeferred<JsonObject>()
      pending[key] = deferred
      val frame = RpcFrameCodec.encodeRequest(id, method, params)
      if (!socket.send(frame)) {
        pending.remove(key)
        throw IllegalStateException("socket closed")
      }
      return try {
        withTimeoutOrNull(timeoutMs) { deferred.await() } ?: error("Pairing request timed out")
      } finally {
        pending.remove(key)
      }
    }

    fun close() {
      socket.close(1000, "done")
    }
  }

  companion object {
    private val USER_CODE = Regex("^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$")

    fun buildAndroidDeviceInfo(): JsonObject {
      val rawRelease: String? = Build.VERSION.RELEASE
      val release = sanitizeLabel(rawRelease ?: "Android", "Android")
      val sdk = Build.VERSION.SDK_INT
      val abis: Array<String>? = Build.SUPPORTED_ABIS
      val arch = sanitizeLabel(abis?.firstOrNull() ?: "arm64-v8a", "arm64-v8a")
      val rawManufacturer: String? = Build.MANUFACTURER
      val rawModel: String? = Build.MODEL
      val model = sanitizeLabel("${rawManufacturer.orEmpty()} ${rawModel.orEmpty()}", "android")
      return buildJsonObject {
        put("os", "android")
        put("osVersion", sanitizeLabel("Android $release (API $sdk)", "Android"))
        put("arch", arch)
        put("hostname", model)
        put("username", "android")
        put("homeDir", "/data")
        put("shells", JsonArray(listOf(JsonPrimitive("/system/bin/sh"))))
        put("tools", JsonArray(emptyList()))
        put("nodeVersion", "android-0.1.0")
        putJsonObject("desktop") {
          put("session", "android")
          put("name", "Android")
        }
      }
    }

    fun sanitizeLabel(raw: String, fallback: String): String {
      val cleaned =
        buildString {
          for (ch in raw) {
            val c = ch.code
            if (c <= 0x1f || (c in 0x7f..0x9f) || c == 0x2028 || c == 0x2029) continue
            append(ch)
            if (length >= 120) break
          }
        }.trim()
      return cleaned.ifEmpty { fallback }
    }

    private fun str(obj: JsonObject, key: String): String? =
      (obj[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf { it.isNotEmpty() }

    private fun long(obj: JsonObject, key: String): Long? =
      (obj[key] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull
  }
}
