package dev.bokybot.app.web

import dev.bokybot.app.web.MicPermissionPolicy.Outcome
import dev.bokybot.app.web.MicPermissionPolicy.PendingSlot
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class MicPermissionPolicyTest {
  private class Request(val name: String)

  @Test
  fun `a grant grants, whatever the rationale says`() {
    assertEquals(Outcome.GRANT, MicPermissionPolicy.outcome(granted = true, shouldShowRationale = false))
    assertEquals(Outcome.GRANT, MicPermissionPolicy.outcome(granted = true, shouldShowRationale = true))
  }

  @Test
  fun `a refusal Android may ask again about only denies`() {
    assertEquals(Outcome.DENY, MicPermissionPolicy.outcome(granted = false, shouldShowRationale = true))
  }

  @Test
  fun `a first-time dismiss without rationale only denies so Android can ask again`() {
    assertEquals(
      Outcome.DENY,
      MicPermissionPolicy.outcome(granted = false, shouldShowRationale = false, askedBefore = false),
    )
  }

  @Test
  fun `a permanent refusal after an earlier prompt offers App Settings`() {
    assertEquals(
      Outcome.DENY_OPEN_SETTINGS,
      MicPermissionPolicy.outcome(granted = false, shouldShowRationale = false, askedBefore = true),
    )
  }

  @Test
  fun `a newer request replaces the waiting one, which the caller denies`() {
    val slot = PendingSlot<Request>()
    val first = Request("first")
    val second = Request("second")
    assertNull(slot.replace(first))
    assertSame(first, slot.replace(second))
    assertSame(second, slot.pending)
    // Re-offering the same request is not a replacement.
    assertNull(slot.replace(second))
  }

  @Test
  fun `take hands the request over exactly once`() {
    val slot = PendingSlot<Request>()
    val request = Request("only")
    slot.replace(request)
    assertSame(request, slot.take())
    assertNull(slot.take())
    assertNull(slot.pending)
  }

  @Test
  fun `a cancelled request is forgotten without touching a different waiting one`() {
    val slot = PendingSlot<Request>()
    val stale = Request("stale")
    val live = Request("live")
    slot.replace(live)
    assertFalse(slot.cancel(stale))
    assertSame(live, slot.pending)
    assertTrue(slot.cancel(live))
    assertNull(slot.pending)
    // The permission answer that arrives later finds nothing to answer.
    assertNull(slot.take())
  }
}
