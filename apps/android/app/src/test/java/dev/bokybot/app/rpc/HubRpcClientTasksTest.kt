package dev.bokybot.app.rpc

import dev.bokybot.app.cache.InMemoryHubCache
import dev.bokybot.app.core.Hub
import dev.bokybot.app.protocol.RpcFrameCodec
import dev.bokybot.app.protocol.RpcInboundFrame
import dev.bokybot.app.security.InMemoryHubSecretStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class HubRpcClientTasksTest {
  private val hub = Hub("0123456789abcdef", "https://hub.example.com", "Home")
  private val validToken = "session_token_0123456789abcdef"
  private val key1 = "sha256:" + "a".repeat(64)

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

    fun pushResult(id: JsonPrimitive, result: JsonObject) {
      listener.onMessage(RpcFrameCodec.encodeResult(id, result))
    }
  }

  private suspend fun waitUntil(timeoutMs: Long = 3_000L, predicate: () -> Boolean) {
    withTimeout(timeoutMs) {
      while (!predicate()) delay(10L)
    }
  }

  private val helloResult =
    buildJsonObject {
      put("protocolVersion", 0)
      put("hubVersion", "bokybot-hub")
      put("nonce", "nonce_0123456789abcdef")
      put("heartbeatMs", 30_000L)
      put("maxFrameBytes", 1_048_576)
      put("hubKeyId", key1)
    }

  private val authOkResult =
    buildJsonObject {
      putJsonObject("user") {
        put("id", "usr_123456")
        put("displayName", "Sarel")
        put("role", "owner")
        put("createdAt", 1000L)
      }
    }

  private suspend fun connectClient(transport: ScriptedTransport): HubRpcClient {
    val client =
      HubRpcClient(
        hub = hub,
        secretStore = InMemoryHubSecretStore().apply { setSessionToken(hub.id, validToken) },
        cache = InMemoryHubCache(),
        transport = transport,
        dispatcher = Dispatchers.Default,
        persistDelayMs = 20L,
      )
    client.start()
    waitUntil { client.connectionState.value == ConnectionState.Live }
    return client
  }

  private fun FakeSocket.requestFor(method: String): RpcInboundFrame.Request {
    val frame =
      sentFrames
        .map { RpcFrameCodec.decode(it, 1_048_576) }
        .filterIsInstance<RpcInboundFrame.Request>()
        .last { it.method == method }
    return frame
  }

  @Test
  fun `wires task and routine RPC methods with exact params`() = runBlocking {
    val transport =
      ScriptedTransport { _, sock ->
        sock.onSend = { req, s ->
          when (req.method) {
            "client.hello" -> s.pushResult(req.id, helloResult)
            "client.auth" -> s.pushResult(req.id, authOkResult)
            "bot.list" ->
              s.pushResult(
                req.id,
                buildJsonObject {
                  put("bots", JsonArray(emptyList()))
                  put("primaryBotId", "bot_boss")
                },
              )
            "client.subscribe" -> s.pushResult(req.id, buildJsonObject { put("headSeq", 0L) })
            "task.list" -> s.pushResult(req.id, buildJsonObject { put("tasks", JsonArray(emptyList())) })
            "task.update" ->
              s.pushResult(
                req.id,
                buildJsonObject {
                  putJsonObject("task") {
                    put("id", "tsk_1")
                    put("botId", "bot_boss")
                    put("conversationId", "cnv_1")
                    put("title", "Work")
                    put("state", "settled")
                    put("createdAt", 1L)
                    put("updatedAt", 2L)
                  }
                },
              )
            "task.run" ->
              s.pushResult(
                req.id,
                buildJsonObject {
                  putJsonObject("task") {
                    put("id", "tsk_1")
                    put("botId", "bot_boss")
                    put("conversationId", "cnv_1")
                    put("title", "Work")
                    put("state", "working")
                    put("createdAt", 1L)
                    put("updatedAt", 3L)
                  }
                },
              )
            "task.delete" ->
              s.pushResult(
                req.id,
                buildJsonObject {
                  put("ok", true)
                  put("taskId", "tsk_1")
                },
              )
            "routine.list" ->
              s.pushResult(
                req.id,
                buildJsonObject { put("routines", buildJsonArray {}) },
              )
            "routine.update" ->
              s.pushResult(
                req.id,
                buildJsonObject {
                  putJsonObject("routine") {
                    put("id", "rtn_1")
                    put("botId", "bot_boss")
                    put("conversationId", "cnv_r")
                    put("title", "Brief")
                    put("prompt", "Run")
                    put("cron", "0 7 * * *")
                    put("timezone", "UTC")
                    put("enabled", false)
                    put("createdAt", 1L)
                    put("updatedAt", 2L)
                  }
                },
              )
            "routine.delete" -> s.pushResult(req.id, buildJsonObject { put("deleted", true) })
          }
        }
      }

    val client = connectClient(transport)
    val socket = transport.sockets.single()

    client.updateTask("tsk_1", state = "settled")
    val updateReq = socket.requestFor("task.update")
    assertEquals("tsk_1", updateReq.params["taskId"]?.jsonPrimitive?.content)
    assertEquals("settled", updateReq.params["state"]?.jsonPrimitive?.content)

    client.runTask("tsk_1")
    assertEquals("tsk_1", socket.requestFor("task.run").params["taskId"]?.jsonPrimitive?.content)

    client.deleteTask("tsk_1")
    assertEquals("tsk_1", socket.requestFor("task.delete").params["taskId"]?.jsonPrimitive?.content)
    assertTrue(client.hubState.value.tasks.isEmpty())

    val routines = client.listRoutines().routines
    assertTrue(routines.isEmpty())
    assertEquals(JsonObject(emptyMap()), socket.requestFor("routine.list").params)

    val updated = client.updateRoutine("rtn_1", enabled = false).routine
    assertEquals("rtn_1", updated.id)
    val routineUpdateReq = socket.requestFor("routine.update")
    assertEquals("rtn_1", routineUpdateReq.params["routineId"]?.jsonPrimitive?.content)
    assertEquals("false", routineUpdateReq.params["enabled"]?.jsonPrimitive?.content)

    assertTrue(client.deleteRoutine("rtn_1").deleted)
    assertEquals("rtn_1", socket.requestFor("routine.delete").params["routineId"]?.jsonPrimitive?.content)

    client.close()
  }

  @Test
  fun `filtered listTasks merges matching tasks without wiping settled or other bots tasks`() = runBlocking {
    var nextListResponse: JsonArray =
      buildJsonArray {
        add(
          buildJsonObject {
            put("id", "tsk_work_a")
            put("botId", "bot_a")
            put("conversationId", "cnv_1")
            put("title", "Working A")
            put("state", "working")
            put("createdAt", 1L)
            put("updatedAt", 10L)
          },
        )
        add(
          buildJsonObject {
            put("id", "tsk_settled_a")
            put("botId", "bot_a")
            put("conversationId", "cnv_2")
            put("title", "Settled A")
            put("state", "settled")
            put("createdAt", 1L)
            put("updatedAt", 10L)
          },
        )
        add(
          buildJsonObject {
            put("id", "tsk_work_b")
            put("botId", "bot_b")
            put("conversationId", "cnv_3")
            put("title", "Working B")
            put("state", "working")
            put("createdAt", 1L)
            put("updatedAt", 10L)
          },
        )
      }

    val transport =
      ScriptedTransport { _, sock ->
        sock.onSend = { req, s ->
          when (req.method) {
            "client.hello" -> s.pushResult(req.id, helloResult)
            "client.auth" -> s.pushResult(req.id, authOkResult)
            "bot.list" ->
              s.pushResult(
                req.id,
                buildJsonObject {
                  put("bots", JsonArray(emptyList()))
                  put("primaryBotId", "bot_a")
                },
              )
            "client.subscribe" -> s.pushResult(req.id, buildJsonObject { put("headSeq", 0L) })
            "task.list" -> s.pushResult(req.id, buildJsonObject { put("tasks", nextListResponse) })
          }
        }
      }

    val client = connectClient(transport)
    // 1. Seed all 3 tasks via unfiltered listTasks.
    client.listTasks()
    assertEquals(setOf("tsk_work_a", "tsk_settled_a", "tsk_work_b"), client.hubState.value.tasks.keys)

    // 2. Filtered query for working tasks on bot_a returns updated tsk_work_a -> settled & bot_b tasks MUST remain!
    nextListResponse =
      buildJsonArray {
        add(
          buildJsonObject {
            put("id", "tsk_work_a")
            put("botId", "bot_a")
            put("conversationId", "cnv_1")
            put("title", "Working A v2")
            put("state", "working")
            put("createdAt", 1L)
            put("updatedAt", 20L)
          },
        )
      }
    client.listTasks(stateFilter = "working", botId = "bot_a")
    assertEquals(setOf("tsk_work_a", "tsk_settled_a", "tsk_work_b"), client.hubState.value.tasks.keys)
    assertEquals("Working A v2", client.hubState.value.tasks["tsk_work_a"]?.title)

    // 3. Filtered query returning empty for working tasks on bot_a removes only tsk_work_a, keeping settled & bot_b!
    nextListResponse = buildJsonArray {}
    client.listTasks(stateFilter = "working", botId = "bot_a")
    assertEquals(setOf("tsk_settled_a", "tsk_work_b"), client.hubState.value.tasks.keys)

    client.close()
  }
}
