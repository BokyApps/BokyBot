package dev.bokybot.app.security

import dev.bokybot.app.core.KeyValue
import java.security.GeneralSecurityException
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class EncryptedHubSecretStoreTest {
  private val hubA = "0123456789abcdef"
  private val hubB = "fedcba9876543210"
  private val validToken = "session_token_0123456789abcdef"
  private val validPin = "sha256:" + "a".repeat(64)

  private class MemoryKeyValue : KeyValue {
    val map = LinkedHashMap<String, String>()

    override fun get(key: String): String? = map[key]

    override fun put(key: String, value: String?) {
      if (value == null) map.remove(key) else map[key] = value
    }
  }

  private fun softwareCipher(): AesGcmSecretCipher {
    val gen = KeyGenerator.getInstance("AES")
    gen.init(256, SecureRandom())
    val key: SecretKey = gen.generateKey()
    return AesGcmSecretCipher { key }
  }

  @Test
  fun `encrypts and decrypts per-hub session tokens and key pins`() {
    val kv = MemoryKeyValue()
    val store = EncryptedHubSecretStore(kv, softwareCipher())

    assertTrue(store.setSessionToken(hubA, validToken))
    assertTrue(store.setPinnedHubKeyId(hubA, validPin))

    assertEquals(validToken, store.getSessionToken(hubA))
    assertEquals(validPin, store.getPinnedHubKeyId(hubA))
    assertNull(store.getSessionToken(hubB))
    assertNull(store.getPinnedHubKeyId(hubB))

    // Stored ciphertext must never contain plaintext token or pin.
    val rawToken = kv.map["token.$hubA"]!!
    val rawPin = kv.map["keypin.$hubA"]!!
    assertFalse(rawToken.contains(validToken))
    assertFalse(rawPin.contains(validPin))
  }

  @Test
  fun `each encryption uses a fresh random IV`() {
    val kv1 = MemoryKeyValue()
    val kv2 = MemoryKeyValue()
    val cipher = softwareCipher()
    val store1 = EncryptedHubSecretStore(kv1, cipher)
    val store2 = EncryptedHubSecretStore(kv2, cipher)

    assertTrue(store1.setSessionToken(hubA, validToken))
    assertTrue(store2.setSessionToken(hubA, validToken))
    assertNotEquals(kv1.map["token.$hubA"], kv2.map["token.$hubA"])
  }

  @Test
  fun `tampered ciphertext or cross-hub replay fails closed to null`() {
    val kv = MemoryKeyValue()
    val store = EncryptedHubSecretStore(kv, softwareCipher())
    assertTrue(store.setSessionToken(hubA, validToken))

    // Moving hubA's ciphertext into hubB's slot must fail GCM AAD verification.
    val rawA = kv.map["token.$hubA"]!!
    kv.put("token.$hubB", rawA)
    assertNull(store.getSessionToken(hubB))

    // Moving token ciphertext into pin slot must fail AAD verification.
    kv.put("keypin.$hubA", rawA)
    assertNull(store.getPinnedHubKeyId(hubA))

    // Flipping a bit in the decoded ciphertext/tag must fail authentication tag verification.
    val rawBytes = Base64.getUrlDecoder().decode(rawA.removePrefix("v1:"))
    rawBytes[rawBytes.lastIndex] = (rawBytes.last().toInt() xor 0x01).toByte()
    val flipped = "v1:" + Base64.getUrlEncoder().withoutPadding().encodeToString(rawBytes)
    kv.put("token.$hubA", flipped)
    assertNull(store.getSessionToken(hubA))
  }

  @Test
  fun `invalid hub ids, tokens, and pins are refused`() {
    val store = EncryptedHubSecretStore(MemoryKeyValue(), softwareCipher())
    assertFalse(store.setSessionToken("bad-id", validToken))
    assertFalse(store.setSessionToken(hubA, "short"))
    assertFalse(store.setSessionToken(hubA, "token\nwith-newline"))
    assertFalse(store.setPinnedHubKeyId(hubA, "not-a-sha256"))
    assertFalse(store.setPinnedHubKeyId(hubA, "sha256:ZZZZ"))
    assertNull(store.getSessionToken("bad-id"))
  }

  @Test
  fun `clearSessionToken and clearHub remove stored secrets`() {
    val store = EncryptedHubSecretStore(MemoryKeyValue(), softwareCipher())
    assertTrue(store.setSessionToken(hubA, validToken))
    assertTrue(store.setPinnedHubKeyId(hubA, validPin))

    store.clearSessionToken(hubA)
    assertNull(store.getSessionToken(hubA))
    assertEquals(validPin, store.getPinnedHubKeyId(hubA))

    store.clearHub(hubA)
    assertNull(store.getPinnedHubKeyId(hubA))
  }

  @Test
  fun `in-memory fake enforces the same validation rules`() {
    val store = InMemoryHubSecretStore()
    assertTrue(store.setSessionToken(hubA, validToken))
    assertTrue(store.setPinnedHubKeyId(hubA, validPin))
    assertFalse(store.setSessionToken(hubA, "bad token"))
    assertFalse(store.setPinnedHubKeyId(hubA, "bad-pin"))
    assertEquals(validToken, store.getSessionToken(hubA))
    assertEquals(validPin, store.getPinnedHubKeyId(hubA))
    store.clearHub(hubA)
    assertNull(store.getSessionToken(hubA))
    assertNull(store.getPinnedHubKeyId(hubA))
  }

  @Test
  fun `encrypts, validates, and tamper-protects StoredNodeIdentity`() {
    val kv = MemoryKeyValue()
    val store = EncryptedHubSecretStore(kv, softwareCipher())
    val pair = dev.bokybot.app.node.Ed25519Crypto.generateKeyPair()
    val hubKeys = dev.bokybot.app.node.Ed25519Crypto.generateKeyPair()
    val hubFp = dev.bokybot.app.node.Ed25519Crypto.keyFingerprint(hubKeys.publicKey)!!
    val identity =
      StoredNodeIdentity(
        deviceId = "dev_android01",
        deviceName = "Pixel 9",
        userId = "usr_owner0001",
        privateKeySeed = pair.privateKeySeed,
        publicKey = pair.publicKey,
        hubPublicKey = hubKeys.publicKey,
        hubKeyId = hubFp,
        certSerial = "0123456789abcdef0123456789abcdef",
      )

    assertTrue(store.setNodeIdentity(hubA, identity))
    assertEquals(identity, store.getNodeIdentity(hubA))
    assertNull(store.getNodeIdentity(hubB))

    val raw = kv.map["nodeid.$hubA"]!!
    assertFalse(raw.contains(pair.privateKeySeed))
    kv.put("nodeid.$hubB", raw)
    assertNull(store.getNodeIdentity(hubB))

    assertFalse(store.setNodeIdentity(hubA, identity.copy(deviceId = "bad_id")))
    store.clearNodeIdentity(hubA)
    assertNull(store.getNodeIdentity(hubA))
  }

  @Test
  fun `stale ciphertext from a rotated or wiped keystore key fails closed and purges safely`() {
    val kv = MemoryKeyValue()
    val oldStore = EncryptedHubSecretStore(kv, softwareCipher())
    val pair = dev.bokybot.app.node.Ed25519Crypto.generateKeyPair()
    val hubKeys = dev.bokybot.app.node.Ed25519Crypto.generateKeyPair()
    val hubFp = dev.bokybot.app.node.Ed25519Crypto.keyFingerprint(hubKeys.publicKey)!!
    val identity =
      StoredNodeIdentity(
        deviceId = "dev_android01",
        deviceName = "Pixel 9",
        userId = "usr_owner0001",
        privateKeySeed = pair.privateKeySeed,
        publicKey = pair.publicKey,
        hubPublicKey = hubKeys.publicKey,
        hubKeyId = hubFp,
        certSerial = "0123456789abcdef0123456789abcdef",
      )

    assertTrue(oldStore.setSessionToken(hubA, validToken))
    assertTrue(oldStore.setPinnedHubKeyId(hubA, validPin))
    assertTrue(oldStore.setNodeIdentity(hubA, identity))

    // Simulate a reinstall/restore where prefs survived but AndroidKeyStore generated a new key.
    val newStore = EncryptedHubSecretStore(kv, softwareCipher())
    assertNull(newStore.getSessionToken(hubA))
    assertNull(newStore.getPinnedHubKeyId(hubA))
    assertNull(newStore.getNodeIdentity(hubA))

    // Permanently undecryptable stale entries must be purged so storage recovers cleanly.
    assertNull(kv.map["token.$hubA"])
    assertNull(kv.map["keypin.$hubA"])
    assertNull(kv.map["nodeid.$hubA"])

    // Writing fresh credentials with the new key must succeed immediately.
    val freshToken = "fresh_session_token_0123456789abcdef"
    assertTrue(newStore.setSessionToken(hubA, freshToken))
    assertEquals(freshToken, newStore.getSessionToken(hubA))
  }

  @Test
  fun `transient keystore failure fails closed without purging valid ciphertext`() {
    val kv = MemoryKeyValue()
    val gen = KeyGenerator.getInstance("AES")
    gen.init(256, SecureRandom())
    val key: SecretKey = gen.generateKey()
    var failKeystore = false
    val cipher =
      AesGcmSecretCipher {
        if (failKeystore) throw GeneralSecurityException("keystore temporarily unavailable")
        key
      }
    val store = EncryptedHubSecretStore(kv, cipher)

    assertTrue(store.setSessionToken(hubA, validToken))
    val storedRaw = kv.map["token.$hubA"]

    failKeystore = true
    assertNull(store.getSessionToken(hubA))
    // Valid ciphertext must remain intact across transient Keystore failures.
    assertEquals(storedRaw, kv.map["token.$hubA"])

    failKeystore = false
    assertEquals(validToken, store.getSessionToken(hubA))
  }
}
