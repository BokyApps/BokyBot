package dev.bokybot.app.core

import java.util.Base64
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class VapidKeyTest {
  private fun key(first: Int = 0x04, size: Int = 65): String {
    val bytes = ByteArray(size)
    bytes[0] = first.toByte()
    return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
  }

  @Test
  fun `an eighty-seven character uncompressed p256 point is valid`() {
    val valid = key()
    assertTrue(valid.length == VapidKey.LENGTH)
    assertTrue(VapidKey.isValid(valid))
  }

  @Test
  fun `a key of the wrong length is refused`() {
    assertFalse(VapidKey.isValid(""))
    assertFalse(VapidKey.isValid("A".repeat(VapidKey.LENGTH - 1)))
    assertFalse(VapidKey.isValid("A".repeat(VapidKey.LENGTH + 1)))
  }

  @Test
  fun `padding is refused`() {
    assertFalse(VapidKey.isValid(key() + "="))
    assertFalse(VapidKey.isValid(key() + "=="))
  }

  @Test
  fun `a point that does not start with the uncompressed marker is refused`() {
    assertFalse(VapidKey.isValid(key(first = 0x05)))
    assertFalse(VapidKey.isValid(key(first = 0x00)))
  }

  @Test
  fun `standard base64 characters are refused`() {
    val valid = key()
    assertFalse(VapidKey.isValid("+" + valid.substring(1)))
    assertFalse(VapidKey.isValid("/" + valid.substring(1)))
    assertFalse(VapidKey.isValid("!" + valid.substring(1)))
  }

  @Test
  fun `a key shorter or longer than the point encoding is refused`() {
    // 65 bytes is 87 base64url characters without padding; 64 or 66 bytes is 86 or 88.
    assertFalse(VapidKey.isValid(key(size = 64)))
    assertFalse(VapidKey.isValid(key(size = 66)))
  }

  @Test
  fun `eighty-seven identical characters decode to a point that is not uncompressed`() {
    assertFalse(VapidKey.isValid("a".repeat(VapidKey.LENGTH)))
  }
}
