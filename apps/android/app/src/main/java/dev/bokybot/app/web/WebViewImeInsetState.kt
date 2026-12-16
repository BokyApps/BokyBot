package dev.bokybot.app.web

/**
 * Pixel padding applied to the native container hosting the Hub [android.webkit.WebView].
 *
 * Keeping the value immutable lets the container skip redundant `setPadding` / `requestLayout`
 * calls whenever insets are unchanged.
 */
data class WebViewPadding(
  val left: Int = 0,
  val top: Int = 0,
  val right: Int = 0,
  val bottom: Int = 0,
)

/**
 * Pure state machine for WebView system-bar and soft-keyboard (IME) insets.
 *
 * On Android 11+ (API 30+) edge-to-edge windows dispatch IME animation progress on every VSync
 * frame (60–120 Hz). Applying animated IME padding directly to a [android.webkit.WebView] (for
 * example via Compose `WindowInsets.safeDrawing`) forces Chromium to resize its compositor
 * surface and reflow the entire chat DOM 20–40 times per keyboard open/close, causing visible
 * stutter.
 *
 * Instead, this state machine applies the final target IME height **once** per transition (when
 * `onApplyWindowInsets` arrives with the target insets right after `onPrepare`, or on `onStart`
 * if a stale dispatch intervened), ignores intermediate mid-flight updates while the keyboard
 * slides at native SurfaceFlinger frame rate, recovers cleanly from API 30 aborted animations or
 * view detaches, and reconciles with actual root insets in `onEnd` so cancelled interactive
 * swipe-to-dismiss gestures always land on the exact final height.
 */
class WebViewImeInsetState {
  private var barsLeft = 0
  private var barsTop = 0
  private var barsRight = 0
  private var barsBottom = 0
  private var imeBottom = 0
  private var preparedCount = 0
  private var runningCount = 0
  private var awaitingTargetInsets = false

  val padding: WebViewPadding
    get() =
      WebViewPadding(
        left = barsLeft,
        top = barsTop,
        right = barsRight,
        bottom = maxOf(barsBottom, imeBottom),
      )

  val isAnimatingIme: Boolean
    get() = preparedCount > 0 || runningCount > 0

  val hasPendingPrepare: Boolean
    get() = preparedCount > 0

  /** Called from `WindowInsetsAnimationCompat.Callback.onPrepare` for IME animations only. */
  fun onPrepareImeAnimation() {
    preparedCount += 1
    awaitingTargetInsets = true
  }

  /**
   * Called from `OnApplyWindowInsetsListener.onApplyWindowInsets`.
   *
   * System-bar and cutout insets always update immediately. The IME bottom inset updates once
   * when settled (not animating) or on the target-inset dispatch immediately following
   * `onPrepareImeAnimation`; spurious intermediate dispatches while the IME is animating are
   * ignored so the WebView is never resized mid-flight.
   */
  fun onApplyWindowInsets(
    barsLeft: Int,
    barsTop: Int,
    barsRight: Int,
    barsBottom: Int,
    imeBottom: Int,
  ): WebViewPadding {
    this.barsLeft = barsLeft.coerceAtLeast(0)
    this.barsTop = barsTop.coerceAtLeast(0)
    this.barsRight = barsRight.coerceAtLeast(0)
    this.barsBottom = barsBottom.coerceAtLeast(0)

    val safeIme = imeBottom.coerceAtLeast(0)
    if (!isAnimatingIme) {
      this.imeBottom = safeIme
    } else if (awaitingTargetInsets) {
      this.imeBottom = safeIme
      awaitingTargetInsets = false
    }
    return padding
  }

  /**
   * Called from `WindowInsetsAnimationCompat.Callback.onStart` for IME animations.
   *
   * At `onStart`, root insets already reflect the target IME height. Applying
   * [targetRootImeBottom] whenever non-null guarantees we still land on the real target even if a
   * stale `onApplyWindowInsets` arrived between `onPrepare` and `onStart` (and is a no-op when
   * padding is already at the target).
   */
  fun onStartImeAnimation(targetRootImeBottom: Int? = null): WebViewPadding {
    if (preparedCount > 0) preparedCount -= 1
    runningCount += 1
    if (targetRootImeBottom != null) {
      this.imeBottom = targetRootImeBottom.coerceAtLeast(0)
    }
    awaitingTargetInsets = false
    return padding
  }

  /**
   * Workaround for an Android 11 (API 30) / OEM platform quirk where `onPrepare` and
   * `onApplyWindowInsets` fire for an IME animation that is then aborted before `onStart` (so
   * neither `onStart` nor `onEnd` is ever invoked). Clears any leaked prepared state and
   * reconciles with settled root insets when no other animation is running.
   */
  fun onAbortedPreparedAnimation(
    settledBarsLeft: Int? = null,
    settledBarsTop: Int? = null,
    settledBarsRight: Int? = null,
    settledBarsBottom: Int? = null,
    settledImeBottom: Int? = null,
  ): WebViewPadding {
    if (preparedCount == 0) return padding
    preparedCount = 0
    awaitingTargetInsets = false
    if (runningCount == 0) {
      reconcileSettled(
        settledBarsLeft,
        settledBarsTop,
        settledBarsRight,
        settledBarsBottom,
        settledImeBottom,
      )
    }
    return padding
  }

  /**
   * Called from `WindowInsetsAnimationCompat.Callback.onEnd` for IME animations.
   *
   * Once the last concurrent IME animation finishes, reconciles padding against the settled
   * root insets (covering cancelled interactive gestures or unexpected keyboard height changes).
   */
  fun onEndImeAnimation(
    settledBarsLeft: Int? = null,
    settledBarsTop: Int? = null,
    settledBarsRight: Int? = null,
    settledBarsBottom: Int? = null,
    settledImeBottom: Int? = null,
  ): WebViewPadding {
    if (runningCount > 0) {
      runningCount -= 1
    } else if (preparedCount > 0) {
      preparedCount -= 1
    }
    if (!isAnimatingIme) {
      awaitingTargetInsets = false
      reconcileSettled(
        settledBarsLeft,
        settledBarsTop,
        settledBarsRight,
        settledBarsBottom,
        settledImeBottom,
      )
    }
    return padding
  }

  /**
   * Clears in-flight animation counters (for example when the host view detaches mid-animation)
   * so future settled inset dispatches are never frozen behind a leaked counter.
   */
  fun resetAnimationState() {
    preparedCount = 0
    runningCount = 0
    awaitingTargetInsets = false
  }

  private fun reconcileSettled(
    settledBarsLeft: Int?,
    settledBarsTop: Int?,
    settledBarsRight: Int?,
    settledBarsBottom: Int?,
    settledImeBottom: Int?,
  ) {
    if (settledBarsLeft != null) this.barsLeft = settledBarsLeft.coerceAtLeast(0)
    if (settledBarsTop != null) this.barsTop = settledBarsTop.coerceAtLeast(0)
    if (settledBarsRight != null) this.barsRight = settledBarsRight.coerceAtLeast(0)
    if (settledBarsBottom != null) this.barsBottom = settledBarsBottom.coerceAtLeast(0)
    if (settledImeBottom != null) this.imeBottom = settledImeBottom.coerceAtLeast(0)
  }
}
