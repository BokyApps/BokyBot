package dev.bokybot.app.node

import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import org.bouncycastle.crypto.generators.Ed25519KeyPairGenerator
import org.bouncycastle.crypto.params.Ed25519KeyGenerationParameters
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer

/**
 * Pure-JVM Ed25519 key generation, canonical wire validation, signing, and verification using
 * BouncyCastle lightweight APIs (works uniformly on Android API 26–36 and JVM unit tests).
 *
 * Mirrors `packages/protocol/src/signing.ts` including canonical base64url checks, unreduced
 * y-coordinate rejection (>= 2^255 - 19), and small-order curve point rejection.
 */
object Ed25519Crypto {
  // 32 bytes = 43 unpadded base64url chars; last char has 2 unused bits zeroed.
  val KEY_RE = Regex("^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$")

  // 64 bytes = 86 unpadded base64url chars; last char has 4 unused bits zeroed.
  val SIG_RE = Regex("^[A-Za-z0-9_-]{85}[AQgw]$")

  // Unpadded base64url alphabet, length != 1 mod 4.
  private val BASE64_URL_UNPADDED = Regex("^[A-Za-z0-9_-]*$")

  private val SMALL_ORDER_Y =
    setOf(
      "0100000000000000000000000000000000000000000000000000000000000000",
      "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
      "0000000000000000000000000000000000000000000000000000000000000000",
      "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
      "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
    )

  private val secureRandom = SecureRandom()

  data class KeyPair(
    val privateKeySeed: String,
    val publicKey: String,
  )

  fun toBase64Url(bytes: ByteArray): String =
    Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

  fun fromBase64Url(s: String): ByteArray? {
    if (!BASE64_URL_UNPADDED.matches(s) || s.length % 4 == 1) return null
    return try {
      Base64.getUrlDecoder().decode(s)
    } catch (_: IllegalArgumentException) {
      null
    }
  }

  fun newNonce(): String {
    val bytes = ByteArray(32)
    secureRandom.nextBytes(bytes)
    return toBase64Url(bytes)
  }

  fun sha256(bytes: ByteArray): ByteArray =
    MessageDigest.getInstance("SHA-256").digest(bytes)

  fun sha256Hex(bytes: ByteArray): String = toHex(sha256(bytes))

  fun generateKeyPair(random: SecureRandom = secureRandom): KeyPair {
    val gen = Ed25519KeyPairGenerator()
    gen.init(Ed25519KeyGenerationParameters(random))
    val pair = gen.generateKeyPair()
    val priv = pair.private as Ed25519PrivateKeyParameters
    val pub = pair.public as Ed25519PublicKeyParameters
    return KeyPair(
      privateKeySeed = toBase64Url(priv.encoded),
      publicKey = toBase64Url(pub.encoded),
    )
  }

  fun publicKeyFromSeed(seedBase64Url: String): String? {
    val seed = fromBase64Url(seedBase64Url) ?: return null
    if (seed.size != 32) return null
    return try {
      val priv = Ed25519PrivateKeyParameters(seed, 0)
      toBase64Url(priv.generatePublicKey().encoded)
    } catch (_: Exception) {
      null
    }
  }

  /**
   * Raw 32-byte key if valid canonical encoding, reduced (< 2^255 - 19), and non-small-order;
   * null otherwise.
   */
  fun publicKeyBytes(publicKey: String): ByteArray? {
    if (!KEY_RE.matches(publicKey)) return null
    val raw = fromBase64Url(publicKey) ?: return null
    if (raw.size != 32) return null
    val y = raw.copyOf()
    y[31] = (y[31].toInt() and 0x7f).toByte()
    if (yNotReduced(y) || toHex(y) in SMALL_ORDER_Y) return null
    return raw
  }

  fun keyFingerprint(publicKey: String): String? {
    val raw = publicKeyBytes(publicKey) ?: return null
    return "sha256:${sha256Hex(raw)}"
  }

  fun sign(privateKeySeedBase64Url: String, input: ByteArray): String? {
    val seed = fromBase64Url(privateKeySeedBase64Url) ?: return null
    if (seed.size != 32) return null
    return try {
      val priv = Ed25519PrivateKeyParameters(seed, 0)
      val signer = Ed25519Signer()
      signer.init(true, priv)
      signer.update(input, 0, input.size)
      toBase64Url(signer.generateSignature())
    } catch (_: Exception) {
      null
    }
  }

  fun verify(publicKey: String, input: ByteArray, sig: String): Boolean {
    if (!SIG_RE.matches(sig)) return false
    val sigRaw = fromBase64Url(sig) ?: return false
    if (sigRaw.size != 64) return false
    val pubRaw = publicKeyBytes(publicKey) ?: return false
    return try {
      val pubParams = Ed25519PublicKeyParameters(pubRaw, 0)
      val verifier = Ed25519Signer()
      verifier.init(false, pubParams)
      verifier.update(input, 0, input.size)
      verifier.verifySignature(sigRaw)
    } catch (_: Exception) {
      false
    }
  }

  private fun yNotReduced(y: ByteArray): Boolean {
    if ((y[31].toInt() and 0xff) != 0x7f) return false
    for (i in 30 downTo 1) {
      if ((y[i].toInt() and 0xff) != 0xff) return false
    }
    return (y[0].toInt() and 0xff) >= 0xed
  }

  private fun toHex(bytes: ByteArray): String {
    val sb = StringBuilder(bytes.size * 2)
    for (b in bytes) {
      val v = b.toInt() and 0xff
      sb.append(HEX_DIGITS[v ushr 4])
      sb.append(HEX_DIGITS[v and 0x0f])
    }
    return sb.toString()
  }

  private const val HEX_DIGITS = "0123456789abcdef"
}
