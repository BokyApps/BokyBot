package dev.bokybot.app.web

import dev.bokybot.app.network.ImageUploadNormalizer
import dev.bokybot.app.network.JpegInspector
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.util.Locale

/**
 * The pure half of the WebView `<input type="file">` path: decides, per picked file, whether
 * the bytes go to the page untouched or as a repaired JPEG (phone encoders that drop the
 * `FF D9` end marker, which the Hub's strict decoder refuses).
 *
 * Only a JPEG is ever read in full, and only up to [maxRepairBytes] (32 MiB by default):
 * anything larger, or of unknown size that turns out larger, passes through untouched instead
 * of risking an out-of-memory crash in the shell.
 */
class FileUploadNormalizerHelper(
  private val normalizer: ImageUploadNormalizer = ImageUploadNormalizer(),
  private val maxRepairBytes: Long = MAX_REPAIR_BYTES,
) {
  companion object {
    const val MAX_REPAIR_BYTES = 32L * 1024 * 1024

    /** Repaired copies live here (`res/xml/file_paths.xml` `normalized_uploads`). */
    const val CACHE_DIR = "normalized-uploads"

    /** A repaired copy older than this is deleted on startup. */
    const val MAX_AGE_MS = 60L * 60 * 1000

    private const val BUFFER = 64 * 1024
  }

  sealed interface Outcome {
    /** Give the page the original document. */
    data class PassThrough(val reason: Reason) : Outcome

    /** Give the page a copy of [bytes] (a clean JPEG ending in `FF D9`). */
    class Repaired(val bytes: ByteArray) : Outcome
  }

  enum class Reason { NOT_JPEG, VALID_JPEG, TOO_LARGE, UNREADABLE, REPAIR_FAILED }

  /**
   * Inspects one picked file. [declaredSize] is the provider's `OpenableColumns.SIZE` when it
   * gave one; [open] opens the document (closed here).
   */
  fun evaluate(declaredSize: Long?, open: () -> InputStream?): Outcome {
    if (declaredSize != null && declaredSize > maxRepairBytes) return Outcome.PassThrough(Reason.TOO_LARGE)
    val bytes =
      try {
        val stream = open() ?: return Outcome.PassThrough(Reason.UNREADABLE)
        stream.use { input ->
          val head = ByteArray(2)
          val got = readFully(input, head)
          if (got < 2 || !JpegInspector.isJpeg(head)) return Outcome.PassThrough(Reason.NOT_JPEG)
          val initial = minOf(maxOf(declaredSize ?: 0L, BUFFER.toLong()), maxRepairBytes).coerceAtLeast(2L)
          val out = ByteArrayOutputStream(initial.toInt())
          out.write(head)
          val buffer = ByteArray(BUFFER)
          while (true) {
            val read = input.read(buffer)
            if (read < 0) break
            if (out.size().toLong() + read > maxRepairBytes) return Outcome.PassThrough(Reason.TOO_LARGE)
            out.write(buffer, 0, read)
          }
          out.toByteArray()
        }
      } catch (_: OutOfMemoryError) {
        return Outcome.PassThrough(Reason.TOO_LARGE)
      } catch (_: Exception) {
        return Outcome.PassThrough(Reason.UNREADABLE)
      }
    if (!JpegInspector.needsRepair(bytes)) return Outcome.PassThrough(Reason.VALID_JPEG)
    val repaired = normalizer.normalizeIfNeeded(bytes)
    return if (repaired !== bytes && JpegInspector.isJpeg(repaired) && JpegInspector.endsWithEoi(repaired)) {
      Outcome.Repaired(repaired)
    } else {
      Outcome.PassThrough(Reason.REPAIR_FAILED)
    }
  }

  private fun readFully(input: InputStream, target: ByteArray): Int {
    var total = 0
    while (total < target.size) {
      val read = input.read(target, total, target.size - total)
      if (read < 0) break
      total += read
    }
    return total
  }
}

/** File-system helpers for repaired uploads, kept pure for tests. */
object NormalizedUploadFiles {
  private val UNSAFE = Regex("[^A-Za-z0-9._ -]")

  /**
   * A safe display name for the repaired copy: the original's base name without path or
   * control characters, at most 96 characters, always ending in `.jpg`.
   */
  fun displayName(original: String?): String {
    val base =
      original
        ?.substringAfterLast('/')
        ?.substringAfterLast('\\')
        ?.replace(UNSAFE, "_")
        ?.trim(' ', '.')
        .orEmpty()
    val stem =
      base
        .let { name ->
          val lower = name.lowercase(Locale.ROOT)
          when {
            lower.endsWith(".jpeg") -> name.dropLast(5)
            lower.endsWith(".jpg") -> name.dropLast(4)
            else -> name
          }
        }
        .take(92)
        .ifBlank { "image" }
    return "$stem.jpg"
  }

  /** Deletes entries in [root] last modified more than [maxAgeMs] before [now]. */
  fun cleanStale(
    root: File,
    now: Long = System.currentTimeMillis(),
    maxAgeMs: Long = FileUploadNormalizerHelper.MAX_AGE_MS,
  ): Int {
    val entries = root.listFiles() ?: return 0
    var removed = 0
    for (entry in entries) {
      if (now - entry.lastModified() <= maxAgeMs) continue
      if (if (entry.isDirectory) entry.deleteRecursively() else entry.delete()) removed++
    }
    return removed
  }
}
