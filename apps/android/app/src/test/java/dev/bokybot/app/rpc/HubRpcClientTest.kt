package dev.bokybot.app.rpc

import dev.bokybot.app.cache.HubSnapshot
import dev.bokybot.app.cache.InMemoryHubCache
import dev.bokybot.app.core.Hub
import dev.bokybot.app.protocol.Conversation
import dev.bokybot.app.protocol.ErrorCode
import dev.bokybot.app.protocol.Message
import dev.bokybot.app.protocol.RpcFrameCodec
import dev.bokybot.app.protocol.RpcInboundFrame
import dev.bokybot.app.security.InMemoryHubSecretStore
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class HubRpcClientTest {
  private val hub = Hub("0123456789abcdef", "https://hub.example.com", "Home")
  private val validToken = "session_token_0123456789abcdef"
  private val key1 = "sha256:" + "a".repeat(64)
  private val key2 = "sha256:" + "b".repeat(64)

  private class ScriptedTransport(
    private val onAttempt: (attemptIndex: Int, socket: FakeSocket) -> Unit,
  ) : WsTransport {
    var attempts = 0
    val sockets = mutableListOf<FakeSocket>()

    override fun connect(url: String, listener: WsListener): WsSocket {
      val idx = attempts++
      val socket = FakeSocket(url, listener)
      sockets.add(socket)
      onAttempt(idx, socket)
      listener.onOpen(socket)
      return socket
    }
  }

  private class FakeSocket(
    val url: String,
    private val listener: WsListener,
  ) : WsSocket {
    val sentFrames = mutableListOf<String>()
    var closedCode: Int? = null
    var closedReason: String? = null
    var onSend: ((RpcInboundFrame.Request, FakeSocket) -> Unit)? = null

    override fun send(text: String): Boolean {
      sentFrames.add(text)
      val decoded = RpcFrameCodec.decode(text, 1_048_576)
      if (decoded is RpcInboundFrame.Request) {
        onSend?.invoke(decoded, this)
      }
      return true
    }

    override fun close(code: Int, reason: String) {
      closedCode = code
      closedReason = reason
      listener.onClosed(code, reason)
    }

    fun pushServerText(text: String) {
      listener.onMessage(text)
    }

    fun pushResult(id: JsonPrimitive, result: JsonObject) {
      pushServerText(RpcFrameCodec.encodeResult(id, result))
    }

    fun pushError(id: JsonPrimitive, code: Int, message: String) {
      pushServerText(RpcFrameCodec.encodeError(id, code, message))
    }

    fun pushEvent(seq: Long, type: String, data: JsonObject, ts: Long = seq * 100L) {
      val frame = buildJsonObject {
        put("jsonrpc", "2.0")
        put("method", "event")
        putJsonObject("params") {
          put("seq", seq)
          put("ts", ts)
          put("type", type)
          put("data", data)
        }
      }.toString()
      pushServerText(frame)
    }
  }

  private suspend fun waitUntil(timeoutMs: Long = 3_000L, predicate: () -> Boolean) {
    withTimeout(timeoutMs) {
      while (!predicate()) delay(10L)
    }
  }

  private fun helloResult(keyId: String? = key1, heartbeatMs: Long = 30_000L): JsonObject =
    buildJsonObject {
      put("protocolVersion", 0)
      put("hubVersion", "bokybot-hub")
      put("nonce", "nonce_0123456789abcdef")
      put("heartbeatMs", heartbeatMs)
      put("maxFrameBytes", 1_048_576)
      keyId?.let { put("hubKeyId", it) }
    }

  private val authOkResult = buildJsonObject {
    putJsonObject("user") {
      put("id", "usr_123456")
      put("displayName", "Sarel")
      put("role", "owner")
      put("createdAt", 1000L)
    }
  }

  private val botListResult = buildJsonObject {
    put(
      "bots",
      buildJsonArray {
        add(buildJsonObject {
          put("id", "bot_boss")
          put("name", "Boss")
          put("avatar", "preset:boss")
          put("primary", true)
        })
      },
    )
    put("primaryBotId", "bot_boss")
  }

  private fun answerSetup(req: RpcInboundFrame.Request, socket: FakeSocket) {
    when (req.method) {
      "client.hello" -> socket.pushResult(req.id, helloResult())
      "client.auth" -> socket.pushResult(req.id, authOkResult)
      "bot.list" -> socket.pushResult(req.id, botListResult)
      "client.subscribe" -> socket.pushResult(req.id, buildJsonObject { put("headSeq", 0); put("replayed", 0) })
      "task.list" -> socket.pushResult(req.id, buildJsonObject { put("tasks", JsonArray(emptyList())) })
    }
  }

  @Test
  fun `lost ack retries on replacement socket with stable id and ignores stale callbacks`() = runTest {
    val ids = mutableListOf<String>()
    val transport = ScriptedTransport { attempt, socket ->
      socket.onSend = { req, s ->
        answerSetup(req, s)
        if (req.method == "chat.send") {
          ids.add(req.params["clientMessageId"]!!.jsonPrimitive.content)
          if (attempt == 0) s.close(1001, "lost ack")
          else s.pushResult(req.id, buildJsonObject {
            put("conversationId", "cnv_main"); put("messageId", "msg_once"); put("runId", "run_once")
          })
        }
      }
    }
    val client = HubRpcClient(hub, InMemoryHubSecretStore().apply { setSessionToken(hub.id, validToken) },
      InMemoryHubCache(), transport, dispatcher = StandardTestDispatcher(testScheduler), requestTimeoutMs = 100L,
      backoff = ReconnectBackoff(initialDelayMs = 10L, jitter = 0.0))
    try {
      client.start()
      runCurrent()
      assertEquals(ConnectionState.Live, client.connectionState.value)
      val result = async { client.sendChat(conversationId = "cnv_main", text = "Once", clientMessageId = "client_stable_1") }
      runCurrent()
      advanceTimeBy(11L)
      runCurrent()
      assertEquals("msg_once", result.await().messageId)
      assertEquals(listOf("client_stable_1", "client_stable_1"), ids)
      transport.sockets.first().close(1001, "late old socket callback")
      assertEquals(ConnectionState.Live, client.connectionState.value)
    } finally { client.close() }
  }

  @Test
  fun `silent socket request timeout recovers and retries instead of cancelling send`() = runTest {
    val ids = mutableListOf<String>()
    val transport = ScriptedTransport { attempt, socket ->
      socket.onSend = { req, s ->
        answerSetup(req, s)
        if (req.method == "chat.send") {
          ids.add(req.params["clientMessageId"]!!.jsonPrimitive.content)
          if (attempt > 0) s.pushResult(req.id, buildJsonObject {
            put("conversationId", "cnv_main"); put("messageId", "msg_once"); put("runId", "run_once")
          })
        }
      }
    }
    val client = HubRpcClient(hub, InMemoryHubSecretStore().apply { setSessionToken(hub.id, validToken) },
      InMemoryHubCache(), transport, dispatcher = StandardTestDispatcher(testScheduler), requestTimeoutMs = 100L,
      backoff = ReconnectBackoff(initialDelayMs = 10L, jitter = 0.0))
    try {
      client.start()
      runCurrent()
      val result = async { client.sendChat(conversationId = "cnv_main", text = "Once", clientMessageId = "client_timeout_1") }
      runCurrent()
      advanceTimeBy(111L)
      runCurrent()
      assertEquals("msg_once", result.await().messageId)
      assertEquals(listOf("client_timeout_1", "client_timeout_1"), ids)
      assertEquals(4000, transport.sockets.first().closedCode)
    } finally { client.close() }
  }

  @Test
  fun `caller deadline cancels only its request without retrying or killing live socket`() = runTest {
    var sends = 0
    val transport = ScriptedTransport { _, socket ->
      socket.onSend = { req, s ->
        answerSetup(req, s)
        if (req.method == "chat.send") sends++
      }
    }
    val client = HubRpcClient(hub, InMemoryHubSecretStore().apply { setSessionToken(hub.id, validToken) },
      InMemoryHubCache(), transport, dispatcher = StandardTestDispatcher(testScheduler), requestTimeoutMs = 100L)
    try {
      client.start()
      runCurrent()
      val cancelled = async {
        try {
          withTimeout(10L) { client.sendChat(conversationId = "cnv_main", text = "Cancel") }
          false
        } catch (_: CancellationException) { true }
      }
      runCurrent()
      advanceTimeBy(11L)
      runCurrent()
      assertTrue(cancelled.await())
      assertEquals(1, sends)
      assertNull(transport.sockets.single().closedCode)
      assertEquals(ConnectionState.Live, client.connectionState.value)
    } finally { client.close() }
  }

  @Test
  fun `handshake timeout and ordinary backoff continue reconnecting`() = runTest {
    val transport = ScriptedTransport { attempt, socket ->
      if (attempt > 0) socket.onSend = { req, s -> answerSetup(req, s) }
    }
    val client = HubRpcClient(hub, InMemoryHubSecretStore().apply { setSessionToken(hub.id, validToken) },
      InMemoryHubCache(), transport, dispatcher = StandardTestDispatcher(testScheduler), requestTimeoutMs = 100L,
      backoff = ReconnectBackoff(initialDelayMs = 10L, jitter = 0.0))
    try {
      client.start()
      runCurrent()
      advanceTimeBy(111L)
      runCurrent()
      assertEquals(2, transport.attempts)
      assertEquals(ConnectionState.Live, client.connectionState.value)
    } finally { client.close() }
  }

  private fun respondHealthy(req: RpcInboundFrame.Request, socket: FakeSocket) {
    val result = when (req.method) {
      "client.hello" -> helloResult()
      "client.auth" -> authOkResult
      "bot.list" -> botListResult
      "client.subscribe" -> buildJsonObject { put("headSeq", 0) }
      "task.list" -> buildJsonObject { put("tasks", JsonArray(emptyList())) }
      else -> JsonObject(emptyMap())
    }
    socket.pushResult(req.id, result)
  }

  @Test fun `backoff expiry keeps retrying until the Hub recovers`() = runTest {
    val transport = ScriptedTransport { attempt, socket ->
      if (attempt < 2) throw java.io.IOException("offline")
      socket.onSend = ::respondHealthy
    }
    val client = HubRpcClient(hub, InMemoryHubSecretStore().apply { setSessionToken(hub.id, validToken) },
      InMemoryHubCache(), transport, dispatcher = StandardTestDispatcher(testScheduler),
      backoff = ReconnectBackoff(initialDelayMs = 10, maxDelayMs = 10, jitter = 0.0), clockMs = { currentTime })
    try {
      client.start()
      runCurrent()
      assertEquals(1, transport.attempts)
      repeat(2) { advanceTimeBy(10); runCurrent() }
      assertEquals(3, transport.attempts)
      assertEquals(ConnectionState.Live, client.connectionState.value)
      client.reconnectNow() // Network/lifecycle wake must preserve a healthy connection.
      runCurrent()
      assertEquals(3, transport.attempts)
    } finally { client.close() }
  }

  @Test fun `native sign-out ends the session and a new sign-in reconnects cleanly`() = runTest {
    val secrets = InMemoryHubSecretStore().apply { setSessionToken(hub.id, validToken) }
    val authTokens = mutableListOf<String>()
    val transport = ScriptedTransport { _, socket ->
      socket.onSend = { req, s ->
        if (req.method == "client.auth") authTokens += (req.params["token"] as JsonPrimitive).content
        respondHealthy(req, s)
      }
    }
    var authCleared = 0
    val client = HubRpcClient(hub, secrets, InMemoryHubCache(), transport,
      dispatcher = StandardTestDispatcher(testScheduler),
      backoff = ReconnectBackoff(initialDelayMs = 10, jitter = 0.0), clockMs = { currentTime },
      onAuthCleared = { authCleared++ })
    try {
      client.start()
      runCurrent()
      assertEquals(ConnectionState.Live, client.connectionState.value)
      assertEquals("usr_123456", client.hubState.value.user?.id)

      secrets.clearSessionToken(hub.id)
      client.clearLocalStateOnSignOut()
      runCurrent()
      advanceTimeBy(1_000); runCurrent()
      assertTrue(client.connectionState.value is ConnectionState.AuthRequired)
      assertNull(client.hubState.value.user)
      assertEquals(1, authCleared)
      assertEquals(1, transport.attempts)
      assertEquals(1000, transport.sockets[0].closedCode)

      val newToken = "session_token_fedcba9876543210"
      secrets.setSessionToken(hub.id, newToken)
      client.reconnectNow()
      runCurrent()
      assertEquals(ConnectionState.Live, client.connectionState.value)
      assertEquals(2, transport.attempts)
      assertEquals(listOf(validToken, newToken), authTokens)
    } finally { client.close() }
  }

  @Test fun `a rotated session token re-authenticates on reconnectNow`() = runTest {
    val secrets = InMemoryHubSecretStore().apply { setSessionToken(hub.id, validToken) }
    val authTokens = mutableListOf<String>()
    val transport = ScriptedTransport { _, socket ->
      socket.onSend = { req, s ->
        if (req.method == "client.auth") authTokens += (req.params["token"] as JsonPrimitive).content
        respondHealthy(req, s)
      }
    }
    val client = HubRpcClient(hub, secrets, InMemoryHubCache(), transport,
      dispatcher = StandardTestDispatcher(testScheduler),
      backoff = ReconnectBackoff(initialDelayMs = 10, maxDelayMs = 10, jitter = 0.0), clockMs = { currentTime })
    try {
      client.start()
      runCurrent()
      assertEquals(ConnectionState.Live, client.connectionState.value)
      val rotated = "session_token_rotated_000000"
      secrets.setSessionToken(hub.id, rotated)
      client.reconnectNow()
      runCurrent()
      advanceTimeBy(10); runCurrent()
      assertEquals(ConnectionState.Live, client.connectionState.value)
      assertEquals(2, transport.attempts)
      assertEquals(listOf(validToken, rotated), authTokens)
    } finally { client.close() }
  }

  @Test fun `handshake request timeout retries rather than cancelling recovery`() = runTest {
    val transport = ScriptedTransport { attempt, socket ->
      if (attempt > 0) socket.onSend = ::respondHealthy
    }
    val client = HubRpcClient(hub, InMemoryHubSecretStore().apply { setSessionToken(hub.id, validToken) },
      InMemoryHubCache(), transport, dispatcher = StandardTestDispatcher(testScheduler), requestTimeoutMs = 20,
      backoff = ReconnectBackoff(initialDelayMs = 10, jitter = 0.0), clockMs = { currentTime })
    try {
      client.start()
      runCurrent()
      advanceTimeBy(20); runCurrent()
      assertTrue(client.connectionState.value is ConnectionState.Reconnecting)
      advanceTimeBy(10); runCurrent()
      assertEquals(ConnectionState.Live, client.connectionState.value)
      assertEquals(2, transport.attempts)
    } finally { client.close() }
  }

  @Test fun `live notifications exclude replay even when events precede subscribe response`() = runTest {
    val delivered = mutableListOf<Long>()
    fun message(id: String) = buildJsonObject {
      putJsonObject("message") {
        put("id", id); put("conversationId", "cnv_chat"); put("role", "assistant"); put("text", "Ready")
      }
    }
    val transport = ScriptedTransport { _, socket ->
      socket.onSend = { req, s ->
        if (req.method == "client.subscribe") {
          s.pushEvent(1, "message.created", message("msg_replay"))
          s.pushEvent(2, "message.created", message("msg_live"))
          backgroundScope.launch {
            delay(5)
            s.pushResult(req.id, buildJsonObject { put("headSeq", 1) })
          }
        } else respondHealthy(req, s)
      }
    }
    val client = HubRpcClient(hub, InMemoryHubSecretStore().apply { setSessionToken(hub.id, validToken) },
      InMemoryHubCache(), transport, dispatcher = StandardTestDispatcher(testScheduler), eventBatchWindowMs = 0,
      clockMs = { currentTime }, onLiveEvents = { events, _ -> delivered.addAll(events.map { it.seq }) })
    try {
      client.start(); runCurrent()
      assertTrue(delivered.isEmpty())
      advanceTimeBy(5); runCurrent()
      assertEquals(listOf(2L), delivered)
      transport.sockets.single().pushEvent(2, "message.created", message("msg_live"))
      transport.sockets.single().pushEvent(3, "message.created", message("msg_next"))
      runCurrent()
      assertEquals(listOf(2L, 3L), delivered)
    } finally { client.close() }
  }

  @Test fun `preference changes reach the cache before notifications, replayed or live`() = runTest {
    val order = mutableListOf<String>()
    fun prefs(tasks: Boolean) = buildJsonObject {
      putJsonObject("preferences") {
        put("messages", true); put("approvals", true); put("errors", true); put("routines", true); put("tasks", tasks)
      }
    }
    val message = buildJsonObject {
      putJsonObject("message") {
        put("id", "msg_live"); put("conversationId", "cnv_chat"); put("role", "assistant"); put("text", "Ready")
      }
    }
    val transport = ScriptedTransport { _, socket ->
      socket.onSend = { req, s ->
        if (req.method == "client.subscribe") {
          // Changed on another device while this one was away: replayed, never notified,
          // but still the categories from now on.
          s.pushEvent(1, "push.preferences.changed", prefs(tasks = true))
          backgroundScope.launch {
            delay(5)
            s.pushResult(req.id, buildJsonObject { put("headSeq", 1) })
          }
        } else respondHealthy(req, s)
      }
    }
    val client = HubRpcClient(hub, InMemoryHubSecretStore().apply { setSessionToken(hub.id, validToken) },
      InMemoryHubCache(), transport, dispatcher = StandardTestDispatcher(testScheduler), eventBatchWindowMs = 0,
      clockMs = { currentTime },
      onLiveEvents = { events, _ -> events.forEach { order += "live:${it.type}" } },
      onNotificationPreferences = { order += "prefs:tasks=${it.tasks}" })
    try {
      client.start(); runCurrent()
      advanceTimeBy(5); runCurrent()
      assertEquals(listOf("prefs:tasks=true"), order)
      // Live: the newest change in a batch lands before that batch is offered for notifying.
      transport.sockets.single().pushEvent(2, "push.preferences.changed", prefs(tasks = false))
      transport.sockets.single().pushEvent(3, "message.created", message)
      runCurrent()
      assertEquals("prefs:tasks=false", order[1])
      assertTrue(order.contains("live:message.created"))
      assertTrue(order.indexOf("prefs:tasks=false") < order.indexOf("live:message.created"))
    } finally { client.close() }
  }

  @Test
  fun `executes hello, key pin, session auth, bot list, subscribe replay, and live events`() = runBlocking {
    val secrets = InMemoryHubSecretStore().apply { setSessionToken(hub.id, validToken) }
    val cache = InMemoryHubCache()
    val transport = ScriptedTransport { _, sock ->
      sock.onSend = { req, s ->
        when (req.method) {
          "client.hello" -> {
            assertEquals(0, req.params["protocolVersion"]?.jsonPrimitive?.content?.toInt())
            val features = req.params["features"]?.jsonArray?.map { it.jsonPrimitive.content }
            assertEquals(listOf("secret.sudo", "secret.terminal"), features)
            s.pushResult(req.id, helloResult(key1))
          }
          "client.auth" -> {
            assertEquals("session", req.params["method"]?.jsonPrimitive?.content)
            assertEquals(validToken, req.params["token"]?.jsonPrimitive?.content)
            s.pushResult(req.id, authOkResult)
          }
          "bot.list" -> s.pushResult(req.id, botListResult)
          "client.subscribe" -> {
            assertEquals(0L, req.params["cursor"]?.jsonPrimitive?.long)
            s.pushResult(req.id, buildJsonObject { put("headSeq", 2L) })
            s.pushEvent(
              1L,
              "conversation.created",
              buildJsonObject {
                putJsonObject("conversation") {
                  put("id", "cnv_main")
                  put("botId", "bot_boss")
                  put("title", "Boss")
                  put("kind", "main")
                  put("createdAt", 10L)
                  put("updatedAt", 10L)
                }
              },
            )
            s.pushEvent(
              2L,
              "message.created",
              buildJsonObject {
                putJsonObject("message") {
                  put("id", "msg_1")
                  put("conversationId", "cnv_main")
                  put("role", "assistant")
                  put("text", "Hello!")
                  put("final", true)
                  put("createdAt", 20L)
                }
              },
            )
          }
          "task.list" -> s.pushResult(req.id, buildJsonObject { put("tasks", JsonArray(emptyList())) })
          "chat.send" -> s.pushResult(req.id, buildJsonObject {
            put("conversationId", "cnv_main")
            put("messageId", "msg_2")
            put("runId", "run_1")
            put("delivery", "run")
          })
        }
      }
    }

    val client = HubRpcClient(
      hub = hub,
      secretStore = secrets,
      cache = cache,
      transport = transport,
      dispatcher = Dispatchers.Default,
      persistDelayMs = 20L,
    )
    client.start()
    waitUntil { client.connectionState.value == ConnectionState.Live }

    assertEquals("wss://hub.example.com/ws/client", transport.sockets[0].url)
    assertEquals(key1, secrets.getPinnedHubKeyId(hub.id))
    assertEquals("Sarel", client.hubState.value.user?.displayName)
    assertEquals("Boss", client.hubState.value.bots.single().name)
    assertEquals(2L, client.hubState.value.lastSeq)
    assertEquals("Hello!", client.hubState.value.messages["cnv_main"]?.single()?.text)

    // Responds to inbound Hub ping
    transport.sockets[0].pushServerText("""{"jsonrpc":"2.0","id":"srv_1","method":"ping","params":{"t":999}}""")
    waitUntil {
      transport.sockets[0].sentFrames.any { it.contains("\"id\":\"srv_1\"") && it.contains("\"t\":999") }
    }

    // Sends chat.send cleanly
    val sendRes = client.sendChat(conversationId = "cnv_main", text = "Hi")
    assertEquals("run_1", sendRes.runId)

    client.close()
  }

  @Test
  fun `fails closed on hubKeyId mismatch BEFORE sending client auth token`() = runBlocking {
    val secrets = InMemoryHubSecretStore().apply {
      setSessionToken(hub.id, validToken)
      setPinnedHubKeyId(hub.id, key1)
    }
    val transport = ScriptedTransport { _, sock ->
      sock.onSend = { req, s ->
        if (req.method == "client.hello") {
          s.pushResult(req.id, helloResult(key2))
        }
      }
    }

    val client = HubRpcClient(
      hub = hub,
      secretStore = secrets,
      cache = InMemoryHubCache(),
      transport = transport,
      dispatcher = Dispatchers.Default,
    )
    client.start()
    waitUntil { client.connectionState.value is ConnectionState.HubKeyChanged }

    val mismatch = client.connectionState.value as ConnectionState.HubKeyChanged
    assertEquals(key1, mismatch.pinnedKeyId)
    assertEquals(key2, mismatch.offeredKeyId)
    // Verify client.auth (and therefore token) was NEVER sent!
    val sentMethods = transport.sockets.single().sentFrames
    assertTrue(sentMethods.none { it.contains("client.auth") || it.contains(validToken) })

    client.close()
  }

  @Test
  fun `resets state and cache and resubscribes from cursor 0 on CursorExpired`() = runBlocking {
    val secrets = InMemoryHubSecretStore().apply { setSessionToken(hub.id, validToken) }
    val cache = InMemoryHubCache()
    cache.save(
      hub.id,
      HubSnapshot(
        lastSeq = 99L,
        conversations = listOf(Conversation(id = "cnv_stale", botId = "bot_boss", title = "Stale", kind = "topic")),
        messages = mapOf("cnv_stale" to listOf(Message(id = "msg_stale", conversationId = "cnv_stale", role = "user", text = "stale", final = true))).values.flatten(),
      ),
    )

    val cursorsSeen = mutableListOf<Long>()
    val transport = ScriptedTransport { _, sock ->
      sock.onSend = { req, s ->
        when (req.method) {
          "client.hello" -> s.pushResult(req.id, helloResult(key1))
          "client.auth" -> s.pushResult(req.id, authOkResult)
          "bot.list" -> s.pushResult(req.id, botListResult)
          "client.subscribe" -> {
            val cursor = req.params["cursor"]!!.jsonPrimitive.long
            cursorsSeen.add(cursor)
            if (cursor == 99L) {
              s.pushError(req.id, ErrorCode.CURSOR_EXPIRED, "cursor expired")
            } else {
              s.pushResult(req.id, buildJsonObject { put("headSeq", 0L) })
            }
          }
          "task.list" -> s.pushError(req.id, ErrorCode.FORBIDDEN, "disabled")
        }
      }
    }

    val client = HubRpcClient(
      hub = hub,
      secretStore = secrets,
      cache = cache,
      transport = transport,
      dispatcher = Dispatchers.Default,
    )
    client.start()
    waitUntil { client.connectionState.value == ConnectionState.Live }

    assertEquals(listOf(99L, 0L), cursorsSeen)
    assertEquals(0L, client.hubState.value.lastSeq)
    assertTrue(client.hubState.value.conversations.isEmpty())
    assertNull(cache.load(hub.id))

    client.close()
  }

  @Test
  fun `stops reconnecting and clears token and cache on Unauthenticated`() = runBlocking {
    val secrets = InMemoryHubSecretStore().apply { setSessionToken(hub.id, validToken) }
    val cache = InMemoryHubCache()
    cache.save(hub.id, HubSnapshot(lastSeq = 5L))
    var authClearedCalled = false

    val transport = ScriptedTransport { _, sock ->
      sock.onSend = { req, s ->
        when (req.method) {
          "client.hello" -> s.pushResult(req.id, helloResult(key1))
          "client.auth" -> s.pushError(req.id, ErrorCode.UNAUTHENTICATED, "expired $validToken")
        }
      }
    }

    val client = HubRpcClient(
      hub = hub,
      secretStore = secrets,
      cache = cache,
      transport = transport,
      dispatcher = Dispatchers.Default,
      onAuthCleared = { authClearedCalled = true },
    )
    client.start()
    waitUntil { client.connectionState.value is ConnectionState.AuthRequired }

    val authState = client.connectionState.value as ConnectionState.AuthRequired
    assertFalse(authState.message.orEmpty().contains(validToken))
    assertNull(secrets.getSessionToken(hub.id))
    assertNull(cache.load(hub.id))
    assertTrue(authClearedCalled)
    assertEquals(1, transport.attempts)

    client.close()
  }

  @Test
  fun `applies burst of consecutive events in strict FIFO seq order without drops`() = runBlocking {
    val secrets = InMemoryHubSecretStore().apply { setSessionToken(hub.id, validToken) }
    val transport = ScriptedTransport { _, sock ->
      sock.onSend = { req, s ->
        when (req.method) {
          "client.hello" -> s.pushResult(req.id, helloResult(key1))
          "client.auth" -> s.pushResult(req.id, authOkResult)
          "bot.list" -> s.pushResult(req.id, botListResult)
          "client.subscribe" -> {
            s.pushResult(req.id, buildJsonObject { put("headSeq", 51L) })
            s.pushEvent(
              1L,
              "conversation.created",
              buildJsonObject {
                putJsonObject("conversation") {
                  put("id", "cnv_burst")
                  put("botId", "bot_boss")
                  put("title", "Burst")
                  put("kind", "main")
                  put("createdAt", 1L)
                  put("updatedAt", 1L)
                }
              },
            )
            for (seq in 2L..51L) {
              s.pushEvent(
                seq,
                "message.created",
                buildJsonObject {
                  putJsonObject("message") {
                    put("id", "msg_$seq")
                    put("conversationId", "cnv_burst")
                    put("role", "user")
                    put("text", "m$seq")
                    put("final", true)
                    put("createdAt", seq)
                  }
                },
              )
            }
          }
          "task.list" -> s.pushResult(req.id, buildJsonObject { put("tasks", JsonArray(emptyList())) })
        }
      }
    }

    val client = HubRpcClient(
      hub = hub,
      secretStore = secrets,
      cache = InMemoryHubCache(),
      transport = transport,
      dispatcher = Dispatchers.Default,
    )
    client.start()
    waitUntil { client.connectionState.value == ConnectionState.Live }

    assertEquals(51L, client.hubState.value.lastSeq)
    assertEquals(50, client.hubState.value.messages["cnv_burst"]?.size)

    client.close()
  }

  @Test
  fun `warm reconnect delivers bounded recent replay notifications while skipping stale and user events`() = runTest {
    val now = 2_000_000L
    val delivered = mutableListOf<Long>()
    val cache = InMemoryHubCache().apply {
      save(
        hub.id,
        HubSnapshot(
          lastSeq = 10L,
          conversations = listOf(Conversation(id = "cnv_chat", botId = "bot_boss", title = "Chat", kind = "main")),
        ),
      )
    }
    fun msg(id: String, role: String = "assistant") = buildJsonObject {
      putJsonObject("message") {
        put("id", id)
        put("conversationId", "cnv_chat")
        put("role", role)
        put("text", id)
        put("final", true)
      }
    }
    val transport = ScriptedTransport { _, sock ->
      sock.onSend = { req, s ->
        when (req.method) {
          "client.hello" -> s.pushResult(req.id, helloResult(key1))
          "client.auth" -> s.pushResult(req.id, authOkResult)
          "bot.list" -> s.pushResult(req.id, botListResult)
          "client.subscribe" -> {
            assertEquals(10L, req.params["cursor"]!!.jsonPrimitive.long)
            s.pushEvent(11L, "message.created", msg("msg_stale"), ts = now - 16 * 60_000L)
            s.pushEvent(12L, "message.created", msg("msg_user", role = "user"), ts = now - 60_000L)
            s.pushEvent(13L, "message.created", msg("msg_recent_1"), ts = now - 60_000L)
            backgroundScope.launch {
              delay(5)
              s.pushResult(req.id, buildJsonObject { put("headSeq", 18L) })
              for (seq in 14L..18L) {
                s.pushEvent(seq, "message.created", msg("msg_recent_$seq"), ts = now - 60_000L)
              }
            }
          }
          "task.list" -> s.pushResult(req.id, buildJsonObject { put("tasks", JsonArray(emptyList())) })
        }
      }
    }
    val client = HubRpcClient(
      hub = hub,
      secretStore = InMemoryHubSecretStore().apply { setSessionToken(hub.id, validToken) },
      cache = cache,
      transport = transport,
      dispatcher = StandardTestDispatcher(testScheduler),
      eventBatchWindowMs = 0L,
      clockMs = { now },
      onLiveEvents = { events, _ -> delivered.addAll(events.map { it.seq }) },
    )
    try {
      client.start()
      runCurrent()
      assertTrue(delivered.isEmpty())
      advanceTimeBy(5)
      runCurrent()
      assertEquals(ConnectionState.Live, client.connectionState.value)
      assertEquals(listOf(13L, 14L, 15L, 16L, 17L), delivered)
      transport.sockets.single().pushEvent(19L, "message.created", msg("msg_live"), ts = now)
      runCurrent()
      assertEquals(listOf(13L, 14L, 15L, 16L, 17L, 19L), delivered)
    } finally {
      client.close()
    }
  }
}
