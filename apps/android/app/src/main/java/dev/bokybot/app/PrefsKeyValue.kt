package dev.bokybot.app

import android.content.Context
import dev.bokybot.app.core.KeyValue

/**
 * The Hub list's storage (AA-01). SharedPreferences is app-private and `allowBackup` is
 * false, so the list never leaves the phone. The sign-in token itself lives in the WebView
 * cookie jar, not here.
 */
class PrefsKeyValue(context: Context, name: String = "bokybot") : KeyValue {
  private val prefs = context.applicationContext.getSharedPreferences(name, Context.MODE_PRIVATE)

  override fun get(key: String): String? =
    try {
      prefs.getString(key, null)
    } catch (_: ClassCastException) {
      // A key that holds another type is corrupt; it must not take the app down.
      null
    }

  override fun put(key: String, value: String?) {
    val editor = prefs.edit()
    if (value == null) editor.remove(key) else editor.putString(key, value)
    editor.apply()
  }
}
