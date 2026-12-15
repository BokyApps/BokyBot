package dev.bokybot.app.node.shizuku

import android.content.Context
import android.os.Process
import androidx.annotation.Keep
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.system.exitProcess
import org.json.JSONObject

/**
 * Privileged UID 2000 (ADB) UserService hosted inside Shizuku's process space.
 *
 * Executes shell commands and screencap bounded by timeout and byte caps.
 */
@Keep
class ShizukuShellUserService() : IShizukuShellService.Stub() {
  @Keep
  constructor(@Suppress("UNUSED_PARAMETER") context: Context) : this()

  override fun destroy() {
    exitProcess(0)
  }

  override fun getUid(): Int = Process.myUid()

  override fun execCommand(
    command: String?,
    cwd: String?,
    timeoutMs: Long,
    maxOutputBytes: Int,
  ): String {
    if (command.isNullOrBlank()) {
      return resultJson(
        ok = false,
        exitCode = -1,
        output = "",
        truncated = false,
        timedOut = false,
        error = "command is empty",
      )
    }

    val effectiveTimeoutMs = timeoutMs.coerceIn(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS)
    val maxBytes = maxOutputBytes.coerceIn(MIN_OUTPUT_BYTES, MAX_OUTPUT_BYTES)

    val pb = ProcessBuilder("/system/bin/sh", "-c", command)
    pb.redirectErrorStream(true)
    if (!cwd.isNullOrBlank()) {
      val dir = File(cwd)
      if (!dir.isDirectory) {
        return resultJson(
          ok = false,
          exitCode = -1,
          output = "",
          truncated = false,
          timedOut = false,
          error = "working directory does not exist",
        )
      }
      pb.directory(dir)
    }

    val process =
      try {
        pb.start()
      } catch (e: Exception) {
        return resultJson(
          ok = false,
          exitCode = -1,
          output = "",
          truncated = false,
          timedOut = false,
          error = e.message ?: "failed to start shell process",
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
          // Expected when process is forcibly destroyed on timeout.
        }
      }.apply {
        isDaemon = true
        name = "shizuku-shell-reader"
        start()
      }

    var timedOut = false
    val exitCode =
      try {
        val finished = process.waitFor(effectiveTimeoutMs, TimeUnit.MILLISECONDS)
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

    return resultJson(
      ok = !timedOut && exitCode == 0,
      exitCode = exitCode,
      output = outputText,
      truncated = truncated.get(),
      timedOut = timedOut,
      error = if (timedOut) "command timed out after ${effectiveTimeoutMs}ms" else null,
    )
  }

  override fun captureScreenPng(): ByteArray? {
    val pb = ProcessBuilder("/system/bin/screencap", "-p")
    val process =
      try {
        pb.start()
      } catch (_: Exception) {
        return null
      }

    runCatching { process.outputStream.close() }

    val stderrDrain =
      Thread {
        runCatching {
          val devNull = ByteArray(1024)
          process.errorStream.use { err ->
            while (err.read(devNull) > 0) {
              // Discard stderr to prevent pipe blocking.
            }
          }
        }
      }.apply {
        isDaemon = true
        name = "shizuku-screencap-err"
        start()
      }

    val out = ByteArrayOutputStream()
    val outLock = Any()
    val oversize = AtomicBoolean(false)
    val stdoutReader =
      Thread {
        val chunk = ByteArray(16_384)
        var total = 0
        try {
          process.inputStream.use { stream ->
            while (true) {
              val read = stream.read(chunk)
              if (read <= 0) break
              if (total + read > MAX_SCREENSHOT_BYTES) {
                oversize.set(true)
                break
              }
              synchronized(outLock) {
                out.write(chunk, 0, read)
              }
              total += read
            }
          }
        } catch (_: Exception) {
          // Stream closed on abort/timeout.
        }
      }.apply {
        isDaemon = true
        name = "shizuku-screencap-out"
        start()
      }

    val finished =
      try {
        process.waitFor(SCREENCAP_TIMEOUT_MS, TimeUnit.MILLISECONDS)
      } catch (_: InterruptedException) {
        Thread.currentThread().interrupt()
        false
      }

    if (!finished || oversize.get()) {
      process.destroyForcibly()
      runCatching { process.inputStream.close() }
      runCatching { process.errorStream.close() }
      runCatching { stdoutReader.join(500L) }
      runCatching { stderrDrain.join(500L) }
      return null
    }

    runCatching { stdoutReader.join(1000L) }
    runCatching { stderrDrain.join(500L) }

    if (process.exitValue() != 0 || oversize.get()) return null
    val bytes = synchronized(outLock) { out.toByteArray() }
    if (bytes.size < PNG_MAGIC.size || bytes.size > MAX_SCREENSHOT_BYTES) return null
    for (i in PNG_MAGIC.indices) {
      if (bytes[i] != PNG_MAGIC[i]) return null
    }
    return bytes
  }

  private fun resultJson(
    ok: Boolean,
    exitCode: Int,
    output: String,
    truncated: Boolean,
    timedOut: Boolean,
    error: String?,
  ): String =
    JSONObject()
      .apply {
        put("ok", ok)
        put("exitCode", exitCode)
        put("output", output)
        put("truncated", truncated)
        put("timedOut", timedOut)
        put("error", error ?: JSONObject.NULL)
      }
      .toString()

  companion object {
    private const val MIN_TIMEOUT_MS = 100L
    private const val MAX_TIMEOUT_MS = 600_000L
    private const val MIN_OUTPUT_BYTES = 256
    private const val MAX_OUTPUT_BYTES = 2 * 1024 * 1024
    private const val MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024
    private const val SCREENCAP_TIMEOUT_MS = 10_000L
    private val PNG_MAGIC =
      byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)
  }
}
