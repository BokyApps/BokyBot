package dev.bokybot.app.web

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WebViewImeInsetStateTest {
  @Test
  fun `applies system bar and display cutout insets when no keyboard is open`() {
    val state = WebViewImeInsetState()

    val pad =
      state.onApplyWindowInsets(
        barsLeft = 0,
        barsTop = 110,
        barsRight = 0,
        barsBottom = 72,
        imeBottom = 0,
      )

    assertEquals(WebViewPadding(left = 0, top = 110, right = 0, bottom = 72), pad)
    assertFalse(state.isAnimatingIme)
  }

  @Test
  fun `keyboard open snaps once to final target height and ignores mid-flight updates`() {
    val state = WebViewImeInsetState()
    state.onApplyWindowInsets(0, 110, 0, 72, 0)

    state.onPrepareImeAnimation()
    assertTrue(state.isAnimatingIme)

    // Framework dispatches target insets once right before onStart.
    val target = state.onApplyWindowInsets(0, 110, 0, 72, 920)
    assertEquals(WebViewPadding(0, 110, 0, 920), target)

    // onStart confirms the same target without extra work.
    assertEquals(target, state.onStartImeAnimation(targetRootImeBottom = 920))

    // Spurious intermediate inset dispatches during animation must NOT resize the WebView.
    assertEquals(target, state.onApplyWindowInsets(0, 110, 0, 72, 310))
    assertEquals(target, state.onApplyWindowInsets(0, 110, 0, 72, 640))

    // onEnd reconciles to the same target without causing an extra resize.
    val settled = state.onEndImeAnimation(0, 110, 0, 72, 920)
    assertEquals(target, settled)
    assertFalse(state.isAnimatingIme)
  }

  @Test
  fun `keyboard close expands once behind departing keyboard and ignores mid-flight updates`() {
    val state = WebViewImeInsetState()
    state.onApplyWindowInsets(0, 110, 0, 72, 920)

    state.onPrepareImeAnimation()
    val target = state.onApplyWindowInsets(0, 110, 0, 72, 0)
    assertEquals(WebViewPadding(0, 110, 0, 72), target)
    state.onStartImeAnimation(targetRootImeBottom = 0)

    // Intermediate closing frames must keep the already-expanded padding stable.
    assertEquals(target, state.onApplyWindowInsets(0, 110, 0, 72, 580))
    assertEquals(target, state.onApplyWindowInsets(0, 110, 0, 72, 180))

    val settled = state.onEndImeAnimation(0, 110, 0, 72, 0)
    assertEquals(WebViewPadding(0, 110, 0, 72), settled)
    assertFalse(state.isAnimatingIme)
  }

  @Test
  fun `cancelled interactive dismiss reconciles back to actual open keyboard height on end`() {
    val state = WebViewImeInsetState()
    state.onApplyWindowInsets(0, 110, 0, 72, 920)

    state.onPrepareImeAnimation()
    state.onApplyWindowInsets(0, 110, 0, 72, 0)
    state.onStartImeAnimation(targetRootImeBottom = 0)

    // User cancels the swipe-down dismiss; onEnd reports keyboard is still open at 920px.
    val settled = state.onEndImeAnimation(0, 110, 0, 72, 920)
    assertEquals(WebViewPadding(0, 110, 0, 920), settled)
    assertFalse(state.isAnimatingIme)
  }

  @Test
  fun `onStart recovers real target even if a stale dispatch arrived between onPrepare and onStart`() {
    val state = WebViewImeInsetState()
    state.onApplyWindowInsets(0, 110, 0, 72, 0)

    state.onPrepareImeAnimation()
    // Stale queued dispatch with old IME=0 consumes awaitingTargetInsets before onStart.
    assertEquals(WebViewPadding(0, 110, 0, 0.coerceAtLeast(72)), state.onApplyWindowInsets(0, 110, 0, 72, 0))

    // onStart still snaps directly to the real root target height (860px).
    val started = state.onStartImeAnimation(targetRootImeBottom = 860)
    assertEquals(WebViewPadding(0, 110, 0, 860), started)

    // Mid-flight dispatches remain ignored after onStart.
    assertEquals(started, state.onApplyWindowInsets(0, 110, 0, 72, 400))
    assertEquals(started, state.onEndImeAnimation(0, 110, 0, 72, 860))
  }

  @Test
  fun `aborted API 30 prepare without onStart or onEnd clears state and unlocks future idle updates`() {
    val state = WebViewImeInsetState()
    state.onApplyWindowInsets(0, 110, 0, 72, 0)

    state.onPrepareImeAnimation()
    state.onApplyWindowInsets(0, 110, 0, 72, 900)
    assertTrue(state.hasPendingPrepare)

    // Platform aborts before onStart; frame-end guard reconciles back to actual settled IME=0.
    val recovered = state.onAbortedPreparedAnimation(0, 110, 0, 72, 0)
    assertEquals(WebViewPadding(0, 110, 0, 72), recovered)
    assertFalse(state.isAnimatingIme)
    assertFalse(state.hasPendingPrepare)

    // Subsequent non-animated IME updates must NOT be frozen.
    assertEquals(WebViewPadding(0, 110, 0, 950), state.onApplyWindowInsets(0, 110, 0, 72, 950))
  }

  @Test
  fun `detach mid-animation resets animation counters so reattach receives settled insets`() {
    val state = WebViewImeInsetState()
    state.onApplyWindowInsets(0, 110, 0, 72, 0)

    state.onPrepareImeAnimation()
    state.onApplyWindowInsets(0, 110, 0, 72, 900)
    state.onStartImeAnimation(targetRootImeBottom = 900)
    assertTrue(state.isAnimatingIme)

    state.resetAnimationState()
    assertFalse(state.isAnimatingIme)

    // After reattach, idle inset changes apply immediately.
    assertEquals(WebViewPadding(0, 110, 0, 72), state.onApplyWindowInsets(0, 110, 0, 72, 0))
  }

  @Test
  fun `non-animated IME height changes apply immediately when idle`() {
    val state = WebViewImeInsetState()
    state.onApplyWindowInsets(0, 110, 0, 72, 0)

    assertEquals(WebViewPadding(0, 110, 0, 880), state.onApplyWindowInsets(0, 110, 0, 72, 880))
    assertEquals(WebViewPadding(0, 110, 0, 1020), state.onApplyWindowInsets(0, 110, 0, 72, 1020))
    assertEquals(WebViewPadding(0, 110, 0, 72), state.onApplyWindowInsets(0, 110, 0, 72, 0))
  }

  @Test
  fun `system bar rotation updates still apply while IME animation is in flight`() {
    val state = WebViewImeInsetState()
    state.onApplyWindowInsets(0, 110, 0, 72, 0)

    state.onPrepareImeAnimation()
    state.onApplyWindowInsets(0, 110, 0, 72, 800)
    state.onStartImeAnimation(targetRootImeBottom = 800)

    // Cutout shifts to left edge while IME animation is still running.
    val rotated = state.onApplyWindowInsets(84, 0, 0, 48, 350)
    assertEquals(WebViewPadding(left = 84, top = 0, right = 0, bottom = 800), rotated)
  }

  @Test
  fun `negative insets are clamped to zero and overlapping animations settle cleanly`() {
    val state = WebViewImeInsetState()
    assertEquals(WebViewPadding(0, 0, 0, 0), state.onApplyWindowInsets(-10, -5, -1, -2, -3))

    state.onApplyWindowInsets(0, 100, 0, 60, 0)
    state.onPrepareImeAnimation()
    state.onStartImeAnimation(targetRootImeBottom = 900)
    state.onPrepareImeAnimation()
    state.onStartImeAnimation(targetRootImeBottom = 900)
    assertEquals(WebViewPadding(0, 100, 0, 900), state.onEndImeAnimation(0, 100, 0, 60, 0))
    assertTrue(state.isAnimatingIme)
    assertEquals(WebViewPadding(0, 100, 0, 60), state.onEndImeAnimation(0, 100, 0, 60, 0))
    assertFalse(state.isAnimatingIme)
  }

  @Test
  fun `surface background colors are opaque and match the web UI light and dark tokens`() {
    assertEquals(0xFFFAFAF9.toInt(), HubWebViewHost.surfaceBackgroundColor(darkTheme = false))
    assertEquals(0xFF111110.toInt(), HubWebViewHost.surfaceBackgroundColor(darkTheme = true))
  }
}
