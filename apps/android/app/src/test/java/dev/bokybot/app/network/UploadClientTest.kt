package dev.bokybot.app.network

import java.io.ByteArrayInputStream
import java.io.InputStream
import kotlinx.coroutines.test.runTest
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UploadClientTest {
  private val origin = "https://hub.example.com"
  private val token = "tok_test_1234567890abcdef"

  private fun bytesOf(vararg ints: Int): ByteArray =
    ByteArray(ints.size) { ints[it].toByte() }

  private data class CapturedUpload(
    val contentLength: Long,
    val contentType: String?,
    val bodyBytes: ByteArray,
    val url: String,
  )

  private fun buildTestClient(
    onCapture: (CapturedUpload) -> Unit,
    mediaType: String = "image/jpeg",
    fileName: String = "1000048438.jpg",
  ): OkHttpClient =
    OkHttpClient.Builder()
      .addInterceptor { chain ->
        val req = chain.request()
        val body = requireNotNull(req.body)
        val buffer = Buffer()
        body.writeTo(buffer)
        val sentBytes = buffer.readByteArray()
        onCapture(
          CapturedUpload(
            contentLength = body.contentLength(),
            contentType = body.contentType()?.toString(),
            bodyBytes = sentBytes,
            url = req.url.toString(),
          ),
        )
        val json =
          """{"id":"att_1","mediaType":"$mediaType","size":${sentBytes.size},"name":"$fileName"}"""
        Response.Builder()
          .request(req)
          .protocol(Protocol.HTTP_1_1)
          .code(200)
          .message("OK")
          .body(json.toResponseBody("application/json".toMediaType()))
          .build()
      }
      .build()

  @Test
  fun `valid JPEG ending with FF D9 uploads untouched without calling reencoder`() = runTest {
    val validJpeg = bytesOf(0xFF, 0xD8, 0xFF, 0xE0, 0x11, 0x22, 0x33, 0xFF, 0xD9)
    var reencodeCalled = false
    var captured: CapturedUpload? = null
    val client =
      UploadClient(
        baseClient = buildTestClient(onCapture = { captured = it }, fileName = "clean.jpg"),
        imageNormalizer = ImageUploadNormalizer {
          reencodeCalled = true
          error("should not reencode valid JPEG")
        },
      )

    val progress = mutableListOf<Pair<Long, Long?>>()
    val result =
      client.upload(
        origin = origin,
        token = token,
        fileName = "clean.jpg",
        mimeType = "image/jpeg",
        knownSizeBytes = validJpeg.size.toLong(),
        openStream = { ByteArrayInputStream(validJpeg) },
        onProgress = { sent, total -> progress += sent to total },
      )

    assertTrue(result is UploadResult.Success)
    assertFalse(reencodeCalled)
    val upload = requireNotNull(captured)
    assertEquals(validJpeg.size.toLong(), upload.contentLength)
    assertArrayEquals(validJpeg, upload.bodyBytes)
    assertEquals(validJpeg.size.toLong() to validJpeg.size.toLong(), progress.last())
  }

  @Test
  fun `malformed screenshot JPEG without FF D9 is repaired and uploaded with updated Content-Length`() = runTest {
    val malformed =
      bytesOf(0xFF, 0xD8, 0xFF, 0xE1, 0x00, 0x10, 0x45, 0x78, 0x69, 0x66) + ByteArray(512) { 0x00 }
    val repaired =
      bytesOf(0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0xAA, 0xBB, 0xFF, 0xD9)

    var reencodeCalls = 0
    var captured: CapturedUpload? = null
    val client =
      UploadClient(
        baseClient = buildTestClient(onCapture = { captured = it }, fileName = "1000048438.jpg"),
        imageNormalizer = ImageUploadNormalizer { input ->
          reencodeCalls++
          assertArrayEquals(malformed, input)
          repaired
        },
      )

    val progress = mutableListOf<Pair<Long, Long?>>()
    val result =
      client.upload(
        origin = origin,
        token = token,
        fileName = "1000048438.jpg",
        mimeType = "image/jpeg",
        knownSizeBytes = malformed.size.toLong(),
        openStream = { ByteArrayInputStream(malformed) },
        onProgress = { sent, total -> progress += sent to total },
      )

    assertTrue(result is UploadResult.Success)
    assertEquals(1, reencodeCalls)
    val upload = requireNotNull(captured)
    assertEquals(repaired.size.toLong(), upload.contentLength)
    assertArrayEquals(repaired, upload.bodyBytes)
    assertEquals(repaired.size.toLong() to repaired.size.toLong(), progress.last())
  }

  @Test
  fun `malformed JPEG identified only by uppercase extension with null mimeType is normalized`() = runTest {
    val malformed = bytesOf(0xFF, 0xD8, 0xFF, 0xDA, 0x01, 0x02, 0x00, 0x00, 0x00)
    val repaired = bytesOf(0xFF, 0xD8, 0xFF, 0xE0, 0x01, 0xFF, 0xD9)

    var captured: CapturedUpload? = null
    val client =
      UploadClient(
        baseClient = buildTestClient(onCapture = { captured = it }, fileName = "SCREENSHOT.JPG"),
        imageNormalizer = ImageUploadNormalizer { repaired },
      )

    val result =
      client.upload(
        origin = origin,
        token = token,
        fileName = "SCREENSHOT.JPG",
        mimeType = null,
        knownSizeBytes = null,
        openStream = { ByteArrayInputStream(malformed) },
      )

    assertTrue(result is UploadResult.Success)
    val upload = requireNotNull(captured)
    assertEquals(repaired.size.toLong(), upload.contentLength)
    assertArrayEquals(repaired, upload.bodyBytes)
  }

  @Test
  fun `non-JPEG PNG and PDF uploads bypass normalizer and stream untouched`() = runTest {
    val png = bytesOf(0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00)
    val pdf = "%PDF-1.7\n1 0 obj\n<<>>\nendobj\n".encodeToByteArray()

    var reencodeCalled = false
    var captured: CapturedUpload? = null
    val normalizer = ImageUploadNormalizer {
      reencodeCalled = true
      error("normalizer must not run for non-JPEG")
    }

    val pngClient =
      UploadClient(
        baseClient = buildTestClient(onCapture = { captured = it }, mediaType = "image/png", fileName = "shot.png"),
        imageNormalizer = normalizer,
      )
    val pngResult =
      pngClient.upload(
        origin = origin,
        token = token,
        fileName = "shot.png",
        mimeType = "image/png",
        knownSizeBytes = png.size.toLong(),
        openStream = { ByteArrayInputStream(png) },
      )
    assertTrue(pngResult is UploadResult.Success)
    assertArrayEquals(png, requireNotNull(captured).bodyBytes)
    assertEquals(png.size.toLong(), requireNotNull(captured).contentLength)

    captured = null
    val pdfClient =
      UploadClient(
        baseClient = buildTestClient(onCapture = { captured = it }, mediaType = "application/pdf", fileName = "doc.pdf"),
        imageNormalizer = normalizer,
      )
    val pdfResult =
      pdfClient.upload(
        origin = origin,
        token = token,
        fileName = "doc.pdf",
        mimeType = "application/pdf",
        knownSizeBytes = null,
        openStream = { ByteArrayInputStream(pdf) },
      )
    assertTrue(pdfResult is UploadResult.Success)
    assertArrayEquals(pdf, requireNotNull(captured).bodyBytes)
    assertEquals(-1L, requireNotNull(captured).contentLength)
    assertFalse(reencodeCalled)
  }

  @Test
  fun `oversized JPEG with unknown size returns TooLarge without OOM or HTTP request`() = runTest {
    var httpCalled = false
    var reencodeCalled = false
    val client =
      UploadClient(
        baseClient = buildTestClient(onCapture = { httpCalled = true }),
        imageNormalizer = ImageUploadNormalizer {
          reencodeCalled = true
          null
        },
      )

    val oversizedStream =
      object : InputStream() {
        private var remaining = UploadClient.MAX_IMAGE_BYTES + 1024L
        private var headerSent = false

        override fun read(): Int {
          if (remaining <= 0L) return -1
          remaining--
          return 0
        }

        override fun read(b: ByteArray, off: Int, len: Int): Int {
          if (remaining <= 0L) return -1
          val count = minOf(len.toLong(), remaining).toInt()
          b.fill(0, off, off + count)
          if (!headerSent && count >= 2) {
            b[off] = 0xFF.toByte()
            b[off + 1] = 0xD8.toByte()
            headerSent = true
          }
          remaining -= count
          return count
        }
      }

    val result =
      client.upload(
        origin = origin,
        token = token,
        fileName = "huge.jpg",
        mimeType = "image/jpeg",
        knownSizeBytes = null,
        openStream = { oversizedStream },
      )

    assertEquals(UploadResult.TooLarge, result)
    assertFalse(httpCalled)
    assertFalse(reencodeCalled)
  }

  @Test
  fun `oversized JPEG with knownSizeBytes above limit returns TooLarge immediately`() = runTest {
    var streamOpened = false
    var httpCalled = false
    val client =
      UploadClient(
        baseClient = buildTestClient(onCapture = { httpCalled = true }),
      )

    val result =
      client.upload(
        origin = origin,
        token = token,
        fileName = "huge.jpg",
        mimeType = "image/jpeg",
        knownSizeBytes = UploadClient.MAX_IMAGE_BYTES + 1L,
        openStream = {
          streamOpened = true
          ByteArrayInputStream(ByteArray(0))
        },
      )

    assertEquals(UploadResult.TooLarge, result)
    assertFalse(streamOpened)
    assertFalse(httpCalled)
  }

  @Test
  fun `reencoder failure gracefully falls back to original JPEG bytes`() = runTest {
    val malformed = bytesOf(0xFF, 0xD8, 0xFF, 0xE0, 0x12, 0x34, 0x00, 0x00)
    var captured: CapturedUpload? = null
    val client =
      UploadClient(
        baseClient = buildTestClient(onCapture = { captured = it }),
        imageNormalizer = ImageUploadNormalizer { null },
      )

    val result =
      client.upload(
        origin = origin,
        token = token,
        fileName = "fallback.jpg",
        mimeType = "image/jpeg",
        knownSizeBytes = malformed.size.toLong(),
        openStream = { ByteArrayInputStream(malformed) },
      )

    assertTrue(result is UploadResult.Success)
    val upload = requireNotNull(captured)
    assertEquals(malformed.size.toLong(), upload.contentLength)
    assertArrayEquals(malformed, upload.bodyBytes)
  }

  @Test
  fun `empty JPEG stream returns Invalid without HTTP request`() = runTest {
    var httpCalled = false
    val client =
      UploadClient(
        baseClient = buildTestClient(onCapture = { httpCalled = true }),
      )

    val result =
      client.upload(
        origin = origin,
        token = token,
        fileName = "empty.jpg",
        mimeType = "image/jpeg",
        knownSizeBytes = null,
        openStream = { ByteArrayInputStream(ByteArray(0)) },
      )

    assertEquals(UploadResult.Invalid, result)
    assertFalse(httpCalled)
  }
}
