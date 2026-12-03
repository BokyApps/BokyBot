package dev.bokybot.app.core

/**
 * The two id shapes the Hub uses (AA-01, AA-05).
 *
 * A Hub id is 16 unpadded base64url characters (`HubStore.randomId`). A bot, conversation
 * or other Hub object is a three-letter kind, an underscore, then 1–64 base64url-ish
 * characters (`docs/design/android-app.md`, "Page ↔ native bridge").
 *
 * The widget cache, the launcher shortcuts and the avatar files all turn these ids into
 * names on disk, so they are checked here and nowhere else: no id may hold a separator or
 * `..` (that is a consequence of the patterns, and [isPathSafe] states it plainly).
 */
object Ids {
  private val HUB = Regex("^[A-Za-z0-9_-]{16}$")

  private val OBJECT = Regex("^[a-z]{3}_[A-Za-z0-9_-]{1,64}$")

  fun isHub(value: String): Boolean = HUB.matches(value)

  fun isBot(value: String): Boolean = OBJECT.matches(value)

  /** A value safe to use as one path segment: never empty, never `.`, never a separator. */
  fun isPathSafe(value: String): Boolean =
    value.isNotEmpty() &&
      value != "." &&
      value != ".." &&
      value.none { it == '/' || it == '\\' || it == '\u0000' }

  /** Any Hub object id (`cnv_…`, `bot_…`): the rule AA-04's push payload checks. */
  fun valid(value: String): Boolean = OBJECT.matches(value)
}
