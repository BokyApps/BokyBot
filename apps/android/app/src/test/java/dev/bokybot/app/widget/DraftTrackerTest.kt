package dev.bokybot.app.widget

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** AA-09 (review round 1): a retry reuses the id, an edit or a success mints a new one. */
class DraftTrackerTest {
  private fun tracker(): DraftTracker {
    var next = 0
    return DraftTracker { "id-${next++}" }
  }

  @Test
  fun `a retry of the same failed text reuses the same client id`() {
    val t = tracker()
    val first = t.begin("please answer")
    val second = t.begin("please answer")
    assertEquals(first, second)
    assertEquals(first, t.pending?.clientMessageId)
    assertEquals("please answer", t.pending?.text)
  }

  @Test
  fun `changed words get a fresh id, so a half-sent draft never dedupes the new one`() {
    val t = tracker()
    val first = t.begin("please answer")
    val edited = t.begin("please answer now")
    assertEquals(first, "id-0")
    assertEquals(edited, "id-1")
    assertEquals("please answer now", t.pending?.text)
  }

  @Test
  fun `after a success the same words are a new message`() {
    val t = tracker()
    val first = t.begin("please answer")
    t.succeed()
    assertNull(t.pending)
    val second = t.begin("please answer")
    assertEquals("id-1", second)
    assertEquals("id-1", t.pending?.clientMessageId)
  }

  @Test
  fun `a cleared tracker starts over, which is what an edited draft means`() {
    val t = tracker()
    t.begin("please answer")
    t.clear()
    assertNull(t.pending)
    assertEquals("id-1", t.begin("please answer"))
  }

  @Test
  fun `an edit after a failed send mints a fresh id even when the same words return`() {
    // Review round 2's sequence: A fails on the network, the person edits to B (or just
    // clears), then types A again — a new message, never a dedupe of the lost one.
    val t = tracker()
    val first = t.begin("A")
    // The composer's text-change listener fires on the edit away from the failed draft.
    t.clear()
    assertEquals("id-1", t.begin("B"))
    t.clear()
    val returned = t.begin("A")
    assertEquals("id-0", first)
    assertEquals("id-2", returned)
  }

  @Test
  fun `the ids come from the injected generator, never a hidden clock or counter`() {
    val given = listOf("widget-aaaaaaaa", "widget-bbbbbbbb")
    var taken = 0
    val t = DraftTracker { given[taken++] }
    assertEquals("widget-aaaaaaaa", t.begin("one"))
    assertEquals("widget-aaaaaaaa", t.begin("one"))
    assertEquals("widget-bbbbbbbb", t.begin("two"))
  }
}
