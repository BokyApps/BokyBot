package dev.bokybot.app.widget

import android.content.Context
import dev.bokybot.app.PrefsKeyValue
import dev.bokybot.app.core.BotCache
import dev.bokybot.app.core.FileAvatarFiles
import dev.bokybot.app.core.WidgetStore
import java.io.File

/**
 * The AA-05 stores, over the app's private prefs file and its own files directory.
 *
 * Every screen that reads them builds the same two objects, so the keys and the avatar
 * directory are named once: a widget, the configure activity and a Hub's page all see the
 * same cache.
 */
object WidgetStores {
  fun bots(context: Context): BotCache =
    BotCache(
      PrefsKeyValue(context.applicationContext),
      FileAvatarFiles(File(context.applicationContext.filesDir, "avatars")),
    )

  fun widgets(context: Context): WidgetStore = WidgetStore(PrefsKeyValue(context.applicationContext))

  fun transcripts(context: Context): WidgetTranscriptStore =
    WidgetTranscriptStore(PrefsKeyValue(context.applicationContext))
}
