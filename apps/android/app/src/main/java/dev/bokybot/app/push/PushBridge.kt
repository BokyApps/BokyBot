package dev.bokybot.app.push

import java.lang.ref.WeakReference
import java.util.concurrent.ConcurrentHashMap

/** Result delivered asynchronously from [BokyPushService] to an active UI caller. */
sealed interface PushRegistrationResult {
  data class Endpoint(val info: PushEndpointInfo) : PushRegistrationResult

  data object Failed : PushRegistrationResult

  data object Unregistered : PushRegistrationResult
}

/**
 * The app-scoped bridge between [BokyPushService] and any foreground UI waiting for a
 * UnifiedPush registration outcome.
 *
 * The callback is held weakly: if the activity is gone, the service's reply is dropped rather
 * than keeping the activity alive.
 */
object PushBridge {
  private val pending = ConcurrentHashMap<String, WeakReference<(PushRegistrationResult) -> Unit>>()

  fun expect(hubId: String, reply: (PushRegistrationResult) -> Unit) {
    pending[hubId] = WeakReference(reply)
  }

  /** Whether a live caller still waits for this Hub's reply. */
  fun hasPending(hubId: String): Boolean = pending[hubId]?.get() != null

  /** Delivers [result] to the waiting caller and clears it. `false` when nobody waits. */
  fun complete(hubId: String, result: PushRegistrationResult): Boolean {
    val reply = pending.remove(hubId)?.get() ?: return false
    reply(result)
    return true
  }

  fun clear(hubId: String) {
    pending.remove(hubId)
  }
}
