package dev.bokybot.app.rpc

import dev.bokybot.app.cache.HubCache
import dev.bokybot.app.core.Hub
import dev.bokybot.app.core.Login
import dev.bokybot.app.network.BootstrapFetchResult
import dev.bokybot.app.network.HubBootstrapClient
import dev.bokybot.app.protocol.ApprovalRespondResult
import dev.bokybot.app.protocol.AuthResult
import dev.bokybot.app.protocol.Bot
import dev.bokybot.app.protocol.BotListResult
import dev.bokybot.app.protocol.ChatSendResult
import dev.bokybot.app.protocol.ConversationDeleteResult
import dev.bokybot.app.protocol.ConversationMessagesResult
import dev.bokybot.app.protocol.ConversationRestartResult
import dev.bokybot.app.protocol.ConversationResult
import dev.bokybot.app.protocol.DeviceApproveResult
import dev.bokybot.app.protocol.ErrorCode
import dev.bokybot.app.protocol.HelloResult
import dev.bokybot.app.protocol.HubEvent
import dev.bokybot.app.protocol.HubEventParser
import dev.bokybot.app.protocol.NotificationPreferences
import dev.bokybot.app.protocol.OkResult
import dev.bokybot.app.protocol.ProtocolLimits
import dev.bokybot.app.protocol.PushConfigResult
import dev.bokybot.app.protocol.PushSubscribeResult
import dev.bokybot.app.protocol.PushUnsubscribeResult
import dev.bokybot.app.protocol.RoutineDeleteResult
import dev.bokybot.app.protocol.RoutineListResult
import dev.bokybot.app.protocol.RoutineResult
import dev.bokybot.app.protocol.RoutineRunNowResult
import dev.bokybot.app.protocol.RpcFrameCodec
import dev.bokybot.app.protocol.RpcInboundFrame
import dev.bokybot.app.protocol.RunCancelResult
import dev.bokybot.app.protocol.RunTraceStepsResult
import dev.bokybot.app.protocol.SecretAnswerResult
import dev.bokybot.app.protocol.SubscribeResult
import dev.bokybot.app.protocol.TaskDeleteResult
import dev.bokybot.app.protocol.TaskListResult
import dev.bokybot.app.protocol.TaskResult
import dev.bokybot.app.protocol.TraceStep
import dev.bokybot.app.security.HubSecretStore
import dev.bokybot.app.state.HubCacheDelta
import dev.bokybot.app.state.HubState
import dev.bokybot.app.state.HubStateReducer
import java.io.IOException
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicBoolean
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
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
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
  private val bootstrapClient: HubBootstrapClient? = null,
  private val eventBatchWindowMs: Long = DEFAULT_EVENT_BATCH_WINDOW_MS,
  private val onLiveEvents: (List<HubEvent>, HubState) -> Unit = { _, _ -> },
  /**
   * Clear-relevant events (conversation read on another device, approval/secret/help resolved,
   * conversation/task deleted), delivered on both live traffic and warm-reconnect replays so
   * notifications read/resolved while offline are always cleared.
   */
  private val onClearEvents: (List<HubEvent>, HubState, HubState) -> Unit = { _, _, _ -> },
  /**
   * The newest `push.preferences.changed` among freshly applied events, live or replayed
   * after a reconnect. Called before those events are offered to [onLiveEvents], so local
   * notifications are gated by the categories the user has now.
   */
  private val onNotificationPreferences: (NotificationPreferences) -> Unit = {},
) {
  companion object {
    private const val CLOSE_HEARTBEAT_TIMEOUT = 4000
    private const val CLOSE_SIGNED_OUT = 4001
    private const val CLOSE_BACKPRESSURE = 4002
    private const val MAX_INVALID_FRAMES = 5
    private const val SEND_ATTEMPTS = 3
    private const val EVENT_CHANNEL_CAPACITY = 512
    private const val EVENT_BATCH_MAX = 100
    const val DEFAULT_EVENT_BATCH_WINDOW_MS = 50L
    private const val WARM_RECONNECT_WINDOW_MS = 15 * 60_000L
    private const val WARM_RECONNECT_MAX_NOTIFICATIONS = 5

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
  private val eventChannel = Channel<HubEvent>(EVENT_CHANNEL_CAPACITY)
  private val nextId = AtomicLong(1L)
  private val pending = ConcurrentHashMap<String, CompletableDeferred<JsonObject>>()

  private val _connectionState = MutableStateFlow<ConnectionState>(ConnectionState.Disconnected)
  val connectionState: StateFlow<ConnectionState> = _connectionState.asStateFlow()

  private val _hubState = MutableStateFlow(HubState())
  val hubState: StateFlow<HubState> = _hubState.asStateFlow()

  private var started = false
  private var closed = false
  private var lifecycleJob: Job? = null
  @Volatile private var reconnectWakeup: CompletableDeferred<Unit>? = null
  private var persistJob: Job? = null
  private var botRefreshJob: Job? = null

  @Volatile
  private var activeSession: Any? = null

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
  private var warmReconnectFromSeq: Long? = null

  private var warmReconnectNotifiedCount = 0

  // Events may arrive before the subscribe response. Hold their notification candidates
  // until its head is known so historical replay never generates a notification storm.
  private val pendingNotificationEvents = ArrayList<HubEvent>()
  private val pendingClearEvents = ArrayList<HubEvent>()
  private var pendingClearPrevState: HubState? = null

  @Volatile
  private var lastSyncedBotsVersion = 0L

  @Volatile
  private var currentSessionToken: String? = null

  @Synchronized
  fun start() {
    if (closed || started) return
    started = true
    // Start batched event drainer (bounded channel, single draft pass + single StateFlow emission per batch).
    scope.launch { drainEventBatches() }
    // Hydrate the in-memory cache off the main thread before opening the WebSocket sync loop.
    lifecycleJob =
      scope.launch {
        hydrateCacheOffMainThread()
        runConnectionLoop()
      }
  }

  private fun hydrateCacheOffMainThread() {
    val loaded =
      try {
        cache.loadState(hub.id)
      } catch (_: OutOfMemoryError) {
        null
      } catch (_: Exception) {
        null
      }
    if (loaded != null) {
      synchronized(stateLock) {
        if (_hubState.value.lastSeq == 0L && loaded.lastSeq > 0L) {
          _hubState.value = loaded
          lastSyncedBotsVersion = loaded.botsVersion
        } else if (_hubState.value.conversations.isEmpty() && loaded.conversations.isNotEmpty()) {
          _hubState.value = loaded
          lastSyncedBotsVersion = loaded.botsVersion
        }
      }
    }
  }

  private suspend fun drainEventBatches() {
    val batch = ArrayList<HubEvent>(EVENT_BATCH_MAX)
    while (!closed) {
      val first = eventChannel.receiveCatching().getOrNull() ?: break
      batch.clear()
      batch.add(first)

      // Drain any immediately queued events up to batch cap.
      while (batch.size < EVENT_BATCH_MAX) {
        val next = eventChannel.tryReceive().getOrNull() ?: break
        batch.add(next)
      }

      // If more events may be streaming in right behind this one, coalesce briefly (e.g. 50ms)
      // so high-frequency bursts emit one StateFlow update instead of flooding Compose.
      if (batch.size < EVENT_BATCH_MAX && eventBatchWindowMs > 0L) {
        val deadline = clockMs() + eventBatchWindowMs
        while (batch.size < EVENT_BATCH_MAX) {
          val remaining = deadline - clockMs()
          if (remaining <= 0L) break
          val polled =
            try {
              withTimeout(remaining) { eventChannel.receiveCatching().getOrNull() }
            } catch (_: kotlinx.coroutines.TimeoutCancellationException) {
              break
            }
          if (polled == null) break
          batch.add(polled)
          while (batch.size < EVENT_BATCH_MAX) {
            val next = eventChannel.tryReceive().getOrNull() ?: break
            batch.add(next)
          }
        }
      }

      applyInboundBatch(batch)
    }
  }

  /** Triggers an immediate reconnect (for example when connectivity changes or user retries). */
  @Synchronized
  fun reconnectNow(force: Boolean = false) {
    if (closed) return
    val state = _connectionState.value
    if (state is ConnectionState.HubKeyChanged || state is ConnectionState.UnsupportedProtocol) {
      return
    }
    if (!started) {
      start()
      return
    }
    // The stored session changed under a live socket (rotation, a new sign-in): the socket
    // is authenticated as the old session, so end it and let the loop authenticate again.
    val socket = activeSocket
    if (socket != null && currentSessionToken != null && secretStore.getSessionToken(hub.id) != currentSessionToken) {
      socket.close(1001, "session changed")
      return
    }
    val wake = reconnectWakeup
    if (wake != null) {
      wake.complete(Unit)
    } else if (force && activeSocket != null) {
      activeSocket?.close(1001, "retry requested")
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
    val updated =
      synchronized(stateLock) {
        val prev = _hubState.value
        val next = HubStateReducer.markConversationRead(prev, conversationId, readAtMs)
        if (next === prev) return
        _hubState.value = next
        next
      }
    scheduleDeltaPersist(HubCacheDelta(metaChanged = true), updated)
  }

  /**
   * Clears local cache and resets client state (used on explicit sign-out). The running
   * session is ended so its loop finishes; [reconnectNow] after a new sign-in starts over.
   */
  @Synchronized
  fun clearLocalStateOnSignOut() {
    activeSession = null
    activeAuthenticated = false
    currentSessionToken = null
    failAllPending(HubTransportException("signed out"))
    val socket = activeSocket
    activeSocket = null
    socket?.close(1000, "signed out")
    // A loop waiting out a backoff wakes up, finds no token and stops at AuthRequired.
    reconnectWakeup?.complete(Unit)
    synchronized(stateLock) {
      subscribeHeadSeq = null
      _hubState.value = HubState()
    }
    _connectionState.value = ConnectionState.AuthRequired(null)
    scope.launch { cache.clear(hub.id) }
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
      val updated =
        synchronized(stateLock) {
          val next = _hubState.value.copy(bots = res.bots, primaryBotId = res.primaryBotId)
          _hubState.value = next
          next
        }
      onBotsSynced(res.bots)
      scheduleDeltaPersist(HubCacheDelta(metaChanged = true, botsChanged = true), updated)
    }

  suspend fun listTasks(stateFilter: String? = null, botId: String? = null): TaskListResult {
    val params = buildJsonObject {
      stateFilter?.let { put("state", it) }
      botId?.let { put("botId", it) }
    }
    val res = call("task.list", params, TaskListResult.serializer())
    val (updated, upserted, removedIds) =
      synchronized(stateLock) {
        val prev = _hubState.value
        val matchesQuery: (dev.bokybot.app.protocol.Task) -> Boolean = { task ->
          (stateFilter == null || task.state == stateFilter) &&
            (botId == null || task.botId == botId)
        }
        val fetchedIds = HashSet<String>(res.tasks.size)
        val merged = LinkedHashMap<String, dev.bokybot.app.protocol.Task>(prev.tasks)
        val actuallyUpserted = ArrayList<dev.bokybot.app.protocol.Task>(res.tasks.size)
        for (t in res.tasks) {
          fetchedIds.add(t.id)
          val existing = prev.tasks[t.id]
          if (existing == null || t.updatedAt >= existing.updatedAt) {
            merged[t.id] = t
            actuallyUpserted.add(t)
          }
        }
        val removed = HashSet<String>()
        for ((id, existing) in prev.tasks) {
          if (id !in fetchedIds && matchesQuery(existing)) {
            merged.remove(id)
            removed.add(id)
          }
        }
        val next = prev.copy(tasks = merged)
        _hubState.value = next
        Triple(next, actuallyUpserted, removed)
      }
    if (upserted.isNotEmpty() || removedIds.isNotEmpty()) {
      scheduleDeltaPersist(
        HubCacheDelta(upsertedTasks = upserted, deletedTaskIds = removedIds),
        updated,
      )
    }
    return res
  }

  suspend fun updateTask(taskId: String, state: String? = null, title: String? = null): TaskResult {
    val params = buildJsonObject {
      put("taskId", taskId)
      state?.let { put("state", it) }
      title?.takeIf { it.isNotBlank() }?.let { put("title", it.trim()) }
    }
    val res = call("task.update", params, TaskResult.serializer())
    val updated =
      synchronized(stateLock) {
        val next = _hubState.value.copy(tasks = _hubState.value.tasks + (res.task.id to res.task))
        _hubState.value = next
        next
      }
    scheduleDeltaPersist(HubCacheDelta(upsertedTasks = listOf(res.task)), updated)
    return res
  }

  suspend fun runTask(taskId: String): TaskResult {
    val res =
      call(
        "task.run",
        buildJsonObject { put("taskId", taskId) },
        TaskResult.serializer(),
      )
    val updated =
      synchronized(stateLock) {
        val next = _hubState.value.copy(tasks = _hubState.value.tasks + (res.task.id to res.task))
        _hubState.value = next
        next
      }
    scheduleDeltaPersist(HubCacheDelta(upsertedTasks = listOf(res.task)), updated)
    return res
  }

  suspend fun deleteTask(taskId: String): TaskDeleteResult {
    val res =
      call(
        "task.delete",
        buildJsonObject { put("taskId", taskId) },
        TaskDeleteResult.serializer(),
      )
    if (res.ok) {
      val (updated, removedIds) =
        synchronized(stateLock) {
          val prev = _hubState.value
          val next = prev.copy(tasks = prev.tasks - res.taskId)
          _hubState.value = next
          next to setOf(res.taskId)
        }
      scheduleDeltaPersist(HubCacheDelta(deletedTaskIds = removedIds), updated)
    }
    return res
  }

  suspend fun listRoutines(): RoutineListResult =
    call("routine.list", JsonObject(emptyMap()), RoutineListResult.serializer())

  suspend fun updateRoutine(routineId: String, enabled: Boolean): RoutineResult =
    call(
      "routine.update",
      buildJsonObject {
        put("routineId", routineId)
        put("enabled", enabled)
      },
      RoutineResult.serializer(),
    )

  suspend fun deleteRoutine(routineId: String): RoutineDeleteResult =
    call(
      "routine.delete",
      buildJsonObject { put("routineId", routineId) },
      RoutineDeleteResult.serializer(),
    )

  suspend fun runRoutineNow(routineId: String): RoutineRunNowResult =
    call(
      "routine.runNow",
      buildJsonObject { put("routineId", routineId) },
      RoutineRunNowResult.serializer(),
    )

  /**
   * Paginates older messages for [conversationId] via `conversation.messages`, prepending them
   * into [hubState] and persisting only the newly loaded rows incrementally to the cache.
   */
  suspend fun loadOlderMessages(
    conversationId: String,
    limit: Int = 50,
  ): Boolean {
    val oldestId: String?
    synchronized(stateLock) {
      val current = _hubState.value
      if (conversationId in current.loadingOlderMessages) return false
      if (current.hasMoreMessagesByConversation[conversationId] != true) return false
      oldestId = current.messages[conversationId]?.firstOrNull()?.id
      _hubState.value = current.copy(loadingOlderMessages = current.loadingOlderMessages + conversationId)
    }
    return try {
      val params = buildJsonObject {
        put("conversationId", conversationId)
        oldestId?.let { put("before", it) }
        put("limit", limit.coerceIn(1, 200))
      }
      val res = call("conversation.messages", params, ConversationMessagesResult.serializer())
      val updated =
        synchronized(stateLock) {
          val next =
            HubStateReducer.prependMessages(
              state = _hubState.value,
              conversationId = conversationId,
              older = res.messages,
              hasMore = res.hasMore,
            )
          _hubState.value = next
          next
        }
      if (res.messages.isNotEmpty() || !res.hasMore) {
        scheduleDeltaPersist(
          HubCacheDelta(metaChanged = true, upsertedMessages = res.messages),
          updated,
        )
      }
      res.messages.isNotEmpty()
    } catch (e: CancellationException) {
      synchronized(stateLock) {
        _hubState.update { it.copy(loadingOlderMessages = it.loadingOlderMessages - conversationId) }
      }
      throw e
    } catch (_: Exception) {
      synchronized(stateLock) {
        _hubState.update { it.copy(loadingOlderMessages = it.loadingOlderMessages - conversationId) }
      }
      false
    }
  }

  /**
   * Fetches a run's `trace_steps` on demand via `run.traceSteps` when the user expands a
   * `TraceAccordion`. Cached strictly in the bounded in-memory LRU — never persisted.
   */
  suspend fun loadRunTraceSteps(runId: String): List<TraceStep> {
    synchronized(stateLock) {
      val current = _hubState.value
      if (runId in current.loadedTraceRunIds) {
        return current.stepsByRun[runId].orEmpty()
      }
      if (runId in current.loadingTraceRunIds) {
        return current.stepsByRun[runId].orEmpty()
      }
      _hubState.value = current.copy(loadingTraceRunIds = current.loadingTraceRunIds + runId)
    }
    return try {
      val res =
        call(
          "run.traceSteps",
          buildJsonObject { put("runId", runId) },
          RunTraceStepsResult.serializer(),
        )
      synchronized(stateLock) {
        _hubState.update { HubStateReducer.setRunTraceSteps(it, runId, res.steps) }
      }
      res.steps
    } catch (e: CancellationException) {
      synchronized(stateLock) {
        _hubState.update { it.copy(loadingTraceRunIds = it.loadingTraceRunIds - runId) }
      }
      throw e
    } catch (_: Exception) {
      synchronized(stateLock) {
        _hubState.update { it.copy(loadingTraceRunIds = it.loadingTraceRunIds - runId) }
      }
      _hubState.value.stepsByRun[runId].orEmpty()
    }
  }

  suspend fun sendChat(
    conversationId: String? = null,
    botId: String? = null,
    botIds: List<String>? = null,
    text: String,
    attachments: List<String> = emptyList(),
    clientMessageId: String = newClientMessageId(),
  ): ChatSendResult = withContext(dispatcher) {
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
        // Retry only once a replacement socket is authenticated and synced, retaining
        // the logical send's id across both transport retries and explicit UI Retry.
        reconnectNow()
        val ready = withTimeoutOrNull(requestTimeoutMs) {
          connectionState.first {
            it == ConnectionState.Live || it is ConnectionState.AuthRequired ||
              it is ConnectionState.HubKeyChanged || it is ConnectionState.UnsupportedProtocol ||
              it == ConnectionState.Closed
          }
        }
        if (ready != ConnectionState.Live) throw HubTransportException("not connected")
        return@withContext call("chat.send", params, ChatSendResult.serializer())
      } catch (e: HubTransportException) {
        lastError = e
        if (attempt < SEND_ATTEMPTS - 1 && !closed) {
          reconnectNow()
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
    val updated =
      synchronized(stateLock) {
        val state = _hubState.value
        if (result.conversation.id in state.deletedConversations) {
          state
        } else {
          val next = state.copy(conversations = state.conversations + (result.conversation.id to result.conversation))
          _hubState.value = next
          next
        }
      }
    scheduleDeltaPersist(HubCacheDelta(upsertedConversations = listOf(result.conversation)), updated)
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
    val updated =
      synchronized(stateLock) {
        val state = _hubState.value
        if (result.conversation.id in state.deletedConversations) {
          state
        } else {
          val next = state.copy(conversations = state.conversations + (result.conversation.id to result.conversation))
          _hubState.value = next
          next
        }
      }
    scheduleDeltaPersist(HubCacheDelta(upsertedConversations = listOf(result.conversation)), updated)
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

  // ── Settings RPC surface (notification preferences) ────────────────────────

  /**
   * Calls [method] on the live, authenticated session and decodes its result with
   * [serializer]. Same transport, timeout and error semantics as the built-in calls:
   * [RpcCallException] for Hub errors (e.g. `ErrorCode.REAUTH_REQUIRED`), and
   * [HubTransportException] when not connected or the socket fails.
   */
  internal suspend fun <T> callSettings(
    method: String,
    params: JsonObject,
    serializer: KSerializer<T>,
  ): T = call(method, params, serializer)

  /**
   * Like [callSettings] but returns the raw `result` object, so the caller decodes it (and
   * can keep secret-bearing payloads out of exception messages).
   */
  internal suspend fun callRaw(
    method: String,
    params: JsonObject,
  ): JsonObject = call(method, params, JsonObject.serializer())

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
          val wake = CompletableDeferred<Unit>()
          reconnectWakeup = wake
          _connectionState.value =
            ConnectionState.Reconnecting(
              attempt = attempt + 1,
              retryAtMs = retryAt,
              message = outcome.message?.let { scrubToken(it, token) },
            )
          attempt++
          try {
            // A normal backoff expiry is not cancellation of the connection loop.
            withTimeoutOrNull(waitMs.coerceAtLeast(1L)) { wake.await() }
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
    synchronized(stateLock) {
      subscribeHeadSeq = null
      warmReconnectFromSeq = null
      warmReconnectNotifiedCount = 0
      pendingNotificationEvents.clear()
      pendingClearEvents.clear()
      pendingClearPrevState = null
    }

    val session = Any()
    activeSession = session
    val opened = CompletableDeferred<WsSocket>()
    val disconnected = CompletableDeferred<Pair<Int?, String?>>()
    var invalidFrames = 0
    val sessionEnded = AtomicBoolean(false)

    lateinit var socketHandle: WsSocket
    val listener =
      object : WsListener {
        override fun onOpen(socket: WsSocket) {
          if (activeSession !== session || sessionEnded.get() || closed) {
            socket.close(1000, "stale session")
            return
          }
          socketHandle = socket
          activeSocket = socket
          activeLastSentAtMs = clockMs()
          opened.complete(socket)
        }

        override fun onMessage(text: String) {
          if (activeSession !== session || sessionEnded.get() || closed) return
          val frame =
            try {
              RpcFrameCodec.decode(text, activeMaxFrameBytes)
            } catch (_: OutOfMemoryError) {
              socketHandle.close(CLOSE_BACKPRESSURE, "frame decode oom")
              return
            } catch (_: Exception) {
              RpcInboundFrame.Invalid
            }
          when (frame) {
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
                val event =
                  try {
                    HubEventParser.parse(frame.params)
                  } catch (_: OutOfMemoryError) {
                    socketHandle.close(CLOSE_BACKPRESSURE, "event parse oom")
                    return
                  }
                if (event != null) {
                  val offered = eventChannel.trySend(event)
                  if (!offered.isSuccess && !closed) {
                    // Bounded buffer filled: reconnect cleanly from last persisted seq rather than OOMing.
                    socketHandle.close(CLOSE_BACKPRESSURE, "event queue overflow")
                  }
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
          if (activeSession !== session || sessionEnded.get() || closed) {
            // An intentional end (sign-out, close) invalidates the session first; the loop
            // waiting on this socket must still wake up, or it is stranded forever.
            if (!opened.isCompleted) opened.completeExceptionally(HubTransportException("session ended"))
            disconnected.complete(null to error?.message)
            return
          }
          if (!opened.isCompleted) {
            opened.completeExceptionally(
              error ?: HubTransportException("WebSocket connection failed"),
            )
          }
          activeAuthenticated = false
          val current = _connectionState.value
          if (
            !closed &&
              current !is ConnectionState.AuthRequired &&
              current !is ConnectionState.HubKeyChanged &&
              current !is ConnectionState.UnsupportedProtocol &&
              current !is ConnectionState.Closed
          ) {
            _connectionState.value = ConnectionState.Connecting
          }
          failAllPending(HubTransportException("connection lost"))
          disconnected.complete(null to error?.message)
        }

        override fun onClosed(code: Int, reason: String) {
          if (activeSession !== session || sessionEnded.get() || closed) {
            if (!opened.isCompleted) opened.completeExceptionally(HubTransportException("session ended"))
            disconnected.complete(code to reason)
            return
          }
          if (!opened.isCompleted) {
            opened.completeExceptionally(HubTransportException("WebSocket closed ($code)"))
          }
          activeAuthenticated = false
          val current = _connectionState.value
          if (
            !closed &&
              current !is ConnectionState.AuthRequired &&
              current !is ConnectionState.HubKeyChanged &&
              current !is ConnectionState.UnsupportedProtocol &&
              current !is ConnectionState.Closed
          ) {
            _connectionState.value = ConnectionState.Connecting
          }
          failAllPending(HubTransportException("connection lost"))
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
        sessionEnded.set(true)
        if (activeSession === session) activeSession = null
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
          sessionEnded.set(true)
          if (activeSession === session) activeSession = null
          initialSocket.close(1008, "hub key mismatch")
          _connectionState.value =
            ConnectionState.HubKeyChanged(pinCheck.pinnedKeyId, pinCheck.offeredKeyId)
          return SessionOutcome.StopLoop
        }
        is HubKeyPinning.Result.InvalidOfferedKey -> {
          sessionEnded.set(true)
          if (activeSession === session) activeSession = null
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
                initialSocket.cancel()
                break
              } finally {
                pinging = false
              }
            }
          }
        }

      // 5. Initial sync:
      //    - On fresh state (`lastSeq == 0`) with a bootstrap client, fetch lean gzipped
      //      `GET /api/client/bootstrap` (no historical traces), commit to the cache in one
      //      transaction, then subscribe from `headSeq` with `includeTraces = "live"`.
      //    - On warm state (`lastSeq > 0`), subscribe from `lastSeq` with `includeTraces = "live"`,
      //      falling back to bootstrap on `CursorExpired`.
      _connectionState.value = ConnectionState.Syncing(0L)
      val initialSeq = synchronized(stateLock) { _hubState.value.lastSeq.coerceAtLeast(0L) }
      var usedBootstrap = false
      if (initialSeq == 0L && bootstrapClient != null) {
        when (val boot = fetchAndApplyBootstrap(token)) {
          BootstrapOutcome.Applied -> {
            usedBootstrap = true
            val headSeq = synchronized(stateLock) { _hubState.value.lastSeq }
            val sub = subscribeWithTraceFilter(initialSocket, headSeq)
            finishSubscribeTransition(sub)
          }
          BootstrapOutcome.NotSupported -> {
            // Older Hub: gracefully fall back to legacy WS replay sync.
          }
          is BootstrapOutcome.Unauthorized -> {
            sessionEnded.set(true)
            if (activeSession === session) activeSession = null
            initialSocket.close(CLOSE_SIGNED_OUT, "unauthorized")
            clearAuthAndNotify(boot.message)
            return SessionOutcome.StopLoop
          }
          is BootstrapOutcome.Failed -> {
            initialSocket.close(1001, "bootstrap failed")
            return SessionOutcome.Retry(wasStable = false, message = boot.message)
          }
        }
      }

      if (!usedBootstrap) {
        val botsResult =
          callRaw(initialSocket, "bot.list", JsonObject(emptyMap()), BotListResult.serializer())
        synchronized(stateLock) {
          _hubState.update { state ->
            state.copy(bots = botsResult.bots, primaryBotId = botsResult.primaryBotId)
          }
        }
        onBotsSynced(botsResult.bots)

        val recoveryOutcome = subscribeWithCursorRecovery(initialSocket, token)
        if (recoveryOutcome is SessionOutcome) {
          return recoveryOutcome
        }

        // Best-effort task list refresh (members or Hubs with projects off may get Forbidden).
        try {
          val taskResult =
            callRaw(initialSocket, "task.list", JsonObject(emptyMap()), TaskListResult.serializer())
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
        scheduleFullReplacePersist()
      }

      // Wait until the socket disconnects.
      val (closeCode, closeReason) = disconnected.await()
      // Ended on purpose (sign-out or a session change): stop; a later reconnectNow() starts
      // a fresh loop with whatever token the store then holds.
      if (activeSession !== session || closed) return SessionOutcome.StopLoop
      if (closeCode == CLOSE_SIGNED_OUT) {
        clearAuthAndNotify(closeReason)
        return SessionOutcome.StopLoop
      }
      val wasStable = clockMs() - authenticatedAtMs >= backoff.stableAfterMs
      return SessionOutcome.Retry(wasStable = wasStable, message = closeReason)
    } catch (e: RpcCallException) {
      sessionEnded.set(true)
      if (activeSession === session) activeSession = null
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
    } catch (e: TimeoutCancellationException) {
      initialSocket.cancel()
      return SessionOutcome.Retry(wasStable = false, message = "Hub request timed out")
    } catch (e: CancellationException) {
      initialSocket.close(1000, "session cancelled")
      throw e
    } catch (_: OutOfMemoryError) {
      initialSocket.close(CLOSE_BACKPRESSURE, "oom recovery")
      return SessionOutcome.Retry(wasStable = false, message = "Recovered from memory pressure")
    } catch (e: Exception) {
      initialSocket.close(1001, "connect error")
      val wasStable =
        authenticatedAtMs != null && (clockMs() - authenticatedAtMs >= backoff.stableAfterMs)
      return SessionOutcome.Retry(wasStable = wasStable, message = e.message)
    } finally {
      sessionEnded.set(true)
      heartbeatJob?.cancel()
      activeAuthenticated = false
      activeSocket = null
      if (activeSession === session) activeSession = null
      synchronized(stateLock) {
        warmReconnectFromSeq = null
        warmReconnectNotifiedCount = 0
      }
      failAllPending(HubTransportException("connection lost"))
    }
  }

  private sealed interface BootstrapOutcome {
    data object Applied : BootstrapOutcome

    data object NotSupported : BootstrapOutcome

    data class Unauthorized(val message: String?) : BootstrapOutcome

    data class Failed(val message: String?) : BootstrapOutcome
  }

  private suspend fun fetchAndApplyBootstrap(token: String): BootstrapOutcome {
    val client = bootstrapClient ?: return BootstrapOutcome.NotSupported
    return when (val res = client.fetch(hub.origin, token)) {
      is BootstrapFetchResult.Success -> {
        while (eventChannel.tryReceive().isSuccess) Unit
        val next =
          synchronized(stateLock) {
            subscribeHeadSeq = null
            val hydrated = HubStateReducer.applyBootstrap(_hubState.value, res.payload)
            _hubState.value = hydrated
            lastSyncedBotsVersion = hydrated.botsVersion
            hydrated
          }
        // Persist the entire bootstrap snapshot atomically in a single cache write.
        cache.replaceAll(hub.id, next)
        onBotsSynced(next.bots)
        BootstrapOutcome.Applied
      }
      is BootstrapFetchResult.Unauthorized -> BootstrapOutcome.Unauthorized(res.message)
      BootstrapFetchResult.NotSupported -> BootstrapOutcome.NotSupported
      is BootstrapFetchResult.Failed -> BootstrapOutcome.Failed(res.message)
    }
  }

  private suspend fun subscribeWithTraceFilter(
    socket: WsSocket,
    cursor: Long,
  ): SubscribeResult =
    try {
      callRaw(
        socket,
        "client.subscribe",
        buildJsonObject {
          put("cursor", cursor)
          put("includeTraces", "live")
        },
        SubscribeResult.serializer(),
      )
    } catch (e: RpcCallException) {
      // Backward compatibility safeguard: older Hubs reject unknown `includeTraces` param.
      if (e.code == ErrorCode.INVALID_PARAMS) {
        callRaw(
          socket,
          "client.subscribe",
          buildJsonObject { put("cursor", cursor) },
          SubscribeResult.serializer(),
        )
      } else {
        throw e
      }
    }

  private suspend fun subscribeWithCursorRecovery(
    socket: WsSocket,
    token: String,
  ): SessionOutcome? {
    val initialCursor =
      synchronized(stateLock) {
        val cursor = _hubState.value.lastSeq.coerceAtLeast(0L)
        warmReconnectFromSeq = if (cursor > 0L) cursor else null
        warmReconnectNotifiedCount = 0
        cursor
      }
    val sub =
      try {
        subscribeWithTraceFilter(socket, initialCursor)
      } catch (e: RpcCallException) {
        if (e.code == ErrorCode.CURSOR_EXPIRED && initialCursor > 0L) {
          // Drop any stale buffered events before resetting state to 0.
          while (eventChannel.tryReceive().isSuccess) Unit
          cache.clear(hub.id)
          synchronized(stateLock) {
            subscribeHeadSeq = null
            warmReconnectFromSeq = null
            warmReconnectNotifiedCount = 0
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
          if (bootstrapClient != null) {
            when (val boot = fetchAndApplyBootstrap(token)) {
              BootstrapOutcome.Applied -> {
                val headSeq = synchronized(stateLock) { _hubState.value.lastSeq }
                subscribeWithTraceFilter(socket, headSeq)
              }
              BootstrapOutcome.NotSupported -> subscribeWithTraceFilter(socket, 0L)
              is BootstrapOutcome.Unauthorized -> {
                socket.close(CLOSE_SIGNED_OUT, "unauthorized")
                clearAuthAndNotify(boot.message)
                return SessionOutcome.StopLoop
              }
              is BootstrapOutcome.Failed -> {
                socket.close(1001, "bootstrap recovery failed")
                return SessionOutcome.Retry(wasStable = false, message = boot.message)
              }
            }
          } else {
            subscribeWithTraceFilter(socket, 0L)
          }
        } else {
          throw e
        }
      }
    finishSubscribeTransition(sub)
    return null
  }

  private fun finishSubscribeTransition(sub: SubscribeResult) {
    val validDevices = sub.deviceIds?.toSet()
    var prunedDevices: Set<String> = emptySet()
    val nextState =
      synchronized(stateLock) {
        var current = _hubState.value
        if (validDevices != null) {
          prunedDevices = current.devices.keys - validDevices
          current = HubStateReducer.pruneDevices(current, validDevices)
          _hubState.value = current
        }
        subscribeHeadSeq = sub.headSeq
        val pendingClears = pendingClearEvents.filter { it.seq > sub.headSeq || shouldClearReplayEventLocked(it, sub.headSeq) }
        val clearPrev = pendingClearPrevState ?: current
        pendingClearEvents.clear()
        pendingClearPrevState = null
        val clearedSeqByConv = clearedSeqByConversation(pendingClears, current, clearPrev)
        val live =
          pendingNotificationEvents.filter { event ->
            val eligible = event.seq > sub.headSeq || shouldNotifyReplayEventLocked(event, sub.headSeq, current)
            eligible && !isSupersededByClear(event, clearedSeqByConv)
          }
        pendingNotificationEvents.clear()
        notifyLiveEvents(live, current)
        notifyClearEvents(pendingClears, current, clearPrev)
        if (current.lastSeq >= sub.headSeq) {
          warmReconnectFromSeq = null
          warmReconnectNotifiedCount = 0
          _connectionState.value = ConnectionState.Live
        } else {
          _connectionState.value = ConnectionState.Syncing(sub.headSeq)
        }
        current
      }
    if (prunedDevices.isNotEmpty()) {
      scheduleDeltaPersist(HubCacheDelta(deletedDeviceIds = prunedDevices), nextState)
    }
  }

  private fun applyInboundBatch(events: List<HubEvent>) {
    if (events.isEmpty()) return
    var syncedBots: List<dev.bokybot.app.protocol.Bot>? = null
    val result =
      synchronized(stateLock) {
        val prev = _hubState.value
        val reduced = HubStateReducer.applyBatch(prev, events)
        val fresh = events.filter { it.seq > prev.lastSeq }
        fresh.lastOrNull { it is HubEvent.PushPreferencesChanged }?.let {
          notifyNotificationPreferences((it as HubEvent.PushPreferencesChanged).preferences)
        }
        val head = subscribeHeadSeq
        val freshClears = fresh.filter { it.isNotificationClearCandidate() }
        if (head == null) {
          pendingNotificationEvents.addAll(fresh.filter { it.isNotificationCandidate() })
          if (pendingNotificationEvents.size > EVENT_CHANNEL_CAPACITY) {
            pendingNotificationEvents.subList(0, pendingNotificationEvents.size - EVENT_CHANNEL_CAPACITY).clear()
          }
          if (freshClears.isNotEmpty()) {
            if (pendingClearPrevState == null) pendingClearPrevState = prev
            pendingClearEvents.addAll(freshClears)
            if (pendingClearEvents.size > EVENT_CHANNEL_CAPACITY) {
              pendingClearEvents.subList(0, pendingClearEvents.size - EVENT_CHANNEL_CAPACITY).clear()
            }
          }
        } else {
          val clears = freshClears.filter { it.seq > head || shouldClearReplayEventLocked(it, head) }
          val clearedSeqByConv = clearedSeqByConversation(clears, reduced.state, prev)
          notifyLiveEvents(
            fresh.filter { event ->
              val eligible = event.seq > head || shouldNotifyReplayEventLocked(event, head, reduced.state)
              eligible && !isSupersededByClear(event, clearedSeqByConv)
            },
            reduced.state,
          )
          notifyClearEvents(clears, reduced.state, prev)
        }
        if (reduced.changed) {
          val next = reduced.state
          _hubState.value = next
          val targetHead = subscribeHeadSeq
          if (targetHead != null && _connectionState.value is ConnectionState.Syncing && next.lastSeq >= targetHead) {
            warmReconnectFromSeq = null
            warmReconnectNotifiedCount = 0
            _connectionState.value = ConnectionState.Live
          }
          if (next.botsVersion != lastSyncedBotsVersion) {
            lastSyncedBotsVersion = next.botsVersion
            syncedBots = next.bots
          }
        }
        reduced
      }
    if (result.changed) {
      if (syncedBots != null) {
        onBotsSynced(syncedBots!!)
        scheduleBotListRefresh()
      }
      if (result.delta.hasChanges) {
        cache.applyDelta(hub.id, result.delta, result.state)
      }
    }
  }

  private fun HubEvent.isNotificationCandidate(): Boolean =
    this is HubEvent.MessageCreated || this is HubEvent.RunFinished ||
      this is HubEvent.ApprovalRequested || this is HubEvent.SecretRequested ||
      this is HubEvent.BrowserHelpChanged || this is HubEvent.DesktopHelpChanged

  private fun HubEvent.isNotificationClearCandidate(): Boolean =
    when (this) {
      is HubEvent.NotificationsCleared,
      is HubEvent.ApprovalResolved,
      is HubEvent.SecretResolved,
      is HubEvent.ConversationDeleted,
      is HubEvent.TaskDeleted,
      -> true
      is HubEvent.BrowserHelpChanged -> help.status != "waiting"
      is HubEvent.DesktopHelpChanged -> help.status != "waiting"
      else -> false
    }

  private fun shouldClearReplayEventLocked(event: HubEvent, head: Long): Boolean {
    val fromSeq = warmReconnectFromSeq ?: return false
    return event.seq > fromSeq && event.seq <= head
  }

  private fun clearedSeqByConversation(
    clears: List<HubEvent>,
    state: HubState,
    prevState: HubState,
  ): Map<String, Long> {
    if (clears.isEmpty()) return emptyMap()
    val map = HashMap<String, Long>()
    for (event in clears) {
      val convId =
        when (event) {
          is HubEvent.NotificationsCleared ->
            if (event.scope == "approval") {
              null
            } else {
              event.conversationId ?: event.taskId?.let { (state.tasks[it] ?: prevState.tasks[it])?.conversationId }
            }
          is HubEvent.ConversationDeleted -> event.conversationId
          is HubEvent.TaskDeleted -> prevState.tasks[event.taskId]?.conversationId
          else -> null
        }
      if (convId != null) {
        val prev = map[convId]
        if (prev == null || event.seq > prev) map[convId] = event.seq
      }
    }
    return map
  }

  private fun isSupersededByClear(event: HubEvent, clearedSeqByConv: Map<String, Long>): Boolean {
    if (clearedSeqByConv.isEmpty()) return false
    val convId =
      when (event) {
        is HubEvent.RunFinished -> event.run.conversationId
        is HubEvent.MessageCreated -> event.message.conversationId
        else -> null
      }
      ?: return false
    val clearedSeq = clearedSeqByConv[convId] ?: return false
    return clearedSeq >= event.seq
  }

  private fun HubEvent.isReplayNotifiableCandidate(state: HubState): Boolean =
    when (this) {
      is HubEvent.MessageCreated ->
        message.role == "assistant" && message.final && message.boundary == null && message.runId == null
      is HubEvent.RunFinished ->
        when {
          run.status != "succeeded" && run.status != "failed" -> false
          run.trigger == "proactive" && run.status != "succeeded" -> false
          else -> true
        }
      is HubEvent.ApprovalRequested ->
        (state.approvals[approval.id] ?: approval).status == "pending"
      is HubEvent.SecretRequested ->
        (state.secretRequests[request.id] ?: request).status == "pending"
      else -> false
    }

  private fun eventTimestampMs(event: HubEvent): Long {
    if (event.ts > 0L) return event.ts
    return when (event) {
      is HubEvent.MessageCreated -> event.message.createdAt
      is HubEvent.RunFinished -> event.run.finishedAt ?: event.run.startedAt
      is HubEvent.ApprovalRequested -> event.approval.createdAt
      is HubEvent.SecretRequested -> event.request.createdAt
      else -> 0L
    }
  }

  private fun shouldNotifyReplayEventLocked(
    event: HubEvent,
    head: Long,
    state: HubState,
  ): Boolean {
    val fromSeq = warmReconnectFromSeq ?: return false
    if (event.seq <= fromSeq || event.seq > head) return false
    if (warmReconnectNotifiedCount >= WARM_RECONNECT_MAX_NOTIFICATIONS) return false
    if (!event.isReplayNotifiableCandidate(state)) return false
    val ts = eventTimestampMs(event)
    if (ts <= 0L) return false
    if (clockMs() - ts > WARM_RECONNECT_WINDOW_MS) return false
    warmReconnectNotifiedCount += 1
    return true
  }

  private fun notifyNotificationPreferences(preferences: NotificationPreferences) {
    if (closed) return
    try {
      onNotificationPreferences(preferences)
    } catch (_: Exception) {
      // A preference cache write must never stop RPC sync.
    }
  }

  private fun notifyLiveEvents(events: List<HubEvent>, state: HubState) {
    if (events.isEmpty() || closed) return
    try {
      onLiveEvents(events, state)
    } catch (_: Exception) {
      // Android notifications must never stop RPC sync or recovery.
    }
  }

  private fun notifyClearEvents(events: List<HubEvent>, state: HubState, previousState: HubState) {
    if (events.isEmpty() || closed) return
    try {
      onClearEvents(events, state, previousState)
    } catch (_: Exception) {
      // Notification clearing must never stop RPC sync or recovery.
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

  private fun scheduleDeltaPersist(delta: HubCacheDelta, stateSnapshot: HubState) {
    if (!delta.hasChanges) return
    scope.launch {
      if (!closed) {
        cache.applyDelta(hub.id, delta, stateSnapshot)
      }
    }
  }

  private fun scheduleFullReplacePersist() {
    persistJob?.cancel()
    persistJob =
      scope.launch {
        delay(persistDelayMs)
        if (!closed) {
          val snapshot = synchronized(stateLock) { _hubState.value }
          cache.replaceAll(hub.id, snapshot)
        }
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
  ): T = withContext(dispatcher) {
    val socket = activeSocket
    if (socket == null || !activeAuthenticated) {
      throw HubTransportException("not connected")
    }
    callRaw(socket, method, params, serializer)
  }

  private suspend fun <T> callRaw(
    socket: WsSocket,
    method: String,
    params: JsonObject,
    serializer: KSerializer<T>,
  ): T {
    val session = activeSession
    val idNum = nextId.getAndIncrement()
    val idKey = "n:$idNum"
    val deferred = CompletableDeferred<JsonObject>()
    pending[idKey] = deferred
    val encoded = RpcFrameCodec.encodeRequest(idNum, method, params)
    if (!sendRaw(socket, encoded)) {
      pending.remove(idKey)
      if (activeSession === session) {
        activeAuthenticated = false
        if (!closed) _connectionState.value = ConnectionState.Connecting
      }
      socket.cancel()
      throw HubTransportException("failed to send frame")
    }
    return try {
      val resultJson = withTimeout(requestTimeoutMs) { deferred.await() }
      RpcFrameCodec.JsonFormat.decodeFromJsonElement(serializer, resultJson)
    } catch (e: TimeoutCancellationException) {
      // A silent/half-open socket must be replaced before an idempotent retry.
      pending.remove(idKey)
      currentCoroutineContext().ensureActive() // preserve cancellation from an outer caller deadline
      if (activeSession === session) {
        activeAuthenticated = false
        if (!closed) _connectionState.value = ConnectionState.Connecting
      }
      socket.cancel()
      throw HubTransportException("request timed out")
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
