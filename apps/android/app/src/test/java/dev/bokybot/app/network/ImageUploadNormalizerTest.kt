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

  // ── Lossless repair ───────────────────────────────────────────────────────────

  private val entropy = intArrayOf(0x12, 0x34, 0xFF, 0x00, 0x56, 0xFF, 0xD0, 0x78, 0x9A)

  /** A baseline-shaped JPEG: APP0, DQT, SOF0, DHT, SOS, then [scan] and [tail]. */
  private fun jpeg(scan: IntArray = entropy, tail: IntArray = intArrayOf(0xFF, 0xD9)): ByteArray =
    bytesOf(
      0xFF, 0xD8,
      0xFF, 0xE0, 0x00, 0x07, 0x4A, 0x46, 0x49, 0x46, 0x00,
      0xFF, 0xDB, 0x00, 0x04, 0x00, 0x01,
      0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
      0xFF, 0xC4, 0x00, 0x04, 0x00, 0x01,
      0xFF, 0xDA, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3F, 0x00,
      *scan,
      *tail,
    )

  private val noReencode = ImageUploadNormalizer { error("a lossless repair must not re-encode") }

  @Test
  fun `a Xiaomi-style JPEG missing EOI is completed losslessly without re-encoding`() {
    val missingEoi = jpeg(tail = intArrayOf())
    assertTrue(JpegInspector.needsRepair(missingEoi))
    assertArrayEquals(jpeg(), noReencode.normalizeIfNeeded(missingEoi))

    // Legitimate trailing 0x00 Huffman entropy bytes (e.g. 40 00 00) must be preserved verbatim.
    val trailingZeroEntropy = jpeg(scan = intArrayOf(0x40, 0x00, 0x00), tail = intArrayOf())
    assertArrayEquals(jpeg(scan = intArrayOf(0x40, 0x00, 0x00)), noReencode.normalizeIfNeeded(trailingZeroEntropy))

    val zeroPadded = jpeg(tail = IntArray(256))
    assertArrayEquals(zeroPadded + bytesOf(0xFF, 0xD9), noReencode.normalizeIfNeeded(zeroPadded))
  }

  @Test
  fun `post-EOI trailers and NUL padding are trimmed losslessly`() {
    val withTrailer = jpeg(tail = intArrayOf(0xFF, 0xD9, 0x4D, 0x49, 0x55, 0x49, 0x00))
    assertArrayEquals(jpeg(), noReencode.normalizeIfNeeded(withTrailer))
    val padded = jpeg(tail = intArrayOf(0xFF, 0xD9, 0x00, 0x00, 0x00))
    assertArrayEquals(jpeg(), noReencode.normalizeIfNeeded(padded))
  }

  @Test
  fun `lossless repair keeps stuffed FF 00 and trailing zeros and cuts a dangling FF or broken segment`() {
    val stuffedWithZeros = jpeg(scan = intArrayOf(0x12, 0xFF, 0x00), tail = intArrayOf(0x00, 0x00))
    assertArrayEquals(
      stuffedWithZeros + bytesOf(0xFF, 0xD9),
      JpegInspector.repairLossless(stuffedWithZeros),
    )
    assertArrayEquals(jpeg(), JpegInspector.repairLossless(jpeg(tail = intArrayOf(0xFF))))
    assertArrayEquals(
      jpeg(),
      JpegInspector.repairLossless(jpeg(tail = intArrayOf(0xFF, 0xC4, 0x00, 0x20, 0x00))),
    )
    val twoScans = jpeg(tail = intArrayOf(0xFF, 0xDA, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3F, 0x00, 0x21, 0x43))
    assertArrayEquals(twoScans + bytesOf(0xFF, 0xD9), JpegInspector.repairLossless(twoScans))
  }

  @Test
  fun `lossless repair refuses what it cannot follow, leaving the re-encoder as last resort`() {
    assertEquals(null, JpegInspector.repairLossless(malformedXiaomiScreenshotJpeg))
    assertEquals(null, JpegInspector.repairLossless(validPng))
    assertEquals(null, JpegInspector.repairLossless(bytesOf(0xFF, 0xD8, 0xFF, 0xD9)))
    assertEquals(JpegInspector.Extent(jpeg().size, complete = true), JpegInspector.imageDataExtent(jpeg()))
  }

  @Test
  fun `empty, restart-only, or malformed SOF or SOS scans are not repaired or passed to reencoder`() {
    val headersPlusZeros = jpeg(scan = intArrayOf(), tail = IntArray(4096))
    assertEquals(null, JpegInspector.repairLossless(headersPlusZeros))
    assertSame(headersPlusZeros, noReencode.normalizeIfNeeded(headersPlusZeros))
    assertEquals(null, JpegInspector.repairLossless(jpeg(scan = intArrayOf(), tail = intArrayOf(0xFF, 0xD9))))
    assertEquals(null, JpegInspector.repairLossless(jpeg(scan = intArrayOf(0x00, 0x00), tail = intArrayOf(0xFF))))
    assertEquals(null, JpegInspector.repairLossless(jpeg(scan = intArrayOf(0xFF, 0xD0, 0xFF, 0xD1), tail = intArrayOf())))
    val badSof =
      bytesOf(
        0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x05, 0x08, 0x00, 0x01,
        0xFF, 0xDA, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3F, 0x00, 0xAA, 0xBB,
      )
    assertEquals(null, JpegInspector.repairLossless(badSof))
    val badSos =
      bytesOf(
        0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
        0xFF, 0xDA, 0x00, 0x04, 0x01, 0x01, 0xAA, 0xBB,
      )
    assertEquals(null, JpegInspector.repairLossless(badSos))
    val emptySecond = jpeg(tail = intArrayOf(0xFF, 0xDA, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3F, 0x00, 0, 0, 0))
    assertArrayEquals(jpeg(), JpegInspector.repairLossless(emptySecond))
  }

  @Test
  fun `blank-white and all-filler-gray decodes are flagged so re-encode never emits a blank JPEG`() {
    val blankWhite = IntArray(64 * 64) { 0xFFFFFFFF.toInt() }
    assertTrue(AndroidBitmapJpegReencoder.isLikelyBlankOrFiller(blankWhite))

    val fillerGray = IntArray(64 * 64) { 0xFF808080.toInt() }
    assertTrue(AndroidBitmapJpegReencoder.isLikelyBlankOrFiller(fillerGray))

    assertTrue(AndroidBitmapJpegReencoder.isLikelyBlankOrFiller(IntArray(0)))

    val realScreenshot =
      IntArray(64 * 64) { i ->
        if (i < 512) 0xFF235FD2.toInt() else 0xFF16181E.toInt()
      }
    assertFalse(AndroidBitmapJpegReencoder.isLikelyBlankOrFiller(realScreenshot))
  }
}
