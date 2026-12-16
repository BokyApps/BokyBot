package dev.bokybot.app.web

import dev.bokybot.app.network.ImageUploadNormalizer
import dev.bokybot.app.web.FileUploadNormalizerHelper.Outcome
import dev.bokybot.app.web.FileUploadNormalizerHelper.Reason
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.nio.file.Files
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class FileUploadNormalizerHelperTest {
  private fun bytesOf(vararg ints: Int): ByteArray = ByteArray(ints.size) { ints[it].toByte() }

  private val validJpeg = bytesOf(0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0xFF, 0xD9)
  private val truncatedJpeg = bytesOf(0xFF, 0xD8, 0xFF, 0xE1, 0x00, 0x18, 0xFF, 0xDA, 0x12, 0x34) + ByteArray(64)
  private val repairedJpeg = bytesOf(0xFF, 0xD8, 0xFF, 0xE0, 0x01, 0x02, 0xFF, 0xD9)
  private val png = bytesOf(0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)

  /** Counts how many bytes the helper actually pulled from the document. */
  private class CountingStream(bytes: ByteArray) : InputStream() {
    private val inner = ByteArrayInputStream(bytes)
    var read = 0
    var closed = false

    override fun read(): Int = inner.read().also { if (it >= 0) read++ }

    override fun read(b: ByteArray, off: Int, len: Int): Int = inner.read(b, off, len).also { if (it > 0) read += it }

    override fun close() {
      closed = true
    }
  }

  private fun helper(
    reencode: (ByteArray) -> ByteArray? = { error("the reencoder must not run") },
    max: Long = FileUploadNormalizerHelper.MAX_REPAIR_BYTES,
  ) = FileUploadNormalizerHelper(ImageUploadNormalizer(reencode), max)

  @Test
  fun `a non-JPEG passes through after reading only its first two bytes`() {
    val stream = CountingStream(png + ByteArray(1024))
    val outcome = helper().evaluate(null) { stream }
    assertEquals(Outcome.PassThrough(Reason.NOT_JPEG), outcome)
    assertEquals(2, stream.read)
    assertTrue(stream.closed)
  }

  @Test
  fun `a valid JPEG passes through without re-encoding`() {
    assertEquals(Outcome.PassThrough(Reason.VALID_JPEG), helper().evaluate(validJpeg.size.toLong()) { ByteArrayInputStream(validJpeg) })
  }

  @Test
  fun `a JPEG missing its end marker is repaired`() {
    var input: ByteArray? = null
    val outcome =
      helper(reencode = { bytes ->
        input = bytes
        repairedJpeg
      }).evaluate(truncatedJpeg.size.toLong()) { ByteArrayInputStream(truncatedJpeg) }
    assertTrue(outcome is Outcome.Repaired)
    assertArrayEquals(repairedJpeg, (outcome as Outcome.Repaired).bytes)
    assertArrayEquals(truncatedJpeg, input)
  }

  @Test
  fun `a structurally complete JPEG missing its end marker is repaired losslessly`() {
    val header =
      bytesOf(
        0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
        0xFF, 0xDA, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3F, 0x00, 0xA1, 0xB2, 0xC3,
      )
    val picked = header + ByteArray(128)
    // The default helper's re-encoder fails the test if it runs.
    val outcome = helper().evaluate(picked.size.toLong()) { ByteArrayInputStream(picked) }
    assertTrue(outcome is Outcome.Repaired)
    assertArrayEquals(picked + bytesOf(0xFF, 0xD9), (outcome as Outcome.Repaired).bytes)
  }

  @Test
  fun `a declared size over the cap passes through without opening the document`() {
    var opened = false
    val outcome =
      helper(max = 1024).evaluate(4096) {
        opened = true
        ByteArrayInputStream(truncatedJpeg)
      }
    assertEquals(Outcome.PassThrough(Reason.TOO_LARGE), outcome)
    assertFalse(opened)
  }

  @Test
  fun `a document of unknown size that grows past the cap passes through`() {
    val big = bytesOf(0xFF, 0xD8) + ByteArray(200_000)
    val outcome = helper(max = 100_000).evaluate(null) { ByteArrayInputStream(big) }
    assertEquals(Outcome.PassThrough(Reason.TOO_LARGE), outcome)
  }

  @Test
  fun `the default cap is 32 MiB`() {
    assertEquals(32L * 1024 * 1024, FileUploadNormalizerHelper.MAX_REPAIR_BYTES)
    assertEquals(
      Outcome.PassThrough(Reason.TOO_LARGE),
      helper().evaluate(FileUploadNormalizerHelper.MAX_REPAIR_BYTES + 1) { error("must not open") },
    )
  }

  @Test
  fun `an unreadable document passes through`() {
    assertEquals(Outcome.PassThrough(Reason.UNREADABLE), helper().evaluate(10) { null })
    assertEquals(Outcome.PassThrough(Reason.UNREADABLE), helper().evaluate(10) { throw IOException("gone") })
    val failing =
      object : InputStream() {
        private var calls = 0

        override fun read(): Int = if (calls++ < 2) 0xFF else throw IOException("broken")

        override fun read(b: ByteArray, off: Int, len: Int): Int {
          if (calls++ == 0) {
            b[off] = 0xFF.toByte()
            b[off + 1] = 0xD8.toByte()
            return 2
          }
          throw IOException("broken")
        }
      }
    assertEquals(Outcome.PassThrough(Reason.UNREADABLE), helper().evaluate(null) { failing })
  }

  @Test
  fun `a failed or bogus repair passes the original through`() {
    assertEquals(
      Outcome.PassThrough(Reason.REPAIR_FAILED),
      helper(reencode = { null }).evaluate(null) { ByteArrayInputStream(truncatedJpeg) },
    )
    assertEquals(
      Outcome.PassThrough(Reason.REPAIR_FAILED),
      helper(reencode = { png }).evaluate(null) { ByteArrayInputStream(truncatedJpeg) },
    )
    assertEquals(
      Outcome.PassThrough(Reason.REPAIR_FAILED),
      helper(reencode = { throw IllegalStateException("decoder") }).evaluate(null) { ByteArrayInputStream(truncatedJpeg) },
    )
  }

  @Test
  fun `an empty or one-byte document is not a JPEG`() {
    assertEquals(Outcome.PassThrough(Reason.NOT_JPEG), helper().evaluate(0) { ByteArrayInputStream(ByteArray(0)) })
    assertEquals(Outcome.PassThrough(Reason.NOT_JPEG), helper().evaluate(1) { ByteArrayInputStream(bytesOf(0xFF)) })
  }

  // ── NormalizedUploadFiles ──────────────────────────────────────────────────────

  @Test
  fun `the display name is a safe base name ending in jpg`() {
    assertEquals("photo.jpg", NormalizedUploadFiles.displayName("photo.jpg"))
    assertEquals("photo.jpg", NormalizedUploadFiles.displayName("photo.JPEG"))
    assertEquals("Screenshot_2026.jpg", NormalizedUploadFiles.displayName("Screenshot_2026"))
    assertEquals("passwd.jpg", NormalizedUploadFiles.displayName("../../etc/passwd"))
    assertEquals("evil.jpg", NormalizedUploadFiles.displayName("C:\\Users\\evil"))
    assertEquals("a_b.jpg", NormalizedUploadFiles.displayName("a\nb"))
    assertEquals("image.jpg", NormalizedUploadFiles.displayName(null))
    assertEquals("image.jpg", NormalizedUploadFiles.displayName(""))
    assertEquals("image.jpg", NormalizedUploadFiles.displayName("..."))
    val long = NormalizedUploadFiles.displayName("x".repeat(300) + ".jpg")
    assertTrue(long.length <= 96)
    assertTrue(long.endsWith(".jpg"))
  }

  @Test
  fun `stale repaired copies are cleaned, fresh ones kept`() {
    val root = Files.createTempDirectory("normalized-uploads").toFile()
    try {
      val now = 10_000_000L
      val old = File(root, "old").apply { mkdirs() }
      File(old, "a.jpg").writeBytes(repairedJpeg)
      old.setLastModified(now - FileUploadNormalizerHelper.MAX_AGE_MS - 1)
      val fresh = File(root, "fresh").apply { mkdirs() }
      File(fresh, "b.jpg").writeBytes(repairedJpeg)
      fresh.setLastModified(now - 1_000)

      assertEquals(1, NormalizedUploadFiles.cleanStale(root, now))
      assertFalse(old.exists())
      assertTrue(fresh.exists())
    } finally {
      root.deleteRecursively()
    }
  }

  @Test
  fun `cleaning a missing directory is a no-op`() {
    assertEquals(0, NormalizedUploadFiles.cleanStale(File("/nonexistent/normalized-uploads-test"), 0L))
  }
}
