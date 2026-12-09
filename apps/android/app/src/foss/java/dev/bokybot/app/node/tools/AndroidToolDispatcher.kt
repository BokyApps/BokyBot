package dev.bokybot.app.node.tools

import dev.bokybot.app.node.AndroidCapability
import dev.bokybot.app.node.ToolAuditEntry
import dev.bokybot.app.node.VerifiedToolCall
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Dispatches verified Android node tool calls, tracks active tool activity, and emits local
 * sanitized audit entries for Settings → Device Access.
 */
class AndroidToolDispatcher(
  private val files: AndroidFilesTools,
  private val appOpen: AndroidAppOpenTool,
  private val diagnostics: AndroidDiagnosticsTool,
  private val shell: AndroidShellTool,
  private val gui: AndroidGuiTools,
  private val onActivityChange: (String?) -> Unit,
  private val onAuditEntry: (ToolAuditEntry) -> Unit,
) {
  suspend fun dispatch(
    call: VerifiedToolCall,
    activeCapabilities: Set<AndroidCapability>,
  ): AndroidToolResult {
    val startMs = System.currentTimeMillis()
    onActivityChange(call.tool)
    val result =
      try {
        when (call.tool) {
          "files_read" -> withContext(Dispatchers.IO) { files.read(call.args) }
          "files_write" -> withContext(Dispatchers.IO) { files.write(call.args) }
          "files_edit" -> withContext(Dispatchers.IO) { files.edit(call.args) }
          "files_list" -> withContext(Dispatchers.IO) { files.list(call.args) }
          "files_glob" -> withContext(Dispatchers.IO) { files.glob(call.args) }
          "files_grep" -> withContext(Dispatchers.IO) { files.grep(call.args) }
          "files_stat" -> withContext(Dispatchers.IO) { files.stat(call.args) }
          "app_open" -> appOpen.open(call.args, activeCapabilities)
          "device_diagnostics" -> diagnostics.run(call.args, activeCapabilities)
          "shell" -> shell.run(call.args, activeCapabilities)
          "gui_windows" -> gui.windows(call.args, activeCapabilities)
          "gui_screenshot" -> gui.screenshot(call.args, activeCapabilities)
          "gui_mouse" -> gui.mouse(call.args, activeCapabilities)
          "gui_keyboard" -> gui.keyboard(call.args, activeCapabilities)
          else ->
            AndroidToolResult(
              status = "error",
              output = "",
              errorCode = "unknown_tool",
              errorMessage = "unsupported tool on Android node",
            )
        }
      } catch (e: kotlinx.coroutines.CancellationException) {
        onActivityChange(null)
        throw e
      } catch (_: Exception) {
        AndroidToolResult(
          status = "error",
          output = "",
          errorCode = "internal_error",
          errorMessage = "Android tool handler failed",
        )
      } finally {
        onActivityChange(null)
      }

    val durationMs = (System.currentTimeMillis() - startMs).coerceAtLeast(0L)
    val summary =
      if (result.status == "ok") {
        if (call.tool == "gui_keyboard") "keyboard action completed"
        else result.output.lineSequence().firstOrNull().orEmpty().take(120).ifEmpty { "ok" }
      } else {
        "${result.errorCode ?: result.status}: ${result.errorMessage.orEmpty()}".take(120)
      }
    onAuditEntry(
      ToolAuditEntry(
        timestampMs = System.currentTimeMillis(),
        tool = call.tool,
        status = result.status,
        durationMs = durationMs,
        summary = summary,
      ),
    )
    return result
  }
}
