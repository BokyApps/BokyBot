package dev.bokybot.app.rpc

import dev.bokybot.app.cache.HubCache
import dev.bokybot.app.cache.HubSnapshot
import dev.bokybot.app.core.Hub
import dev.bokybot.app.core.Login
import dev.bokybot.app.protocol.ApprovalRespondResult
import dev.bokybot.app.protocol.AuthResult
import dev.bokybot.app.protocol.Bot
import dev.bokybot.app.protocol.BotListResult
import dev.bokybot.app.protocol.ChatSendResult
import dev.bokybot.app.protocol.ConversationDeleteResult
import dev.bokybot.app.protocol.ConversationRestartResult
import dev.bokybot.app.protocol.ConversationResult
import dev.bokybot.app.protocol.DeviceApproveResult
import dev.bokybot.app.protocol.ErrorCode
import dev.bokybot.app.protocol.HelloResult
import dev.bokybot.app.protocol.HubEvent
import dev.bokybot.app.protocol.HubEventParser
import dev.bokybot.app.protocol.OkResult
import dev.bokybot.app.protocol.ProtocolLimits
import dev.bokybot.app.protocol.PushConfigResult
import dev.bokybot.app.protocol.PushSubscribeResult
import dev.bokybot.app.protocol.PushUnsubscribeResult
import dev.bokybot.app.protocol.RpcFrameCodec
import dev.bokybot.app.protocol.RpcInboundFrame
import dev.bokybot.app.protocol.RunCancelResult
import dev.bokybot.app.protocol.SecretAnswerResult
import dev.bokybot.app.protocol.SubscribeResult
import dev.bokybot.app.protocol.TaskListResult
import dev.bokybot.app.security.HubSecretStore
import dev.bokybot.app.state.HubState
import dev.bokybot.app.state.HubStateReducer
import java.io.IOException
import java.security.SecureRandom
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
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

class RpcCallException(
  val code: Int,
  override val message: String,
) : Exception(message)

class HubTransportException(override val message: String) : IOException(message)

sealed interface ConnectionState {
  data object Disconnected : ConnectionState

  data object Connecting : ConnectionState

  data object Authenticating : ConnectionState

  data class Syncing(val headSeq: Long) : ConnectionState

  data object Live : ConnectionState

  data class Reconnecting(
    val attempt: Int,
    val retryAtMs: Long,
    val message: String? = null,
  ) : ConnectionState

  data class AuthRequired(val message: String? = null) : ConnectionState

  data class HubKeyChanged(
    val pinnedKeyId: String,
    val offeredKeyId: String?,
  ) : ConnectionState

  data class UnsupportedProtocol(val message: String) : ConnectionState

  data object Closed : ConnectionState
}

/**
 * Native JSON-RPC 2.0 WebSocket client for one BokyBot Hub (`/ws/client`).
 *
 * Lifecycle:
 * 1. Hydrates cached snapshot immediately for zero-jank cold-start display.
 * 2. Opens `/ws/client` -> `client.hello` -> TOFU `hubKeyId` pin check -> `client.auth`
 *    (`method = "session"`). Fails closed on key mismatch before sending any credential.
 * 3. Fetches `bot.list`, subscribes via `client.subscribe(cursor = lastSeq)` (handling
 *    `CursorExpired` with full state reset + `cursor = 0` resync), and reduces streaming
 *    events into [hubState].
 * 4. Maintains bidirectional application-level `ping` heartbeat and exponential backoff
 *    with jitter + immediate network-change reconnect via [reconnectNow].
 */
class HubRpcClient(
  val hub: Hub,
  private val secretStore: HubSecretStore,
  private val cache: HubCache,
  private val transport: WsTransport,
  private val allowLoopbackHttp: Boolean = false,
  private val clientVersion: String = "0.1.0",
  private val backoff: ReconnectBackoff = ReconnectBackoff(),
  private val requestTimeoutMs: Long = 15_000L,
  private val persistDelayMs: Long = 250L,
  private val dispatcher: CoroutineDispatcher = Dispatchers.IO,
  private val clockMs: () -> Long = { System.currentTimeMillis() },
  private val randomSample: () -> Double = { Random.nextDouble() },
  private val onBotsSynced: (List<dev.bokybot.app.protocol.Bot>) -> Unit = {},
  private val onAuthCleared: () -> Unit = {},
) {
  companion object {
    private const val CLOSE_HEARTBEAT_TIMEOUT = 4000
    private const val CLOSE_SIGNED_OUT = 4001
    private const val MAX_INVALID_FRAMES = 5
    private const val SEND_ATTEMPTS = 3

    private val secureRandom = SecureRandom()

    fun newClientMessageId(): String {
      val bytes = ByteArray(18)
      secureRandom.nextBytes(bytes)
      return "c_" + Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
    }

    internal fun scrubToken(text: String, token: String?): String {
      val stripped =
        if (!token.isNullOrEmpty()) text.replace(token, "[redacted]") else text
      return stripped.take(200)
    }
  }

  private val scope = CoroutineScope(SupervisorJob() + dispatcher)
  private val eventChannel = Channel<HubEvent>(Channel.UNLIMITED)
  private val nextId = AtomicLong(1L)
  private val pending = ConcurrentHashMap<String, CompletableDeferred<JsonObject>>()

  private val _connectionState = MutableStateFlow<ConnectionState>(ConnectionState.Disconnected)
  val connectionState: StateFlow<ConnectionState> = _connectionState.asStateFlow()

  private val _hubState = MutableStateFlow(HubState())
  val hubState: StateFlow<HubState> = _hubState.asStateFlow()

  private var started = false
  private var closed = false
  private var lifecycleJob: Job? = null
  private var reconnectWakeup: CompletableDeferred<Unit>? = null
  private var persistJob: Job? = null
  private var botRefreshJob: Job? = null

  @Volatile
  private var activeSocket: WsSocket? = null

  @Volatile
  private var activeAuthenticated = false

  @Volatile
  private var activeMaxFrameBytes = ProtocolLimits.PRE_AUTH_FRAME_BYTES

  @Volatile
  private var activeLastSentAtMs = 0L

  private val stateLock = Any()

  @Volatile
  private var subscribeHeadSeq: Long? = null

  @Volatile
  private var lastSyncedBotsVersion = 0L

  @Volatile
  private var currentSessionToken: String? = null

  @Synchronized
  fun start() {
    if (closed || started) return
    started = true
    val cached = cache.load(hub.id)
    if (cached != null) {
      val loaded = cached.toState()
      _hubState.value = loaded
      lastSyncedBotsVersion = loaded.botsVersion
    }
    scope.launch {
      for (event in eventChannel) {
        applyInboundEvent(event)
      }
    }
    lifecycleJob = scope.launch { runConnectionLoop() }
  }

  /** Triggers an immediate reconnect (for example when connectivity changes or user retries). */
  fun reconnectNow() {
    if (closed) return
    val state = _connectionState.value
    if (state is ConnectionState.HubKeyChanged || state is ConnectionState.UnsupportedProtocol) {
      return
    }
    if (!started) {
      start()
      return
    }
    val wake = reconnectWakeup
    if (wake != null) {
      wake.complete(Unit)
    } else if (lifecycleJob?.isActive != true) {
      lifecycleJob = scope.launch { runConnectionLoop() }
    }
  }

  /** Called after user explicitly approves replacing a changed Hub key pin. */
  fun trustNewHubKey(offeredKeyId: String?) {
    if (closed) return
    if (!HubKeyPinning.trustNewKey(secretStore, hub.id, offeredKeyId)) return
    _connectionState.value = ConnectionState.Disconnected
    if (lifecycleJob?.isActive != true) {
      lifecycleJob = scope.launch { runConnectionLoop() }
    } else {
      reconnectWakeup?.complete(Unit)
    }
  }

  /** Marks a conversation read locally so unread counts drop and persist. */
  fun markConversationRead(conversationId: String, readAtMs: Long = clockMs()) {
    _hubState.update { HubStateReducer.markConversationRead(it, conversationId, readAtMs) }
    schedulePersist()
  }

  /** Clears local cache and resets client state (used on explicit sign-out). */
  fun clearLocalStateOnSignOut() {
    activeAuthenticated = false
    activeSocket?.close(1000, "signed out")
    activeSocket = null
    cache.clear(hub.id)
    _hubState.value = HubState()
    _connectionState.value = ConnectionState.AuthRequired(null)
    onAuthCleared()
  }

  fun close() {
    if (closed) return
    closed = true
    activeAuthenticated = false
    eventChannel.close()
    reconnectWakeup?.complete(Unit)
    failAllPending(HubTransportException("client closed"))
    activeSocket?.close(1000, "client closed")
    activeSocket = null
    _connectionState.value = ConnectionState.Closed
    scope.cancel()
  }

  // ── Public RPC Methods ────────────────────────────────────────────────────────

  suspend fun listBots(): BotListResult =
    call("bot.list", JsonObject(emptyMap()), BotListResult.serializer()).also { res ->
      _hubState.update { state ->
        state.copy(bots = res.bots, primaryBotId = res.primaryBotId)
      }
      onBotsSynced(res.bots)
      schedulePersist()
    }

  suspend fun listTasks(stateFilter: String? = null, botId: String? = null): TaskListResult {
    val params = buildJsonObject {
      stateFilter?.let { put("state", it) }
      botId?.let { put("botId", it) }
    }
    val res = call("task.list", params, TaskListResult.serializer())
    _hubState.update { current ->
      val map = LinkedHashMap<String, dev.bokybot.app.protocol.Task>()
      for (t in res.tasks) map[t.id] = t
      current.copy(tasks = map)
    }
    schedulePersist()
    return res
  }

  suspend fun sendChat(
    conversationId: String? = null,
    botId: String? = null,
    botIds: List<String>? = null,
    text: String,
    attachments: List<String> = emptyList(),
    clientMessageId: String = newClientMessageId(),
  ): ChatSendResult {
    val params = buildJsonObject {
      put("clientMessageId", clientMessageId)
      conversationId?.let { put("conversationId", it) }
      botId?.let { put("botId", it) }
      if (!botIds.isNullOrEmpty()) {
        put("botIds", buildJsonArray { botIds.forEach { add(JsonPrimitive(it)) } })
      }
      if (attachments.isNotEmpty()) {
        put("attachments", buildJsonArray { attachments.forEach { add(JsonPrimitive(it)) } })
      }
      put("text", text)
    }
    var lastError: Throwable? = null
    repeat(SEND_ATTEMPTS) { attempt ->
      try {
        return call("chat.send", params, ChatSendResult.serializer())
      } catch (e: HubTransportException) {
        lastError = e
        if (attempt < SEND_ATTEMPTS - 1 && !closed) {
          delay(250L * (attempt + 1))
        }
      }
    }
    throw lastError ?: HubTransportException("send failed")
  }

  suspend fun cancelRun(runId: String): RunCancelResult =
    call(
      "run.cancel",
      buildJsonObject { put("runId", runId) },
      RunCancelResult.serializer(),
    )

  suspend fun createTopic(
    botId: String,
    title: String? = null,
    expiryDays: Int? = null,
  ): ConversationResult {
    val params = buildJsonObject {
      put("botId", botId)
      title?.takeIf { it.isNotBlank() }?.let { put("title", it.trim()) }
      expiryDays?.let { put("expiryDays", it) }
    }
    val result = call("conversation.createTopic", params, ConversationResult.serializer())
    _hubState.update { state ->
      if (result.conversation.id in state.deletedConversations) {
        state
      } else {
        state.copy(conversations = state.conversations + (result.conversation.id to result.conversation))
      }
    }
    schedulePersist()
    return result
  }

  suspend fun updateConversation(
    conversationId: String,
    title: String,
  ): ConversationResult {
    val result =
      call(
        "conversation.update",
        buildJsonObject {
          put("conversationId", conversationId)
          put("title", title.trim())
        },
        ConversationResult.serializer(),
      )
    _hubState.update { state ->
      if (result.conversation.id in state.deletedConversations) {
        state
      } else {
        state.copy(conversations = state.conversations + (result.conversation.id to result.conversation))
      }
    }
    schedulePersist()
    return result
  }

  suspend fun deleteConversation(conversationId: String): ConversationDeleteResult =
    call(
      "conversation.delete",
      buildJsonObject { put("conversationId", conversationId) },
      ConversationDeleteResult.serializer(),
    )

  suspend fun restartConversation(conversationId: String): ConversationRestartResult =
    call(
      "conversation.restart",
      buildJsonObject { put("conversationId", conversationId) },
      ConversationRestartResult.serializer(),
    )

  suspend fun setConversationBots(
    conversationId: String,
    botIds: List<String>,
  ): ConversationResult =
    call(
      "conversation.setBots",
      buildJsonObject {
        put("conversationId", conversationId)
        put("botIds", buildJsonArray { botIds.forEach { add(JsonPrimitive(it)) } })
      },
      ConversationResult.serializer(),
    )

  suspend fun respondApproval(
    approvalId: String,
    decision: String,
    argsHash: String,
    scopeValue: String = "once",
  ): ApprovalRespondResult =
    call(
      "approval.respond",
      buildJsonObject {
        put("approvalId", approvalId)
        put("decision", decision)
        put("argsHash", argsHash)
        put("scope", scopeValue)
      },
      ApprovalRespondResult.serializer(),
    )

  suspend fun approveDevice(
    userCode: String,
    checkCode: String,
    name: String? = null,
  ): DeviceApproveResult =
    call(
      "device.approve",
      buildJsonObject {
        put("userCode", userCode)
        put("checkCode", checkCode)
        name?.takeIf { it.isNotBlank() }?.let { put("name", it.trim()) }
      },
      DeviceApproveResult.serializer(),
    )

  suspend fun submitPlainSecret(
    requestId: String,
    secret: String,
  ): SecretAnswerResult =
    call(
      "secret.submit",
      buildJsonObject {
        put("requestId", requestId)
        put("secret", secret)
      },
      SecretAnswerResult.serializer(),
    )

  suspend fun submitVaultSecret(
    requestId: String,
    values: JsonObject,
    name: String? = null,
    expiresInSeconds: Long? = null,
  ): SecretAnswerResult =
    call(
      "secret.submit",
      buildJsonObject {
        put("requestId", requestId)
        put("values", values)
        name?.takeIf { it.isNotBlank() }?.let { put("name", it.trim()) }
        expiresInSeconds?.let { put("expiresIn", it) }
      },
      SecretAnswerResult.serializer(),
    )

  suspend fun cancelSecret(requestId: String): SecretAnswerResult =
    call(
      "secret.cancel",
      buildJsonObject { put("requestId", requestId) },
      SecretAnswerResult.serializer(),
    )

  suspend fun finishBrowserHelp(
    helpId: String,
    outcome: String = "done",
  ): OkResult =
    call(
      "takeover.finish",
      buildJsonObject {
        put("helpId", helpId)
        put("outcome", outcome)
      },
      OkResult.serializer(),
    )

  suspend fun finishDesktopHelp(
    helpId: String,
    outcome: String = "done",
  ): OkResult =
    call(
      "desktophelp.finish",
      buildJsonObject {
        put("helpId", helpId)
        put("outcome", outcome)
      },
      OkResult.serializer(),
    )

  suspend fun pushConfig(): PushConfigResult =
    call("push.config", JsonObject(emptyMap()), PushConfigResult.serializer())

  suspend fun pushSubscribe(
    endpoint: String,
    p256dh: String,
    auth: String,
    content: String = "preview",
  ): PushSubscribeResult =
    call(
      "push.subscribe",
      buildJsonObject {
        put("endpoint", endpoint)
        putJsonObject("keys") {
          put("p256dh", p256dh)
          put("auth", auth)
        }
        put("content", content)
      },
      PushSubscribeResult.serializer(),
    )

  suspend fun pushUnsubscribe(endpoint: String): PushUnsubscribeResult =
    call(
      "push.unsubscribe",
      buildJsonObject { put("endpoint", endpoint) },
      PushUnsubscribeResult.serializer(),
    )

  // ── Internal Connection Loop & Framing ────────────────────────────────────────

  private suspend fun runConnectionLoop() {
    var attempt = 0
    while (!closed) {
      val token = secretStore.getSessionToken(hub.id)
      if (!Login.isValidToken(token)) {
        currentSessionToken = null
        _connectionState.value = ConnectionState.AuthRequired(null)
        return
      }
      currentSessionToken = token

      val wsUrl = HubWsUrl.fromOrigin(hub.origin, allowLoopbackHttp)
      if (wsUrl == null) {
        _connectionState.value = ConnectionState.UnsupportedProtocol("Invalid Hub address")
        return
      }

      val outcome = connectOnce(wsUrl, token!!)
      when (outcome) {
        SessionOutcome.StopLoop -> return
        is SessionOutcome.Retry -> {
          if (outcome.wasStable) attempt = 0
          val waitMs = backoff.delayMs(attempt, randomSample())
          val retryAt = clockMs() + waitMs
          _connectionState.value =
            ConnectionState.Reconnecting(
              attempt = attempt + 1,
              retryAtMs = retryAt,
              message = outcome.message?.let { scrubToken(it, token) },
            )
          attempt++
          val wake = CompletableDeferred<Unit>()
          reconnectWakeup = wake
          try {
            withTimeout(waitMs.coerceAtLeast(1L)) { wake.await() }
          } catch (_: CancellationException) {
            throw CancellationException("Client stopped")
          } catch (_: Exception) {
            // Delay elapsed normally or woken early.
          } finally {
            if (reconnectWakeup === wake) reconnectWakeup = null
          }
        }
      }
    }
  }

  private sealed interface SessionOutcome {
    data object StopLoop : SessionOutcome

    data class Retry(
      val wasStable: Boolean,
      val message: String? = null,
    ) : SessionOutcome
  }

  private suspend fun connectOnce(wsUrl: String, token: String): SessionOutcome {
    _connectionState.value = ConnectionState.Connecting
    activeAuthenticated = false
    activeMaxFrameBytes = ProtocolLimits.PRE_AUTH_FRAME_BYTES
    subscribeHeadSeq = null

    val opened = CompletableDeferred<WsSocket>()
    val disconnected = CompletableDeferred<Pair<Int?, String?>>()
    var invalidFrames = 0

    lateinit var socketHandle: WsSocket
    val listener =
      object : WsListener {
        override fun onOpen(socket: WsSocket) {
          socketHandle = socket
          activeSocket = socket
          activeLastSentAtMs = clockMs()
          opened.complete(socket)
        }

        override fun onMessage(text: String) {
          when (val frame = RpcFrameCodec.decode(text, activeMaxFrameBytes)) {
            is RpcInboundFrame.SuccessResponse -> {
              pending.remove(RpcFrameCodec.idKey(frame.id))?.complete(frame.result)
            }
            is RpcInboundFrame.ErrorResponse -> {
              val id = frame.id ?: return
              pending.remove(RpcFrameCodec.idKey(id))?.completeExceptionally(
                RpcCallException(frame.error.code, scrubToken(frame.error.message, currentSessionToken)),
              )
            }
            is RpcInboundFrame.Request -> {
              if (frame.method == "ping") {
                val t =
                  (frame.params["t"] as? JsonPrimitive)?.content?.toLongOrNull() ?: clockMs()
                sendRaw(
                  socketHandle,
                  RpcFrameCodec.encodeResult(frame.id, buildJsonObject { put("t", t) }),
                )
              } else {
                sendRaw(
                  socketHandle,
                  RpcFrameCodec.encodeError(frame.id, ErrorCode.METHOD_NOT_FOUND, "method not found"),
                )
              }
            }
            is RpcInboundFrame.Notification -> {
              if (frame.method == "event") {
                val event = HubEventParser.parse(frame.params)
                if (event != null) {
                  eventChannel.trySend(event)
                }
              }
            }
            RpcInboundFrame.Invalid -> {
              invalidFrames++
              if (invalidFrames >= MAX_INVALID_FRAMES) {
                socketHandle.close(1008, "too many invalid frames")
              }
            }
          }
        }

        override fun onFailure(error: Throwable?) {
          if (!opened.isCompleted) {
            opened.completeExceptionally(
              error ?: HubTransportException("WebSocket connection failed"),
            )
          }
          disconnected.complete(null to error?.message)
        }

        override fun onClosed(code: Int, reason: String) {
          if (!opened.isCompleted) {
            opened.completeExceptionally(HubTransportException("WebSocket closed ($code)"))
          }
          disconnected.complete(code to reason)
        }
      }

    val initialSocket =
      try {
        transport.connect(wsUrl, listener)
      } catch (e: Exception) {
        return SessionOutcome.Retry(wasStable = false, message = e.message)
      }
    activeSocket = initialSocket

    var heartbeatJob: Job? = null
    var authenticatedAtMs: Long? = null

    try {
      withTimeout(requestTimeoutMs) { opened.await() }

      // 1. client.hello
      val helloParams = buildJsonObject {
        put("protocolVersion", ProtocolLimits.PROTOCOL_VERSION)
        putJsonObject("client") {
          put("name", "bokybot-android")
          put("version", clientVersion)
        }
        put(
          "features",
          JsonArray(
            listOf(
              JsonPrimitive("secret.sudo"),
              JsonPrimitive("secret.terminal"),
            ),
          ),
        )
      }
      val hello = callRaw(initialSocket, "client.hello", helloParams, HelloResult.serializer())
      if (hello.protocolVersion != ProtocolLimits.PROTOCOL_VERSION) {
        initialSocket.close(1008, "unsupported protocol")
        _connectionState.value =
          ConnectionState.UnsupportedProtocol("Unsupported Hub protocol version ${hello.protocolVersion}")
        return SessionOutcome.StopLoop
      }

      // 2. TOFU hubKeyId verification BEFORE sending any credential!
      when (val pinCheck = HubKeyPinning.verify(secretStore, hub.id, hello.hubKeyId)) {
        is HubKeyPinning.Result.Pinned,
        is HubKeyPinning.Result.Matched,
        HubKeyPinning.Result.NoKey,
        -> Unit
        is HubKeyPinning.Result.Mismatch -> {
          initialSocket.close(1008, "hub key mismatch")
          _connectionState.value =
            ConnectionState.HubKeyChanged(pinCheck.pinnedKeyId, pinCheck.offeredKeyId)
          return SessionOutcome.StopLoop
        }
        is HubKeyPinning.Result.InvalidOfferedKey -> {
          initialSocket.close(1008, "invalid hub key")
          _connectionState.value =
            ConnectionState.HubKeyChanged(
              secretStore.getPinnedHubKeyId(hub.id) ?: "none",
              pinCheck.offeredKeyId,
            )
          return SessionOutcome.StopLoop
        }
        HubKeyPinning.Result.PinStorageFailed -> {
          initialSocket.close(1008, "cannot persist hub key pin")
          return SessionOutcome.Retry(wasStable = false, message = "Could not store Hub key pin")
        }
      }

      // 3. client.auth (`method = "session"`)
      _connectionState.value = ConnectionState.Authenticating
      val authParams = buildJsonObject {
        put("method", "session")
        put("token", token)
      }
      val auth = callRaw(initialSocket, "client.auth", authParams, AuthResult.serializer())
      activeAuthenticated = true
      authenticatedAtMs = clockMs()
      activeMaxFrameBytes = ProtocolLimits.FRAME_BYTES
      _hubState.update { it.copy(user = auth.user) }

      // 4. Start heartbeat loop
      val heartbeatMs = hello.heartbeatMs.coerceIn(1_000L, 120_000L)
      val checkEveryMs = (heartbeatMs / 2L).coerceAtLeast(500L)
      val pingTimeoutMs = minOf(requestTimeoutMs, heartbeatMs)
      heartbeatJob =
        scope.launch {
          var pinging = false
          while (activeAuthenticated && !closed) {
            delay(checkEveryMs)
            if (!activeAuthenticated || closed || pinging) continue
            val idleMs = clockMs() - activeLastSentAtMs
            if (idleMs >= heartbeatMs) {
              pinging = true
              try {
                withTimeout(pingTimeoutMs) {
                  callRaw(
                    initialSocket,
                    "ping",
                    buildJsonObject { put("t", clockMs()) },
                    JsonObject.serializer(),
                  )
                }
              } catch (_: Exception) {
                initialSocket.close(CLOSE_HEARTBEAT_TIMEOUT, "heartbeat timeout")
                break
              } finally {
                pinging = false
              }
            }
          }
        }

      // 5. Initial sync: bot.list + client.subscribe(cursor) + best-effort task.list
      _connectionState.value = ConnectionState.Syncing(0L)
      val botsResult = callRaw(initialSocket, "bot.list", JsonObject(emptyMap()), BotListResult.serializer())
      synchronized(stateLock) {
        _hubState.update { state ->
          state.copy(bots = botsResult.bots, primaryBotId = botsResult.primaryBotId)
        }
      }
      onBotsSynced(botsResult.bots)

      subscribeWithCursorRecovery(initialSocket)

      // Best-effort task list refresh (members or Hubs with projects off may get Forbidden).
      try {
        val taskResult = callRaw(initialSocket, "task.list", JsonObject(emptyMap()), TaskListResult.serializer())
        synchronized(stateLock) {
          _hubState.update { state ->
            val map = LinkedHashMap<String, dev.bokybot.app.protocol.Task>()
            for (t in taskResult.tasks) map[t.id] = t
            state.copy(tasks = map)
          }
        }
      } catch (_: RpcCallException) {
        // Ignore Forbidden / NotFound when tasks feature is off or user is member.
      }
      schedulePersist()

      // Wait until the socket disconnects.
      val (closeCode, closeReason) = disconnected.await()
      if (closeCode == CLOSE_SIGNED_OUT) {
        clearAuthAndNotify(closeReason)
        return SessionOutcome.StopLoop
      }
      val wasStable = clockMs() - authenticatedAtMs >= backoff.stableAfterMs
      return SessionOutcome.Retry(wasStable = wasStable, message = closeReason)
    } catch (e: RpcCallException) {
      initialSocket.close(1008, "rpc failure")
      if (e.code == ErrorCode.UNAUTHENTICATED || e.code == ErrorCode.FORBIDDEN) {
        clearAuthAndNotify(e.message)
        return SessionOutcome.StopLoop
      }
      if (e.code == ErrorCode.UNSUPPORTED_VERSION) {
        _connectionState.value = ConnectionState.UnsupportedProtocol(e.message)
        return SessionOutcome.StopLoop
      }
      val wasStable =
        authenticatedAtMs != null && (clockMs() - authenticatedAtMs >= backoff.stableAfterMs)
      return SessionOutcome.Retry(wasStable = wasStable, message = e.message)
    } catch (e: CancellationException) {
      throw e
    } catch (e: Exception) {
      initialSocket.close(1001, "connect error")
      val wasStable =
        authenticatedAtMs != null && (clockMs() - authenticatedAtMs >= backoff.stableAfterMs)
      return SessionOutcome.Retry(wasStable = wasStable, message = e.message)
    } finally {
      heartbeatJob?.cancel()
      activeAuthenticated = false
      if (activeSocket === initialSocket) activeSocket = null
      failAllPending(HubTransportException("connection lost"))
    }
  }

  private suspend fun subscribeWithCursorRecovery(socket: WsSocket) {
    val initialCursor = synchronized(stateLock) { _hubState.value.lastSeq.coerceAtLeast(0L) }
    val sub =
      try {
        callRaw(
          socket,
          "client.subscribe",
          buildJsonObject { put("cursor", initialCursor) },
          SubscribeResult.serializer(),
        )
      } catch (e: RpcCallException) {
        if (e.code == ErrorCode.CURSOR_EXPIRED && initialCursor > 0L) {
          // Drop any stale buffered events before resetting state to 0.
          while (eventChannel.tryReceive().isSuccess) Unit
          cache.clear(hub.id)
          synchronized(stateLock) {
            subscribeHeadSeq = null
            _hubState.update { prev ->
              HubState(
                lastSeq = 0L,
                user = prev.user,
                bots = prev.bots,
                primaryBotId = prev.primaryBotId,
                lastReadAtByConversation = prev.lastReadAtByConversation,
              )
            }
          }
          callRaw(
            socket,
            "client.subscribe",
            buildJsonObject { put("cursor", 0L) },
            SubscribeResult.serializer(),
          )
        } else {
          throw e
        }
      }
    val validDevices = sub.deviceIds?.toSet()
    synchronized(stateLock) {
      if (validDevices != null) {
        _hubState.update { HubStateReducer.pruneDevices(it, validDevices) }
      }
      subscribeHeadSeq = sub.headSeq
      _connectionState.value =
        if (_hubState.value.lastSeq >= sub.headSeq) {
          ConnectionState.Live
        } else {
          ConnectionState.Syncing(sub.headSeq)
        }
    }
  }

  private fun applyInboundEvent(event: HubEvent) {
    var syncedBots: List<dev.bokybot.app.protocol.Bot>? = null
    var changed = false
    synchronized(stateLock) {
      val prev = _hubState.value
      val next = HubStateReducer.apply(prev, event)
      if (next !== prev) {
        changed = true
        _hubState.value = next
        val targetHead = subscribeHeadSeq
        if (targetHead != null && _connectionState.value is ConnectionState.Syncing && next.lastSeq >= targetHead) {
          _connectionState.value = ConnectionState.Live
        }
        if (next.botsVersion != lastSyncedBotsVersion) {
          lastSyncedBotsVersion = next.botsVersion
          syncedBots = next.bots
        }
      }
    }
    if (changed) {
      if (syncedBots != null) {
        onBotsSynced(syncedBots!!)
        scheduleBotListRefresh()
      }
      schedulePersist()
    }
  }

  private fun scheduleBotListRefresh() {
    botRefreshJob?.cancel()
    botRefreshJob =
      scope.launch {
        delay(100L)
        if (!activeAuthenticated || closed) return@launch
        try {
          listBots()
        } catch (_: Exception) {
          // Best-effort refresh; reducer already applied bot.changed / bot.deleted.
        }
      }
  }

  private fun schedulePersist() {
    persistJob?.cancel()
    persistJob =
      scope.launch {
        delay(persistDelayMs)
        cache.save(hub.id, HubSnapshot.fromState(_hubState.value))
      }
  }

  private fun clearAuthAndNotify(reason: String?) {
    secretStore.clearSessionToken(hub.id)
    cache.clear(hub.id)
    _hubState.value = HubState()
    _connectionState.value = ConnectionState.AuthRequired(reason?.let { scrubToken(it, currentSessionToken) })
    onAuthCleared()
  }

  private suspend fun <T> call(
    method: String,
    params: JsonObject,
    serializer: KSerializer<T>,
  ): T {
    val socket = activeSocket
    if (socket == null || !activeAuthenticated) {
      throw HubTransportException("not connected")
    }
    return callRaw(socket, method, params, serializer)
  }

  private suspend fun <T> callRaw(
    socket: WsSocket,
    method: String,
    params: JsonObject,
    serializer: KSerializer<T>,
  ): T {
    val idNum = nextId.getAndIncrement()
    val idKey = "n:$idNum"
    val deferred = CompletableDeferred<JsonObject>()
    pending[idKey] = deferred
    val encoded = RpcFrameCodec.encodeRequest(idNum, method, params)
    if (!sendRaw(socket, encoded)) {
      pending.remove(idKey)
      throw HubTransportException("failed to send frame")
    }
    return try {
      val resultJson = withTimeout(requestTimeoutMs) { deferred.await() }
      RpcFrameCodec.JsonFormat.decodeFromJsonElement(serializer, resultJson)
    } catch (e: CancellationException) {
      pending.remove(idKey)
      throw e
    } catch (e: RpcCallException) {
      pending.remove(idKey)
      throw e
    } catch (e: HubTransportException) {
      pending.remove(idKey)
      throw e
    } catch (e: Exception) {
      pending.remove(idKey)
      throw HubTransportException(e.message ?: "request failed")
    }
  }

  private fun sendRaw(socket: WsSocket, text: String): Boolean {
    val sent = socket.send(text)
    if (sent) activeLastSentAtMs = clockMs()
    return sent
  }

  private fun failAllPending(error: Throwable) {
    val iterator = pending.entries.iterator()
    while (iterator.hasNext()) {
      val entry = iterator.next()
      iterator.remove()
      entry.value.completeExceptionally(error)
    }
  }
}
