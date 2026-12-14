package dev.bokybot.app.background

import android.content.Context
import dev.bokybot.app.core.KeyValue

object PlatformBackgroundConnectionFactory {
  fun create(context: Context, prefs: KeyValue): BackgroundConnectionController =
    FossBackgroundConnectionController(context, prefs)
}
