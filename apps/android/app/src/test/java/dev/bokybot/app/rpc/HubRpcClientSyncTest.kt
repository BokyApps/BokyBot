package dev.bokybot.app.rpc

import dev.bokybot.app.cache.InMemoryHubCache
import dev.bokybot.app.core.Hub
import dev.bokybot.app.network.BootstrapFetchResult
import dev.bokybot.app.network.HubBootstrapClient
import dev.bokybot.app.protocol.Bot
import dev.bokybot.app.protocol.ClientBootstrapResponse
import dev.bokybot.app.protocol.Conversation
import dev.bokybot.app.protocol.ErrorCode
import dev.bokybot.app.protocol.Message
import dev.bokybot.app.protocol.RpcFrameCodec
import dev.bokybot.app.protocol.RpcInboundFrame
import dev.bokybot.app.protocol.Run
import dev.bokybot.app.protocol.User
import dev.bokybot.app.security.InMemoryHubSecretStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class HubRpcClientSyncTest {
  private val hub = Hub("0123456789abcdef", "https://hub.example.com", "Home")
  private val validToken = "a".repeat(48)
  private val key1 = "sha256:" + "1".repeat(64)

  private class FakeSocket(private val listener: WsListener) : WsSocket {
    var onSend: ((RpcInboundFrame.Request, FakeSocket) -> Unit)? = null

    override fun send(text: String): Boolean {
      val decoded = RpcFrameCodec.decode(text, 1_048_576)
      if (decoded is RpcInboundFrame.Request) {
        onSend?.invoke(decoded, this)
      }
      return true
    }

    override fun close(code: Int, reason: String) {
      listener.onClosed(code, reason)
    }

    fun pushResult(id: JsonPrimitive, result: JsonObject) {
      listener.onMessage(RpcFrameCodec.encodeResult(id, result))
    }

    fun pushError(id: JsonPrimitive, code: Int, message: String) {
      listener.onMessage(RpcFrameCodec.encodeError(id, code, message))
    }
  }

  private fun helloResult(): JsonObject =
    buildJsonObject {
      put("protocolVersion", 0)
      put("hubVersion", "bokybot-hub")
      put("nonce", "nonce_1234567890")
      put("heartbeatMs", 30_000L)
      put("maxFrameBytes", 1_048_576)
      put("hubKeyId", key1)
    }

  private fun authResult(): JsonObject =
    buildJsonObject {
      putJsonObject("user") {
        put("id", "usr_1")
        put("displayName", "Sarel")
        put("role", "owner")
      }
    }

  private suspend fun waitUntil(timeoutMs: Long = 3_000L, predicate: () -> Boolean) {
    withTimeout(timeoutMs) {
      while (!predicate()) delay(10L)
    }
  }

  @Test
  fun freshStartBootstrapsThenSubscribesAtHeadSeqWithIncludeTracesLive() = runBlocking {
    val secrets = InMemoryHubSecretStore().apply { setSessionToken(hub.id, validToken) }
    val cache = InMemoryHubCache()
    var bootstrapCalls = 0
    val subscribeRequests = mutableListOf<JsonObject>()

    val bootstrapClient =
      object : HubBootstrapClient {
        override suspend fun fetch(
          origin: String,
          token: String,
          messagesPerConversation: Int,
        ): BootstrapFetchResult {
          bootstrapCalls++
          return BootstrapFetchResult.Success(
            ClientBootstrapResponse(
              headSeq = 500L,
              user = User(id = "usr_1", displayName = "Sarel", role = "owner"),
              bots = listOf(Bot(id = "bot_1", name = "Coder")),
              primaryBotId = "bot_1",
              conversations = listOf(Conversation(id = "cnv_1", botId = "bot_1", title = "Main", kind = "main", updatedAt = 100L)),
              recentMessages =
                mapOf(
                  "cnv_1" to
                    listOf(
                      Message(id = "msg_2", conversationId = "cnv_1", role = "assistant", text = "hi", runId = "run_1", createdAt = 200L),
                    ),
                ),
              recentRuns = listOf(Run(id = "run_1", conversationId = "cnv_1", botId = "bot_1", status = "succeeded", startedAt = 150L)),
              hasMoreMessages = mapOf("cnv_1" to true),
            ),
          )
        }
      }

    val transport =
      object : WsTransport {
        override fun connect(url: String, listener: WsListener): WsSocket {
          val sock = FakeSocket(listener)
          sock.onSend = { req, s ->
            when (req.method) {
              "client.hello" -> s.pushResult(req.id, helloResult())
              "client.auth" -> s.pushResult(req.id, authResult())
              "client.subscribe" -> {
                subscribeRequests.add(req.params)
                s.pushResult(req.id, buildJsonObject { put("headSeq", 500L) })
              }
              "conversation.messages" -> {
                s.pushResult(
                  req.id,
                  buildJsonObject {
                    put(
                      "messages",
                      buildJsonArray {
                        add(
                          buildJsonObject {
                            put("id", "msg_1")
                            put("conversationId", "cnv_1")
                            put("role", "user")
                            put("text", "older question")
                            put("final", true)
                            put("createdAt", 100L)
                          },
                        )
                      },
                    )
                    put("hasMore", false)
                  },
                )
              }
              "run.traceSteps" -> {
                s.pushResult(
                  req.id,
                  buildJsonObject {
                    put(
                      "steps",
                      buildJsonArray {
                        add(
                          buildJsonObject {
                            put("id", "stp_1")
                            put("runId", "run_1")
                            put("conversationId", "cnv_1")
                            put("index", 0)
                            put("kind", "reasoning")
                            put("text", "loaded on demand")
                            put("startedAt", 160L)
                          },
                        )
                      },
                    )
                  },
                )
              }
            }
          }
          listener.onOpen(sock)
          return sock
        }
      }

    val client =
      HubRpcClient(
        hub = hub,
        secretStore = secrets,
        cache = cache,
        transport = transport,
        dispatcher = Dispatchers.IO,
        bootstrapClient = bootstrapClient,
        eventBatchWindowMs = 5L,
      )

    try {
      client.start()
      waitUntil { client.connectionState.value == ConnectionState.Live }

      assertEquals(1, bootstrapCalls)
      assertEquals(1, subscribeRequests.size)
      assertEquals(500L, subscribeRequests[0]["cursor"]!!.jsonPrimitive.long)
      assertEquals("live", subscribeRequests[0]["includeTraces"]!!.jsonPrimitive.contentOrNull)
      assertEquals(500L, cache.loadState(hub.id)?.lastSeq)

      // Paginate older messages via conversation.messages.
      val loadedMore = client.loadOlderMessages("cnv_1")
      assertTrue(loadedMore)
      assertEquals(listOf("msg_1", "msg_2"), client.hubState.value.messages["cnv_1"]?.map { it.id })
      assertFalse(client.hubState.value.hasMoreMessagesByConversation["cnv_1"] == true)

      // Load trace steps on demand via run.traceSteps — cached in memory only, never in disk cache!
      val steps = client.loadRunTraceSteps("run_1")
      assertEquals(1, steps.size)
      assertEquals("loaded on demand", steps[0].text)
      assertEquals(1, client.hubState.value.stepsByRun["run_1"]?.size)
      assertTrue(cache.loadState(hub.id)?.stepsByRun.orEmpty().isEmpty())
    } finally {
      client.close()
    }
  }

  @Test
  fun cursorExpiredRecoversViaBootstrapAndLegacyIncludeTracesFallsBack() = runBlocking {
    val secrets = InMemoryHubSecretStore().apply { setSessionToken(hub.id, validToken) }
    val cache = InMemoryHubCache()
    cache.replaceAll(hub.id, dev.bokybot.app.state.HubState(lastSeq = 9999L))

    var bootstrapCalls = 0
    val subscribeCalls = mutableListOf<JsonObject>()

    val bootstrapClient =
      object : HubBootstrapClient {
        override suspend fun fetch(
          origin: String,
          token: String,
          messagesPerConversation: Int,
        ): BootstrapFetchResult {
          bootstrapCalls++
          return BootstrapFetchResult.Success(
            ClientBootstrapResponse(
              headSeq = 75L,
              user = User(id = "usr_1", displayName = "Sarel", role = "owner"),
            ),
          )
        }
      }

    val transport =
      object : WsTransport {
        override fun connect(url: String, listener: WsListener): WsSocket {
          val sock = FakeSocket(listener)
          sock.onSend = { req, s ->
            when (req.method) {
              "client.hello" -> s.pushResult(req.id, helloResult())
              "client.auth" -> s.pushResult(req.id, authResult())
              "bot.list" -> s.pushResult(req.id, buildJsonObject { put("bots", buildJsonArray {}) })
              "task.list" -> s.pushResult(req.id, buildJsonObject { put("tasks", buildJsonArray {}) })
              "client.subscribe" -> {
                subscribeCalls.add(req.params)
                val cursor = req.params["cursor"]!!.jsonPrimitive.long
                if (cursor == 9999L) {
                  s.pushError(req.id, ErrorCode.CURSOR_EXPIRED, "cursor ahead of log")
                } else {
                  s.pushResult(req.id, buildJsonObject { put("headSeq", 75L) })
                }
              }
            }
          }
          listener.onOpen(sock)
          return sock
        }
      }

    val client =
      HubRpcClient(
        hub = hub,
        secretStore = secrets,
        cache = cache,
        transport = transport,
        dispatcher = Dispatchers.IO,
        bootstrapClient = bootstrapClient,
        eventBatchWindowMs = 5L,
      )

    try {
      client.start()
      waitUntil { client.connectionState.value == ConnectionState.Live }

      assertEquals(1, bootstrapCalls)
      assertEquals(2, subscribeCalls.size)
      assertEquals(9999L, subscribeCalls[0]["cursor"]!!.jsonPrimitive.long)
      assertEquals(75L, subscribeCalls[1]["cursor"]!!.jsonPrimitive.long)
      assertEquals(75L, client.hubState.value.lastSeq)
    } finally {
      client.close()
    }
  }
}
