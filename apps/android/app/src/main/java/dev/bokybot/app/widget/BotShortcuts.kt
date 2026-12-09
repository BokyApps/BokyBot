package dev.bokybot.app.widget

import android.content.Context
import android.content.Intent
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import dev.bokybot.app.MainActivity
import dev.bokybot.app.R
import dev.bokybot.app.core.CachedBot
import dev.bokybot.app.core.DeepLink
import dev.bokybot.app.core.Hub
import dev.bokybot.app.core.ShortcutSpec

/**
 * The launcher shortcuts (AA-05): the four bots of the Hub being shown, in the order its page
 * sent them, so a long-press on the app icon opens a bot's chat directly.
 *
 * They are *dynamic* shortcuts: the Hub's page is the only source, and a new `bots` message
 * replaces them. [publish] sets exactly this Hub's four, which is the design's "four most
 * recently cached bots of the current Hub" — with one phone and one page open at a time, the
 * set is that Hub's. Removing a Hub removes its shortcuts ([clear]).
 *
 * AA-06b: every shortcut also carries [SHARE_TARGET_CATEGORY], the category the static
 * `shortcuts.xml` declares, so the Sharesheet offers the app's row consistently. The
 * shortcut's own intent stays the safe deep link it always was (the Hub's own chat page);
 * a direct-share chip that dropped shared content would be worse than none.
 */
class BotShortcuts(private val context: Context) {
  companion object {
    /** The share-target category `res/xml/shortcuts.xml` declares. */
    const val SHARE_TARGET_CATEGORY = "dev.bokybot.app.category.SHARE_TARGET"
  }

  fun publish(hub: Hub, bots: List<CachedBot>) {
    val shortcuts =
      bots.take(ShortcutSpec.MAX).mapNotNull { bot ->
        try {
          shortcut(hub, bot)
        } catch (_: Exception) {
          // One bot with an unusable avatar must not cost the other three their shortcut.
          null
        }
      }
    replace(shortcuts)
  }

  /** Removes this Hub's shortcuts and keeps any other Hub's, as when the Hub is removed. */
  fun clear(hubId: String) {
    val ids =
      try {
        ShortcutManagerCompat.getDynamicShortcuts(context)
          .map { it.id }
          .filter { ShortcutSpec.hubOf(it) == hubId }
      } catch (_: Exception) {
        return
      }
    if (ids.isEmpty()) return
    try {
      ShortcutManagerCompat.removeDynamicShortcuts(context, ids)
    } catch (_: Exception) {
      // A launcher that refuses the removal leaves them; they open a Hub that is gone.
    }
  }

  private fun replace(shortcuts: List<ShortcutInfoCompat>) {
    try {
      ShortcutManagerCompat.setDynamicShortcuts(context, shortcuts)
    } catch (_: Exception) {
      // A launcher that refuses the set leaves the old ones; the widget still works.
    }
  }

  private fun shortcut(hub: Hub, bot: CachedBot): ShortcutInfoCompat? {
    val fragment = DeepLink.bot(bot.id) ?: return null
    val intent =
      Intent(Intent.ACTION_VIEW)
        .setClass(context, MainActivity::class.java)
        .putExtra(MainActivity.EXTRA_HUB_ID, hub.id)
        .putExtra(MainActivity.EXTRA_FRAGMENT, fragment)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    return ShortcutInfoCompat.Builder(context, ShortcutSpec.id(hub.id, bot.id))
      .setShortLabel(ShortcutSpec.shortLabel(bot.name))
      .setLongLabel(bot.name)
      .setIcon(icon(bot))
      .setIntent(intent)
      .setCategories(setOf(SHARE_TARGET_CATEGORY))
      .build()
  }

  /**
   * The avatar as an adaptive icon (the launcher may mask it), padded into the safe zone so
   * a masked circle does not clip the bot's face. The app icon when the bot has none.
   */
  private fun icon(bot: CachedBot): IconCompat {
    val bitmap = AvatarImages.load(bot.avatarFile)
    if (bitmap != null) {
      try {
        return IconCompat.createWithAdaptiveBitmap(AvatarImages.adaptive(bitmap))
      } catch (_: Exception) {
        // Fall through to the app icon rather than fail the shortcut.
      }
    }
    return IconCompat.createWithResource(context, R.mipmap.ic_launcher)
  }
}
