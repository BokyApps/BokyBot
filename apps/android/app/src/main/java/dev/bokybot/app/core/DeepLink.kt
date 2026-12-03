package dev.bokybot.app.core

/**
 * The deep-link fragments the shell opens (AA-01, AA-02, AA-05):
 * `chats&bot=<id>` and `chats&conversation=<id>`, and nothing else.
 *
 * These are the two forms `docs/design/android-app.md` defines, and the only ones native
 * code generates — a widget tap, a launcher shortcut, a notification. The old check was a
 * permissive character-class regex, which also accepted `chats&bot=x&conversation=y` and any
 * tab name; a fragment arrives in an [android.content.Intent] any other app on the phone can
 * send, so it is matched exactly here and the rest is refused.
 */
object DeepLink {
  private val BOT = Regex("^chats&bot=([a-z]{3}_[A-Za-z0-9_-]{1,64})$")

  private val CONVERSATION = Regex("^chats&conversation=([a-z]{3}_[A-Za-z0-9_-]{1,64})$")

  /** The fragment for a bot's chat, or `null` for an id that is not Hub-shaped. */
  fun bot(botId: String): String? = if (Ids.isBot(botId)) "chats&bot=$botId" else null

  /** The fragment for one conversation, or `null` for an id that is not Hub-shaped. */
  fun conversation(conversationId: String): String? =
    if (Ids.isBot(conversationId)) "chats&conversation=$conversationId" else null

  fun valid(fragment: String): Boolean = BOT.matches(fragment) || CONVERSATION.matches(fragment)

  /** AA-04's name for [conversation]. */
  fun conversationFragment(conversationId: String): String? = conversation(conversationId)

  /** AA-04's name for [bot]. */
  fun botFragment(botId: String): String? = bot(botId)

  /** The conversation id a valid `chats&conversation=<id>` fragment names, else `null`. */
  fun conversationOf(fragment: String): String? = CONVERSATION.matchEntire(fragment)?.groupValues?.get(1)

  /** The bot id a valid `chats&bot=<id>` fragment names, else `null`. */
  fun botOf(fragment: String): String? = BOT.matchEntire(fragment)?.groupValues?.get(1)
}
