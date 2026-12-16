package dev.bokybot.app.ui

import dev.bokybot.app.protocol.Approval

/**
 * Keeps approval decisions one-at-a-time and bound to their own approval:
 * - one decision in flight per approval id (a double tap, or the same card in the task
 *   thread and the bot's main chat, sends once);
 * - at most one approval waiting behind a "Confirm it's you" prompt, so one confirmation
 *   never answers several unrelated approvals at once.
 */
class ApprovalRespondGuard {
  private val lock = Any()
  private val inFlight = HashSet<String>()
  private var stepUpApprovalId: String? = null

  /** Marks [approvalId] as being answered; false when it already is. */
  fun tryBegin(approvalId: String): Boolean = synchronized(lock) { inFlight.add(approvalId) }

  /** Ends [approvalId]'s decision (sent, failed, or its step-up was cancelled). */
  fun end(approvalId: String) {
    synchronized(lock) {
      inFlight.remove(approvalId)
      if (stepUpApprovalId == approvalId) stepUpApprovalId = null
    }
  }

  /** Binds the step-up prompt to [approvalId]; false while another approval waits on it. */
  fun tryParkStepUp(approvalId: String): Boolean =
    synchronized(lock) {
      val current = stepUpApprovalId
      if (current != null && current != approvalId) return false
      stepUpApprovalId = approvalId
      true
    }

  fun isInFlight(approvalId: String): Boolean = synchronized(lock) { approvalId in inFlight }

  companion object {
    /** What the step-up prompt says, for the decision being confirmed. */
    fun stepUpReason(decision: String, scope: String): String =
      when {
        decision == "approve" && scope == "always_device" -> "Confirm it's you to allow this tool on this device"
        decision == "approve" -> "Confirm it's you to approve this action"
        decision == "deny" -> "Confirm it's you to deny this action"
        else -> "Confirm it's you to answer this approval"
      }

    /**
     * Whether a decision parked behind step-up may still be sent: [current] is the approval as
     * the live state has it now; it must still be pending and ask for the same call.
     */
    fun stillAnswerable(current: Approval?, original: Approval): Boolean =
      current != null &&
        current.id == original.id &&
        current.status == "pending" &&
        current.argsHash == original.argsHash
  }
}
