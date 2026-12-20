package dev.bokybot.app.node

import dev.bokybot.app.core.Hub
import dev.bokybot.app.node.tools.AndroidToolResult
import dev.bokybot.app.node.tools.PngAttachment
import dev.bokybot.app.protocol.ErrorCode
import dev.bokybot.app.protocol.ProtocolLimits
import dev.bokybot.app.protocol.RpcFrameCodec
import dev.bokybot.app.protocol.RpcInboundFrame
import dev.bokybot.app.rpc.HubKeyPinning
import dev.bokybot.app.rpc.HubWsUrl
import dev.bokybot.app.rpc.ReconnectBackoff
import dev.bokybot.app.rpc.RpcCallException
import dev.bokybot.app.rpc.WsListener
import dev.bokybot.app.rpc.WsSocket
import dev.bokybot.app.rpc.WsTransport
import dev.bokybot.app.security.HubSecretStore
import dev.bokybot.app.security.StoredNodeIdentity
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.cancellation.CancellationException
import kotlin.random.Random
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/**
 * Persistent WebSocket node client for BokyBot `/ws/node`.
 *
 * Implements:
 * - `node.hello` advertising `os: "android"`, `desktop: { session: "android", name: "Android" }`,
 *   and the exact currently active tool names.
 * - Fail-closed `hubKeyId` check against pinned key & [StoredNodeIdentity.hubKeyId].
 * - `node.auth` with `method = "device-sig"` and `deriveSessionId(hubNonce, nodeNonce)`.
 * - Mandatory Ed25519 signature verification of every inbound `tool.call` via [NodeCallVerifier].
 * - Chunked `attachment.put` uploads for PNG screenshots (512 KiB chunks, max 5 MiB).
 * - `tool.result` delivery and `tool.cancel` cancellation of running jobs.
 * - Dynamic reconnect when advertised tools change (`updateActiveTools`).
 */
class NodeWsClient(
  private val hub: Hub,
  private val identity: StoredNodeIdentity,
  private val secretStore: HubSecretStore,
  private val transport: WsTransport,
  private val allowLoopbackHttp: Boolean = false,
  private val initialTools: List<String>,
  private val onStatusChanged: (NodeConnectionStatus) -> Unit,
  private val onExecuteCall: suspend (VerifiedToolCall) -> AndroidToolResult,
  private val onAuthRejected: () -> Unit = {},
  private val dispatcher: CoroutineDispatcher = Dispatchers.IO,
  private val backoff: ReconnectBackoff = ReconnectBackoff(),
  private val requestTimeoutMs: Long = 15_000L,
  private val clockMs: () -> Long = { System.currentTimeMillis() },
) {
  companion object {
    private const val ATTACHMENT_CHUNK_BYTES = 512 * 1024
    private const val MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024
    private const val MAX_TOOL_OUTPUT = 128_000
    private const val MAX_INVALID_FRAMES = 8
    internal const val MAX_PENDING_RESULTS = 64
  }

  private data class PendingToolResult(
    val callId: String,
    val baseParams: JsonObject,
    val pngAttachments: List<PngAttachment>,
  )

  private val scope = CoroutineScope(SupervisorJob() + dispatcher)
  private val nextId = AtomicLong(1L)
  private val callVerifier = NodeCallVerifier()
  private val runningJobs = ConcurrentHashMap<String, Job>()
  private val outboxLock = Any()
  private val pendingResults = LinkedHashMap<String, PendingToolResult>()

  @Volatile
  private var activeCallHub: (suspend (String, JsonObject, Long) -> JsonObject)? = null

  @Volatile
  private var activeTools: List<String> = initialTools

  @Volatile
  private var closed = false

  @Volatile
  private var currentSocket: WsSocket? = null

  @Volatile
  private var reconnectWakeup: CompletableDeferred<Unit>? = null

  @Volatile
  private var forceReconnectRequested = false

  private var loopJob: Job? = null

  fun start() {
    if (closed || loopJob != null) return
    loopJob = scope.launch { runLoop() }
  }

  fun updateActiveTools(nextTools: List<String>) {
    if (closed) return
    val previous = activeTools
    activeTools = nextTools
    if (previous != nextTools) {
      forceReconnectRequested = true
      currentSocket?.close(1000, "tools updated")
      reconnectWakeup?.complete(Unit)
    }
  }

  fun reconnectNow() {
    if (closed) return
    reconnectWakeup?.complete(Unit)
  }

  fun stop() {
    if (closed) return
    closed = true
    activeCallHub = null
    cancelAllRunningAndOutbox()
    reconnectWakeup?.complete(Unit)
    currentSocket?.close(1000, "node stopped")
    currentSocket = null
    onStatusChanged(NodeConnectionStatus.Stopped)
    scope.cancel()
  }

  private fun cancelAllRunningAndOutbox() {
    for (job in runningJobs.values) job.cancel()
    runningJobs.clear()
    synchronized(outboxLock) {
      pendingResults.clear()
    }
  }

  private fun enqueuePendingResult(entry: PendingToolResult) {
    if (closed) return
    synchronized(outboxLock) {
      pendingResults.remove(entry.callId)
      pendingResults[entry.callId] = entry
      while (pendingResults.size > MAX_PENDING_RESULTS) {
        val iter = pendingResults.entries.iterator()
        if (!iter.hasNext()) break
        iter.next()
        iter.remove()
      }
    }
  }

  private suspend fun runLoop() {
    val wsUrl =
      HubWsUrl.nodeUrlFromOrigin(hub.origin, allowLoopbackHttp)
        ?: run {
          onStatusChanged(NodeConnectionStatus.Error("Invalid Hub address"))
          return
        }
    var attempt = 0
    while (!closed) {
      forceReconnectRequested = false
      val outcome = connectOnce(wsUrl)
      if (closed) return
      when (outcome) {
        SessionOutcome.Stop -> {
          cancelAllRunningAndOutbox()
          return
        }
        is SessionOutcome.Retry -> {
          if (outcome.wasStable || forceReconnectRequested) attempt = 0
          val waitMs =
            if (forceReconnectRequested) 150L
            else backoff.delayMs(attempt, Random.nextDouble())
          if (!forceReconnectRequested) {
            onStatusChanged(NodeConnectionStatus.Reconnecting(attempt + 1, outcome.message))
            attempt++
          }
          val wake = CompletableDeferred<Unit>()
          reconnectWakeup = wake
          try {
            withTimeout(waitMs.coerceAtLeast(50L)) { wake.await() }
          } catch (_: TimeoutCancellationException) {
            // Backoff elapsed.
          } catch (_: CancellationException) {
            return
          } finally {
            if (reconnectWakeup === wake) reconnectWakeup = null
          }
        }
      }
    }
  }

  private sealed interface SessionOutcome {
    data object Stop : SessionOutcome

    data class Retry(val wasStable: Boolean, val message: String? = null) : SessionOutcome
  }

  private suspend fun connectOnce(wsUrl: String): SessionOutcome {
    onStatusChanged(NodeConnectionStatus.Connecting)
    callVerifier.resetForReconnect(runningJobs.keys.toSet())

    val opened = CompletableDeferred<WsSocket>()
    val disconnected = CompletableDeferred<Pair<Int?, String?>>()
    val pending = ConcurrentHashMap<String, CompletableDeferred<JsonObject>>()
    var authenticated = false
    var maxFrameBytes = ProtocolLimits.PRE_AUTH_FRAME_BYTES
    var lastSentAt = clockMs()
    var invalidFrames = 0
    var sessionId: String? = null
    var socketRef: WsSocket? = null

    fun sendText(text: String): Boolean {
      val sock = socketRef ?: return false
      val ok = sock.send(text)
      if (ok) lastSentAt = clockMs()
      return ok
    }

    suspend fun callHub(method: String, params: JsonObject, timeoutMs: Long = requestTimeoutMs): JsonObject {
      val id = nextId.getAndIncrement()
      val key = "n:$id"
      val def = CompletableDeferred<JsonObject>()
      pending[key] = def
      val frame = RpcFrameCodec.encodeRequest(id, method, params)
      if (!sendText(frame)) {
        pending.remove(key)
        throw IllegalStateException("socket closed")
      }
      return try {
        withTimeout(timeoutMs) { def.await() }
      } finally {
        pending.remove(key)
      }
    }

    fun handleInboundRequest(frame: RpcInboundFrame.Request) {
      if (frame.method == "ping") {
        val t = (frame.params["t"] as? JsonPrimitive)?.longOrNull ?: clockMs()
        sendText(RpcFrameCodec.encodeResult(frame.id, buildJsonObject { put("t", t) }))
        return
      }
      if (!authenticated) {
        sendText(RpcFrameCodec.encodeError(frame.id, ErrorCode.UNAUTHENTICATED, "not authenticated yet"))
        return
      }
      when (frame.method) {
        "tool.call" -> {
          val toolsSnapshot = activeTools.toSet()
          when (
            val check =
              callVerifier.verifyAndAccept(
                params = frame.params,
                activeTools = toolsSnapshot,
                sessionId = sessionId,
                hubPublicKey = identity.hubPublicKey,
                ownDeviceId = identity.deviceId,
                nowMs = clockMs(),
              )
          ) {
            is CallVerifyResult.Rejected -> {
              sendText(RpcFrameCodec.encodeError(frame.id, check.code, check.message))
            }
            is CallVerifyResult.Accepted -> {
              val call = check.call
              sendText(
                RpcFrameCodec.encodeResult(
                  frame.id,
                  buildJsonObject { put("accepted", true) },
                ),
              )
              val job =
                scope.launch {
                  executeAndReport(call)
                }
              runningJobs[call.callId] = job
            }
          }
        }
        "tool.cancel" -> {
          val callId =
            (frame.params["callId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
          val running =
            if (callId != null) {
              val job = runningJobs[callId]
              if (job != null && job.isActive) {
                job.cancel(CancellationException("cancelled"))
                true
              } else {
                false
              }
            } else {
              false
            }
          sendText(
            RpcFrameCodec.encodeResult(
              frame.id,
              buildJsonObject { put("running", running) },
            ),
          )
        }
        else -> {
          sendText(RpcFrameCodec.encodeError(frame.id, ErrorCode.METHOD_NOT_FOUND, "unknown method"))
        }
      }
    }

    val listener =
      object : WsListener {
        override fun onOpen(socket: WsSocket) {
          socketRef = socket
          currentSocket = socket
          lastSentAt = clockMs()
          opened.complete(socket)
        }

        override fun onMessage(text: String) {
          when (val frame = RpcFrameCodec.decode(text, maxFrameBytes)) {
            is RpcInboundFrame.SuccessResponse -> {
              pending.remove(RpcFrameCodec.idKey(frame.id))?.complete(frame.result)
            }
            is RpcInboundFrame.ErrorResponse -> {
              val id = frame.id ?: return
              pending.remove(RpcFrameCodec.idKey(id))?.completeExceptionally(
                RpcCallException(frame.error.code, frame.error.message),
              )
            }
            is RpcInboundFrame.Request -> handleInboundRequest(frame)
            is RpcInboundFrame.Notification -> {
              invalidFrames++
              if (invalidFrames >= MAX_INVALID_FRAMES) {
                socketRef?.close(1008, "too many invalid frames")
              }
            }
            RpcInboundFrame.Invalid -> {
              invalidFrames++
              if (invalidFrames >= MAX_INVALID_FRAMES) {
                socketRef?.close(1008, "too many invalid frames")
              }
            }
          }
        }

        override fun onFailure(error: Throwable?) {
          if (!opened.isCompleted) {
            opened.completeExceptionally(error ?: IllegalStateException("WebSocket failed"))
          }
          disconnected.complete(null to error?.message)
        }

        override fun onClosed(code: Int, reason: String) {
          if (!opened.isCompleted) {
            opened.completeExceptionally(IllegalStateException("WebSocket closed ($code)"))
          }
          disconnected.complete(code to reason)
        }
      }

    val sock =
      try {
        transport.connect(wsUrl, listener)
      } catch (e: Exception) {
        return SessionOutcome.Retry(wasStable = false, message = e.message)
      }
    currentSocket = sock

    var heartbeatJob: Job? = null
    var flushJob: Job? = null
    var authedAt: Long? = null
    val sessionCallHub: suspend (String, JsonObject, Long) -> JsonObject = ::callHub

    return try {
      withTimeout(requestTimeoutMs) { opened.await() }

      val advertisedTools = activeTools
      val helloRes =
        callHub(
          "node.hello",
          buildJsonObject {
            put("protocolVersion", ProtocolLimits.PROTOCOL_VERSION)
            put("device", NodePairingClient.buildAndroidDeviceInfo())
            put("tools", JsonArray(advertisedTools.map { JsonPrimitive(it) }))
          },
        )
      val protoVer = (helloRes["protocolVersion"] as? JsonPrimitive)?.intOrNull
      if (protoVer != ProtocolLimits.PROTOCOL_VERSION) {
        sock.close(1008, "unsupported protocol")
        onStatusChanged(NodeConnectionStatus.Error("Unsupported Hub protocol version"))
        return SessionOutcome.Stop
      }
      val offeredKeyId = str(helloRes, "hubKeyId")
      if (offeredKeyId != identity.hubKeyId) {
        sock.close(1008, "hub key mismatch")
        onStatusChanged(NodeConnectionStatus.Error("Hub identity key mismatch"))
        return SessionOutcome.Stop
      }
      when (HubKeyPinning.verify(secretStore, hub.id, offeredKeyId)) {
        is HubKeyPinning.Result.Matched,
        is HubKeyPinning.Result.Pinned,
        -> Unit
        else -> {
          sock.close(1008, "hub key pin mismatch")
          onStatusChanged(NodeConnectionStatus.Error("Hub key pin mismatch"))
          return SessionOutcome.Stop
        }
      }

      val hubNonce = str(helloRes, "nonce") ?: throw IllegalStateException("missing hello nonce")
      val nodeNonce = Ed25519Crypto.newNonce()
      val authInput =
        NodeProtocolSigning.nodeAuthSigningInput(
          hubNonce = hubNonce,
          nodeNonce = nodeNonce,
          hubKeyId = identity.hubKeyId,
          deviceId = identity.deviceId,
          protocolVersion = ProtocolLimits.PROTOCOL_VERSION,
        )
      val authSig =
        Ed25519Crypto.sign(identity.privateKeySeed, authInput)
          ?: throw IllegalStateException("failed to sign node.auth")

      sessionId = NodeProtocolSigning.deriveSessionId(hubNonce, nodeNonce)

      callHub(
        "node.auth",
        buildJsonObject {
          put("method", "device-sig")
          put("deviceId", identity.deviceId)
          put("nodeNonce", nodeNonce)
          put("sig", authSig)
        },
      )

      authenticated = true
      authedAt = clockMs()
      maxFrameBytes = ProtocolLimits.FRAME_BYTES
      activeCallHub = sessionCallHub
      onStatusChanged(NodeConnectionStatus.Connected)
      flushJob =
        scope.launch {
          flushPendingResults(sessionCallHub)
        }

      val heartbeatMs =
        ((helloRes["heartbeatMs"] as? JsonPrimitive)?.longOrNull ?: 30_000L).coerceIn(1_000L, 60_000L)
      val checkEveryMs = (heartbeatMs / 2L).coerceAtLeast(500L)
      heartbeatJob =
        scope.launch {
          var pinging = false
          while (authenticated && !closed) {
            delay(checkEveryMs)
            if (!authenticated || closed || pinging) continue
            if (clockMs() - lastSentAt >= heartbeatMs) {
              pinging = true
              try {
                callHub("ping", buildJsonObject { put("t", clockMs()) }, minOf(requestTimeoutMs, heartbeatMs))
              } catch (_: Exception) {
                sock.close(4000, "heartbeat timeout")
                break
              } finally {
                pinging = false
              }
            }
          }
        }

      val (closeCode, closeReason) = disconnected.await()
      if (closeCode == 1008) {
        val reason = closeReason.orEmpty()
        if (reason.contains("revoked", ignoreCase = true)) {
          onAuthRejected()
          onStatusChanged(NodeConnectionStatus.Error("Device revoked — pair again"))
          return SessionOutcome.Stop
        }
      }
      val wasStable = clockMs() - (authedAt ?: clockMs()) >= backoff.stableAfterMs
      SessionOutcome.Retry(wasStable = wasStable, message = closeReason?.takeIf { it.isNotBlank() })
    } catch (e: RpcCallException) {
      if (e.code == ErrorCode.UNAUTHENTICATED || e.code == ErrorCode.FORBIDDEN) {
        onAuthRejected()
        onStatusChanged(NodeConnectionStatus.Error("Device credentials rejected — pair again"))
        SessionOutcome.Stop
      } else {
        SessionOutcome.Retry(wasStable = false, message = e.message)
      }
    } catch (e: TimeoutCancellationException) {
      SessionOutcome.Retry(wasStable = false, message = e.message)
    } catch (e: CancellationException) {
      throw e
    } catch (e: Exception) {
      SessionOutcome.Retry(wasStable = false, message = e.message)
    } finally {
      flushJob?.cancel()
      heartbeatJob?.cancel()
      authenticated = false
      if (activeCallHub === sessionCallHub) {
        activeCallHub = null
      }
      for (d in pending.values) d.cancel()
      pending.clear()
      if (currentSocket === sock) currentSocket = null
      sock.close(1000, "session ended")
    }
  }

  private fun isTerminalResultRejection(code: Int): Boolean =
    code == ErrorCode.NOT_FOUND ||
      code == ErrorCode.INVALID_PARAMS ||
      code == ErrorCode.FORBIDDEN ||
      code == ErrorCode.UNAUTHENTICATED ||
      code == ErrorCode.PAYLOAD_TOO_LARGE

  private suspend fun tryDeliverResult(
    entry: PendingToolResult,
    caller: suspend (String, JsonObject, Long) -> JsonObject,
  ): Boolean {
    val attachmentsJson = ArrayList<JsonObject>(entry.pngAttachments.size)
    for (att in entry.pngAttachments) {
      if (att.bytes.isEmpty() || att.bytes.size > MAX_ATTACHMENT_BYTES) continue
      val uploaded = uploadPngAttachment(entry.callId, att.bytes, att.name, caller) ?: return false
      attachmentsJson.add(uploaded)
    }
    val params =
      if (attachmentsJson.isEmpty()) {
        entry.baseParams
      } else {
        buildJsonObject {
          entry.baseParams.forEach { (k, v) -> put(k, v) }
          put("attachments", buildJsonArray { attachmentsJson.forEach { add(it) } })
        }
      }
    return try {
      caller("tool.result", params, requestTimeoutMs)
      true
    } catch (e: RpcCallException) {
      isTerminalResultRejection(e.code)
    } catch (_: TimeoutCancellationException) {
      false
    } catch (e: CancellationException) {
      throw e
    } catch (_: Exception) {
      false
    }
  }

  private suspend fun flushPendingResults(
    caller: suspend (String, JsonObject, Long) -> JsonObject,
  ) {
    while (!closed && activeCallHub === caller) {
      val next =
        synchronized(outboxLock) {
          pendingResults.values.firstOrNull()
        } ?: return
      if (!tryDeliverResult(next, caller)) {
        return
      }
      synchronized(outboxLock) {
        if (pendingResults[next.callId] === next) {
          pendingResults.remove(next.callId)
        }
      }
    }
  }

  private suspend fun executeAndReport(
    call: VerifiedToolCall,
  ) {
    val startMs = clockMs()
    val outcome =
      try {
        withTimeout(call.timeoutMs) {
          onExecuteCall(call)
        }
      } catch (_: TimeoutCancellationException) {
        AndroidToolResult(
          status = "timeout",
          output = "",
          errorCode = "timeout",
          errorMessage = "tool call timed out",
        )
      } catch (_: CancellationException) {
        AndroidToolResult(
          status = "cancelled",
          output = "",
          errorCode = "cancelled",
          errorMessage = "tool call cancelled",
        )
      } catch (_: Exception) {
        AndroidToolResult(
          status = "error",
          output = "",
          errorCode = "internal_error",
          errorMessage = "tool execution failed",
        )
      } finally {
        runningJobs.remove(call.callId)
        callVerifier.markFinished(call.callId)
      }

    val durationMs = (clockMs() - startMs).coerceAtLeast(0L)
    val clippedOutput =
      if (outcome.output.length > MAX_TOOL_OUTPUT) {
        outcome.output.take(MAX_TOOL_OUTPUT)
      } else {
        outcome.output
      }
    val truncated = outcome.truncated || outcome.output.length > MAX_TOOL_OUTPUT

    val baseParams =
      buildJsonObject {
        put("callId", call.callId)
        put("status", outcome.status)
        put("output", clippedOutput)
        put("truncated", truncated)
        outcome.exitCode?.let { put("exitCode", it) }
        if (outcome.errorCode != null && outcome.errorMessage != null) {
          putJsonObject("error") {
            put("code", outcome.errorCode.take(64))
            put("message", outcome.errorMessage.take(4000))
          }
        }
        put("durationMs", durationMs)
      }

    val entry =
      PendingToolResult(
        callId = call.callId,
        baseParams = baseParams,
        pngAttachments = if (outcome.status == "ok") outcome.pngAttachments else emptyList(),
      )
    val caller = activeCallHub
    if (caller == null || !tryDeliverResult(entry, caller)) {
      enqueuePendingResult(entry)
      val current = activeCallHub
      if (current != null && current !== caller) {
        scope.launch { flushPendingResults(current) }
      }
    }
  }

  private suspend fun uploadPngAttachment(
    callId: String,
    bytes: ByteArray,
    name: String,
    callHub: suspend (String, JsonObject, Long) -> JsonObject,
  ): JsonObject? {
    if (bytes.isEmpty() || bytes.size > MAX_ATTACHMENT_BYTES) return null
    val totalChunks = maxOf(1, (bytes.size + ATTACHMENT_CHUNK_BYTES - 1) / ATTACHMENT_CHUNK_BYTES)
    var attachmentId: String? = null
    for (chunk in 0 until totalChunks) {
      val from = chunk * ATTACHMENT_CHUNK_BYTES
      val to = minOf(bytes.size, from + ATTACHMENT_CHUNK_BYTES)
      val slice = bytes.copyOfRange(from, to)
      val b64 = Base64.getEncoder().encodeToString(slice)
      val params =
        buildJsonObject {
          put("callId", callId)
          put("chunk", chunk)
          put("data", b64)
          put("last", chunk == totalChunks - 1)
          if (chunk == 0) {
            put("mediaType", "image/png")
            put("size", bytes.size)
            put("name", name.take(120))
          } else if (attachmentId != null) {
            put("id", attachmentId!!)
          }
        }
      val res =
        try {
          callHub("attachment.put", params, requestTimeoutMs)
        } catch (_: TimeoutCancellationException) {
          return null
        } catch (e: CancellationException) {
          throw e
        } catch (_: Exception) {
          return null
        }
      attachmentId = str(res, "id") ?: return null
    }
    val id = attachmentId ?: return null
    return buildJsonObject {
      put("id", id)
      put("mediaType", "image/png")
      put("size", bytes.size)
      put("name", name.take(120))
    }
  }

  private fun str(obj: JsonObject, key: String): String? =
    (obj[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf { it.isNotEmpty() }
}
