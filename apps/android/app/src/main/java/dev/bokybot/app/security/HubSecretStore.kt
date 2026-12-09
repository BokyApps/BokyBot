package dev.bokybot.app.security

import dev.bokybot.app.core.Ids
import dev.bokybot.app.core.Login
import java.util.concurrent.ConcurrentHashMap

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

  fun clearHub(hubId: String)
}

object HubSecretFormats {
  /** Matches `@bokybot/protocol` `KeyFingerprint`: `sha256:<64 lowercase hex chars>`. */
  val KEY_FINGERPRINT = Regex("^sha256:[0-9a-f]{64}$")

  fun isValidHubId(hubId: String): Boolean = Ids.isHub(hubId)

  fun isValidSessionToken(token: String?): Boolean = Login.isValidToken(token)

  fun isValidKeyFingerprint(keyId: String?): Boolean =
    keyId != null && KEY_FINGERPRINT.matches(keyId)
}

/** Pure in-memory [HubSecretStore] for JVM unit tests. */
class InMemoryHubSecretStore : HubSecretStore {
  private val tokens = ConcurrentHashMap<String, String>()
  private val pins = ConcurrentHashMap<String, String>()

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

  override fun clearHub(hubId: String) {
    tokens.remove(hubId)
    pins.remove(hubId)
  }
}
