package dev.bokybot.app.core

/**
 * The text, ids and fragments behind a push notification (AA-04), kept free of Android so the
 * JVM tests can check them. [Notifier][dev.bokybot.app.push.Notifier] only builds the
 * `NotificationCompat` objects around these values: text is always plain, never HTML.
 */
object NotificationText {
  /** How many earlier lines an appended notification keeps in its `MessagingStyle`. */
  const val MAX_LINES = 5

  const val CHANNEL_MESSAGES = "messages"
  const val CHANNEL_APPROVALS = "approvals"
  const val CHANNEL_ROUTINES = "routines_alerts"
  const val CHANNEL_ACTIVITY = "activity"

  val ALERT_CHANNELS: Set<String> =
    setOf(CHANNEL_MESSAGES, CHANNEL_APPROVALS, CHANNEL_ROUTINES, CHANNEL_ACTIVITY)

  const val EXTRA_CONVERSATION_ID = "dev.bokybot.app.extra.CONVERSATION_ID"
  const val EXTRA_APPROVAL_KEY = "dev.bokybot.app.extra.APPROVAL_KEY"
  const val EXTRA_NOTIFICATION_KIND = "dev.bokybot.app.extra.NOTIFICATION_KIND"

  /** One line of a conversation notification: who said it, what, and when. */
  data class Line(val sender: String, val body: String, val at: Long)

  /** The bot as the `Person`, falling back to the payload's title. */
  fun sender(preview: PushPayload.Preview): String = preview.botName ?: preview.title

  /**
   * The line a preview adds. An approval names the bot first ("Boss needs approval: …"), so
   * the notice reads as a request even when the bot's name is not the title.
   */
  fun line(preview: PushPayload.Preview): Line {
    val sender = sender(preview)
    val body =
      if (preview.kind == PushPayload.Kind.APPROVAL) "$sender needs approval: ${preview.body}" else preview.body
    return Line(sender, body, preview.at)
  }

  /** Messages and a bot's note share the default channel; routines are low, approvals high. */
  fun channel(kind: PushPayload.Kind): String =
    when (kind) {
      PushPayload.Kind.MESSAGE, PushPayload.Kind.NOTE -> CHANNEL_MESSAGES
      PushPayload.Kind.APPROVAL -> CHANNEL_APPROVALS
      PushPayload.Kind.ROUTINE -> CHANNEL_ROUTINES
    }

  /** The Hub's name only when there is more than one, so a one-Hub phone stays uncluttered. */
  fun conversationTitle(hubName: String, multipleHubs: Boolean): String? = if (multipleHubs) hubName else null

  fun activityTitle(hubName: String): String = "New activity in $hubName"

  /** The tap fragment, or `null` for the Hub's own page (a preview without a conversation). */
  fun fragment(preview: PushPayload.Preview): String? = conversationFragment(preview.conversationId)

  fun conversationFragment(conversationId: String?): String? =
    conversationId?.let { DeepLink.conversationFragment(it) }

  /**
   * A notification id that is stable across processes and app restarts (a Java `hashCode`
   * would be stable too, but this is explicit): the tag is the Hub id, so the id only has to
   * separate one Hub's conversations.
   */
  fun conversationNotificationId(hubId: String, conversationId: String?): Int =
    stableHash("conversation:$hubId:${conversationId ?: ""}")

  /** Deterministic id per approval/secret/help item so resolving one never wipes chat messages or other approvals. */
  fun approvalNotificationId(hubId: String, approvalKey: String): Int =
    stableHash("approval:$hubId:$approvalKey")

  /** Deterministic id for a Hub's group summary notification (only shown when 2+ alerts are active). */
  fun summaryNotificationId(hubId: String): Int = stableHash("summary:$hubId")

  /** Per-Hub notification group key, separate from foreground service notifications. */
  fun groupKey(hubId: String): String = "bokybot.hub.$hubId"

  /** Stable key for an approval-class notification (approval, secret request, browser/desktop help). */
  fun approvalKey(preview: PushPayload.Preview): String =
    preview.notificationId?.takeIf { it.isNotBlank() }
      ?: "conversation:${preview.conversationId ?: ""}"

  fun activityNotificationId(hubId: String): Int = stableHash("activity:$hubId")

  /** FNV-1a, masked to a non-negative `Int`; `NotificationManager` accepts negative ids too. */
  private fun stableHash(value: String): Int {
    var hash = 0x811C9DC5.toInt()
    for (char in value) {
      hash = hash xor char.code
      hash *= 0x01000193
    }
    return hash
  }
}

/**
 * The last [NotificationText.MAX_LINES] lines per conversation, so an appended message keeps
 * the earlier ones in its `MessagingStyle`; the document is small and app-private, and capped
 * so a long-lived install cannot grow it without bound.
 *
 * It is cleared when the conversation is opened from a notification, and with its Hub when the
 * Hub is removed.
 */
class NotificationLineStore(private val store: KeyValue) {
  companion object {
    const val KEY_PREFIX = "push.lines"
    const val MAX_CONVERSATIONS_PER_HUB = 32
  }

  fun lines(hubId: String, conversationId: String?): List<NotificationText.Line> {
    val raw = store.get(linesKey(hubId, conversationId)) ?: return emptyList()
    val list = MiniJson.decode(raw) as? List<*> ?: return emptyList()
    return list.mapNotNull { decodeLine(it) }
  }

  /** Adds [line], drops anything past the last [NotificationText.MAX_LINES], returns the kept lines. */
  fun append(hubId: String, conversationId: String?, line: NotificationText.Line): List<NotificationText.Line> {
    val kept = (lines(hubId, conversationId) + line).takeLast(NotificationText.MAX_LINES)
    store.put(linesKey(hubId, conversationId), MiniJson.encode(kept.map { encodeLine(it) }))
    remember(hubId, conversationId)
    return kept
  }

  fun clear(hubId: String, conversationId: String?) {
    store.put(linesKey(hubId, conversationId), null)
    writeIndex(hubId, index(hubId) - key(conversationId))
  }

  /** Every conversation with stored lines for [hubId], including the no-conversation one (`""`). */
  fun conversations(hubId: String): List<String?> = index(hubId).map { it.ifEmpty { null } }

  fun clearHub(hubId: String) {
    for (name in index(hubId)) store.put(linesKey(hubId, name.ifEmpty { null }), null)
    store.put(indexKey(hubId), null)
  }

  private fun remember(hubId: String, conversationId: String?) {
    val name = key(conversationId)
    val order = (index(hubId).filter { it != name } + name).toMutableList()
    while (order.size > MAX_CONVERSATIONS_PER_HUB) {
      val dropped = order.removeAt(0)
      store.put(linesKey(hubId, dropped.ifEmpty { null }), null)
    }
    writeIndex(hubId, order)
  }

  private fun index(hubId: String): List<String> {
    val raw = store.get(indexKey(hubId)) ?: return emptyList()
    val list = MiniJson.decode(raw) as? List<*> ?: return emptyList()
    return list.mapNotNull { (it as? String)?.takeIf { name -> validKey(name) } }
  }

  private fun writeIndex(hubId: String, names: List<String>) {
    if (names.isEmpty()) store.put(indexKey(hubId), null) else store.put(indexKey(hubId), MiniJson.encode(names))
  }

  private fun validKey(name: String): Boolean = name.isEmpty() || Ids.valid(name)

  private fun key(conversationId: String?): String = conversationId ?: ""

  private fun linesKey(hubId: String, conversationId: String?): String = "$KEY_PREFIX.$hubId.${key(conversationId)}"

  private fun indexKey(hubId: String): String = "$KEY_PREFIX.$hubId"

  private fun encodeLine(line: NotificationText.Line): Map<String, Any?> =
    linkedMapOf("sender" to line.sender, "body" to line.body, "at" to line.at)

  private fun decodeLine(value: Any?): NotificationText.Line? {
    val map = value as? Map<*, *> ?: return null
    val sender = map["sender"] as? String ?: return null
    val body = map["body"] as? String ?: return null
    val at = map["at"] as? Long ?: return null
    if (sender.isEmpty() || body.isEmpty() || at < 0) return null
    return NotificationText.Line(sender, body, at)
  }
}
