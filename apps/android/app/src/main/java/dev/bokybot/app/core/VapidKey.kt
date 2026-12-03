package dev.bokybot.app.core

import java.util.Base64

/**
 * The Hub's `push.config` VAPID public key as the page hands it over (AA-04).
 *
 * RFC 8292's application-server key is an uncompressed P-256 point: 65 bytes starting with
 * `0x04`, base64url without padding, so 87 characters. The connector checks the same shape
 * (and throws `VapidNotValidException`); validating here means a bad key is refused as
 * [BridgeMessage.Invalid] before anything reaches the distributor, and never echoed back.
 */
object VapidKey {
  const val LENGTH = 87

  /** The uncompressed point marker for a P-256 public key (SEC 1 §2.3.3). */
  private const val UNCOMPRESSED: Byte = 0x04

  private val BASE64URL = Regex("^[A-Za-z0-9_-]{$LENGTH}$")

  fun isValid(text: String): Boolean {
    if (!BASE64URL.matches(text)) return false
    val bytes =
      try {
        Base64.getUrlDecoder().decode(text)
      } catch (_: IllegalArgumentException) {
        return false
      }
    return bytes.size == 65 && bytes[0] == UNCOMPRESSED
  }
}
