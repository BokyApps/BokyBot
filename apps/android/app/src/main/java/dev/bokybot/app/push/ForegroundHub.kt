package dev.bokybot.app.push

import java.util.Collections
import java.util.concurrent.ConcurrentHashMap

/**
 * Tracks which Hub (and optional active conversation) is currently foreground in
 * [MainActivity][dev.bokybot.app.MainActivity]. Both local and push delivery suppress the
 * visible conversation; content-free wake-ups are suppressed for the whole foreground Hub.
 */
object ForegroundHub {
  private val ids: MutableSet<String> = Collections.newSetFromMap(ConcurrentHashMap<String, Boolean>())
  private val activeConversations = ConcurrentHashMap<String, String>()

  fun enter(hubId: String, conversationId: String? = null) {
    ids.add(hubId)
    if (conversationId != null) {
      activeConversations[hubId] = conversationId
    } else {
      activeConversations.remove(hubId)
    }
  }

  fun setActiveConversation(hubId: String, conversationId: String?) {
    if (!ids.contains(hubId) || conversationId == null) {
      activeConversations.remove(hubId)
    } else {
      activeConversations[hubId] = conversationId
    }
  }

  fun leave(hubId: String) {
    ids.remove(hubId)
    activeConversations.remove(hubId)
  }

  fun clearAll() {
    ids.clear()
    activeConversations.clear()
  }

  fun isForeground(hubId: String): Boolean = ids.contains(hubId)

  fun activeConversation(hubId: String): String? =
    if (ids.contains(hubId)) activeConversations[hubId] else null
}
