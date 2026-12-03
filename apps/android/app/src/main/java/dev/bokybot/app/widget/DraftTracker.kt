package dev.bokybot.app.widget

/**
 * The composer's send bookkeeping (AA-09, review round 1).
 *
 * A send that failed on the network leaves the person's words in the composer, and a
 * retry of the *same* words must reuse the same `clientMessageId`, so the Hub's resend
 * dedupe turns an uncertain retry into the one message it was meant to be. A new id is
 * minted only when the words change or the previous send succeeded.
 */
class DraftTracker(private val newId: () -> String) {
  /** The words and id of the send that failed and may be retried, or null when there is none. */
  var pending: Pending? = null
    private set

  data class Pending(val text: String, val clientMessageId: String)

  /**
   * The id for a send of [text]: the retried one's id when the words are unchanged, a
   * fresh one otherwise.
   */
  fun begin(text: String): String {
    val current = pending
    if (current != null && current.text == text) return current.clientMessageId
    val id = newId()
    pending = Pending(text, id)
    return id
  }

  /** The send was acknowledged: a retry of the same words is a new message. */
  fun succeed() {
    pending = null
  }

  /**
   * The words changed (or the composer was cleared): the next send is a new message,
   * never a dedupe of one that was never answered.
   */
  fun clear() {
    pending = null
  }
}
