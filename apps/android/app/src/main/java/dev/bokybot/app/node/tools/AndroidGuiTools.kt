package dev.bokybot.app.node.tools

import android.os.Build
import dev.bokybot.app.node.AndroidCapability
import dev.bokybot.app.node.SensitiveAppGuard
import dev.bokybot.app.node.accessibility.BokyAccessibilityService
import dev.bokybot.app.node.shizuku.ShizukuBridge
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull

/**
 * Implements `gui_windows`, `gui_screenshot`, `gui_mouse`, and `gui_keyboard` via
 * [BokyAccessibilityService], strictly enforcing [AndroidCapability.UI_CONTROL] (FGS +
 * Accessibility tier) and [SensitiveAppGuard] before every action.
 */
class AndroidGuiTools(
  private val shizukuBridge: ShizukuBridge,
) {
  private fun fail(code: String, message: String) =
    AndroidToolResult(status = "error", output = "", errorCode = code, errorMessage = message)

  private fun requireService(
    activeCapabilities: Set<AndroidCapability>,
  ): Pair<BokyAccessibilityService?, AndroidToolResult?> {
    if (AndroidCapability.UI_CONTROL !in activeCapabilities) {
      return null to fail("gui_disabled", "gui: Accessibility UI control is not enabled for this node")
    }
    val service = BokyAccessibilityService.currentOrNull()
      ?: return null to fail("gui_unavailable", "gui: BokyBot Accessibility Service is not running")
    return service to null
  }

  suspend fun windows(
    args: JsonObject,
    activeCapabilities: Set<AndroidCapability>,
  ): AndroidToolResult {
    val (service, err) = requireService(activeCapabilities)
    if (service == null) return err!!
    val timeoutMs = timeoutArg(args)
    return when (val res = service.listWindowsAndTree(timeoutMs)) {
      is BokyAccessibilityService.GuiWindowsOutcome.Ok ->
        AndroidToolResult(status = "ok", output = res.output)
      is BokyAccessibilityService.GuiWindowsOutcome.Error ->
        fail(res.code, res.message)
    }
  }

  suspend fun screenshot(
    args: JsonObject,
    activeCapabilities: Set<AndroidCapability>,
  ): AndroidToolResult {
    val (service, err) = requireService(activeCapabilities)
    if (service == null) return err!!
    val timeoutMs = timeoutArg(args)

    // Pre-check SensitiveAppGuard before any screenshot path.
    service.inspectActiveWindowGuard()?.let { refusal ->
      return fail("gui_protected_app", refusal)
    }

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      return when (val res = service.captureScreenshotPng(timeoutMs)) {
        is BokyAccessibilityService.GuiScreenshotOutcome.Ok ->
          AndroidToolResult(
            status = "ok",
            output = "screenshot of ${res.displayName} (${res.width}×${res.height})",
            pngAttachments = listOf(PngAttachment(res.pngBytes, "screenshot.png")),
          )
        is BokyAccessibilityService.GuiScreenshotOutcome.Error ->
          fail(res.code, res.message)
      }
    }

    // API 26-29 fallback via Shizuku screencap ONLY after SensitiveAppGuard check passed.
    if (AndroidCapability.ADB_SHELL in activeCapabilities && shizukuBridge.currentStatus().isReady) {
      val png = shizukuBridge.captureScreenshotPng()
      if (png != null && png.isNotEmpty()) {
        // Re-check guard after capture in case a protected app popped up mid-capture.
        service.inspectActiveWindowGuard()?.let { refusal ->
          return fail("gui_protected_app", refusal)
        }
        return AndroidToolResult(
          status = "ok",
          output = "screenshot of primary display (${png.size} bytes PNG)",
          pngAttachments = listOf(PngAttachment(png, "screenshot.png")),
        )
      }
    }
    return fail(
      "gui_unavailable",
      "gui_screenshot: Android 11+ (API 30) or Shizuku is required to capture screenshots",
    )
  }

  suspend fun mouse(
    args: JsonObject,
    activeCapabilities: Set<AndroidCapability>,
  ): AndroidToolResult {
    val (service, err) = requireService(activeCapabilities)
    if (service == null) return err!!
    val action = str(args, "action") ?: return fail("invalid_params", "action is required")
    val x = int(args, "x")
    val y = int(args, "y")
    val toX = int(args, "toX")
    val toY = int(args, "toY")
    val dx = int(args, "dx")
    val dy = int(args, "dy")
    val durationMs = long(args, "durationMs")
    val timeoutMs = timeoutArg(args)
    return when (val res = service.performMouse(action, x, y, toX, toY, dx, dy, durationMs, timeoutMs)) {
      is BokyAccessibilityService.GuiActionOutcome.Ok ->
        AndroidToolResult(status = "ok", output = res.output)
      is BokyAccessibilityService.GuiActionOutcome.Error ->
        fail(res.code, res.message)
    }
  }

  suspend fun keyboard(
    args: JsonObject,
    activeCapabilities: Set<AndroidCapability>,
  ): AndroidToolResult {
    val (service, err) = requireService(activeCapabilities)
    if (service == null) return err!!
    val action = str(args, "action") ?: return fail("invalid_params", "action is required")
    val text = (args["text"] as? JsonPrimitive)?.takeIf { it.isString }?.content
    val key = str(args, "key")
    val keys =
      (args["keys"] as? JsonArray)?.mapNotNull {
        (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull
      }
    val timeoutMs = timeoutArg(args)
    return when (val res = service.performKeyboard(action, text, key, keys, timeoutMs)) {
      is BokyAccessibilityService.GuiActionOutcome.Ok ->
        AndroidToolResult(status = "ok", output = res.output)
      is BokyAccessibilityService.GuiActionOutcome.Error ->
        fail(res.code, res.message)
    }
  }

  private fun timeoutArg(args: JsonObject): Long =
    (long(args, "timeoutMs") ?: 15_000L).coerceIn(1000L, 120_000L)

  private fun str(obj: JsonObject, key: String): String? =
    (obj[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf { it.isNotEmpty() }

  private fun int(obj: JsonObject, key: String): Int? =
    (obj[key] as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull

  private fun long(obj: JsonObject, key: String): Long? =
    (obj[key] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull
}
