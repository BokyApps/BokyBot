package dev.bokybot.app.node

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class Ed25519ProtocolSigningTest {
  @Test
  fun `cross-verified TypeScript test vectors match byte-for-byte`() {
    val seed = ByteArray(32) { (it + 1).toByte() }
    val seedB64 = Ed25519Crypto.toBase64Url(seed)

    val expectedPub = "ebVWLo_mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ"
    val expectedFp = "sha256:65b60673d6ed884bf01c2c222d82ada0740f29ac3355d6a925c81f17f47a27b8"
    val expectedCheck = "MA0M-ZKZG"
    val expectedSess = "sha256:63f378ee625cf66661851818bfdd3b31578b5ca1388039845b0e59fece1becd7"
    val expectedRegInput =
      """{"hubKeyId":"sha256:65b60673d6ed884bf01c2c222d82ada0740f29ac3355d6a925c81f17f47a27b8","hubNonce":"hubNonce1234567890","name":"Pixel 9","nodeNonce":"nodeNonce1234567890","publicKey":"ebVWLo_mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ","purpose":"bokybot/device.register/v0"}"""
    val expectedRegSig =
      "qn1fPlXuyaP3V0UoBNPEEMEy7A2UjsCebuGvLjCLSxqzxd4V3pMHc1iC0luPD0f0_SfrkD8P4m9Nd1nQysj3BQ"
    val expectedTcInput =
      """{"args":{"command":"id","nested":{"a":"hi\n\"x\"","b":2}},"callId":"call_abc1234","deviceId":"dev_abc1234","expiresAt":1700000300000,"issuedAt":1700000000000,"purpose":"bokybot/tool.call/v0","risk":"exec","sessionId":"sha256:63f378ee625cf66661851818bfdd3b31578b5ca1388039845b0e59fece1becd7","timeoutMs":30000,"tool":"shell"}"""
    val expectedTcSig =
      "knAdhFPnTuCwDHqLkGcsz_lnPcY42mRIXulwLRi9aC5LjlE1DgX8VIdzKqwPeCv4QNEwKJWofmFm1X3oVT0kCA"

    assertEquals(expectedPub, Ed25519Crypto.publicKeyFromSeed(seedB64))
    assertEquals(expectedFp, Ed25519Crypto.keyFingerprint(expectedPub))
    assertEquals(expectedCheck, NodeProtocolSigning.deviceCheckCode(expectedPub))

    val sess = NodeProtocolSigning.deriveSessionId("hubNonce1234567890", "nodeNonce1234567890")
    assertEquals(expectedSess, sess)

    val regInput =
      NodeProtocolSigning.deviceRegisterSigningInput(
        hubNonce = "hubNonce1234567890",
        nodeNonce = "nodeNonce1234567890",
        hubKeyId = expectedFp,
        publicKey = expectedPub,
        name = "Pixel 9",
      )
    assertEquals(expectedRegInput, regInput.toString(Charsets.UTF_8))
    assertEquals(expectedRegSig, Ed25519Crypto.sign(seedB64, regInput))
    assertTrue(Ed25519Crypto.verify(expectedPub, regInput, expectedRegSig))

    val callObj =
      buildJsonObject {
        put("tool", "shell")
        put("callId", "call_abc1234")
        put("deviceId", "dev_abc1234")
        putJsonObject("args") {
          putJsonObject("nested") {
            put("b", 2)
            put("a", "hi\n\"x\"")
          }
          put("command", "id")
        }
        put("risk", "exec")
        put("issuedAt", 1700000000000L)
        put("expiresAt", 1700000300000L)
        put("timeoutMs", 30000)
        put("sig", expectedTcSig)
      }
    val tcInput = NodeProtocolSigning.toolCallSigningInput(callObj, sess)
    assertNotNull(tcInput)
    assertEquals(expectedTcInput, tcInput!!.toString(Charsets.UTF_8))
    assertEquals(expectedTcSig, Ed25519Crypto.sign(seedB64, tcInput))
    assertTrue(NodeProtocolSigning.verifyToolCallSignature(callObj, sess, expectedPub))
  }

  @Test
  fun `canonicalJson sorts keys recursively and escapes controls`() {
    val input =
      buildJsonObject {
        put("b", 1)
        put("n", JsonNull)
        put(
          "a",
          buildJsonArray {
            add(
              buildJsonObject {
                put("d", 2)
                put("c", "x\t\u0001")
              },
            )
          },
        )
      }
    assertEquals("""{"a":[{"c":"x\t\u0001","d":2}],"b":1,"n":null}""", CanonicalJson.encode(input))
  }

  @Test
  fun `rejects small-order public keys, non-reduced y, and non-canonical base64url`() {
    // Identity point y = 1 (order 1)
    val identity = ByteArray(32).apply { this[0] = 1 }
    assertNull(Ed25519Crypto.publicKeyBytes(Ed25519Crypto.toBase64Url(identity)))

    // All zeros y = 0 (order 4)
    assertNull(Ed25519Crypto.publicKeyBytes(Ed25519Crypto.toBase64Url(ByteArray(32))))

    // y = p (2^255 - 19): little-endian [0xed, 0xff, ..., 0xff, 0x7f]
    val pBytes = ByteArray(32) { 0xff.toByte() }.apply {
      this[0] = 0xed.toByte()
      this[31] = 0x7f
    }
    assertNull(Ed25519Crypto.publicKeyBytes(Ed25519Crypto.toBase64Url(pBytes)))

    // Non-canonical trailing bits in 43rd char
    assertNull(Ed25519Crypto.publicKeyBytes("ebVWLo_mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmR"))
  }

  @Test
  fun `device certificate signing and verification round-trip`() {
    val hubKeys = Ed25519Crypto.generateKeyPair()
    val devKeys = Ed25519Crypto.generateKeyPair()
    val hubKeyId = Ed25519Crypto.keyFingerprint(hubKeys.publicKey)!!

    val unsignedCert =
      buildJsonObject {
        put("v", 0)
        put("serial", "0123456789abcdef0123456789abcdef")
        put("deviceId", "dev_android1234")
        put("userId", "usr_owner123456")
        put("publicKey", devKeys.publicKey)
        put("hubKeyId", hubKeyId)
        put("issuedAt", 1700000000000L)
      }
    val certInput = NodeProtocolSigning.deviceCertificateSigningInput(unsignedCert)!!
    val sig = Ed25519Crypto.sign(hubKeys.privateKeySeed, certInput)!!
    val signedCert =
      buildJsonObject {
        unsignedCert.forEach { (k, v) -> put(k, v) }
        put("sig", sig)
      }
    assertTrue(
      NodeProtocolSigning.verifyDeviceCertificate(
        cert = signedCert,
        hubPublicKey = hubKeys.publicKey,
        expectedHubKeyId = hubKeyId,
        expectedDevicePublicKey = devKeys.publicKey,
      ),
    )
    // Wrong device public key fails closed
    assertFalse(
      NodeProtocolSigning.verifyDeviceCertificate(
        cert = signedCert,
        hubPublicKey = hubKeys.publicKey,
        expectedHubKeyId = hubKeyId,
        expectedDevicePublicKey = hubKeys.publicKey,
      ),
    )
  }

  @Test
  fun `nodeAuth and devicePoll signing inputs sign and verify cleanly`() {
    val keys = Ed25519Crypto.generateKeyPair()
    val hubKeyId = Ed25519Crypto.keyFingerprint(keys.publicKey)!!
    val authInput =
      NodeProtocolSigning.nodeAuthSigningInput(
        hubNonce = "hubNonce_1234567890",
        nodeNonce = "nodeNonce_1234567890",
        hubKeyId = hubKeyId,
        deviceId = "dev_1234567",
        protocolVersion = 0,
      )
    val authSig = Ed25519Crypto.sign(keys.privateKeySeed, authInput)!!
    assertTrue(Ed25519Crypto.verify(keys.publicKey, authInput, authSig))

    val pollInput =
      NodeProtocolSigning.devicePollSigningInput(
        hubNonce = "hubNonce_1234567890",
        nodeNonce = "nodeNonce_1234567890",
        hubKeyId = hubKeyId,
        publicKey = keys.publicKey,
      )
    val pollSig = Ed25519Crypto.sign(keys.privateKeySeed, pollInput)!!
    assertTrue(Ed25519Crypto.verify(keys.publicKey, pollInput, pollSig))
    // Cross-purpose replay fails
    assertFalse(Ed25519Crypto.verify(keys.publicKey, authInput, pollSig))
  }
}
