package dev.bokybot.app.core

/** Bounded persistent receipts shared by local events and UnifiedPush, including restarts. */
class NotificationDeduplicator(private val store: KeyValue) {
  @Synchronized
  fun claim(hubId: String, preview: PushPayload.Preview): Boolean {
    val key = "notifications.seen.$hubId"
    val seen = (MiniJson.decode(store.get(key) ?: "[]") as? List<*>)
      ?.filterIsInstance<String>().orEmpty()
    // Older Hubs have no notificationId. Both paths still share the committed timestamp.
    val legacy = "${preview.kind.wire}:${preview.conversationId}:${preview.at}"
    val id = preview.notificationId
    val fresh = if (id != null) id !in seen && legacy !in seen
      else legacy !in seen && "alias:$legacy" !in seen
    val keys = if (id != null) listOf(id, "alias:$legacy") else listOf(legacy)
    store.put(key, MiniJson.encode((seen.filter { it !in keys } + keys).takeLast(512)))
    return fresh
  }
}
