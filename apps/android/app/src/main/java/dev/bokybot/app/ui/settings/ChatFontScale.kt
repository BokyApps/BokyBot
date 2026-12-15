package dev.bokybot.app.ui.settings

import dev.bokybot.app.core.KeyValue

/**
 * Bot chat font size, matching the web `ChatFontControl` / `chat-font.ts` steps
 * (`xs` 12px, `sm` 13px, `md` 14px default, `lg` 16px, `xl` 18px). [key] is the web's stored
 * value so the two stay comparable; [scale] multiplies the default chat text size.
 */
enum class ChatFontScale(val key: String, val short: String, val label: String, val px: Int) {
  XSMALL("xs", "XS", "Extra small", 12),
  SMALL("sm", "S", "Small", 13),
  MEDIUM("md", "M", "Medium", 14),
  LARGE("lg", "L", "Large", 16),
  XLARGE("xl", "XL", "Extra large", 18),
  ;

  /** Relative to [MEDIUM] (the default, 14px). */
  val scale: Float get() = px / MEDIUM.px.toFloat()

  companion object {
    val DEFAULT = MEDIUM

    /** Parses a stored value, falling back to [DEFAULT] for anything unknown. */
    fun fromKey(raw: String?): ChatFontScale = entries.firstOrNull { it.key == raw } ?: DEFAULT
  }
}

/** Persists [ChatFontScale] in the app's private preferences (`PrefsKeyValue`). */
class ChatFontPreferenceStore(private val store: KeyValue) {
  companion object {
    /** Same name as the web's `localStorage` key, under the app's own prefs file. */
    const val KEY = "boky.chat.fontSize"
  }

  fun get(): ChatFontScale = ChatFontScale.fromKey(store.get(KEY))

  fun set(scale: ChatFontScale) {
    store.put(KEY, if (scale == ChatFontScale.DEFAULT) null else scale.key)
  }
}
