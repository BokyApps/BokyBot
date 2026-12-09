package dev.bokybot.app.node.accessibility

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Path
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PersistableBundle
import android.provider.Settings
import android.util.DisplayMetrics
import android.view.Display
import android.view.View
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import dev.bokybot.app.node.SensitiveAppGuard
import dev.bokybot.app.node.WindowGuardInfo
import java.io.ByteArrayOutputStream
import java.util.Collections
import java.util.IdentityHashMap
import java.util.Locale
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import kotlin.coroutines.resume
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Accessibility bridge for Level 4 GUI automation (`gui_windows`, `gui_screenshot`,
 * `gui_mouse`, `gui_keyboard`).
 *
 * Enforces SEC-40 fail-closed guards before inspecting trees, capturing screenshots,
 * or dispatching gestures/input. Never leaks denied app names or window titles.
 */
class BokyAccessibilityService : AccessibilityService() {
  sealed interface GuiWindowsOutcome {
    data class Ok(val output: String) : GuiWindowsOutcome
    data class Error(val code: String, val message: String) : GuiWindowsOutcome
  }

  sealed interface GuiScreenshotOutcome {
    data class Ok(
      val pngBytes: ByteArray,
      val width: Int,
      val height: Int,
      val displayName: String,
    ) : GuiScreenshotOutcome

    data class Error(val code: String, val message: String) : GuiScreenshotOutcome
  }

  sealed interface GuiActionOutcome {
    data class Ok(val output: String) : GuiActionOutcome
    data class Error(val code: String, val message: String) : GuiActionOutcome
  }

  private val screenshotExecutor: ExecutorService = Executors.newSingleThreadExecutor()
  private val mainHandler = Handler(Looper.getMainLooper())

  override fun onServiceConnected() {
    super.onServiceConnected()
    activeInstance = this
    _connected.value = true
  }

  override fun onAccessibilityEvent(event: AccessibilityEvent?) {
    // Inspection is performed on demand when a GUI tool call runs.
  }

  override fun onInterrupt() {
    // No ongoing speech/feedback queue to interrupt.
  }

  override fun onUnbind(intent: Intent?): Boolean {
    if (activeInstance === this) {
      activeInstance = null
      _connected.value = false
    }
    return super.onUnbind(intent)
  }

  override fun onDestroy() {
    if (activeInstance === this) {
      activeInstance = null
      _connected.value = false
    }
    screenshotExecutor.shutdownNow()
    super.onDestroy()
  }

  /**
   * SEC-40 active window guard. Returns [SensitiveAppGuard.REFUSAL_PROTECTED_WINDOW] if ANY
   * visible or active window is protected (denied package/title, inaccessible application root,
   * or API 34+ `isAccessibilityDataSensitive`). Returns `null` when safe to proceed.
   */
  fun inspectActiveWindowGuard(): String? {
    val visibleWindows = runCatching { windows }.getOrNull().orEmpty()
    val activeRoot = runCatching { rootInActiveWindow }.getOrNull()
    try {
      for (window in visibleWindows) {
        if (isWindowProtected(window)) {
          return SensitiveAppGuard.REFUSAL_PROTECTED_WINDOW
        }
      }
      if (activeRoot != null && isNodeOrRootProtected(activeRoot, title = "")) {
        return SensitiveAppGuard.REFUSAL_PROTECTED_WINDOW
      }
      return null
    } finally {
      safeRecycle(activeRoot)
    }
  }

  suspend fun listWindowsAndTree(timeoutMs: Long = 15_000L): GuiWindowsOutcome {
    val effectiveTimeout = timeoutMs.coerceIn(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS)
    val result =
      withTimeoutOrNull(effectiveTimeout) {
        withContext(Dispatchers.Default) {
          buildWindowsAndTreeOutput()
        }
      }
    return result
      ?: GuiWindowsOutcome.Error("timeout", "gui_windows: timed out after ${effectiveTimeout}ms")
  }

  suspend fun captureScreenshotPng(timeoutMs: Long = 15_000L): GuiScreenshotOutcome {
    inspectActiveWindowGuard()?.let { refusal ->
      return GuiScreenshotOutcome.Error("gui_protected_app", refusal)
    }
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
      return GuiScreenshotOutcome.Error(
        "unsupported",
        "gui_screenshot via Accessibility requires Android 11+ (API 30); use Shizuku on older Android",
      )
    }

    val effectiveTimeout = timeoutMs.coerceIn(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS)
    val captureResult =
      withTimeoutOrNull(effectiveTimeout) {
        suspendCancellableCoroutine<CaptureResult> { cont ->
          takeScreenshot(
            Display.DEFAULT_DISPLAY,
            screenshotExecutor,
            object : TakeScreenshotCallback {
              override fun onSuccess(screenshot: ScreenshotResult) {
                val buffer = screenshot.hardwareBuffer
                var wrapped: Bitmap? = null
                var software: Bitmap? = null
                try {
                  wrapped = Bitmap.wrapHardwareBuffer(buffer, screenshot.colorSpace)
                  if (wrapped == null) {
                    if (cont.isActive) {
                      cont.resume(
                        CaptureResult.Failure("gui_error", "gui_screenshot: failed to wrap hardware buffer"),
                      )
                    }
                    return
                  }
                  software = wrapped.copy(Bitmap.Config.ARGB_8888, false)
                  if (software == null) {
                    if (cont.isActive) {
                      cont.resume(
                        CaptureResult.Failure("gui_error", "gui_screenshot: failed converting screenshot bitmap"),
                      )
                    }
                    return
                  }
                  if (cont.isActive) {
                    val bitmap = software
                    software = null
                    cont.resume(CaptureResult.Success(bitmap))
                  }
                } catch (e: Exception) {
                  if (cont.isActive) {
                    cont.resume(
                      CaptureResult.Failure(
                        "gui_error",
                        "gui_screenshot: ${cleanText(e.message.orEmpty(), 160).ifEmpty { "capture failed" }}",
                      ),
                    )
                  }
                } finally {
                  software?.recycle()
                  wrapped?.recycle()
                  runCatching { buffer.close() }
                }
              }

              override fun onFailure(errorCode: Int) {
                if (!cont.isActive) return
                val failure =
                  when (errorCode) {
                    ERROR_TAKE_SCREENSHOT_SECURE_WINDOW ->
                      CaptureResult.Failure("gui_protected_app", SensitiveAppGuard.REFUSAL_PROTECTED_WINDOW)
                    ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT ->
                      CaptureResult.Failure(
                        "rate_limited",
                        "gui_screenshot: screenshot requested too quickly; wait a moment and retry",
                      )
                    ERROR_TAKE_SCREENSHOT_NO_ACCESSIBILITY_ACCESS ->
                      CaptureResult.Failure(
                        "accessibility_unavailable",
                        "gui_screenshot: accessibility screenshot capability unavailable",
                      )
                    else ->
                      CaptureResult.Failure(
                        "gui_error",
                        "gui_screenshot: system screenshot failed (error $errorCode)",
                      )
                  }
                cont.resume(failure)
              }
            },
          )
        }
      } ?: return GuiScreenshotOutcome.Error("timeout", "gui_screenshot: timed out after ${effectiveTimeout}ms")

    val bitmap =
      when (captureResult) {
        is CaptureResult.Failure ->
          return GuiScreenshotOutcome.Error(captureResult.code, captureResult.message)
        is CaptureResult.Success -> captureResult.bitmap
      }

    // Re-check SEC-40 after capture to close any window-switch race during capture.
    inspectActiveWindowGuard()?.let { refusal ->
      bitmap.recycle()
      return GuiScreenshotOutcome.Error("gui_protected_app", refusal)
    }

    return withContext(Dispatchers.Default) {
      encodePngWithinBudget(bitmap)
    }
  }

  suspend fun performMouse(
    action: String,
    x: Int? = null,
    y: Int? = null,
    toX: Int? = null,
    toY: Int? = null,
    dx: Int? = null,
    dy: Int? = null,
    durationMs: Long? = null,
    timeoutMs: Long = 15_000L,
  ): GuiActionOutcome {
    inspectActiveWindowGuard()?.let { refusal ->
      return GuiActionOutcome.Error("gui_protected_app", refusal)
    }

    val effectiveTimeout = timeoutMs.coerceIn(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS)
    val (screenW, screenH) = displayDimensions()
    val maxX = maxOf(0, screenW - 1)
    val maxY = maxOf(0, screenH - 1)

    fun validatePoint(px: Int?, py: Int?, label: String): GuiActionOutcome.Error? {
      if (px == null || py == null) {
        return GuiActionOutcome.Error("missing_coordinates", "$label: x and y are required")
      }
      if (screenW > 0 && screenH > 0 && (px !in 0 until screenW || py !in 0 until screenH)) {
        return GuiActionOutcome.Error(
          "out_of_bounds",
          "$label: ($px, $py) is outside display bounds (${screenW}x${screenH})",
        )
      }
      return null
    }

    return when (action) {
      "move" -> {
        validatePoint(x, y, "move")?.let { return it }
        GuiActionOutcome.Ok("positioned pointer at ($x, $y)")
      }

      "click" -> {
        validatePoint(x, y, "click")?.let { return it }
        val gesture = singleTapGesture(x!!, y!!, 50L)
        dispatchGestureAwait(gesture, effectiveTimeout, "clicked at ($x, $y)")
      }

      "double_click" -> {
        validatePoint(x, y, "double_click")?.let { return it }
        val first = dispatchGestureAwait(singleTapGesture(x!!, y!!, 50L), effectiveTimeout, "tap1")
        if (first is GuiActionOutcome.Error) return first
        delay(60L)
        inspectActiveWindowGuard()?.let { refusal ->
          return GuiActionOutcome.Error("gui_protected_app", refusal)
        }
        dispatchGestureAwait(singleTapGesture(x, y, 50L), effectiveTimeout, "double-clicked at ($x, $y)")
      }

      "right_click" -> {
        validatePoint(x, y, "right_click")?.let { return it }
        val holdMs = (durationMs ?: 600L).coerceIn(550L, MAX_GESTURE_MS)
        val gesture = singleTapGesture(x!!, y!!, holdMs)
        dispatchGestureAwait(gesture, effectiveTimeout, "long-pressed at ($x, $y)")
      }

      "drag" -> {
        validatePoint(x, y, "drag start")?.let { return it }
        if (toX == null || toY == null) {
          return GuiActionOutcome.Error("missing_target", "toX/toY: drag needs a destination")
        }
        validatePoint(toX, toY, "drag target")?.let { return it }
        val dur = (durationMs ?: 300L).coerceIn(50L, MAX_GESTURE_MS)
        val path =
          Path().apply {
            moveTo(x!!.toFloat(), y!!.toFloat())
            lineTo(toX.toFloat(), toY.toFloat())
          }
        val gesture =
          GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0L, dur))
            .build()
        dispatchGestureAwait(gesture, effectiveTimeout, "dragged from ($x, $y) to ($toX, $toY)")
      }

      "scroll" -> {
        if (dx == null && dy == null) {
          return GuiActionOutcome.Error("missing_delta", "dx/dy: scroll needs at least one delta")
        }
        if (x != null || y != null) {
          validatePoint(x, y, "scroll anchor")?.let { return it }
        }
        val startX = (x ?: (screenW / 2)).coerceIn(0, maxX)
        val startY = (y ?: (screenH / 2)).coerceIn(0, maxY)
        val deltaX = dx ?: 0
        val deltaY = dy ?: 0
        val endX = (startX - deltaX).coerceIn(0, maxX)
        val endY = (startY - deltaY).coerceIn(0, maxY)
        if (startX == endX && startY == endY) {
          return GuiActionOutcome.Ok("scrolled by ($deltaX, $deltaY)")
        }
        val dur = (durationMs ?: 250L).coerceIn(50L, MAX_GESTURE_MS)
        val path =
          Path().apply {
            moveTo(startX.toFloat(), startY.toFloat())
            lineTo(endX.toFloat(), endY.toFloat())
          }
        val gesture =
          GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0L, dur))
            .build()
        dispatchGestureAwait(gesture, effectiveTimeout, "scrolled by ($deltaX, $deltaY)")
      }

      else -> GuiActionOutcome.Error("invalid_params", "gui_mouse: unknown action '${cleanText(action, 32)}'")
    }
  }

  suspend fun performKeyboard(
    action: String,
    text: String? = null,
    key: String? = null,
    keys: List<String>? = null,
    timeoutMs: Long = 15_000L,
  ): GuiActionOutcome {
    inspectActiveWindowGuard()?.let { refusal ->
      return GuiActionOutcome.Error("gui_protected_app", refusal)
    }

    val effectiveTimeout = timeoutMs.coerceIn(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS)
    val result =
      withTimeoutOrNull(effectiveTimeout) {
        withContext(Dispatchers.Default) {
          executeKeyboardAction(action, text, key, keys)
        }
      }
    return result
      ?: GuiActionOutcome.Error("timeout", "gui_keyboard: timed out after ${effectiveTimeout}ms")
  }

  // ── Internal helpers ──────────────────────────────────────────────────────────────

  private suspend fun executeKeyboardAction(
    action: String,
    text: String?,
    key: String?,
    keys: List<String>?,
  ): GuiActionOutcome {
    return when (action) {
      "type" -> {
        if (text.isNullOrEmpty()) {
          return GuiActionOutcome.Error("missing_text", "text: required to type")
        }
        if (text.length > MAX_TYPE_CHARS) {
          return GuiActionOutcome.Error("too_large", "text: exceeds $MAX_TYPE_CHARS characters")
        }
        val target = findEditableTarget()
          ?: return GuiActionOutcome.Error(
            "no_focused_input",
            "gui_keyboard: no focused or visible editable field found",
          )
        try {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE &&
            target.isAccessibilityDataSensitive
          ) {
            return GuiActionOutcome.Error("gui_protected_app", SensitiveAppGuard.REFUSAL_PROTECTED_WINDOW)
          }
          val setBundle =
            Bundle().apply {
              putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
            }
          var ok = target.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, setBundle)
          if (!ok) {
            ok = pasteViaClipboard(target, text)
          }
          if (!ok) {
            GuiActionOutcome.Error("gui_error", "gui_keyboard: target field rejected text input")
          } else {
            val charCount = text.codePointCount(0, text.length)
            GuiActionOutcome.Ok("typed $charCount characters")
          }
        } finally {
          safeRecycle(target)
        }
      }

      "press" -> {
        if (key.isNullOrBlank()) {
          return GuiActionOutcome.Error("missing_key", "key: required to press")
        }
        pressSingleKey(key.trim().lowercase(Locale.ROOT))
      }

      "hotkey" -> {
        if (keys.isNullOrEmpty()) {
          return GuiActionOutcome.Error("missing_keys", "keys: required for a hotkey")
        }
        pressHotkey(keys.map { it.trim().lowercase(Locale.ROOT) })
      }

      else -> GuiActionOutcome.Error("invalid_params", "gui_keyboard: unknown action '${cleanText(action, 32)}'")
    }
  }

  private fun pressSingleKey(key: String): GuiActionOutcome {
    return when (key) {
      "enter", "return" -> {
        val focused = runCatching { findFocus(AccessibilityNodeInfo.FOCUS_INPUT) }.getOrNull()
        var handled = false
        try {
          if (focused != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            handled = focused.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id)
          }
        } finally {
          safeRecycle(focused)
        }
        if (!handled && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          handled = performGlobalAction(GLOBAL_ACTION_DPAD_CENTER)
        }
        if (handled) {
          GuiActionOutcome.Ok("pressed enter")
        } else {
          GuiActionOutcome.Error("gui_error", "gui_keyboard: unable to send enter to focused element")
        }
      }

      "back", "escape", "esc" -> globalKeyOutcome(GLOBAL_ACTION_BACK, key)
      "home" -> globalKeyOutcome(GLOBAL_ACTION_HOME, "home")
      "recents", "overview", "appswitch" -> globalKeyOutcome(GLOBAL_ACTION_RECENTS, key)
      "notifications" -> globalKeyOutcome(GLOBAL_ACTION_NOTIFICATIONS, "notifications")
      "quick_settings" -> globalKeyOutcome(GLOBAL_ACTION_QUICK_SETTINGS, "quick_settings")

      "up", "arrowup", "dpad_up" -> dpadGlobalOutcome(GLOBAL_ACTION_DPAD_UP, key)
      "down", "arrowdown", "dpad_down" -> dpadGlobalOutcome(GLOBAL_ACTION_DPAD_DOWN, key)
      "left", "arrowleft", "dpad_left" -> dpadGlobalOutcome(GLOBAL_ACTION_DPAD_LEFT, key)
      "right", "arrowright", "dpad_right" -> dpadGlobalOutcome(GLOBAL_ACTION_DPAD_RIGHT, key)
      "center", "dpad_center" -> dpadGlobalOutcome(GLOBAL_ACTION_DPAD_CENTER, key)

      "tab" -> {
        val focused =
          runCatching { findFocus(AccessibilityNodeInfo.FOCUS_INPUT) }.getOrNull()
            ?: runCatching { findFocus(AccessibilityNodeInfo.FOCUS_ACCESSIBILITY) }.getOrNull()
        val next =
          try {
            focused?.focusSearch(View.FOCUS_FORWARD)
          } finally {
            safeRecycle(focused)
          }
        try {
          if (next != null && next.performAction(AccessibilityNodeInfo.ACTION_FOCUS)) {
            GuiActionOutcome.Ok("pressed tab")
          } else {
            GuiActionOutcome.Error("gui_error", "gui_keyboard: no next focusable element for tab")
          }
        } finally {
          safeRecycle(next)
        }
      }

      else ->
        GuiActionOutcome.Error(
          "unsupported_key",
          "gui_keyboard: key '${cleanText(key, 32)}' is not supported on Android Accessibility",
        )
    }
  }

  private fun pressHotkey(chord: List<String>): GuiActionOutcome {
    if (chord.size == 1) {
      return pressSingleKey(chord.first())
    }
    val hasMod = chord.any { it == "alt" || it == "meta" || it == "super" || it == "ctrl" }
    val nonMods = chord.filterNot { it == "alt" || it == "meta" || it == "super" || it == "ctrl" }
    if (hasMod && nonMods.size == 1) {
      return when (nonMods.first()) {
        "tab" -> globalKeyOutcome(GLOBAL_ACTION_RECENTS, chord.joinToString("+"))
        "left", "backspace" -> globalKeyOutcome(GLOBAL_ACTION_BACK, chord.joinToString("+"))
        "h", "enter" -> globalKeyOutcome(GLOBAL_ACTION_HOME, chord.joinToString("+"))
        "n" -> globalKeyOutcome(GLOBAL_ACTION_NOTIFICATIONS, chord.joinToString("+"))
        "q" -> globalKeyOutcome(GLOBAL_ACTION_QUICK_SETTINGS, chord.joinToString("+"))
        else ->
          GuiActionOutcome.Error(
            "unsupported_key",
            "gui_keyboard: hotkey '${cleanText(chord.joinToString("+"), 48)}' is not supported on Android Accessibility",
          )
      }
    }
    return GuiActionOutcome.Error(
      "unsupported_key",
      "gui_keyboard: hotkey '${cleanText(chord.joinToString("+"), 48)}' is not supported on Android Accessibility",
    )
  }

  private fun globalKeyOutcome(actionId: Int, label: String): GuiActionOutcome {
    return if (performGlobalAction(actionId)) {
      GuiActionOutcome.Ok("pressed ${cleanText(label, 48)}")
    } else {
      GuiActionOutcome.Error("gui_error", "gui_keyboard: system rejected action '${cleanText(label, 48)}'")
    }
  }

  private fun dpadGlobalOutcome(actionId: Int, label: String): GuiActionOutcome {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
      return GuiActionOutcome.Error(
        "unsupported_key",
        "gui_keyboard: key '${cleanText(label, 32)}' requires Android 13+ (API 33)",
      )
    }
    return globalKeyOutcome(actionId, label)
  }

  private suspend fun pasteViaClipboard(target: AccessibilityNodeInfo, text: String): Boolean {
    return withContext(Dispatchers.Main) {
      val cm = getSystemService(ClipboardManager::class.java) ?: return@withContext false
      val clip = ClipData.newPlainText("input", text)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        clip.description.extras =
          PersistableBundle().apply {
            putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
          }
      }
      runCatching { cm.setPrimaryClip(clip) }.onFailure { return@withContext false }
      val pasted = target.performAction(AccessibilityNodeInfo.ACTION_PASTE)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        runCatching { cm.clearPrimaryClip() }
      } else {
        runCatching { cm.setPrimaryClip(ClipData.newPlainText("", "")) }
      }
      pasted
    }
  }

  private fun findEditableTarget(): AccessibilityNodeInfo? {
    val focused = runCatching { findFocus(AccessibilityNodeInfo.FOCUS_INPUT) }.getOrNull()
    if (focused != null) {
      if (focused.isEditable) return focused
      safeRecycle(focused)
    }
    val root = runCatching { rootInActiveWindow }.getOrNull() ?: return null
    val queue = ArrayDeque<AccessibilityNodeInfo>()
    val visitedNodes = Collections.newSetFromMap(IdentityHashMap<AccessibilityNodeInfo, Boolean>())
    var firstVisibleEditable: AccessibilityNodeInfo? = null
    queue.add(root)
    visitedNodes.add(root)
    var scanned = 0
    try {
      while (queue.isNotEmpty() && scanned < MAX_GUARD_NODES) {
        val node = queue.removeFirst()
        scanned++
        if (node.isEditable && node.isFocused) {
          visitedNodes.remove(node)
          return node
        }
        if (firstVisibleEditable == null && node.isEditable && node.isVisibleToUser) {
          firstVisibleEditable = node
        }
        val count = node.childCount
        for (i in 0 until count) {
          val child = node.getChild(i) ?: continue
          if (visitedNodes.add(child)) {
            queue.add(child)
          } else {
            safeRecycle(child)
          }
        }
      }
      if (firstVisibleEditable != null) {
        visitedNodes.remove(firstVisibleEditable)
      }
      return firstVisibleEditable
    } finally {
      for (node in visitedNodes) {
        safeRecycle(node)
      }
    }
  }

  private fun singleTapGesture(x: Int, y: Int, durationMs: Long): GestureDescription {
    val path = Path().apply { moveTo(x.toFloat(), y.toFloat()) }
    return GestureDescription.Builder()
      .addStroke(GestureDescription.StrokeDescription(path, 0L, durationMs))
      .build()
  }

  private suspend fun dispatchGestureAwait(
    gesture: GestureDescription,
    timeoutMs: Long,
    successMessage: String,
  ): GuiActionOutcome {
    val outcome =
      withTimeoutOrNull(timeoutMs) {
        suspendCancellableCoroutine<Boolean> { cont ->
          val dispatched =
            dispatchGesture(
              gesture,
              object : GestureResultCallback() {
                override fun onCompleted(gestureDescription: GestureDescription?) {
                  if (cont.isActive) cont.resume(true)
                }

                override fun onCancelled(gestureDescription: GestureDescription?) {
                  if (cont.isActive) cont.resume(false)
                }
              },
              mainHandler,
            )
          if (!dispatched && cont.isActive) {
            cont.resume(false)
          }
        }
      }
    return when (outcome) {
      true -> GuiActionOutcome.Ok(successMessage)
      false -> GuiActionOutcome.Error("gesture_cancelled", "gui_mouse: gesture was cancelled or rejected")
      null -> GuiActionOutcome.Error("timeout", "gui_mouse: gesture timed out after ${timeoutMs}ms")
    }
  }

  private fun encodePngWithinBudget(initialBitmap: Bitmap): GuiScreenshotOutcome {
    var current = initialBitmap
    try {
      while (true) {
        val baos = ByteArrayOutputStream()
        if (!current.compress(Bitmap.CompressFormat.PNG, 100, baos)) {
          return GuiScreenshotOutcome.Error("gui_error", "gui_screenshot: failed compressing bitmap to PNG")
        }
        val bytes = baos.toByteArray()
        if (bytes.size <= MAX_PNG_BYTES) {
          return GuiScreenshotOutcome.Ok(
            pngBytes = bytes,
            width = current.width,
            height = current.height,
            displayName = "default",
          )
        }
        val nextW = (current.width * 0.75f).toInt()
        val nextH = (current.height * 0.75f).toInt()
        if (nextW < 64 || nextH < 64) {
          return GuiScreenshotOutcome.Error(
            "too_large",
            "gui_screenshot: PNG exceeds 5 MiB limit even after scaling",
          )
        }
        val scaled = Bitmap.createScaledBitmap(current, nextW, nextH, true)
        if (current !== initialBitmap) {
          current.recycle()
        }
        current = scaled
      }
    } finally {
      if (current !== initialBitmap) {
        current.recycle()
      }
      initialBitmap.recycle()
    }
  }

  private fun buildWindowsAndTreeOutput(): GuiWindowsOutcome {
    val (width, height) = displayDimensions()
    val visibleWindows = runCatching { windows }.getOrNull().orEmpty()
    val out = StringBuilder()
    out.append("Display: ${width}x${height}\n")
    out.append("Windows:\n")

    if (visibleWindows.isEmpty()) {
      out.append("- (no interactive windows reported)\n")
    } else {
      for (window in visibleWindows.take(MAX_LISTED_WINDOWS)) {
        if (isWindowProtected(window)) {
          out.append("- (protected app: title hidden, not controllable)\n")
          continue
        }
        val root = runCatching { window.root }.getOrNull()
        val pkg =
          try {
            cleanText(root?.packageName?.toString().orEmpty(), 120).ifEmpty { "unknown" }
          } finally {
            safeRecycle(root)
          }
        val title = cleanText(window.title?.toString().orEmpty(), 200)
        val bounds = Rect().also { window.getBoundsInScreen(it) }
        val flags =
          buildList {
            if (window.isActive) add("active")
            if (window.isFocused) add("focused")
            if (window.isInPictureInPictureMode) add("pip")
          }
        out.append("- [${windowTypeLabel(window.type)}] $pkg")
        if (title.isNotEmpty()) out.append(" — \"$title\"")
        out.append(" [${bounds.left},${bounds.top},${bounds.right},${bounds.bottom}]")
        if (flags.isNotEmpty()) out.append(" (${flags.joinToString(",")})")
        out.append('\n')
      }
    }

    val activeWindow =
      visibleWindows.firstOrNull { it.isActive } ?: visibleWindows.firstOrNull { it.isFocused }
    val activeRoot = runCatching { rootInActiveWindow }.getOrNull()
    try {
      val activeProtected =
        (activeWindow != null && isWindowProtected(activeWindow)) ||
          (activeRoot != null &&
            isNodeOrRootProtected(activeRoot, activeWindow?.title?.toString().orEmpty()))
      if (activeProtected) {
        out.append("\nActive tree: (omitted — protected window is active)")
      } else if (activeRoot != null) {
        out.append("\nActive tree:\n")
        val counter = TreeBudget()
        appendNodeTree(activeRoot, depth = 0, out = out, budget = counter)
      }
    } finally {
      safeRecycle(activeRoot)
    }

    return GuiWindowsOutcome.Ok(out.toString().trimEnd())
  }

  private class TreeBudget {
    var nodes: Int = 0
  }

  private fun appendNodeTree(
    node: AccessibilityNodeInfo,
    depth: Int,
    out: StringBuilder,
    budget: TreeBudget,
  ) {
    if (depth > MAX_TREE_DEPTH || budget.nodes >= MAX_TREE_NODES || out.length >= MAX_TREE_CHARS) {
      return
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE &&
      node.isAccessibilityDataSensitive
    ) {
      out.append("  ".repeat(depth)).append("[protected node omitted]\n")
      return
    }
    budget.nodes++

    val rect = Rect().also { node.getBoundsInScreen(it) }
    val classShort =
      cleanText(node.className?.toString().orEmpty(), 80)
        .substringAfterLast('.')
        .ifEmpty { "View" }
    val viewId =
      node.viewIdResourceName
        ?.substringAfterLast('/')
        ?.let { cleanText(it, 60) }
        ?.takeIf { it.isNotEmpty() }

    val textVal =
      if (node.isPassword) {
        "***"
      } else {
        cleanText(node.text?.toString().orEmpty(), 120)
      }
    val descVal =
      if (node.isPassword) {
        ""
      } else {
        cleanText(node.contentDescription?.toString().orEmpty(), 120)
      }

    val flags =
      buildList {
        if (node.isClickable) add("clickable")
        if (node.isEditable) add("editable")
        if (node.isScrollable) add("scrollable")
        if (node.isFocused) add("focused")
      }

    out.append("  ".repeat(depth))
    out.append(classShort)
    if (viewId != null) out.append(" #$viewId")
    out.append(" [${rect.left},${rect.top},${rect.right},${rect.bottom}]")
    if (textVal.isNotEmpty()) out.append(" text=\"$textVal\"")
    if (descVal.isNotEmpty()) out.append(" desc=\"$descVal\"")
    if (flags.isNotEmpty()) out.append(" (${flags.joinToString(",")})")
    out.append('\n')

    val count = node.childCount
    for (i in 0 until count) {
      if (budget.nodes >= MAX_TREE_NODES || out.length >= MAX_TREE_CHARS) break
      val child = node.getChild(i) ?: continue
      try {
        appendNodeTree(child, depth + 1, out, budget)
      } finally {
        safeRecycle(child)
      }
    }
  }

  private fun isWindowProtected(window: AccessibilityWindowInfo): Boolean {
    val title = window.title?.toString().orEmpty()
    val root = runCatching { window.root }.getOrNull()
    try {
      if (root == null) {
        val bounds = Rect().also { window.getBoundsInScreen(it) }
        if (window.type == AccessibilityWindowInfo.TYPE_APPLICATION && !bounds.isEmpty) {
          return true
        }
        return title.isNotBlank() &&
          SensitiveAppGuard.windowIsProtected(WindowGuardInfo(app = "system", title = title))
      }
      return isNodeOrRootProtected(root, title)
    } finally {
      safeRecycle(root)
    }
  }

  private fun isNodeOrRootProtected(root: AccessibilityNodeInfo, title: String): Boolean {
    val pkg = root.packageName?.toString().orEmpty()
    val sensitive = hasSensitiveAccessibilityData(root)
    return SensitiveAppGuard.windowIsProtected(
      WindowGuardInfo(
        app = pkg,
        title = title,
        isSecureFlag = false,
        isAccessibilityDataSensitive = sensitive,
      ),
    )
  }

  private fun hasSensitiveAccessibilityData(root: AccessibilityNodeInfo): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      return false
    }
    if (root.isAccessibilityDataSensitive) return true
    val queue = ArrayDeque<AccessibilityNodeInfo>()
    val visited = Collections.newSetFromMap(IdentityHashMap<AccessibilityNodeInfo, Boolean>())
    queue.add(root)
    visited.add(root)
    var scanned = 0
    try {
      while (queue.isNotEmpty() && scanned < MAX_GUARD_NODES) {
        val current = queue.removeFirst()
        scanned++
        if (current !== root && current.isAccessibilityDataSensitive) {
          return true
        }
        val count = current.childCount
        for (i in 0 until count) {
          val child = current.getChild(i) ?: continue
          if (visited.add(child)) {
            queue.add(child)
          }
        }
      }
      return false
    } finally {
      for (node in visited) {
        if (node !== root) {
          safeRecycle(node)
        }
      }
    }
  }

  private fun displayDimensions(): Pair<Int, Int> {
    val wm = getSystemService(WindowManager::class.java)
    if (wm != null) {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        val bounds = wm.maximumWindowMetrics.bounds
        if (bounds.width() > 0 && bounds.height() > 0) {
          return bounds.width() to bounds.height()
        }
      } else {
        val metrics = DisplayMetrics()
        @Suppress("DEPRECATION")
        wm.defaultDisplay?.getRealMetrics(metrics)
        if (metrics.widthPixels > 0 && metrics.heightPixels > 0) {
          return metrics.widthPixels to metrics.heightPixels
        }
      }
    }
    val dm = resources.displayMetrics
    return dm.widthPixels to dm.heightPixels
  }

  private fun windowTypeLabel(type: Int): String =
    when (type) {
      AccessibilityWindowInfo.TYPE_APPLICATION -> "app"
      AccessibilityWindowInfo.TYPE_INPUT_METHOD -> "ime"
      AccessibilityWindowInfo.TYPE_SYSTEM -> "system"
      AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY -> "a11y_overlay"
      AccessibilityWindowInfo.TYPE_SPLIT_SCREEN_DIVIDER -> "divider"
      AccessibilityWindowInfo.TYPE_MAGNIFICATION_OVERLAY -> "magnification"
      else -> "window($type)"
    }

  private fun safeRecycle(node: AccessibilityNodeInfo?) {
    if (node == null) return
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
      @Suppress("DEPRECATION")
      runCatching { node.recycle() }
    }
  }

  private sealed interface CaptureResult {
    data class Success(val bitmap: Bitmap) : CaptureResult
    data class Failure(val code: String, val message: String) : CaptureResult
  }

  companion object {
    private const val MIN_TIMEOUT_MS = 500L
    private const val MAX_TIMEOUT_MS = 120_000L
    private const val MAX_GESTURE_MS = 10_000L
    private const val MAX_TYPE_CHARS = 32_768
    private const val MAX_PNG_BYTES = 5 * 1024 * 1024
    private const val MAX_GUARD_NODES = 250
    private const val MAX_LISTED_WINDOWS = 64
    private const val MAX_TREE_DEPTH = 20
    private const val MAX_TREE_NODES = 300
    private const val MAX_TREE_CHARS = 60_000

    @Volatile private var activeInstance: BokyAccessibilityService? = null

    private val _connected = MutableStateFlow(false)
    val connected: StateFlow<Boolean> = _connected.asStateFlow()

    fun currentOrNull(): BokyAccessibilityService? = activeInstance

    fun isServiceEnabled(context: Context): Boolean {
      if (activeInstance != null && _connected.value) return true
      val enabled =
        Settings.Secure.getInt(
          context.contentResolver,
          Settings.Secure.ACCESSIBILITY_ENABLED,
          0,
        ) == 1
      if (!enabled) return false
      val raw =
        Settings.Secure.getString(
          context.contentResolver,
          Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES,
        ) ?: return false
      val expected = ComponentName(context, BokyAccessibilityService::class.java)
      val expectedShort = expected.flattenToShortString()
      val expectedFull = expected.flattenToString()
      return raw.split(':').any { entry ->
        val trimmed = entry.trim()
        trimmed.equals(expectedFull, ignoreCase = true) ||
          trimmed.equals(expectedShort, ignoreCase = true) ||
          ComponentName.unflattenFromString(trimmed) == expected
      }
    }

    private fun cleanText(raw: String, maxLen: Int): String {
      if (raw.isEmpty()) return ""
      val sb = StringBuilder(minOf(raw.length, maxLen))
      var i = 0
      while (i < raw.length && sb.length < maxLen) {
        val cp = raw.codePointAt(i)
        val charCount = Character.charCount(cp)
        val isBidiOrControl =
          cp <= 0x1f ||
            cp in 0x7f..0x9f ||
            cp == 0x061c ||
            cp == 0x200e ||
            cp == 0x200f ||
            cp == 0x2028 ||
            cp == 0x2029 ||
            cp in 0x202a..0x202e ||
            cp in 0x2066..0x2069
        if (!isBidiOrControl) {
          sb.appendCodePoint(cp)
        } else if (cp == '\n'.code || cp == '\r'.code || cp == '\t'.code) {
          if (sb.isNotEmpty() && sb[sb.length - 1] != ' ') {
            sb.append(' ')
          }
        }
        i += charCount
      }
      return sb.toString().trim()
    }
  }
}
