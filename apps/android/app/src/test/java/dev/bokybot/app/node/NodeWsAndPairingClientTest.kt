package dev.bokybot.app.node

import dev.bokybot.app.core.Hub
import dev.bokybot.app.node.tools.AndroidToolResult
import dev.bokybot.app.node.tools.PngAttachment
import dev.bokybot.app.protocol.ErrorCode
import dev.bokybot.app.protocol.ProtocolLimits
import dev.bokybot.app.protocol.RpcFrameCodec
import dev.bokybot.app.protocol.RpcInboundFrame
import dev.bokybot.app.rpc.RpcCallException
import dev.bokybot.app.rpc.WsListener
import dev.bokybot.app.rpc.WsSocket
import dev.bokybot.app.rpc.WsTransport
import dev.bokybot.app.security.InMemoryHubSecretStore
import dev.bokybot.app.security.StoredNodeIdentity
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class NodeWsAndPairingClientTest {
  private class FakeWsTransport(
    private val onClientSend: (socket: FakeSocket, text: String) -> Unit,
  ) : WsTransport {
    val sockets = CopyOnWriteArrayList<FakeSocket>()

    inner class FakeSocket(private val listener: WsListener) : WsSocket {
      val sent = CopyOnWriteArrayList<String>()
      var closed = false

      fun open() = listener.onOpen(this)

      fun pushFromServer(text: String) = listener.onMessage(text)

      override fun send(text: String): Boolean {
        if (closed) return false
        sent.add(text)
        onClientSend(this, text)
        return true
      }

      override fun close(code: Int, reason: String) {
        if (closed) return
        closed = true
        listener.onClosed(code, reason)
      }
    }

    override fun connect(url: String, listener: WsListener): WsSocket {
      val sock = FakeSocket(listener)
      sockets.add(sock)
      sock.open()
      return sock
    }
  }

  @Test
  fun `a fresh session registers and claims a verified Hub certificate`() = checkPairing()

  @Test
  fun `after fresh auth pairing retries approval and signs a poll with the original key`() =
    checkPairing(needsReauth = true)

  @Test
  fun `returning from browser approval claims the original request without a client approval`() =
    checkPairing(needsReauth = true, browserApproval = true)

  @Test
  fun `a browser approval for a different account cannot pair the phone`() =
    checkPairing(needsReauth = true, browserApproval = true, wrongAccount = true)

  private fun checkPairing(
    needsReauth: Boolean = false,
    browserApproval: Boolean = false,
    wrongAccount: Boolean = false,
  ) = runBlocking {
      val hubKeys = Ed25519Crypto.generateKeyPair()
      val hubKeyId = Ed25519Crypto.keyFingerprint(hubKeys.publicKey)!!
      val owner = "usr_owner0001"
      val approvingUser = if (wrongAccount) "usr_other0001" else owner
      var registeredPubKey: String? = null
      var registeredOn: FakeWsTransport.FakeSocket? = null
      var registrations = 0
      var approvals = 0
      var approved = false
      val nonces = mutableMapOf<FakeWsTransport.FakeSocket, String>()

      val transport =
        FakeWsTransport { sock, text ->
          val req = RpcFrameCodec.decode(text, ProtocolLimits.FRAME_BYTES) as RpcInboundFrame.Request
          when (req.method) {
            "node.hello" -> {
              val hubNonce = "hubNonce123456789${nonces.size}"
              nonces[sock] = hubNonce
              sock.pushFromServer(
                RpcFrameCodec.encodeResult(
                  req.id,
                  buildJsonObject {
                    put("protocolVersion", 0)
                    put("hubVersion", "test")
                    put("nonce", hubNonce)
                    put("heartbeatMs", 30_000L)
                    put("maxFrameBytes", ProtocolLimits.FRAME_BYTES)
                    put("hubKeyId", hubKeyId)
                  },
                ),
              )
            }
            "device.register" -> {
              val pub = req.params["publicKey"]!!.jsonPrimitive.content
              val nodeNonce = req.params["nodeNonce"]!!.jsonPrimitive.content
              val name = req.params["name"]!!.jsonPrimitive.content
              val sig = req.params["sig"]!!.jsonPrimitive.content
              val input =
                NodeProtocolSigning.deviceRegisterSigningInput(nonces.getValue(sock), nodeNonce, hubKeyId, pub, name)
              assertTrue(Ed25519Crypto.verify(pub, input, sig))
              registrations++
              registeredOn = sock
              registeredPubKey = pub
              sock.pushFromServer(
                RpcFrameCodec.encodeResult(
                  req.id,
                  buildJsonObject {
                    put("userCode", "BDFG-HJKL")
                    put("verificationUri", "https://wrong-origin.example/device")
                    put("expiresAt", System.currentTimeMillis() + 60_000L)
                    put("intervalMs", 1000L)
                    putJsonObject("hub") {
                      put("name", "Test Hub")
                      put("publicKey", hubKeys.publicKey)
                      put("keyId", hubKeyId)
                    }
                  },
                ),
              )
            }
            "device.poll" -> {
              val pub = registeredPubKey!!
              if (sock !== registeredOn) {
                val proof = req.params["proof"] as JsonObject
                assertEquals(pub, proof["publicKey"]?.jsonPrimitive?.content)
                val nodeNonce = proof.getValue("nodeNonce").jsonPrimitive.content
                val input = NodeProtocolSigning.devicePollSigningInput(nonces.getValue(sock), nodeNonce, hubKeyId, pub)
                assertTrue(Ed25519Crypto.verify(pub, input, proof.getValue("sig").jsonPrimitive.content))
              }
              if (!approved) {
                sock.pushFromServer(RpcFrameCodec.encodeResult(req.id, buildJsonObject { put("status", "pending") }))
                return@FakeWsTransport
              }
              val unsigned =
                buildJsonObject {
                  put("v", 0)
                  put("serial", "0123456789abcdef0123456789abcdef")
                  put("deviceId", "dev_android99")
                  put("userId", approvingUser)
                  put("publicKey", pub)
                  put("hubKeyId", hubKeyId)
                  put("issuedAt", 1700000000000L)
                }
              val certSig =
                Ed25519Crypto.sign(
                  hubKeys.privateKeySeed,
                  NodeProtocolSigning.deviceCertificateSigningInput(unsigned)!!,
                )!!
              sock.pushFromServer(
                RpcFrameCodec.encodeResult(
                  req.id,
                  buildJsonObject {
                    put("status", "approved")
                    put("deviceId", "dev_android99")
                    put("userId", approvingUser)
                    put("deviceName", "Pixel 9")
                    putJsonObject("certificate") {
                      unsigned.forEach { (k, v) -> put(k, v) }
                      put("sig", certSig)
                    }
                  },
                ),
              )
            }
          }
        }

      val store = InMemoryHubSecretStore()
      val client = NodePairingClient(transport, store)
      val hub = Hub("0123456789abcdef", "https://hub.example", "Test Hub")
      val tools = listOf("files_list")
      val approve: suspend (NodePairingClient.PendingPairing) -> Unit = {
        assertEquals("BDFG-HJKL", it.userCode)
        assertEquals(NodeProtocolSigning.deviceCheckCode(registeredPubKey!!), it.checkCode)
        approvals++
        if (needsReauth && approvals == 1) throw RpcCallException(ErrorCode.REAUTH_REQUIRED, "stale")
        approved = true
      }
      val initial = client.autoPair(hub, owner, "Pixel 9", tools, approve)
      val outcome = if (needsReauth) {
        val pending = (initial as NodePairingClient.PairOutcome.NeedsReauth).pending
        assertTrue(transport.sockets.single().closed)
        assertEquals("https://hub.example/device#code=BDFG-HJKL&check=${pending.checkCode}", pending.verificationUri)
        if (browserApproval) approved = true
        client.resume(hub, owner, pending, tools, approve.takeUnless { browserApproval })
      } else {
        initial
      }
      assertEquals(1, registrations)
      assertEquals(if (needsReauth && !browserApproval) 2 else 1, approvals)
      assertTrue(transport.sockets.all { it.closed })
      if (wrongAccount) {
        assertEquals(
          NodePairingClient.PairOutcome.Failed("The browser approved pairing from a different Hub account"),
          outcome,
        )
      } else {
        val identity = (outcome as NodePairingClient.PairOutcome.Paired).identity
        assertEquals("dev_android99", identity.deviceId)
        assertEquals(owner, identity.userId)
        assertEquals(registeredPubKey, identity.publicKey)
      }
    }

  @Test
  fun `NodeWsClient authenticates, rejects unsigned tool calls, executes signed call and uploads PNG attachment`() =
    runBlocking {
      val hubKeys = Ed25519Crypto.generateKeyPair()
      val devKeys = Ed25519Crypto.generateKeyPair()
      val hubKeyId = Ed25519Crypto.keyFingerprint(hubKeys.publicKey)!!
      val hubNonce = "hubNonceWs1234567890"
      val hub = Hub("0123456789abcdef", "https://hub.example", "Test Hub")
      val store =
        InMemoryHubSecretStore().apply {
          setPinnedHubKeyId(hub.id, hubKeyId)
        }
      val identity =
        StoredNodeIdentity(
          deviceId = "dev_android77",
          deviceName = "Pixel 9",
          userId = "usr_owner0001",
          privateKeySeed = devKeys.privateKeySeed,
          publicKey = devKeys.publicKey,
          hubPublicKey = hubKeys.publicKey,
          hubKeyId = hubKeyId,
        )

      var sessionId: String? = null
      val unsignedErrorCode = CompletableDeferred<Int>()
      val toolResult = CompletableDeferred<JsonObject>()
      var attachmentChunkSeen = false

      lateinit var serverSock: FakeWsTransport.FakeSocket
      val transport =
        FakeWsTransport { sock, text ->
          serverSock = sock
          when (val frame = RpcFrameCodec.decode(text, ProtocolLimits.FRAME_BYTES)) {
            is RpcInboundFrame.Request -> {
              when (frame.method) {
                "node.hello" -> {
                  val devObj = frame.params["device"] as JsonObject
                  assertEquals("android", devObj["os"]!!.jsonPrimitive.content)
                  assertEquals(
                    "android",
                    (devObj["desktop"] as JsonObject)["session"]!!.jsonPrimitive.content,
                  )
                  sock.pushFromServer(
                    RpcFrameCodec.encodeResult(
                      frame.id,
                      buildJsonObject {
                        put("protocolVersion", 0)
                        put("hubVersion", "test")
                        put("nonce", hubNonce)
                        put("heartbeatMs", 30_000L)
                        put("maxFrameBytes", ProtocolLimits.FRAME_BYTES)
                        put("hubKeyId", hubKeyId)
                      },
                    ),
                  )
                }
                "node.auth" -> {
                  val nodeNonce = frame.params["nodeNonce"]!!.jsonPrimitive.content
                  val sig = frame.params["sig"]!!.jsonPrimitive.content
                  val authInput =
                    NodeProtocolSigning.nodeAuthSigningInput(
                      hubNonce,
                      nodeNonce,
                      hubKeyId,
                      identity.deviceId,
                      0,
                    )
                  assertTrue(Ed25519Crypto.verify(devKeys.publicKey, authInput, sig))
                  sessionId = NodeProtocolSigning.deriveSessionId(hubNonce, nodeNonce)
                  sock.pushFromServer(
                    RpcFrameCodec.encodeResult(
                      frame.id,
                      buildJsonObject {
                        put("deviceId", identity.deviceId)
                        put("userId", identity.userId)
                        put("deviceName", identity.deviceName)
                      },
                    ),
                  )
                }
                "attachment.put" -> {
                  attachmentChunkSeen = true
                  sock.pushFromServer(
                    RpcFrameCodec.encodeResult(
                      frame.id,
                      buildJsonObject {
                        put("id", "att_shot001")
                        put("received", 4)
                      },
                    ),
                  )
                }
                "tool.result" -> {
                  sock.pushFromServer(
                    RpcFrameCodec.encodeResult(
                      frame.id,
                      buildJsonObject { put("ok", true) },
                    ),
                  )
                  toolResult.complete(frame.params)
                }
              }
            }
            is RpcInboundFrame.ErrorResponse -> {
              if ((frame.id as? JsonPrimitive)?.contentOrNull == "901") {
                unsignedErrorCode.complete(frame.error.code)
              }
            }
            else -> Unit
          }
        }

      val connected = CompletableDeferred<Unit>()
      val client =
        NodeWsClient(
          hub = hub,
          identity = identity,
          secretStore = store,
          transport = transport,
          initialTools = listOf("gui_screenshot"),
          onStatusChanged = { st ->
            if (st == NodeConnectionStatus.Connected) connected.complete(Unit)
          },
          onExecuteCall = {
            AndroidToolResult(
              status = "ok",
              output = "screenshot captured",
              pngAttachments = listOf(PngAttachment(byteArrayOf(1, 2, 3, 4), "screenshot.png")),
            )
          },
          dispatcher = Dispatchers.IO,
        )

      client.start()
      withTimeout(5000) { connected.await() }

      // 1. Send unsigned tool.call -> must fail closed with UNAUTHENTICATED
      val now = System.currentTimeMillis()
      val unsignedParams =
        buildJsonObject {
          put("callId", "call_unsigned_1")
          put("deviceId", identity.deviceId)
          put("tool", "gui_screenshot")
          putJsonObject("args") {}
          put("risk", "exec")
          put("issuedAt", now)
          put("expiresAt", now + 60_000L)
          put("timeoutMs", 10_000L)
        }
      serverSock.pushFromServer(RpcFrameCodec.encodeRequest(901L, "tool.call", unsignedParams))
      assertEquals(ErrorCode.UNAUTHENTICATED, withTimeout(5000) { unsignedErrorCode.await() })

      // 2. Send validly signed tool.call -> executes and uploads attachment.put -> tool.result
      val signedBase =
        buildJsonObject {
          put("callId", "call_signed_1")
          put("deviceId", identity.deviceId)
          put("tool", "gui_screenshot")
          putJsonObject("args") {}
          put("risk", "exec")
          put("issuedAt", now)
          put("expiresAt", now + 60_000L)
          put("timeoutMs", 10_000L)
        }
      val sig =
        Ed25519Crypto.sign(
          hubKeys.privateKeySeed,
          NodeProtocolSigning.toolCallSigningInput(signedBase, sessionId!!)!!,
        )!!
      val signedParams =
        buildJsonObject {
          signedBase.forEach { (k, v) -> put(k, v) }
          put("sig", sig)
        }
      serverSock.pushFromServer(RpcFrameCodec.encodeRequest(902L, "tool.call", signedParams))

      val res = withTimeout(5000) { toolResult.await() }
      assertTrue(attachmentChunkSeen)
      assertEquals("ok", res["status"]!!.jsonPrimitive.content)
      assertEquals("call_signed_1", res["callId"]!!.jsonPrimitive.content)
      val atts = res["attachments"] as JsonArray
      assertEquals("att_shot001", (atts[0] as JsonObject)["id"]!!.jsonPrimitive.content)

      client.stop()
    }

  @Test
  fun `NodeWsClient keeps in-flight tool execution alive across transient disconnect and flushes queued result after reconnect`() =
    runBlocking {
      val hubKeys = Ed25519Crypto.generateKeyPair()
      val devKeys = Ed25519Crypto.generateKeyPair()
      val hubKeyId = Ed25519Crypto.keyFingerprint(hubKeys.publicKey)!!
      val hub = Hub("0123456789abcdef", "https://hub.example", "Test Hub")
      val store =
        InMemoryHubSecretStore().apply {
          setPinnedHubKeyId(hub.id, hubKeyId)
        }
      val identity =
        StoredNodeIdentity(
          deviceId = "dev_android88",
          deviceName = "Pixel 9",
          userId = "usr_owner0001",
          privateKeySeed = devKeys.privateKeySeed,
          publicKey = devKeys.publicKey,
          hubPublicKey = hubKeys.publicKey,
          hubKeyId = hubKeyId,
        )

      var firstSessionId: String? = null
      var authCount = 0
      val firstConnected = CompletableDeferred<Unit>()
      val secondConnected = CompletableDeferred<Unit>()
      val toolStarted = CompletableDeferred<Unit>()
      val allowToolFinish = CompletableDeferred<Unit>()
      val flushedResult = CompletableDeferred<JsonObject>()
      lateinit var sock1: FakeWsTransport.FakeSocket

      val transport =
        FakeWsTransport { sock, text ->
          val frame = RpcFrameCodec.decode(text, ProtocolLimits.FRAME_BYTES)
          if (frame is RpcInboundFrame.Request) {
            when (frame.method) {
              "node.hello" -> {
                val hubNonce = "hubNonceReconnect12345_${authCount}"
                sock.pushFromServer(
                  RpcFrameCodec.encodeResult(
                    frame.id,
                    buildJsonObject {
                      put("protocolVersion", 0)
                      put("hubVersion", "test")
                      put("nonce", hubNonce)
                      put("heartbeatMs", 30_000L)
                      put("maxFrameBytes", ProtocolLimits.FRAME_BYTES)
                      put("hubKeyId", hubKeyId)
                    },
                  ),
                )
              }
              "node.auth" -> {
                val hubNonce = "hubNonceReconnect12345_${authCount}"
                val nodeNonce = frame.params["nodeNonce"]!!.jsonPrimitive.content
                authCount++
                if (authCount == 1) {
                  sock1 = sock
                  firstSessionId = NodeProtocolSigning.deriveSessionId(hubNonce, nodeNonce)
                }
                sock.pushFromServer(
                  RpcFrameCodec.encodeResult(
                    frame.id,
                    buildJsonObject {
                      put("deviceId", identity.deviceId)
                      put("userId", identity.userId)
                      put("deviceName", identity.deviceName)
                    },
                  ),
                )
              }
              "tool.result" -> {
                sock.pushFromServer(
                  RpcFrameCodec.encodeResult(
                    frame.id,
                    buildJsonObject { put("ok", true) },
                  ),
                )
                flushedResult.complete(frame.params)
              }
            }
          }
        }

      val client =
        NodeWsClient(
          hub = hub,
          identity = identity,
          secretStore = store,
          transport = transport,
          initialTools = listOf("device_diagnostics"),
          onStatusChanged = { st ->
            if (st == NodeConnectionStatus.Connected) {
              if (!firstConnected.isCompleted) firstConnected.complete(Unit)
              else if (!secondConnected.isCompleted) secondConnected.complete(Unit)
            }
          },
          onExecuteCall = {
            toolStarted.complete(Unit)
            allowToolFinish.await()
            AndroidToolResult(status = "ok", output = "survived disconnect")
          },
          backoff = dev.bokybot.app.rpc.ReconnectBackoff(initialDelayMs = 60L, maxDelayMs = 120L, jitter = 0.0),
          dispatcher = Dispatchers.IO,
        )

      client.start()
      withTimeout(5000) { firstConnected.await() }

      val now = System.currentTimeMillis()
      val signedBase =
        buildJsonObject {
          put("callId", "call_reconnect_1")
          put("deviceId", identity.deviceId)
          put("tool", "device_diagnostics")
          putJsonObject("args") {}
          put("risk", "read")
          put("issuedAt", now)
          put("expiresAt", now + 60_000L)
          put("timeoutMs", 10_000L)
        }
      val sig =
        Ed25519Crypto.sign(
          hubKeys.privateKeySeed,
          NodeProtocolSigning.toolCallSigningInput(signedBase, firstSessionId!!)!!,
        )!!
      val signedParams =
        buildJsonObject {
          signedBase.forEach { (k, v) -> put(k, v) }
          put("sig", sig)
        }
      sock1.pushFromServer(RpcFrameCodec.encodeRequest(990L, "tool.call", signedParams))
      withTimeout(5000) { toolStarted.await() }

      // Drop socket 1 while tool is running, complete tool while disconnected, then verify flush on socket 2!
      sock1.close(1006, "network drop")
      allowToolFinish.complete(Unit)

      withTimeout(5000) { secondConnected.await() }
      val delivered = withTimeout(5000) { flushedResult.await() }
      assertEquals("call_reconnect_1", delivered["callId"]!!.jsonPrimitive.content)
      assertEquals("ok", delivered["status"]!!.jsonPrimitive.content)
      assertEquals("survived disconnect", delivered["output"]!!.jsonPrimitive.content)

      client.stop()
    }
}
