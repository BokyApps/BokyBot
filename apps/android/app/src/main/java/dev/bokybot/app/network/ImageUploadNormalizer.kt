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

  /**
   * Where a JPEG's image data ends: [end] is just past a real `EOI` when [complete], else
   * where usable scan data stops (so `EOI` can be appended there).
   */
  data class Extent(val end: Int, val complete: Boolean)

  /**
   * Walks marker segments and entropy-coded scans (`FF 00` stuffing, `FF D0..D7` restarts,
   * `FF` fill) to find where the image data ends. `null` when no `SOF` and no scan carrying
   * data is reached before the data stops (headers and zero padding are not an image), or
   * the structure is not JPEG.
   */
  fun imageDataExtent(bytes: ByteArray): Extent? {
    val n = bytes.size
    if (n < 4 || u(bytes, 0) != 0xFF || u(bytes, 1) != 0xD8) return null
    var sawSof = false
    // Scans that carried entropy data: a file of headers and zeros is not an image.
    var scansWithData = 0

    // Data stopping at [at] is usable only once a scan carried data (all of it before [at]).
    fun stop(at: Int): Extent? = if (sawSof && scansWithData > 0) Extent(at, complete = false) else null

    var i = 2
    while (i < n) {
      val segmentStart = i
      if (u(bytes, i) != 0xFF) return stop(segmentStart)
      while (i < n && u(bytes, i) == 0xFF) i++
      if (i >= n) return stop(segmentStart)
      val marker = u(bytes, i++)
      if (marker == 0x00 || marker == 0xD8) return stop(segmentStart)
      if (marker == 0x01 || marker in 0xD0..0xD7) continue
      if (marker == 0xD9) return if (sawSof && scansWithData > 0) Extent(i, complete = true) else null
      if (isSof(marker)) sawSof = true
      if (i + 2 > n) return stop(segmentStart)
      val segLen = (u(bytes, i) shl 8) or u(bytes, i + 1)
      if (segLen < 2 || i + segLen > n) return stop(segmentStart)
      i += segLen
      if (marker != 0xDA) continue
      if (!sawSof) return null
      val scanStart = i
      while (true) {
        if (i >= n) {
          val end = trimScanPadding(bytes, scanStart, n)
          return if (end > scanStart) Extent(end, complete = false) else stop(segmentStart)
        }
        if (u(bytes, i) != 0xFF) {
          i++
          continue
        }
        val ffStart = i
        var j = i + 1
        while (j < n && u(bytes, j) == 0xFF) j++
        if (j >= n) return if (ffStart > scanStart) Extent(ffStart, complete = false) else stop(segmentStart)
        val next = u(bytes, j)
        if (next == 0x00 || next in 0xD0..0xD7) {
          i = j + 1
          continue
        }
        if (ffStart > scanStart) scansWithData++
        if (next == 0xD9) return if (scansWithData > 0) Extent(j + 1, complete = true) else null
        i = j - 1
        break
      }
    }
    return stop(n)
  }

  /**
   * Repairs a JPEG's ending without touching its image data: cuts anything after `EOI`
   * (vendor/XMP/motion-photo trailers, `0x00` padding), or appends `FF D9` to a JPEG whose
   * last scan simply stops (Xiaomi/HyperOS `*-edit.jpg` crops). `null` when the structure
   * cannot be followed, which leaves the lossy [AndroidBitmapJpegReencoder] as last resort.
   */
  fun repairLossless(bytes: ByteArray): ByteArray? {
    val extent = imageDataExtent(bytes) ?: return null
    if (extent.complete) return bytes.copyOf(extent.end)
    val out = bytes.copyOf(extent.end + 2)
    out[extent.end] = MARKER_PREFIX
    out[extent.end + 1] = EOI_SECOND
    return out
  }

  private fun u(bytes: ByteArray, i: Int): Int = bytes[i].toInt() and 0xFF

  private fun isSof(marker: Int): Boolean =
    marker in 0xC0..0xC3 || marker in 0xC5..0xC7 || marker in 0xC9..0xCB || marker in 0xCD..0xCF

  /**
   * Drops `0x00` padding that ends a scan, keeping a zero that completes a stuffed `FF 00`.
   * Lossless: a decoder meeting `EOI` feeds zero bits for whatever it still needs.
   */
  private fun trimScanPadding(bytes: ByteArray, start: Int, end: Int): Int {
    var e = end
    while (e > start && bytes[e - 1].toInt() == 0) e--
    if (e < end && e > start && u(bytes, e - 1) == 0xFF) e++
    return e
  }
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
 *
 * The lossless repair comes first: it keeps every pixel and the EXIF, and it does not depend
 * on `BitmapFactory` decoding a JPEG without `EOI` (when that decode fails, the original
 * bytes go to the page unrepaired). Only a JPEG whose structure cannot be followed is
 * decoded and re-encoded.
 */
class ImageUploadNormalizer(
  private val reencodeJpeg: (ByteArray) -> ByteArray? = AndroidBitmapJpegReencoder::reencode,
) {
  fun normalizeIfNeeded(bytes: ByteArray): ByteArray {
    if (!JpegInspector.needsRepair(bytes)) {
      return bytes
    }
    val lossless = JpegInspector.repairLossless(bytes)
    if (lossless != null && JpegInspector.isJpeg(lossless) && JpegInspector.endsWithEoi(lossless)) {
      return lossless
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
