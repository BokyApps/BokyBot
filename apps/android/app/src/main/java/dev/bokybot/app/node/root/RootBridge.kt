package dev.bokybot.app.node.root

import dev.bokybot.app.node.RootStatus
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

data class RootExecResult(
  val ok: Boolean,
  val exitCode: Int,
  val output: String,
  val truncated: Boolean,
  val errorCode: String? = null,
  val errorMessage: String? = null,
)

/**
 * Detection and explicit-approval execution bridge for `su` root binaries on rooted devices.
 *
 * Detection stays passive (`su -v` / binary probe with 1.5s timeout) so it never triggers an
 * interactive root grant dialog unless a root command is explicitly invoked via [execRoot].
 */
object RootBridge {
  private val SU_CANDIDATE_PATHS =
    listOf(
      "/system/bin/su",
      "/system/xbin/su",
      "/sbin/su",
      "/su/bin/su",
      "/debug_ramdisk/su",
      "/vendor/bin/su",
      "/data/adb/ksu/bin/su",
      "/data/adb/ap/bin/su",
      "/data/adb/magisk/magisk",
    )

  private const val DETECT_TIMEOUT_MS = 1_500L
  private const val MIN_TIMEOUT_MS = 100L
  private const val MAX_TIMEOUT_MS = 600_000L
  private const val MIN_OUTPUT_BYTES = 256
  private const val MAX_OUTPUT_BYTES = 2 * 1024 * 1024

  fun detectRoot(): RootStatus {
    val suPath = findSuBinary()
      ?: return RootStatus(
        checked = true,
        detected = false,
        suPath = null,
        detail = "No su binary detected",
      )

    val version = probeSuVersion(suPath)
    val detail =
      if (version != null) {
        "Detected $suPath ($version)"
      } else {
        "Detected $suPath"
      }
    return RootStatus(
      checked = true,
      detected = true,
      suPath = suPath,
      detail = detail,
    )
  }

  suspend fun execRoot(
    command: String,
    cwd: String? = null,
    timeoutMs: Long = 30_000L,
    maxOutputBytes: Int = 128_000,
  ): RootExecResult =
    withContext(Dispatchers.IO) {
      if (command.isBlank()) {
        return@withContext RootExecResult(
          ok = false,
          exitCode = -1,
          output = "",
          truncated = false,
          errorCode = "invalid_params",
          errorMessage = "root shell command is empty",
        )
      }

      val suPath = findSuBinary()
      if (suPath == null) {
        return@withContext RootExecResult(
          ok = false,
          exitCode = -1,
          output = "",
          truncated = false,
          errorCode = "root_unavailable",
          errorMessage = "No su binary detected on this device",
        )
      }

      val argv =
        if (File(suPath).name == "magisk") {
          listOf(suPath, "su", "-c", command)
        } else {
          listOf(suPath, "-c", command)
        }
      val pb = ProcessBuilder(argv)
      pb.redirectErrorStream(true)
      if (!cwd.isNullOrBlank()) {
        val dir = File(cwd)
        if (!dir.isDirectory) {
          return@withContext RootExecResult(
            ok = false,
            exitCode = -1,
            output = "",
            truncated = false,
            errorCode = "invalid_params",
            errorMessage = "working directory does not exist",
          )
        }
        pb.directory(dir)
      }

      val effectiveTimeoutMs = timeoutMs.coerceIn(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS)
      val maxBytes = maxOutputBytes.coerceIn(MIN_OUTPUT_BYTES, MAX_OUTPUT_BYTES)

      runBoundedProcess(pb, effectiveTimeoutMs, maxBytes)
    }

  private fun findSuBinary(): String? {
    for (path in SU_CANDIDATE_PATHS) {
      val file = File(path)
      if (runCatching { file.isFile && file.canExecute() }.getOrDefault(false)) {
        return path
      }
    }

    val pathDirs = System.getenv("PATH")?.split(':').orEmpty()
    for (dir in pathDirs) {
      if (dir.isBlank()) continue
      val candidate = File(dir, "su")
      if (runCatching { candidate.isFile && candidate.canExecute() }.getOrDefault(false)) {
        return candidate.absolutePath
      }
    }

    return probeWhichSu()
  }

  private fun probeWhichSu(): String? {
    val pb = ProcessBuilder("/system/bin/sh", "-c", "command -v su")
    pb.redirectErrorStream(true)
    val res = runBoundedProcess(pb, DETECT_TIMEOUT_MS, 1024)
    if (!res.ok) return null
    val path = res.output.lineSequence().firstOrNull()?.trim().orEmpty()
    if (path.isEmpty()) return null
    val file = File(path)
    return if (runCatching { file.isFile && file.canExecute() }.getOrDefault(false)) path else null
  }

  private fun probeSuVersion(suPath: String): String? {
    val pb = ProcessBuilder(suPath, "-v")
    pb.redirectErrorStream(true)
    val res = runBoundedProcess(pb, DETECT_TIMEOUT_MS, 512)
    if (!res.ok) return null
    return res.output.lineSequence().firstOrNull()?.trim()?.take(64)?.ifEmpty { null }
  }

  private fun runBoundedProcess(
    pb: ProcessBuilder,
    timeoutMs: Long,
    maxBytes: Int,
  ): RootExecResult {
    val process =
      try {
        pb.start()
      } catch (e: Exception) {
        return RootExecResult(
          ok = false,
          exitCode = -1,
          output = "",
          truncated = false,
          errorCode = "exec_error",
          errorMessage = e.message ?: "failed to start root process",
        )
      }

    runCatching { process.outputStream.close() }

    val buffer = ByteArrayOutputStream()
    val bufferLock = Any()
    val truncated = AtomicBoolean(false)

    val reader =
      Thread {
        val chunk = ByteArray(8192)
        var stored = 0
        try {
          process.inputStream.use { stream ->
            while (true) {
              val read = stream.read(chunk)
              if (read <= 0) break
              val remaining = maxBytes - stored
              if (remaining > 0) {
                val toWrite = minOf(read, remaining)
                synchronized(bufferLock) {
                  buffer.write(chunk, 0, toWrite)
                }
                stored += toWrite
                if (toWrite < read) {
                  truncated.set(true)
                }
              } else {
                truncated.set(true)
              }
            }
          }
        } catch (_: Exception) {
          // Stream closed on timeout/destroy.
        }
      }.apply {
        isDaemon = true
        name = "root-bridge-reader"
        start()
      }

    var timedOut = false
    val exitCode =
      try {
        val finished = process.waitFor(timeoutMs, TimeUnit.MILLISECONDS)
        if (!finished) {
          timedOut = true
          process.destroyForcibly()
          runCatching { process.waitFor(500L, TimeUnit.MILLISECONDS) }
          runCatching { process.inputStream.close() }
          -1
        } else {
          process.exitValue()
        }
      } catch (_: InterruptedException) {
        Thread.currentThread().interrupt()
        timedOut = true
        process.destroyForcibly()
        runCatching { process.inputStream.close() }
        -1
      }

    runCatching { reader.join(1000L) }
    val outputText =
      synchronized(bufferLock) {
        buffer.toByteArray().toString(Charsets.UTF_8)
      }

    return RootExecResult(
      ok = !timedOut && exitCode == 0,
      exitCode = exitCode,
      output = outputText,
      truncated = truncated.get(),
      errorCode = if (timedOut) "timeout" else null,
      errorMessage = if (timedOut) "root command timed out after ${timeoutMs}ms" else null,
    )
  }
}
