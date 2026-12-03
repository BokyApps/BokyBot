package dev.bokybot.app.widget

/**
 * The refresh broadcast's admission gate (AA-09, review round 2).
 *
 * Two refusals, both *before* a `PendingResult` is opened: a widget id already being
 * refreshed coalesces into the one that is going, and a fixed number of refreshes
 * ([max]) is all the broadcast pad will hold, so several widgets against a slow Hub
 * each keep their own short life instead of queueing behind each other past Android's
 * ~10s broadcast window. [release] hands the slot back, and every admitted id must
 * release exactly once, in a `finally`.
 */
internal class RefreshGate(private val max: Int) {
  private val ids = HashSet<Int>()

  /** Admits [id], or refuses it: already refreshing, or the pad is full. */
  @Synchronized
  fun admit(id: Int): Boolean {
    if (ids.contains(id)) return false
    if (ids.size >= max) return false
    ids.add(id)
    return true
  }

  /** Hands the id's slot back; safe when it was never admitted. */
  @Synchronized
  fun release(id: Int) {
    ids.remove(id)
  }

  @Synchronized
  fun size(): Int = ids.size
}
