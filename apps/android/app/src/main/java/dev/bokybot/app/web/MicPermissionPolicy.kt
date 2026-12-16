package dev.bokybot.app.web

/**
 * Voice dictation's microphone permission, as pure decisions the activity acts on (so the
 * JVM tests cover them without a device).
 *
 * - [outcome]: what a `RECORD_AUDIO` answer means. A refusal with no rationale left to show is
 *   Android's "don't ask again" (or a policy block): the system dialog will never appear again,
 *   so the app explains it and offers App Settings instead of failing silently.
 * - [PendingSlot]: the one WebView permission request waiting on that answer. A newer request
 *   replaces (and the caller denies) the older; a request the page cancelled
 *   (`onPermissionRequestCanceled`) is dropped without being answered, because answering a
 *   cancelled request is an error.
 */
object MicPermissionPolicy {
  enum class Outcome {
    /** Granted: grant the page's audio capture. */
    GRANT,

    /** Refused this time: deny, and Android may ask again next time. */
    DENY,

    /** Refused for good: deny, and offer the app's system settings to turn it back on. */
    DENY_OPEN_SETTINGS,
  }

  fun outcome(
    granted: Boolean,
    shouldShowRationale: Boolean,
    askedBefore: Boolean = true,
  ): Outcome =
    when {
      granted -> Outcome.GRANT
      shouldShowRationale -> Outcome.DENY
      !askedBefore -> Outcome.DENY
      else -> Outcome.DENY_OPEN_SETTINGS
    }

  /** At most one waiting request, compared by identity. Not thread-safe: main thread only. */
  class PendingSlot<T : Any> {
    private var current: T? = null

    val pending: T?
      get() = current

    /** Holds [next]; returns the request it replaced (the caller denies it), if any. */
    fun replace(next: T): T? {
      val previous = current
      current = next
      return previous?.takeIf { it !== next }
    }

    /** Hands over the waiting request, leaving the slot empty. */
    fun take(): T? {
      val taken = current
      current = null
      return taken
    }

    /** The page withdrew [request]: forget it if it is the one waiting. True when it was. */
    fun cancel(request: T): Boolean {
      if (current !== request) return false
      current = null
      return true
    }
  }
}
