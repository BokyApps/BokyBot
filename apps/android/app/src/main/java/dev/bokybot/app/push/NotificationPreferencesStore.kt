package dev.bokybot.app.push

import dev.bokybot.app.core.KeyValue
import dev.bokybot.app.protocol.NotificationPreferences
import dev.bokybot.app.protocol.RpcFrameCodec

/** The Hub's notification categories (`NotificationCategory` in the protocol). */
enum class NotificationCategory {
  MESSAGES,
  APPROVALS,
  ERRORS,
  ROUTINES,
  TASKS,
}

fun NotificationPreferences.allows(category: NotificationCategory): Boolean =
  when (category) {
    NotificationCategory.MESSAGES -> messages
    NotificationCategory.APPROVALS -> approvals
    NotificationCategory.ERRORS -> errors
    NotificationCategory.ROUTINES -> routines
    NotificationCategory.TASKS -> tasks
  }

/**
 * The phone's copy of each Hub's notification categories, so local notifications from the
 * live connection obey the same switches the Hub applies to push. The Hub is the only
 * source of truth: this cache is written only from its answers (`push.preferences.get` /
 * `.set`) and its live `push.preferences.changed` events, never from a local toggle.
 *
 * Until a Hub has answered, and after it is removed or signed out, the Hub's own defaults
 * apply ([NotificationPreferences] defaults: completed tasks off).
 */
class NotificationPreferencesStore(private val store: KeyValue) {
  private val json = RpcFrameCodec.JsonFormat
  private val lock = Any()
  private val memory = HashMap<String, NotificationPreferences>()

  fun get(hubId: String): NotificationPreferences =
    synchronized(lock) {
      memory[hubId] ?: read(hubId).also { memory[hubId] = it }
    }

  fun set(hubId: String, preferences: NotificationPreferences) {
    synchronized(lock) {
      if (memory[hubId] == preferences && store.get(key(hubId)) != null) return
      memory[hubId] = preferences
      store.put(key(hubId), json.encodeToString(NotificationPreferences.serializer(), preferences))
    }
  }

  fun clear(hubId: String) {
    synchronized(lock) {
      memory.remove(hubId)
      store.put(key(hubId), null)
    }
  }

  private fun read(hubId: String): NotificationPreferences {
    val raw = store.get(key(hubId)) ?: return NotificationPreferences()
    return try {
      json.decodeFromString(NotificationPreferences.serializer(), raw)
    } catch (_: Exception) {
      // A corrupt row falls back to the Hub's defaults rather than notifying everything.
      NotificationPreferences()
    }
  }

  private fun key(hubId: String) = "notificationPreferences.$hubId"
}
