package dev.bokybot.app.web

import android.content.Context
import android.view.ViewGroup
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsAnimationCompat
import androidx.core.view.WindowInsetsCompat

/**
 * Native host container for the Hub [WebView] that applies system-bar, cutout, and settled
 * soft-keyboard insets directly on the View tree without per-frame Compose recompositions or
 * mid-animation WebView height thrashing.
 *
 * Using [WindowInsetsAnimationCompat.Callback.DISPATCH_MODE_STOP] keeps 60/120 Hz IME animation
 * frames out of the child WebView completely while [WebViewImeInsetState] applies the final
 * target padding at most once per keyboard open/close transition.
 */
class WebViewInsetContainer(context: Context) : FrameLayout(context) {
  private val insetState = WebViewImeInsetState()
  private var attachedWebView: WebView? = null
  private var surfaceColor: Int? = null

  /**
   * Frame-end guard for the Android 11 (API 30) / OEM quirk where `onPrepare` +
   * `onApplyWindowInsets` fire for an IME animation that aborts before `onStart` (never calling
   * `onStart` or `onEnd`). Mirrors Compose's own `InsetsListener` workaround.
   */
  private val abortedPrepareReset =
    Runnable {
      if (!insetState.hasPendingPrepare) return@Runnable
      val root = ViewCompat.getRootWindowInsets(this)
      if (root != null) {
        val bars = systemAndCutoutInsets(root)
        val ime = root.getInsets(WindowInsetsCompat.Type.ime())
        applyPadding(
          insetState.onAbortedPreparedAnimation(
            settledBarsLeft = bars.left,
            settledBarsTop = bars.top,
            settledBarsRight = bars.right,
            settledBarsBottom = bars.bottom,
            settledImeBottom = ime.bottom,
          ),
        )
      } else {
        applyPadding(insetState.onAbortedPreparedAnimation())
      }
    }

  private val imeAnimationCallback =
    object : WindowInsetsAnimationCompat.Callback(DISPATCH_MODE_STOP) {
      override fun onPrepare(animation: WindowInsetsAnimationCompat) {
        if (isImeAnimation(animation)) {
          insetState.onPrepareImeAnimation()
          scheduleAbortedPrepareGuard()
        }
      }

      override fun onStart(
        animation: WindowInsetsAnimationCompat,
        bounds: WindowInsetsAnimationCompat.BoundsCompat,
      ): WindowInsetsAnimationCompat.BoundsCompat {
        if (isImeAnimation(animation)) {
          removeCallbacks(abortedPrepareReset)
          val targetIme =
            ViewCompat.getRootWindowInsets(this@WebViewInsetContainer)
              ?.getInsets(WindowInsetsCompat.Type.ime())
              ?.bottom
          applyPadding(insetState.onStartImeAnimation(targetIme))
        }
        return bounds
      }

      override fun onProgress(
        insets: WindowInsetsCompat,
        runningAnimations: MutableList<WindowInsetsAnimationCompat>,
      ): WindowInsetsCompat {
        // Deliberately do nothing during per-frame IME interpolation: the WebView already
        // sits at its final target size while SurfaceFlinger animates the keyboard at 60/120 fps.
        return insets
      }

      override fun onEnd(animation: WindowInsetsAnimationCompat) {
        if (!isImeAnimation(animation)) return
        removeCallbacks(abortedPrepareReset)
        val root = ViewCompat.getRootWindowInsets(this@WebViewInsetContainer)
        if (root != null) {
          val bars = systemAndCutoutInsets(root)
          val ime = root.getInsets(WindowInsetsCompat.Type.ime())
          applyPadding(
            insetState.onEndImeAnimation(
              settledBarsLeft = bars.left,
              settledBarsTop = bars.top,
              settledBarsRight = bars.right,
              settledBarsBottom = bars.bottom,
              settledImeBottom = ime.bottom,
            ),
          )
        } else {
          applyPadding(insetState.onEndImeAnimation())
        }
      }
    }

  init {
    layoutParams = LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
    ViewCompat.setOnApplyWindowInsetsListener(this) { _, insets ->
      val bars = systemAndCutoutInsets(insets)
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      applyPadding(
        insetState.onApplyWindowInsets(
          barsLeft = bars.left,
          barsTop = bars.top,
          barsRight = bars.right,
          barsBottom = bars.bottom,
          imeBottom = ime.bottom,
        ),
      )
      if (insetState.hasPendingPrepare) {
        scheduleAbortedPrepareGuard()
      }
      // Consume so the child WebView never applies the same insets a second time.
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.setWindowInsetsAnimationCallback(this, imeAnimationCallback)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    val root = ViewCompat.getRootWindowInsets(this)
    if (root != null) {
      val bars = systemAndCutoutInsets(root)
      val ime = root.getInsets(WindowInsetsCompat.Type.ime())
      applyPadding(
        insetState.onApplyWindowInsets(
          barsLeft = bars.left,
          barsTop = bars.top,
          barsRight = bars.right,
          barsBottom = bars.bottom,
          imeBottom = ime.bottom,
        ),
      )
    }
    ViewCompat.requestApplyInsets(this)
  }

  override fun onDetachedFromWindow() {
    removeCallbacks(abortedPrepareReset)
    insetState.resetAnimationState()
    super.onDetachedFromWindow()
  }

  /** Attaches [view] as the sole child, detaching it from any previous parent first. */
  fun attachWebView(view: WebView) {
    if (attachedWebView === view && view.parent === this) return
    removeAllViews()
    (view.parent as? ViewGroup)?.removeView(view)
    attachedWebView = view
    surfaceColor?.let { view.setBackgroundColor(it) }
    addView(view, LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
  }

  /** Keeps both the host container and child WebView opaque and matched to the active theme. */
  fun setSurfaceColor(color: Int) {
    if (surfaceColor == color) return
    surfaceColor = color
    setBackgroundColor(color)
    attachedWebView?.setBackgroundColor(color)
  }

  private fun scheduleAbortedPrepareGuard() {
    removeCallbacks(abortedPrepareReset)
    post(abortedPrepareReset)
  }

  private fun applyPadding(pad: WebViewPadding) {
    if (
      paddingLeft == pad.left &&
      paddingTop == pad.top &&
      paddingRight == pad.right &&
      paddingBottom == pad.bottom
    ) {
      return
    }
    setPadding(pad.left, pad.top, pad.right, pad.bottom)
  }

  private fun systemAndCutoutInsets(insets: WindowInsetsCompat) =
    insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())

  private fun isImeAnimation(animation: WindowInsetsAnimationCompat): Boolean =
    (animation.typeMask and WindowInsetsCompat.Type.ime()) != 0
}
