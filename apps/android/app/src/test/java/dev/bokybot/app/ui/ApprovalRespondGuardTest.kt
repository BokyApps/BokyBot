package dev.bokybot.app.ui

import dev.bokybot.app.protocol.Approval
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ApprovalRespondGuardTest {
  private fun approval(id: String, status: String = "pending", argsHash: String = "hash_$id") =
    Approval(
      id = id,
      runId = "run_$id",
      conversationId = "cnv_$id",
      callId = "call_$id",
      tool = "files_write",
      risk = "write",
      summary = "Write a file",
      argsHash = argsHash,
      status = status,
    )

  @Test
  fun `one decision in flight per approval until it ends`() {
    val guard = ApprovalRespondGuard()
    assertTrue(guard.tryBegin("apr_1"))
    assertFalse(guard.tryBegin("apr_1"))
    assertTrue(guard.tryBegin("apr_2"))
    guard.end("apr_1")
    assertFalse(guard.isInFlight("apr_1"))
    assertTrue(guard.tryBegin("apr_1"))
  }

  @Test
  fun `the step-up prompt is bound to one approval and freed when it ends`() {
    val guard = ApprovalRespondGuard()
    assertTrue(guard.tryParkStepUp("apr_1"))
    assertTrue(guard.tryParkStepUp("apr_1"))
    assertFalse(guard.tryParkStepUp("apr_2"))
    guard.end("apr_1")
    assertTrue(guard.tryParkStepUp("apr_2"))
  }

  @Test
  fun `initial sends and retries require the original Hub and pending call`() {
    val original = approval("apr_1")
    fun allowed(current: Approval?, sameClient: Boolean = true) =
      ApprovalRespondGuard.stillAnswerable(current, original, sameClient)

    assertTrue(allowed(original))
    assertFalse(allowed(original, sameClient = false))
    assertFalse(allowed(null))
    assertFalse(allowed(original.copy(id = "apr_2")))
    assertFalse(allowed(original.copy(status = "approved")))
    assertFalse(allowed(original.copy(status = "denied")))
    assertFalse(allowed(original.copy(argsHash = "other")))
  }

  @Test
  fun `the step-up reason fits the decision`() {
    assertEquals(
      "Confirm it's you to allow this tool on this device",
      ApprovalRespondGuard.stepUpReason("approve", "always_device"),
    )
    assertEquals("Confirm it's you to approve this action", ApprovalRespondGuard.stepUpReason("approve", "once"))
    assertEquals("Confirm it's you to deny this action", ApprovalRespondGuard.stepUpReason("deny", "once"))
  }
}
