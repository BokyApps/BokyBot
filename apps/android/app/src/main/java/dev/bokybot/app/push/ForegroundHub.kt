package dev.bokybot.app.push

import java.util.Collections
import java.util.concurrent.ConcurrentHashMap

/**
 * The Hubs whose page is in front (AA-04). A push for one of them is not shown: that Hub's
 * socket already shows the reply, and the design says the app shows nothing while its page is
 * in the foreground.
 *
 * Process-wide because the UnifiedPush service runs with no activity; the set is entered and
 * left in [HubActivity][dev.bokybot.app.HubActivity]'s `onResume`/`onPause`.
 */
object ForegroundHub {
  private val ids: MutableSet<String> = Collections.newSetFromMap(ConcurrentHashMap<String, Boolean>())

  fun enter(hubId: String) {
    ids.add(hubId)
  }

  fun leave(hubId: String) {
    ids.remove(hubId)
  }

  fun isForeground(hubId: String): Boolean = ids.contains(hubId)
}
