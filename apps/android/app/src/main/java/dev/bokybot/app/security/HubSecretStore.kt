package dev.bokybot.app.security

import dev.bokybot.app.core.Ids
import dev.bokybot.app.core.Login
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import kotlinx.serialization.Serializable

/** Per-Hub paired Android node identity (Ed25519 device key + Hub trust binding). */
@Serializable
data class StoredNodeIdentity(
  val deviceId: String,
  val deviceName: String,
  val userId: String,
  val privateKeySeed: String,
  val publicKey: String,
  val hubPublicKey: String,
  val hubKeyId: String,
  val certSerial: String? = null,
)

/**
 * Per-Hub encrypted credential and key-pinning store.
 *
 * Pure Kotlin interface so protocol/RPC clients and tests run cleanly on the JVM without
 * Android dependencies, while Android runtime code backs it with Keystore AES-256-GCM.
 */
interface HubSecretStore {
  fun getSessionToken(hubId: String): String?

  fun setSessionToken(hubId: String, token: String): Boolean

  fun clearSessionToken(hubId: String)

  fun getPinnedHubKeyId(hubId: String): String?

  fun setPinnedHubKeyId(hubId: String, keyId: String): Boolean

  fun clearPinnedHubKeyId(hubId: String)

  fun getNodeIdentity(hubId: String): StoredNodeIdentity?

  fun setNodeIdentity(hubId: String, identity: StoredNodeIdentity): Boolean

  fun clearNodeIdentity(hubId: String)

  fun clearHub(hubId: String)
}

object HubSecretFormats {
  /** Matches `@bokybot/protocol` `KeyFingerprint`: `sha256:<64 lowercase hex chars>`. */
  val KEY_FINGERPRINT = Regex("^sha256:[0-9a-f]{64}$")

  /** Canonical unpadded base64url 32-byte Ed25519 public key (`signing.ts` KEY_RE). */
  val ED25519_KEY = Regex("^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$")

  private val CERT_SERIAL = Regex("^[A-Za-z0-9]{16,64}$")
  private val BASE64_URL_BARE = Regex("^[A-Za-z0-9_-]{43}$")

  fun isValidHubId(hubId: String): Boolean = Ids.isHub(hubId)

  fun isValidSessionToken(token: String?): Boolean = Login.isValidToken(token)

  fun isValidKeyFingerprint(keyId: String?): Boolean =
    keyId != null && KEY_FINGERPRINT.matches(keyId)

  fun isValidEd25519PublicKey(publicKey: String?): Boolean =
    publicKey != null && ED25519_KEY.matches(publicKey)

  fun isValidEd25519Seed(seed: String?): Boolean {
    if (seed == null || !BASE64_URL_BARE.matches(seed)) return false
    return try {
      Base64.getUrlDecoder().decode(seed).size == 32
    } catch (_: IllegalArgumentException) {
      false
    }
  }

  fun isValidNodeIdentity(identity: StoredNodeIdentity?): Boolean {
    if (identity == null) return false
    if (!Ids.valid(identity.deviceId) || !identity.deviceId.startsWith("dev_")) return false
    if (!Ids.valid(identity.userId) || !identity.userId.startsWith("usr_")) return false
    if (identity.deviceName.isBlank() || identity.deviceName.length > 200) return false
    if (!isValidEd25519Seed(identity.privateKeySeed)) return false
    if (!isValidEd25519PublicKey(identity.publicKey)) return false
    if (!isValidEd25519PublicKey(identity.hubPublicKey)) return false
    if (!isValidKeyFingerprint(identity.hubKeyId)) return false
    if (identity.certSerial != null && !CERT_SERIAL.matches(identity.certSerial)) return false
    return true
  }
}

/** Pure in-memory [HubSecretStore] for JVM unit tests. */
class InMemoryHubSecretStore : HubSecretStore {
  private val tokens = ConcurrentHashMap<String, String>()
  private val pins = ConcurrentHashMap<String, String>()
  private val nodeIdentities = ConcurrentHashMap<String, StoredNodeIdentity>()

  override fun getSessionToken(hubId: String): String? =
    if (HubSecretFormats.isValidHubId(hubId)) tokens[hubId] else null

  override fun setSessionToken(hubId: String, token: String): Boolean {
    if (!HubSecretFormats.isValidHubId(hubId) || !HubSecretFormats.isValidSessionToken(token)) {
      return false
    }
    tokens[hubId] = token
    return true
  }

  override fun clearSessionToken(hubId: String) {
    tokens.remove(hubId)
  }

  override fun getPinnedHubKeyId(hubId: String): String? =
    if (HubSecretFormats.isValidHubId(hubId)) pins[hubId] else null

  override fun setPinnedHubKeyId(hubId: String, keyId: String): Boolean {
    if (!HubSecretFormats.isValidHubId(hubId) || !HubSecretFormats.isValidKeyFingerprint(keyId)) {
      return false
    }
    pins[hubId] = keyId
    return true
  }

  override fun clearPinnedHubKeyId(hubId: String) {
    pins.remove(hubId)
  }

  override fun getNodeIdentity(hubId: String): StoredNodeIdentity? =
    if (HubSecretFormats.isValidHubId(hubId)) nodeIdentities[hubId] else null

  override fun setNodeIdentity(hubId: String, identity: StoredNodeIdentity): Boolean {
    if (!HubSecretFormats.isValidHubId(hubId) || !HubSecretFormats.isValidNodeIdentity(identity)) {
      return false
    }
    nodeIdentities[hubId] = identity
    return true
  }

  override fun clearNodeIdentity(hubId: String) {
    nodeIdentities.remove(hubId)
  }

  override fun clearHub(hubId: String) {
    tokens.remove(hubId)
    pins.remove(hubId)
    nodeIdentities.remove(hubId)
  }
}
