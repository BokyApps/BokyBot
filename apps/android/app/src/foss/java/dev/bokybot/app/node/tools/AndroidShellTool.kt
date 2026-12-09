package dev.bokybot.app.node.tools

import dev.bokybot.app.node.AndroidCapability
import dev.bokybot.app.node.AndroidShellRouter
import dev.bokybot.app.node.ShellExecutionTarget
import dev.bokybot.app.node.ShellRouteDecision
import dev.bokybot.app.node.root.RootBridge
import dev.bokybot.app.node.shizuku.ShizukuBridge
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull

/**
 * Implements `shell` on Android via [AndroidShellRouter]:
 * - Non-root commands run via Shizuku UID 2000 (`SHIZUKU_UID_2000`) when Level 3+ is active,
 *   or unprivileged app-sandbox `/system/bin/sh` (`APP_SANDBOX_SH`).
 * - Ordinary commands NEVER silently wrap in `su`, even at Level 4.
 * - Commands explicitly requesting root (`su`/`sudo`/...) run via [RootBridge.execRoot] ONLY
 *   when [AndroidCapability.FULL_SHELL] is active (and already gated by Hub human approval).
 */
class AndroidShellTool(
  private val shizukuBridge: ShizukuBridge,
) {
  companion object {
    private const val DEFAULT_TIMEOUT_MS = 30_000L
    private const val MAX_TIMEOUT_MS = 300_000L
    private const val MAX_OUTPUT_BYTES = 128_000
  }

  private fun fail(code: String, message: String) =
    AndroidToolResult(status = "error", output = "", errorCode = code, errorMessage = message)

  suspend fun run(
    args: JsonObject,
    activeCapabilities: Set<AndroidCapability>,
  ): AndroidToolResult {
    val command =
      (args["command"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
        ?.takeIf { it.isNotBlank() }
        ?: return fail("invalid_params", "shell: command is required")
    val cwd = (args["cwd"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    val timeoutMs =
      ((args["timeoutMs"] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull ?: DEFAULT_TIMEOUT_MS)
        .coerceIn(1000L, MAX_TIMEOUT_MS)

    val decision = AndroidShellRouter.route(command, activeCapabilities)
    if (decision is ShellRouteDecision.Refuse) {
      return fail(decision.code, decision.message)
    }
    val allowed = decision as ShellRouteDecision.Allow

    return when (allowed.target) {
      ShellExecutionTarget.ROOT_SU -> {
        val res = RootBridge.execRoot(command, cwd, timeoutMs, MAX_OUTPUT_BYTES)
        AndroidToolResult(
          status = if (res.ok) "ok" else "error",
          output = res.output,
          truncated = res.truncated,
          exitCode = res.exitCode,
          errorCode = res.errorCode,
          errorMessage = res.errorMessage,
        )
      }
      ShellExecutionTarget.SHIZUKU_UID_2000 -> {
        val res = shizukuBridge.exec(command, cwd, timeoutMs, MAX_OUTPUT_BYTES)
        AndroidToolResult(
          status = if (res.ok) "ok" else "error",
          output = res.output,
          truncated = res.truncated,
          exitCode = res.exitCode,
          errorCode = res.errorCode,
          errorMessage = res.errorMessage,
        )
      }
      ShellExecutionTarget.APP_SANDBOX_SH -> runSandboxShell(command, cwd, timeoutMs)
    }
  }

  private suspend fun runSandboxShell(
    command: String,
    cwd: String?,
    timeoutMs: Long,
  ): AndroidToolResult =
    withContext(Dispatchers.IO) {
      try {
        val pb = ProcessBuilder("/system/bin/sh", "-c", command).redirectErrorStream(true)
        if (!cwd.isNullOrBlank()) {
          val dir = File(cwd)
          if (dir.isDirectory) pb.directory(dir)
        }
        val proc = pb.start()
        proc.outputStream.close()
        val buf = ByteArray(4096)
        val out = ByteArrayOutputStream()
        var truncated = false
        val readerThread =
          Thread {
            proc.inputStream.use { input ->
              while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                val room = MAX_OUTPUT_BYTES - out.size()
                if (room > 0) {
                  out.write(buf, 0, minOf(n, room))
                }
                if (n > room) {
                  truncated = true
                }
              }
            }
          }.apply { start() }

        val finished = proc.waitFor(timeoutMs, TimeUnit.MILLISECONDS)
        if (!finished) {
          proc.destroyForcibly()
          readerThread.join(1000)
          return@withContext AndroidToolResult(
            status = "timeout",
            output = out.toString(Charsets.UTF_8.name()),
            truncated = truncated,
            errorCode = "timeout",
            errorMessage = "the command ran past $timeoutMs ms and was stopped",
          )
        }
        readerThread.join(1000)
        val code = proc.exitValue()
        val text = out.toString(Charsets.UTF_8.name())
        if (code == 0) {
          AndroidToolResult(status = "ok", output = text, exitCode = 0, truncated = truncated)
        } else {
          AndroidToolResult(
            status = "error",
            output = text,
            exitCode = code,
            truncated = truncated,
            errorCode = "exit_nonzero",
            errorMessage = "the command exited with code $code",
          )
        }
      } catch (_: Exception) {
        fail("spawn_failed", "shell: could not start /system/bin/sh")
      }
    }
}
