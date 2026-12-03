package dev.bokybot.app.push

import java.lang.ref.WeakReference
import java.util.concurrent.ConcurrentHashMap

/**
 * The app-scoped side of a pending page reply (AA-04).
 *
 * A registration's endpoint arrives later, in [BokyPushService] with no activity in hand, so
 * the HubActivity that started it leaves a callback here. The callback is held weakly: if the
 * activity is gone, the service's reply is simply dropped, never crashed and never kept alive
 * by the holder.
 */
object PushBridge {
  private val pending = ConcurrentHashMap<String, WeakReference<(String) -> Unit>>()

  fun expect(hubId: String, reply: (String) -> Unit) {
    pending[hubId] = WeakReference(reply)
  }

  /** Whether a live page still waits for this Hub's reply. */
  fun hasPending(hubId: String): Boolean = pending[hubId]?.get() != null

  /** Sends [json] to the waiting page and forgets it. `false` when no page waits. */
  fun complete(hubId: String, json: String): Boolean {
    val reply = pending.remove(hubId)?.get() ?: return false
    reply(json)
    return true
  }

  fun clear(hubId: String) {
    pending.remove(hubId)
  }
}
