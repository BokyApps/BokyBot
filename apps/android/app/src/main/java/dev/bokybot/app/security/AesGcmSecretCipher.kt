package dev.bokybot.app.security

import java.security.GeneralSecurityException
import java.util.Base64
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Provides the AES-256 secret key used by [AesGcmSecretCipher]. */
fun interface SecretKeyProvider {
  @Throws(GeneralSecurityException::class)
  fun getOrCreateKey(): SecretKey
}

/**
 * AES-256-GCM authenticated cipher with random 12-byte IVs and explicit AAD binding.
 *
 * Pure JVM/JCA implementation so ciphertext tampering, IV uniqueness, and AAD mismatch
 * rejections are fully unit-tested on the JVM without Android's Keystore daemon.
 */
class AesGcmSecretCipher(
  private val keyProvider: SecretKeyProvider,
) {
  sealed interface DecryptResult {
    data class Success(val plaintext: String) : DecryptResult

    /** Malformed ciphertext or GCM authentication tag mismatch (wrong key, AAD, or tampered). */
    data object Corrupt : DecryptResult

    /** Non-tag cryptographic/Keystore error (may be transient). */
    data object Error : DecryptResult
  }

  companion object {
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val PREFIX = "v1:"
    private const val IV_BYTES = 12
    private const val TAG_BITS = 128
  }

  fun encrypt(plaintext: String, aad: ByteArray): String? {
    return try {
      val key = keyProvider.getOrCreateKey()
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(Cipher.ENCRYPT_MODE, key)
      cipher.updateAAD(aad)
      val iv = cipher.iv
      if (iv == null || iv.size != IV_BYTES) return null
      val ciphertext = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
      val combined = ByteArray(IV_BYTES + ciphertext.size)
      System.arraycopy(iv, 0, combined, 0, IV_BYTES)
      System.arraycopy(ciphertext, 0, combined, IV_BYTES, ciphertext.size)
      PREFIX + Base64.getUrlEncoder().withoutPadding().encodeToString(combined)
    } catch (_: GeneralSecurityException) {
      null
    }
  }

  fun decrypt(encoded: String, aad: ByteArray): String? =
    (decryptResult(encoded, aad) as? DecryptResult.Success)?.plaintext

  fun decryptResult(encoded: String, aad: ByteArray): DecryptResult {
    if (!encoded.startsWith(PREFIX)) return DecryptResult.Corrupt
    val payload = encoded.substring(PREFIX.length)
    val combined =
      try {
        Base64.getUrlDecoder().decode(payload)
      } catch (_: IllegalArgumentException) {
        return DecryptResult.Corrupt
      }
    // Must contain 12-byte IV + at least 16-byte GCM tag + 1 byte of plaintext.
    if (combined.size <= IV_BYTES + TAG_BITS / 8) return DecryptResult.Corrupt
    val iv = combined.copyOfRange(0, IV_BYTES)
    val ciphertext = combined.copyOfRange(IV_BYTES, combined.size)
    return try {
      val key = keyProvider.getOrCreateKey()
      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, iv))
      cipher.updateAAD(aad)
      DecryptResult.Success(String(cipher.doFinal(ciphertext), Charsets.UTF_8))
    } catch (_: AEADBadTagException) {
      DecryptResult.Corrupt
    } catch (_: GeneralSecurityException) {
      DecryptResult.Error
    }
  }
}
