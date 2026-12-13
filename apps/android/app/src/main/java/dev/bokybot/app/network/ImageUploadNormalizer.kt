package dev.bokybot.app.network

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import kotlin.coroutines.cancellation.CancellationException

/**
 * Pure JVM-testable JPEG byte inspection helpers.
 *
 * Phone hardware JPEG encoders (e.g. Xiaomi/HyperOS screenshots) sometimes emit JPEGs missing the
 * standard `FF D9` EOI marker and ending with trailing `0x00` padding, which strict decoders (such
 * as Go's `image/jpeg`) reject.
 */
object JpegInspector {
  private const val MARKER_PREFIX: Byte = 0xFF.toByte()
  private const val SOI_SECOND: Byte = 0xD8.toByte()
  private const val EOI_SECOND: Byte = 0xD9.toByte()

  fun isJpeg(bytes: ByteArray): Boolean =
    bytes.size >= 2 && bytes[0] == MARKER_PREFIX && bytes[1] == SOI_SECOND

  fun endsWithEoi(bytes: ByteArray): Boolean =
    bytes.size >= 4 &&
      bytes[bytes.size - 2] == MARKER_PREFIX &&
      bytes[bytes.size - 1] == EOI_SECOND

  /**
   * Returns true only for JPEG inputs (`FF D8` header) that do not terminate cleanly with `FF D9`.
   * Standard JPEGs ending in `FF D9` return false so they pass through untouched with zero CPU cost.
   */
  fun needsRepair(bytes: ByteArray): Boolean =
    isJpeg(bytes) && !endsWithEoi(bytes)
}

/**
 * Decodes a malformed JPEG via Android's tolerant `BitmapFactory`, applies any EXIF orientation
 * transform, and re-encodes a standard JPEG ending cleanly with `FF D9`.
 */
object AndroidBitmapJpegReencoder {
  private const val JPEG_QUALITY = 92
  private const val MIN_OUTPUT_BUFFER_BYTES = 16 * 1024

  fun reencode(bytes: ByteArray): ByteArray? {
    val decoded = BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: return null
    var oriented: Bitmap = decoded
    try {
      val matrix = orientationMatrix(readExifOrientation(bytes))
      if (matrix != null) {
        oriented = Bitmap.createBitmap(decoded, 0, 0, decoded.width, decoded.height, matrix, true)
      }
      val out = ByteArrayOutputStream(bytes.size.coerceAtLeast(MIN_OUTPUT_BUFFER_BYTES))
      val ok = oriented.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, out)
      if (!ok) return null
      val encoded = out.toByteArray()
      return if (
        encoded.isNotEmpty() &&
        JpegInspector.isJpeg(encoded) &&
        JpegInspector.endsWithEoi(encoded)
      ) {
        encoded
      } else {
        null
      }
    } finally {
      if (oriented !== decoded && !oriented.isRecycled) {
        oriented.recycle()
      }
      if (!decoded.isRecycled) {
        decoded.recycle()
      }
    }
  }

  private fun readExifOrientation(bytes: ByteArray): Int =
    runCatching {
      ExifInterface(ByteArrayInputStream(bytes)).getAttributeInt(
        ExifInterface.TAG_ORIENTATION,
        ExifInterface.ORIENTATION_NORMAL,
      )
    }.getOrDefault(ExifInterface.ORIENTATION_NORMAL)

  private fun orientationMatrix(orientation: Int): Matrix? {
    val matrix = Matrix()
    when (orientation) {
      ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> matrix.postScale(-1f, 1f)
      ExifInterface.ORIENTATION_ROTATE_180 -> matrix.postRotate(180f)
      ExifInterface.ORIENTATION_FLIP_VERTICAL -> matrix.postScale(1f, -1f)
      ExifInterface.ORIENTATION_TRANSPOSE -> {
        matrix.postRotate(90f)
        matrix.postScale(-1f, 1f)
      }
      ExifInterface.ORIENTATION_ROTATE_90 -> matrix.postRotate(90f)
      ExifInterface.ORIENTATION_TRANSVERSE -> {
        matrix.postRotate(270f)
        matrix.postScale(-1f, 1f)
      }
      ExifInterface.ORIENTATION_ROTATE_270 -> matrix.postRotate(270f)
      else -> return null
    }
    return matrix
  }
}

/**
 * Normalizes malformed JPEG uploads before transmission so strict downstream decoders accept them.
 */
class ImageUploadNormalizer(
  private val reencodeJpeg: (ByteArray) -> ByteArray? = AndroidBitmapJpegReencoder::reencode,
) {
  fun normalizeIfNeeded(bytes: ByteArray): ByteArray {
    if (!JpegInspector.needsRepair(bytes)) {
      return bytes
    }
    val repaired =
      try {
        reencodeJpeg(bytes)
      } catch (e: CancellationException) {
        throw e
      } catch (_: Exception) {
        null
      } catch (_: OutOfMemoryError) {
        null
      }
    return if (
      repaired != null &&
      repaired.isNotEmpty() &&
      JpegInspector.isJpeg(repaired) &&
      JpegInspector.endsWithEoi(repaired)
    ) {
      repaired
    } else {
      bytes
    }
  }
}
