package dev.bokybot.app.push

import dev.bokybot.app.core.KeyValue
import dev.bokybot.app.protocol.NotificationPreferences
import dev.bokybot.app.protocol.RpcFrameCodec
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow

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
  private val versions = HashMap<String, Long>()
  private val _updates = MutableSharedFlow<Pair<String, NotificationPreferences>>(extraBufferCapacity = 32)

  /** Emits `(hubId, preferences)` whenever a Hub's cached categories are updated. */
  val updates: SharedFlow<Pair<String, NotificationPreferences>> = _updates.asSharedFlow()

  fun get(hubId: String): NotificationPreferences =
    synchronized(lock) {
      memory[hubId] ?: read(hubId).also { memory[hubId] = it }
    }

  /** Monotonic per-Hub revision incremented on every [set], [setIfUnchanged] write, or [clear]. */
  fun version(hubId: String): Long = synchronized(lock) { versions[hubId] ?: 0L }

  fun set(hubId: String, preferences: NotificationPreferences) {
    val changed =
      synchronized(lock) {
        versions[hubId] = (versions[hubId] ?: 0L) + 1L
        val alreadyStored = memory[hubId] == preferences && store.get(key(hubId)) != null
        memory[hubId] = preferences
        if (!alreadyStored) {
          store.put(key(hubId), json.encodeToString(NotificationPreferences.serializer(), preferences))
        }
        !alreadyStored
      }
    if (changed) _updates.tryEmit(hubId to preferences)
  }

  /**
   * Stores [preferences] only if [hubId]'s revision is still [expectedVersion], so a delayed
   * `push.preferences.get` response cannot overwrite a newer live `push.preferences.changed`
   * event, a newer Settings `.set`, or a sign-out [clear].
   */
  fun setIfUnchanged(hubId: String, expectedVersion: Long, preferences: NotificationPreferences): Boolean {
    val updated =
      synchronized(lock) {
        if ((versions[hubId] ?: 0L) != expectedVersion) return false
        versions[hubId] = expectedVersion + 1L
        val alreadyStored = memory[hubId] == preferences && store.get(key(hubId)) != null
        memory[hubId] = preferences
        if (!alreadyStored) {
          store.put(key(hubId), json.encodeToString(NotificationPreferences.serializer(), preferences))
        }
        true
      }
    if (updated) _updates.tryEmit(hubId to preferences)
    return updated
  }

  fun clear(hubId: String) {
    synchronized(lock) {
      versions[hubId] = (versions[hubId] ?: 0L) + 1L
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
