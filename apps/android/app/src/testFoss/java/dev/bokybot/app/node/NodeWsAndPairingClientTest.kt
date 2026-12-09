package dev.bokybot.app.node

import dev.bokybot.app.core.Hub
import dev.bokybot.app.node.tools.AndroidToolResult
import dev.bokybot.app.node.tools.PngAttachment
import dev.bokybot.app.protocol.ErrorCode
import dev.bokybot.app.protocol.ProtocolLimits
import dev.bokybot.app.protocol.RpcFrameCodec
import dev.bokybot.app.protocol.RpcInboundFrame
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
import org.junit.Assert.assertNotNull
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
  fun `autoPair completes device register and poll and verifies Hub certificate`() =
    runBlocking {
      val hubKeys = Ed25519Crypto.generateKeyPair()
      val hubKeyId = Ed25519Crypto.keyFingerprint(hubKeys.publicKey)!!
      val hubNonce = "hubNonce1234567890"
      var registeredPubKey: String? = null

      val transport =
        FakeWsTransport { sock, text ->
          val req = RpcFrameCodec.decode(text, ProtocolLimits.FRAME_BYTES) as RpcInboundFrame.Request
          when (req.method) {
            "node.hello" -> {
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
                NodeProtocolSigning.deviceRegisterSigningInput(hubNonce, nodeNonce, hubKeyId, pub, name)
              assertTrue(Ed25519Crypto.verify(pub, input, sig))
              registeredPubKey = pub
              sock.pushFromServer(
                RpcFrameCodec.encodeResult(
                  req.id,
                  buildJsonObject {
                    put("userCode", "BDFG-HJKL")
                    put("verificationUri", "https://hub.example/device")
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
              val unsigned =
                buildJsonObject {
                  put("v", 0)
                  put("serial", "0123456789abcdef0123456789abcdef")
                  put("deviceId", "dev_android99")
                  put("userId", "usr_owner0001")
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
                    put("userId", "usr_owner0001")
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
      val outcome = client.autoPair(hub, null, "Pixel 9", listOf("files_list"))
      assertTrue(outcome is NodePairingClient.PairOutcome.Paired)
      val id = (outcome as NodePairingClient.PairOutcome.Paired).identity
      assertEquals("dev_android99", id.deviceId)
      assertNotNull(store.getNodeIdentity(hub.id))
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
}
