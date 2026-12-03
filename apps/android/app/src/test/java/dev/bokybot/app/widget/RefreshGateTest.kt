package dev.bokybot.app.widget

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * AA-09 (review round 2): the broadcast pad's admission rules, both of which must be
 * decided before any `PendingResult` is opened.
 */
class RefreshGateTest {
  @Test
  fun `a widget id already refreshing is refused, so a second broadcast coalesces in`() {
    val gate = RefreshGate(4)
    assertTrue(gate.admit(7))
    assertFalse(gate.admit(7))
    assertEquals(1, gate.size())
  }

  @Test
  fun `the pad holds at most its bound, and a full pad refuses new ids at once`() {
    val gate = RefreshGate(4)
    assertTrue(gate.admit(1))
    assertTrue(gate.admit(2))
    assertTrue(gate.admit(3))
    assertTrue(gate.admit(4))
    assertFalse(gate.admit(5))
    assertFalse(gate.admit(6))
    assertEquals(4, gate.size())
    // A duplicate is still a duplicate while the pad is full.
    assertFalse(gate.admit(2))
  }

  @Test
  fun `releasing a slot lets a refused id in, and releasing an unknown id changes nothing`() {
    val gate = RefreshGate(2)
    assertTrue(gate.admit(1))
    assertTrue(gate.admit(2))
    assertFalse(gate.admit(3))
    gate.release(1)
    assertEquals(1, gate.size())
    assertTrue(gate.admit(3))
    // An id that was never admitted (or released twice) must not corrupt the count.
    gate.release(99)
    gate.release(3)
    assertEquals(1, gate.size())
    assertTrue(gate.admit(4))
  }

  @Test
  fun `a released id can refresh again, one refresh at a time`() {
    val gate = RefreshGate(4)
    assertTrue(gate.admit(7))
    gate.release(7)
    assertEquals(0, gate.size())
    assertTrue(gate.admit(7))
  }
}
