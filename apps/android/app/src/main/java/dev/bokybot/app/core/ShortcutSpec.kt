package dev.bokybot.app.core

/**
 * The launcher shortcuts' ids and labels (AA-05), kept apart from the Android calls so the
 * rules are testable on the JVM.
 *
 * At most [MAX] shortcuts are published — the design's "four most recently cached bots" —
 * and a short label is at most [MAX_SHORT_LABEL] characters, ellipsized, because the
 * launcher's long-press sheet gives each one a narrow column.
 */
object ShortcutSpec {
  const val MAX = 4

  const val MAX_SHORT_LABEL = 10

  /** The shortcut id: the Hub's id, a colon, the bot's id. */
  fun id(hubId: String, botId: String): String = "$hubId:$botId"

  /** The Hub of a shortcut id this app made, else `null`. */
  fun hubOf(id: String): String? {
    val hub = id.substringBefore(':', "")
    return if (hub.isNotEmpty() && id.substringAfter(':', "").isNotEmpty() && Ids.isHub(hub)) hub else null
  }

  /**
   * The bot's name, cleaned to one line and cut to [MAX_SHORT_LABEL] characters with an
   * ellipsis. A blank name becomes "Bot": a shortcut with no label is a blank square.
   */
  fun shortLabel(name: String): String {
    val out = StringBuilder(name.length)
    var pendingSpace = false
    for (char in name) {
      when {
        char.isWhitespace() -> pendingSpace = out.isNotEmpty()
        char.isISOControl() || char.code in 0x7f..0x9f -> Unit
        else -> {
          if (pendingSpace) out.append(' ')
          pendingSpace = false
          out.append(char)
        }
      }
    }
    val text = out.toString().trim()
    if (text.isEmpty()) return "Bot"
    if (text.length <= MAX_SHORT_LABEL) return text
    var end = MAX_SHORT_LABEL - 1
    // Do not cut a surrogate pair in half: the launcher would draw a box.
    if (end > 0 && Character.isHighSurrogate(text[end - 1])) end--
    return text.substring(0, end).trimEnd() + "…"
  }
}
