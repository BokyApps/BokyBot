package dev.bokybot.app.node

import android.os.Build
import dev.bokybot.app.core.Hub
import dev.bokybot.app.protocol.ErrorCode
import dev.bokybot.app.protocol.ProtocolLimits
import dev.bokybot.app.protocol.RpcFrameCodec
import dev.bokybot.app.protocol.RpcInboundFrame
import dev.bokybot.app.rpc.HubKeyPinning
import dev.bokybot.app.rpc.HubRpcClient
import dev.bokybot.app.rpc.HubWsUrl
import dev.bokybot.app.rpc.RpcCallException
import dev.bokybot.app.rpc.WsListener
import dev.bokybot.app.rpc.WsSocket
import dev.bokybot.app.rpc.WsTransport
import dev.bokybot.app.security.HubSecretStore
import dev.bokybot.app.security.StoredNodeIdentity
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/**
 * Zero-clipboard 1-click pairing flow over `/ws/node` + `HubRpcClient.approveDevice`:
 * 1. Generates a fresh Ed25519 keypair.
 * 2. Opens `/ws/node`, sends `node.hello`, and pins/verifies `hello.hubKeyId`.
 * 3. Sends signed `device.register` -> receives `userCode`, `verificationUri`, `hub` info.
 * 4. Computes local `checkCode = deviceCheckCode(publicKey)` (never sent by Hub) and calls
 *    `device.approve` via the signed-in `HubRpcClient`.
 * 5. Polls `device.poll` (reconnecting with signed `devicePollSigningInput` proof if the
 *    pre-auth socket closed), verifies `DeviceCertificate`, and returns [PairOutcome.Paired].
 */
class NodePairingClient(
  private val transport: WsTransport,
  private val secretStore: HubSecretStore,
  private val allowLoopbackHttp: Boolean = false,
  private val requestTimeoutMs: Long = 15_000L,
  private val clockMs: () -> Long = { System.currentTimeMillis() },
) {
  sealed interface PairOutcome {
    data class Paired(val identity: StoredNodeIdentity) : PairOutcome

    data class NeedsReauth(
      val userCode: String,
      val checkCode: String,
      val verificationUri: String,
    ) : PairOutcome

    data class Failed(val message: String) : PairOutcome
  }

  suspend fun autoPair(
    hub: Hub,
    hubRpcClient: HubRpcClient?,
    deviceName: String,
    activeTools: List<String>,
  ): PairOutcome {
    val wsUrl =
      HubWsUrl.nodeUrlFromOrigin(hub.origin, allowLoopbackHttp)
        ?: return PairOutcome.Failed("Invalid Hub address")

    val keyPair = Ed25519Crypto.generateKeyPair()
    val checkCode = NodeProtocolSigning.deviceCheckCode(keyPair.publicKey)
    val cleanName = sanitizeLabel(deviceName, "Android Phone")

    val regSession = openHelloSession(wsUrl, hub.id, activeTools)
      ?: return PairOutcome.Failed("Could not connect to Hub /ws/node")

    val regRes: JsonObject
    var activeSession: HelloSession? = regSession
    try {
      val hubKeyId = regSession.hubKeyId
        ?: return PairOutcome.Failed("Hub did not present a signing key for pairing")

      val regNodeNonce = Ed25519Crypto.newNonce()
      val regInput =
        NodeProtocolSigning.deviceRegisterSigningInput(
          hubNonce = regSession.hubNonce,
          nodeNonce = regNodeNonce,
          hubKeyId = hubKeyId,
          publicKey = keyPair.publicKey,
          name = cleanName,
        )
      val regSig =
        Ed25519Crypto.sign(keyPair.privateKeySeed, regInput)
          ?: return PairOutcome.Failed("Could not sign pairing request")

      regRes =
        regSession.call(
          "device.register",
          buildJsonObject {
            put("publicKey", keyPair.publicKey)
            put("nodeNonce", regNodeNonce)
            put("name", cleanName)
            put("sig", regSig)
          },
        )
    } catch (e: RpcCallException) {
      regSession.close()
      return PairOutcome.Failed("Registration failed: ${e.message}")
    } catch (e: Exception) {
      regSession.close()
      return PairOutcome.Failed(e.message ?: "Pairing registration failed")
    }

    val userCode = str(regRes, "userCode")
      ?: run {
        activeSession?.close()
        return PairOutcome.Failed("Hub omitted userCode")
      }
    val verificationUri = str(regRes, "verificationUri") ?: "${hub.origin}/device"
    val expiresAt = long(regRes, "expiresAt") ?: (clockMs() + 10 * 60_000L)
    val intervalMs = (long(regRes, "intervalMs") ?: 5_000L).coerceIn(1_000L, 15_000L)
    val hubObj = regRes["hub"] as? JsonObject
      ?: run {
        activeSession?.close()
        return PairOutcome.Failed("Hub omitted identity info")
      }
    val hubPublicKey = str(hubObj, "publicKey")
    val hubKeyId = str(hubObj, "keyId")
    if (hubPublicKey == null ||
      hubKeyId == null ||
      hubKeyId != regSession.hubKeyId ||
      Ed25519Crypto.keyFingerprint(hubPublicKey) != hubKeyId
    ) {
      activeSession?.close()
      return PairOutcome.Failed("Hub key fingerprint verification failed")
    }

    // Attempt zero-clipboard automatic approval via signed-in client session.
    var needsReauth = false
    if (hubRpcClient != null) {
      try {
        hubRpcClient.approveDevice(userCode = userCode, checkCode = checkCode, name = cleanName)
      } catch (e: RpcCallException) {
        if (e.code == ErrorCode.REAUTH_REQUIRED) {
          needsReauth = true
        }
      } catch (_: Exception) {
        // Fall through to polling if user approves via browser.
      }
    }

    if (needsReauth) {
      activeSession?.close()
      return PairOutcome.NeedsReauth(
        userCode = userCode,
        checkCode = checkCode,
        verificationUri = verificationUri,
      )
    }

    // Poll until approved, denied, or expired (reconnecting with signed proof if pre-auth closed).
    var firstPoll = true
    while (clockMs() < expiresAt) {
      if (!firstPoll) {
        delay(intervalMs)
      }
      firstPoll = false

      var pollRes: JsonObject? = null
      val current = activeSession
      if (current != null && !current.isClosed) {
        try {
          pollRes = current.call("device.poll", JsonObject(emptyMap()))
        } catch (e: RpcCallException) {
          if (e.code == ErrorCode.RATE_LIMITED) {
            delay(intervalMs)
            continue
          }
          current.close()
          activeSession = null
        } catch (_: Exception) {
          current.close()
          activeSession = null
        }
      }

      if (pollRes == null) {
        val reconnect = openHelloSession(wsUrl, hub.id, activeTools) ?: continue
        try {
          if (reconnect.hubKeyId != hubKeyId) {
            reconnect.close()
            return PairOutcome.Failed("Hub key changed during pairing")
          }
          val pollNonce = Ed25519Crypto.newNonce()
          val pollInput =
            NodeProtocolSigning.devicePollSigningInput(
              hubNonce = reconnect.hubNonce,
              nodeNonce = pollNonce,
              hubKeyId = hubKeyId,
              publicKey = keyPair.publicKey,
            )
          val pollSig =
            Ed25519Crypto.sign(keyPair.privateKeySeed, pollInput)
              ?: run {
                reconnect.close()
                return PairOutcome.Failed("Could not sign device.poll proof")
              }
          pollRes =
            reconnect.call(
              "device.poll",
              buildJsonObject {
                putJsonObject("proof") {
                  put("publicKey", keyPair.publicKey)
                  put("nodeNonce", pollNonce)
                  put("sig", pollSig)
                }
              },
            )
          activeSession = reconnect
        } catch (e: RpcCallException) {
          reconnect.close()
          if (e.code == ErrorCode.NOT_FOUND) {
            return PairOutcome.Failed("Pairing request was not found or expired")
          }
          if (e.code == ErrorCode.RATE_LIMITED) {
            delay(intervalMs)
          }
          continue
        } catch (_: Exception) {
          reconnect.close()
          continue
        }
      }

      when (str(pollRes, "status")) {
        "pending" -> continue
        "denied" -> {
          activeSession?.close()
          return PairOutcome.Failed("Pairing request was denied")
        }
        "expired" -> {
          activeSession?.close()
          return PairOutcome.Failed("Pairing request expired")
        }
        "approved" -> {
          activeSession?.close()
          val deviceId = str(pollRes, "deviceId")
            ?: return PairOutcome.Failed("Approved response omitted deviceId")
          val userId = str(pollRes, "userId")
            ?: return PairOutcome.Failed("Approved response omitted userId")
          val approvedName = str(pollRes, "deviceName") ?: cleanName
          val cert = pollRes["certificate"] as? JsonObject
            ?: return PairOutcome.Failed("Approved response omitted certificate")
          if (!NodeProtocolSigning.verifyDeviceCertificate(
              cert = cert,
              hubPublicKey = hubPublicKey,
              expectedHubKeyId = hubKeyId,
              expectedDevicePublicKey = keyPair.publicKey,
            )
          ) {
            return PairOutcome.Failed("Hub device certificate signature verification failed")
          }
          val identity =
            StoredNodeIdentity(
              deviceId = deviceId,
              deviceName = approvedName,
              userId = userId,
              privateKeySeed = keyPair.privateKeySeed,
              publicKey = keyPair.publicKey,
              hubPublicKey = hubPublicKey,
              hubKeyId = hubKeyId,
              certSerial = str(cert, "serial"),
            )
          if (!secretStore.setNodeIdentity(hub.id, identity)) {
            return PairOutcome.Failed("Failed to persist encrypted node identity")
          }
          return PairOutcome.Paired(identity)
        }
      }
    }

    activeSession?.close()
    return PairOutcome.Failed("Pairing timed out")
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
    lateinit var socketRef: WsSocket

    val listener =
      object : WsListener {
        override fun onOpen(socket: WsSocket) {
          socketRef = socket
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
      withTimeout(requestTimeoutMs) { opened.await() }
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
        withTimeout(timeoutMs) { deferred.await() }
      } finally {
        pending.remove(key)
      }
    }

    fun close() {
      socket.close(1000, "done")
    }
  }

  companion object {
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
