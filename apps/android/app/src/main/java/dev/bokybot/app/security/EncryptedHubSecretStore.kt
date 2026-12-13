package dev.bokybot.app.security

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import dev.bokybot.app.PrefsKeyValue
import dev.bokybot.app.core.KeyValue
import dev.bokybot.app.protocol.RpcFrameCodec
import java.security.GeneralSecurityException
import java.security.KeyStore
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

/** Android Keystore key provider generating a non-exportable AES-256-GCM key. */
class AndroidKeyStoreSecretKeyProvider(
  private val alias: String = DEFAULT_ALIAS,
) : SecretKeyProvider {
  companion object {
    const val DEFAULT_ALIAS = "bokybot_hub_secrets_v1"
    private const val ANDROID_KEYSTORE = "AndroidKeyStore"
    private const val KEY_BITS = 256
  }

  override fun getOrCreateKey(): SecretKey {
    val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE)
    keyStore.load(null)
    val existing =
      try {
        keyStore.getKey(alias, null) as? SecretKey
      } catch (_: Exception) {
        null
      }
    if (existing != null) return existing
    runCatching {
      if (keyStore.containsAlias(alias)) {
        keyStore.deleteEntry(alias)
      }
    }
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
    val spec =
      KeyGenParameterSpec.Builder(
        alias,
        KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
      )
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(KEY_BITS)
        .setRandomizedEncryptionRequired(true)
        .build()
    generator.init(spec)
    return generator.generateKey()
  }
}

/**
 * Per-Hub AES-256-GCM encrypted [HubSecretStore] backed by [KeyValue] (SharedPreferences on
 * Android) and [AesGcmSecretCipher]. Every secret is bound with AAD `"<hubId>:<field>"` so a
 * value cannot be moved across Hubs or fields, and any decryption failure fails closed (`null`).
 */
class EncryptedHubSecretStore(
  private val store: KeyValue,
  private val cipher: AesGcmSecretCipher,
) : HubSecretStore {
  private val lock = Any()

  override fun getSessionToken(hubId: String): String? {
    if (!HubSecretFormats.isValidHubId(hubId)) return null
    val key = tokenKey(hubId)
    val plain = decryptOrPurgeStale(key, aad(hubId, FIELD_TOKEN)) ?: return null
    if (!HubSecretFormats.isValidSessionToken(plain)) {
      synchronized(lock) { store.put(key, null) }
      return null
    }
    return plain
  }

  override fun setSessionToken(hubId: String, token: String): Boolean {
    if (!HubSecretFormats.isValidHubId(hubId) || !HubSecretFormats.isValidSessionToken(token)) {
      return false
    }
    val encrypted = cipher.encrypt(token, aad(hubId, FIELD_TOKEN)) ?: return false
    synchronized(lock) { store.put(tokenKey(hubId), encrypted) }
    return true
  }

  override fun clearSessionToken(hubId: String) {
    if (!HubSecretFormats.isValidHubId(hubId)) return
    synchronized(lock) { store.put(tokenKey(hubId), null) }
  }

  override fun getPinnedHubKeyId(hubId: String): String? {
    if (!HubSecretFormats.isValidHubId(hubId)) return null
    val key = pinKey(hubId)
    val plain = decryptOrPurgeStale(key, aad(hubId, FIELD_PIN)) ?: return null
    if (!HubSecretFormats.isValidKeyFingerprint(plain)) {
      synchronized(lock) { store.put(key, null) }
      return null
    }
    return plain
  }

  override fun setPinnedHubKeyId(hubId: String, keyId: String): Boolean {
    if (!HubSecretFormats.isValidHubId(hubId) || !HubSecretFormats.isValidKeyFingerprint(keyId)) {
      return false
    }
    val encrypted = cipher.encrypt(keyId, aad(hubId, FIELD_PIN)) ?: return false
    synchronized(lock) { store.put(pinKey(hubId), encrypted) }
    return true
  }

  override fun clearPinnedHubKeyId(hubId: String) {
    if (!HubSecretFormats.isValidHubId(hubId)) return
    synchronized(lock) { store.put(pinKey(hubId), null) }
  }

  override fun getNodeIdentity(hubId: String): StoredNodeIdentity? {
    if (!HubSecretFormats.isValidHubId(hubId)) return null
    val key = nodeIdKey(hubId)
    val plain = decryptOrPurgeStale(key, aad(hubId, FIELD_NODE_IDENTITY)) ?: return null
    val parsed =
      try {
        RpcFrameCodec.JsonFormat.decodeFromString(StoredNodeIdentity.serializer(), plain)
      } catch (_: Exception) {
        synchronized(lock) { store.put(key, null) }
        return null
      }
    if (!HubSecretFormats.isValidNodeIdentity(parsed)) {
      synchronized(lock) { store.put(key, null) }
      return null
    }
    return parsed
  }

  override fun setNodeIdentity(hubId: String, identity: StoredNodeIdentity): Boolean {
    if (!HubSecretFormats.isValidHubId(hubId) || !HubSecretFormats.isValidNodeIdentity(identity)) {
      return false
    }
    val json = RpcFrameCodec.JsonFormat.encodeToString(StoredNodeIdentity.serializer(), identity)
    val encrypted = cipher.encrypt(json, aad(hubId, FIELD_NODE_IDENTITY)) ?: return false
    synchronized(lock) { store.put(nodeIdKey(hubId), encrypted) }
    return true
  }

  override fun clearNodeIdentity(hubId: String) {
    if (!HubSecretFormats.isValidHubId(hubId)) return
    synchronized(lock) { store.put(nodeIdKey(hubId), null) }
  }

  override fun clearHub(hubId: String) {
    if (!HubSecretFormats.isValidHubId(hubId)) return
    synchronized(lock) {
      store.put(tokenKey(hubId), null)
      store.put(pinKey(hubId), null)
      store.put(nodeIdKey(hubId), null)
    }
  }

  private fun decryptOrPurgeStale(key: String, aad: ByteArray): String? {
    val raw = synchronized(lock) { store.get(key) } ?: return null
    return when (val result = cipher.decryptResult(raw, aad)) {
      is AesGcmSecretCipher.DecryptResult.Success -> result.plaintext
      AesGcmSecretCipher.DecryptResult.Corrupt -> {
        // Stale ciphertext from a wiped/rotated Keystore key or tampered prefs: fail closed
        // and purge the unreadable entry so fresh credentials can be stored cleanly.
        synchronized(lock) {
          if (store.get(key) == raw) {
            store.put(key, null)
          }
        }
        null
      }
      AesGcmSecretCipher.DecryptResult.Error -> null
    }
  }

  private fun tokenKey(hubId: String): String = "token.$hubId"

  private fun pinKey(hubId: String): String = "keypin.$hubId"

  private fun nodeIdKey(hubId: String): String = "nodeid.$hubId"

  private fun aad(hubId: String, field: String): ByteArray =
    "$hubId:$field".toByteArray(Charsets.UTF_8)

  private companion object {
    const val FIELD_TOKEN = "sessionToken"
    const val FIELD_PIN = "hubKeyId"
    const val FIELD_NODE_IDENTITY = "nodeIdentity"
  }
}

/** App-scoped Keystore-backed [EncryptedHubSecretStore] accessor. */
object HubSecrets {
  private const val PREFS_NAME = "hub_secrets_enc"

  @Volatile
  private var instance: EncryptedHubSecretStore? = null

  fun get(context: Context): EncryptedHubSecretStore {
    val existing = instance
    if (existing != null) return existing
    return synchronized(this) {
      val current = instance
      if (current != null) {
        current
      } else {
        val created =
          EncryptedHubSecretStore(
            store = PrefsKeyValue(context.applicationContext, PREFS_NAME),
            cipher = AesGcmSecretCipher(AndroidKeyStoreSecretKeyProvider()),
          )
        instance = created
        created
      }
    }
  }
}
