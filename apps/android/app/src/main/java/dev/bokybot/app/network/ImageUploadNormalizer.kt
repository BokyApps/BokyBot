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

  /** Internal walk result distinguishing an empty scan (headers + zeros/restarts) from unfollowable bytes. */
  internal sealed interface WalkResult {
    data class Usable(val extent: Extent) : WalkResult

    data object Empty : WalkResult

    data object Invalid : WalkResult
  }

  /**
   * Walks marker segments and entropy-coded scans (`FF 00` stuffing, `FF D0..D7` restarts,
   * `FF` fill) to find where the image data ends. `null` when no `SOF` and no scan carrying
   * real non-zero/stuffed entropy data is reached before the data stops, or the structure is
   * not JPEG.
   */
  fun imageDataExtent(bytes: ByteArray): Extent? =
    (walkStructure(bytes) as? WalkResult.Usable)?.extent

  internal fun walkStructure(bytes: ByteArray): WalkResult {
    val n = bytes.size
    if (n < 4 || u(bytes, 0) != 0xFF || u(bytes, 1) != 0xD8) return WalkResult.Invalid
    var sawSof = false
    var sawSos = false
    // Scans that carried real non-zero or stuffed entropy data (not just zeros or RST markers).
    var scansWithData = 0

    // Data stopping at [at] is usable only once a scan carried real data (all of it before [at]).
    fun stop(at: Int): WalkResult =
      when {
        sawSof && scansWithData > 0 -> WalkResult.Usable(Extent(at, complete = false))
        sawSof && sawSos -> WalkResult.Empty
        else -> WalkResult.Invalid
      }

    var i = 2
    while (i < n) {
      val segmentStart = i
      if (u(bytes, i) != 0xFF) return stop(segmentStart)
      while (i < n && u(bytes, i) == 0xFF) i++
      if (i >= n) return stop(segmentStart)
      val marker = u(bytes, i++)
      if (marker == 0x00 || marker == 0xD8) return stop(segmentStart)
      if (marker == 0x01 || marker in 0xD0..0xD7) continue
      if (marker == 0xD9) {
        return when {
          sawSof && scansWithData > 0 -> WalkResult.Usable(Extent(i, complete = true))
          sawSof && sawSos -> WalkResult.Empty
          else -> WalkResult.Invalid
        }
      }
      if (i + 2 > n) return stop(segmentStart)
      val segLen = (u(bytes, i) shl 8) or u(bytes, i + 1)
      if (segLen < 2 || i + segLen > n) return stop(segmentStart)
      if (isSof(marker)) {
        if (segLen < 8) return stop(segmentStart)
        val height = (u(bytes, i + 3) shl 8) or u(bytes, i + 4)
        val width = (u(bytes, i + 5) shl 8) or u(bytes, i + 6)
        val nf = u(bytes, i + 7)
        if (height == 0 || width == 0 || nf == 0 || segLen != 8 + 3 * nf) {
          return stop(segmentStart)
        }
        sawSof = true
      }
      if (marker == 0xDA) {
        if (!sawSof) return WalkResult.Invalid
        if (segLen < 6) return stop(segmentStart)
        val ns = u(bytes, i + 2)
        if (ns == 0 || segLen != 6 + 2 * ns) return stop(segmentStart)
      }
      i += segLen
      if (marker != 0xDA) continue
      sawSos = true
      // Trailing `0x00` bytes inside a scan can be real Huffman bits (e.g. `40 00 00`), so
      // preserve every scan byte verbatim when appending `EOI`; only reject scans with zero
      // non-zero/stuffed entropy bytes.
      var scanHasData = false
      while (true) {
        if (i >= n) {
          return if (scanHasData) WalkResult.Usable(Extent(n, complete = false)) else stop(segmentStart)
        }
        val b = u(bytes, i)
        if (b != 0xFF) {
          if (b != 0x00) scanHasData = true
          i++
          continue
        }
        val ffStart = i
        var j = i + 1
        while (j < n && u(bytes, j) == 0xFF) j++
        if (j >= n) {
          return if (scanHasData) WalkResult.Usable(Extent(ffStart, complete = false)) else stop(segmentStart)
        }
        val next = u(bytes, j)
        if (next == 0x00) {
          scanHasData = true
          i = j + 1
          continue
        }
        if (next in 0xD0..0xD7) {
          i = j + 1
          continue
        }
        if (scanHasData) scansWithData++
        if (next == 0xD9) {
          return if (scansWithData > 0) WalkResult.Usable(Extent(j + 1, complete = true)) else WalkResult.Empty
        }
        i = j - 1
        break
      }
    }
    return stop(n)
  }

  /**
   * Repairs a JPEG's ending without touching its image data: cuts anything after `EOI`
   * (vendor/XMP/motion-photo trailers, `0x00` padding), or appends `FF D9` to a JPEG whose
   * last scan simply stops (Xiaomi/HyperOS `*-edit.jpg` crops) while preserving every scan
   * byte verbatim. `null` when the structure cannot be followed, which leaves the lossy
   * [AndroidBitmapJpegReencoder] as last resort.
   */
  fun repairLossless(bytes: ByteArray): ByteArray? =
    imageDataExtent(bytes)?.let { applyExtent(bytes, it) }

  internal fun applyExtent(bytes: ByteArray, extent: Extent): ByteArray {
    if (extent.complete) return bytes.copyOf(extent.end)
    val out = bytes.copyOf(extent.end + 2)
    out[extent.end] = MARKER_PREFIX
    out[extent.end + 1] = EOI_SECOND
    return out
  }

  private fun u(bytes: ByteArray, i: Int): Int = bytes[i].toInt() and 0xFF

  private fun isSof(marker: Int): Boolean =
    marker in 0xC0..0xC3 || marker in 0xC5..0xC7 || marker in 0xC9..0xCB || marker in 0xCD..0xCF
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
      // Never emit a blank white or all-filler gray JPEG from a partial/failed decode;
      // fall back to passing the original bytes to the Hub's native libjpeg-turbo repair.
      if (isLikelyBlankOrFiller(sampleGrid(decoded))) {
        return null
      }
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

  private fun sampleGrid(bitmap: Bitmap): IntArray {
    val w = bitmap.width
    val h = bitmap.height
    if (w <= 0 || h <= 0) return IntArray(0)
    val cols = minOf(w, 64)
    val rows = minOf(h, 64)
    val out = IntArray(cols * rows)
    var idx = 0
    for (ry in 0 until rows) {
      val y = if (rows == 1) 0 else (ry.toLong() * (h - 1) / (rows - 1)).toInt()
      for (rx in 0 until cols) {
        val x = if (cols == 1) 0 else (rx.toLong() * (w - 1) / (cols - 1)).toInt()
        out[idx++] = bitmap.getPixel(x, y)
      }
    }
    return out
  }

  /**
   * Returns true when a sampled ARGB grid looks like a degenerate blank-white (`>= 99.5%`
   * pixels `>= 250` with channel stddev `< 0.5`) or all-filler-gray (`>= 95%` pixels in
   * `126..130` with channel stddev `< 0.5`) decode.
   */
  internal fun isLikelyBlankOrFiller(argbPixels: IntArray): Boolean {
    if (argbPixels.isEmpty()) return true
    var sum = 0.0
    var sumSq = 0.0
    var whiteCount = 0
    var grayCount = 0
    for (px in argbPixels) {
      val r = (px ushr 16) and 0xFF
      val g = (px ushr 8) and 0xFF
      val b = px and 0xFF
      sum += r + g + b
      sumSq += r * r + g * g + b * b
      if (r >= 250 && g >= 250 && b >= 250) whiteCount++
      if (r in 126..130 && g in 126..130 && b in 126..130) grayCount++
    }
    val sampleCount = argbPixels.size * 3.0
    val mean = sum / sampleCount
    val variance = (sumSq / sampleCount - mean * mean).coerceAtLeast(0.0)
    val stddev = kotlin.math.sqrt(variance)
    val whiteFraction = whiteCount.toDouble() / argbPixels.size.toDouble()
    val grayFraction = grayCount.toDouble() / argbPixels.size.toDouble()
    return (whiteFraction >= 0.995 && stddev < 0.5) || grayFraction >= 0.95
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
  // Default to no client-side lossy BitmapFactory re-encode: let the Hub native
  // libjpeg-turbo normalizer repair truncated/malformed scans safely without baking
  // partial Android decodes into clean-looking JPEGs.
  private val reencodeJpeg: (ByteArray) -> ByteArray? = { null },
) {
  fun normalizeIfNeeded(bytes: ByteArray): ByteArray {
    if (!JpegInspector.needsRepair(bytes)) {
      return bytes
    }
    val walked = JpegInspector.walkStructure(bytes)
    if (walked is JpegInspector.WalkResult.Empty) {
      return bytes
    }
    if (walked is JpegInspector.WalkResult.Usable) {
      val lossless =
        try {
          JpegInspector.applyExtent(bytes, walked.extent)
        } catch (e: CancellationException) {
          throw e
        } catch (_: OutOfMemoryError) {
          return bytes
        } catch (_: Exception) {
          null
        }
      if (lossless != null && JpegInspector.isJpeg(lossless) && JpegInspector.endsWithEoi(lossless)) {
        return lossless
      }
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
