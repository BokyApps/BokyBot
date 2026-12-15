package dev.bokybot.app.node

import dev.bokybot.app.core.KeyValue
import dev.bokybot.app.security.AesGcmSecretCipher
import javax.crypto.KeyGenerator
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The persisted portion of the Android device access controller's browser handoff. */
class FossDeviceAccessPairingTest {
  private val values = mutableMapOf<String, String?>()
  private val prefs = object : KeyValue {
    override fun get(key: String) = values[key]

    override fun put(key: String, value: String?) {
      values[key] = value
    }
  }
  private val secretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
  private val cipher = AesGcmSecretCipher { secretKey }
  private val hubId = "0123456789abcdef"
  private val otherHub = "fedcba9876543210"
  private val keyPair = Ed25519Crypto.generateKeyPair()
  private val hubKey = Ed25519Crypto.generateKeyPair().publicKey
  private val checkCode = NodeProtocolSigning.deviceCheckCode(keyPair.publicKey)
  private val request = makeRequest("BDFG-HJKL")

  @Test
  fun `process recreation restores only the pending enrollment for the callback Hub and code`() {
    val store = AndroidPairingRequests(prefs, cipher)
    assertTrue(store.save(request))
    assertFalse(values.values.filterNotNull().any { keyPair.privateKeySeed in it })

    val recreated = AndroidPairingRequests(prefs, cipher)
    val restored = requireNotNull(recreated.load(hubId))
    assertTrue(restored.matches(hubId, request.userCode))
    assertFalse(restored.matches(otherHub, request.userCode))
    assertFalse(restored.matches(hubId, "QRST-VWXZ"))
    assertNull(recreated.load(otherHub))
    assertEquals(keyPair.privateKeySeed, restored.privateKeySeed)
  }

  @Test
  fun `browser return resumes the opened request and clearing it prevents late resumption`() {
    val store = AndroidPairingRequests(prefs, cipher)
    store.save(request)
    assertFalse(store.awaitsBrowserApproval(request))
    store.openedApprovalPage(request)

    val recreated = AndroidPairingRequests(prefs, cipher)
    assertTrue(recreated.awaitsBrowserApproval(requireNotNull(recreated.load(hubId))))
    assertFalse(recreated.awaitsBrowserApproval(makeRequest("QRST-VWXZ")))
    recreated.clear(hubId)
    assertNull(recreated.load(hubId))
    assertFalse(recreated.awaitsBrowserApproval(request))
  }

  private fun makeRequest(code: String) =
    NodePairingClient.PendingPairing(
      hubId = hubId,
      userCode = code,
      checkCode = checkCode,
      verificationUri = "https://hub.example/device#code=$code&check=$checkCode",
      expiresAt = 60_000,
      intervalMs = 5_000,
      deviceName = "Phone",
      publicKey = keyPair.publicKey,
      privateKeySeed = keyPair.privateKeySeed,
      hubKeyId = requireNotNull(Ed25519Crypto.keyFingerprint(hubKey)),
      hubPublicKey = hubKey,
      userId = "usr_owner0001",
    )
}
