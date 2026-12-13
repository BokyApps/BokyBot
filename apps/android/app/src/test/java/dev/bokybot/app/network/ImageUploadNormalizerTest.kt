package dev.bokybot.app.network

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class ImageUploadNormalizerTest {
  private fun bytesOf(vararg ints: Int): ByteArray =
    ByteArray(ints.size) { ints[it].toByte() }

  private val validJpeg = bytesOf(0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0xFF, 0xD9)

  private val malformedXiaomiScreenshotJpeg =
    bytesOf(0xFF, 0xD8, 0xFF, 0xE1, 0x00, 0x18, 0x45, 0x78, 0x69, 0x66, 0xFF, 0xDA, 0x12, 0x34) +
      ByteArray(256) { 0x00 }

  private val jpegWithTrailingZerosAfterEoi =
    bytesOf(0xFF, 0xD8, 0xFF, 0xE0, 0x01, 0x02, 0xFF, 0xD9, 0x00, 0x00, 0x00)

  private val validPng = bytesOf(0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00)
  private val pdfBytes = "%PDF-1.7\n...".encodeToByteArray()

  @Test
  fun `valid JPEG ending with FF D9 does not need repair and skips reencoder`() {
    assertFalse(JpegInspector.needsRepair(validJpeg))
    assertFalse(JpegInspector.needsRepair(bytesOf(0xFF, 0xD8, 0xFF, 0xD9)))

    var called = false
    val normalizer = ImageUploadNormalizer {
      called = true
      error("reencoder should not be invoked for valid JPEG")
    }

    val result = normalizer.normalizeIfNeeded(validJpeg)
    assertFalse(called)
    assertSame(validJpeg, result)
  }

  @Test
  fun `malformed screenshot JPEG ending in zero padding needs repair and returns reencoded bytes`() {
    assertTrue(JpegInspector.isJpeg(malformedXiaomiScreenshotJpeg))
    assertFalse(JpegInspector.endsWithEoi(malformedXiaomiScreenshotJpeg))
    assertTrue(JpegInspector.needsRepair(malformedXiaomiScreenshotJpeg))

    val repaired = bytesOf(0xFF, 0xD8, 0xFF, 0xE0, 0x99, 0x88, 0xFF, 0xD9)
    var calls = 0
    val normalizer = ImageUploadNormalizer { input ->
      calls++
      assertArrayEquals(malformedXiaomiScreenshotJpeg, input)
      repaired
    }

    val result = normalizer.normalizeIfNeeded(malformedXiaomiScreenshotJpeg)
    assertEquals(1, calls)
    assertArrayEquals(repaired, result)
  }

  @Test
  fun `JPEG with trailing zeros after EOI or truncated header needs repair`() {
    assertTrue(JpegInspector.needsRepair(jpegWithTrailingZerosAfterEoi))
    assertTrue(JpegInspector.needsRepair(bytesOf(0xFF, 0xD8)))
    assertTrue(JpegInspector.needsRepair(bytesOf(0xFF, 0xD8, 0x00)))
  }

  @Test
  fun `non-JPEG bytes do not need repair and never invoke reencoder`() {
    assertFalse(JpegInspector.needsRepair(ByteArray(0)))
    assertFalse(JpegInspector.needsRepair(validPng))
    assertFalse(JpegInspector.needsRepair(pdfBytes))

    var called = false
    val normalizer = ImageUploadNormalizer {
      called = true
      validJpeg
    }

    assertSame(validPng, normalizer.normalizeIfNeeded(validPng))
    assertSame(pdfBytes, normalizer.normalizeIfNeeded(pdfBytes))
    assertFalse(called)
  }

  @Test
  fun `reencoder returning null falls back to original bytes`() {
    val normalizer = ImageUploadNormalizer { null }
    val result = normalizer.normalizeIfNeeded(malformedXiaomiScreenshotJpeg)
    assertSame(malformedXiaomiScreenshotJpeg, result)
  }

  @Test
  fun `reencoder throwing exception falls back to original bytes`() {
    val normalizer = ImageUploadNormalizer { throw IllegalStateException("decode failed") }
    val result = normalizer.normalizeIfNeeded(malformedXiaomiScreenshotJpeg)
    assertSame(malformedXiaomiScreenshotJpeg, result)
  }

  @Test
  fun `reencoder returning empty or non-EOI output falls back to original bytes`() {
    val emptyNormalizer = ImageUploadNormalizer { ByteArray(0) }
    assertSame(
      malformedXiaomiScreenshotJpeg,
      emptyNormalizer.normalizeIfNeeded(malformedXiaomiScreenshotJpeg),
    )

    val badOutputNormalizer = ImageUploadNormalizer { bytesOf(0xFF, 0xD8, 0x01, 0x02) }
    assertSame(
      malformedXiaomiScreenshotJpeg,
      badOutputNormalizer.normalizeIfNeeded(malformedXiaomiScreenshotJpeg),
    )
  }

  @Test
  fun `default Android normalizer safely falls back on plain JVM tests`() {
    val normalizer = ImageUploadNormalizer()
    val result = normalizer.normalizeIfNeeded(malformedXiaomiScreenshotJpeg)
    assertSame(malformedXiaomiScreenshotJpeg, result)
  }
}
