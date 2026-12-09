package dev.bokybot.app.node

import dev.bokybot.app.protocol.ErrorCode
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class NodeCallVerifierTest {
  private val hubKeys = Ed25519Crypto.generateKeyPair()
  private val ownDeviceId = "dev_android01"
  private val sessionId = NodeProtocolSigning.deriveSessionId("hubNonce1234567890", "nodeNonce1234567890")
  private val nowMs = 1_700_000_000_000L

  private fun signedCall(
    callId: String = "call_000001",
    deviceId: String = ownDeviceId,
    tool: String = "files_list",
    args: JsonObject = buildJsonObject { put("path", "/") },
    risk: String = "read",
    expiresAt: Long = nowMs + 60_000L,
    sandbox: JsonObject? = null,
    overrideSig: String? = null,
    omitSig: Boolean = false,
  ): JsonObject {
    val base =
      buildJsonObject {
        put("callId", callId)
        put("deviceId", deviceId)
        put("tool", tool)
        put("args", args)
        put("risk", risk)
        put("issuedAt", nowMs)
        put("expiresAt", expiresAt)
        put("timeoutMs", 30_000L)
        if (sandbox != null) put("sandbox", sandbox)
      }
    val sig =
      overrideSig ?: Ed25519Crypto.sign(
        hubKeys.privateKeySeed,
        NodeProtocolSigning.toolCallSigningInput(base, sessionId)!!,
      )!!
    return buildJsonObject {
      base.forEach { (k, v) -> put(k, v) }
      if (!omitSig) put("sig", sig)
    }
  }

  @Test
  fun `valid signed call is accepted`() {
    val verifier = NodeCallVerifier()
    val res =
      verifier.verifyAndAccept(
        params = signedCall(),
        activeTools = setOf("files_list"),
        sessionId = sessionId,
        hubPublicKey = hubKeys.publicKey,
        ownDeviceId = ownDeviceId,
        nowMs = nowMs,
      )
    assertTrue(res is CallVerifyResult.Accepted)
    assertEquals("files_list", (res as CallVerifyResult.Accepted).call.tool)
  }

  @Test
  fun `missing or invalid signature fails closed with UNAUTHENTICATED`() {
    val verifier = NodeCallVerifier()
    val missingSig =
      verifier.verifyAndAccept(
        params = signedCall(omitSig = true),
        activeTools = setOf("files_list"),
        sessionId = sessionId,
        hubPublicKey = hubKeys.publicKey,
        ownDeviceId = ownDeviceId,
        nowMs = nowMs,
      )
    assertEquals(ErrorCode.UNAUTHENTICATED, (missingSig as CallVerifyResult.Rejected).code)

    val valid = signedCall()
    val tampered =
      buildJsonObject {
        valid.forEach { (k, v) ->
          if (k == "tool") put("tool", "shell") else put(k, v)
        }
      }
    val tamperedRes =
      verifier.verifyAndAccept(
        params = tampered,
        activeTools = setOf("files_list", "shell"),
        sessionId = sessionId,
        hubPublicKey = hubKeys.publicKey,
        ownDeviceId = ownDeviceId,
        nowMs = nowMs,
      )
    assertEquals(ErrorCode.UNAUTHENTICATED, (tamperedRes as CallVerifyResult.Rejected).code)

    val wrongSession =
      verifier.verifyAndAccept(
        params = valid,
        activeTools = setOf("files_list"),
        sessionId = NodeProtocolSigning.deriveSessionId("otherHubNonce123456", "otherNodeNonce12345"),
        hubPublicKey = hubKeys.publicKey,
        ownDeviceId = ownDeviceId,
        nowMs = nowMs,
      )
    assertEquals(ErrorCode.UNAUTHENTICATED, (wrongSession as CallVerifyResult.Rejected).code)
  }

  @Test
  fun `wrong deviceId, expired deadline, and replayed callId are refused`() {
    val verifier = NodeCallVerifier()
    val wrongDev =
      verifier.verifyAndAccept(
        params = signedCall(deviceId = "dev_other99"),
        activeTools = setOf("files_list"),
        sessionId = sessionId,
        hubPublicKey = hubKeys.publicKey,
        ownDeviceId = ownDeviceId,
        nowMs = nowMs,
      )
    assertEquals(ErrorCode.WRONG_DEVICE, (wrongDev as CallVerifyResult.Rejected).code)

    val expired =
      verifier.verifyAndAccept(
        params = signedCall(expiresAt = nowMs - 400_000L),
        activeTools = setOf("files_list"),
        sessionId = sessionId,
        hubPublicKey = hubKeys.publicKey,
        ownDeviceId = ownDeviceId,
        nowMs = nowMs,
      )
    assertEquals(ErrorCode.INVALID_REQUEST, (expired as CallVerifyResult.Rejected).code)

    // Replay protection
    val first =
      verifier.verifyAndAccept(
        params = signedCall(callId = "call_replay_1"),
        activeTools = setOf("files_list"),
        sessionId = sessionId,
        hubPublicKey = hubKeys.publicKey,
        ownDeviceId = ownDeviceId,
        nowMs = nowMs,
      )
    assertTrue(first is CallVerifyResult.Accepted)
    verifier.markFinished("call_replay_1")

    val replay =
      verifier.verifyAndAccept(
        params = signedCall(callId = "call_replay_1"),
        activeTools = setOf("files_list"),
        sessionId = sessionId,
        hubPublicKey = hubKeys.publicKey,
        ownDeviceId = ownDeviceId,
        nowMs = nowMs,
      )
    assertEquals(ErrorCode.CONFLICT, (replay as CallVerifyResult.Rejected).code)
  }

  @Test
  fun `inactive tool and non-confinable sandboxed call are refused`() {
    val verifier = NodeCallVerifier()
    val unknown =
      verifier.verifyAndAccept(
        params = signedCall(tool = "shell", args = buildJsonObject { put("command", "id") }),
        activeTools = setOf("files_list"),
        sessionId = sessionId,
        hubPublicKey = hubKeys.publicKey,
        ownDeviceId = ownDeviceId,
        nowMs = nowMs,
      )
    assertEquals(ErrorCode.UNKNOWN_TOOL, (unknown as CallVerifyResult.Rejected).code)

    val sandbox =
      buildJsonObject {
        put("bot", "bot_123456")
        put("roots", buildJsonArray {})
      }
    val confinedShell =
      verifier.verifyAndAccept(
        params = signedCall(callId = "call_sandbox_1", tool = "shell", args = buildJsonObject { put("command", "id") }, sandbox = sandbox),
        activeTools = setOf("files_list", "shell"),
        sessionId = sessionId,
        hubPublicKey = hubKeys.publicKey,
        ownDeviceId = ownDeviceId,
        nowMs = nowMs,
      )
    assertEquals(ErrorCode.FORBIDDEN, (confinedShell as CallVerifyResult.Rejected).code)
  }
}
