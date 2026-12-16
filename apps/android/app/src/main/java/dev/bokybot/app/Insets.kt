package dev.bokybot.app

import android.app.Activity
import android.content.res.Configuration
import android.view.View
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

/**
 * Edge-to-edge for every screen of the shell (AA-01): the content is padded by the
 * system-bar and cutout insets, so the Hub's page is never under the status or navigation
 * bar, while the bars stay transparent and their icons follow the theme.
 *
 * On Android 15+ the window is edge-to-edge whatever the app asks, and the keyboard is an
 * inset like any other: the bottom padding is the larger of the navigation bar and the IME,
 * so the page's composer moves above the keyboard instead of underneath it.
 */
object Insets {
  fun applyEdgeToEdge(activity: Activity, root: View) {
    WindowCompat.setDecorFitsSystemWindows(activity.window, false)
    ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
      val bars =
        insets.getInsets(
          WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
        )
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      view.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
      // Consumed only after the IME is accounted for; otherwise the padding above is the
      // last the keyboard gets to say and it slides over the page.
      WindowInsetsCompat.CONSUMED
    }
    applyBarAppearance(activity, root)
  }

  /** Updates status/navigation bar icon contrast after a theme change. */
  fun applyBarAppearance(activity: Activity, root: View) {
    val night =
      activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK ==
        Configuration.UI_MODE_NIGHT_YES
    applyBarAppearance(activity, root, night)
  }

  /** Updates status/navigation bar icon contrast for an explicit light/dark polarity. */
  fun applyBarAppearance(activity: Activity, root: View, isDark: Boolean) {
    WindowInsetsControllerCompat(activity.window, root).apply {
      isAppearanceLightStatusBars = !isDark
      isAppearanceLightNavigationBars = !isDark
    }
  }
}
