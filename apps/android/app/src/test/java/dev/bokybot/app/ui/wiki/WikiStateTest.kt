package dev.bokybot.app.ui.wiki

import dev.bokybot.app.protocol.WikiPageView
import dev.bokybot.app.protocol.WikiPendingWrite
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WikiStateTest {
  @Test
  fun `WikiDraft auto-generates slug from title until manually customized`() {
    val initial = WikiDraft.forNew(folder = "Projects")
    assertTrue(initial.isNew)
    assertFalse(initial.slugCustomized)

    val titled = initial.withTitle("Home Server Notes")
    assertEquals("home-server-notes", titled.slug)
    assertEquals("home-server-notes", titled.resolvedSlug())

    val retitled = titled.withTitle("Home Lab")
    assertEquals("home-lab", retitled.slug)

    val manual = retitled.withManualSlug("custom-lab")
    assertTrue(manual.slugCustomized)
    assertEquals("custom-lab", manual.resolvedSlug())

    val afterTitleChange = manual.withTitle("Completely New Title")
    assertEquals("custom-lab", afterTitleChange.slug)
    assertEquals("custom-lab", afterTitleChange.resolvedSlug())
  }

  @Test
  fun `WikiDraft detects dirty changes and validates bounds`() {
    val initial = WikiDraft.forNew(slug = "todo", title = "Todo", folder = "Work")
    assertTrue(initial.slugCustomized)
    assertFalse(initial.isDirty(initial))
    assertNull(initial.validationError())

    assertTrue(initial.copy(body = "Hello").isDirty(initial))
    assertTrue(initial.copy(folder = "").isDirty(initial))

    assertNotNull(WikiDraft.forNew(title = "").validationError())
    assertNotNull(WikiDraft.forNew(title = "!!!").validationError())
    assertNotNull(WikiDraft.forNew(slug = "Bad_Slug", title = "Valid Title").validationError())
    assertNotNull(WikiDraft.forNew(title = "Valid", folder = "BokyBot/Docs").validationError())
    assertNotNull(WikiDraft.forNew(title = "Valid").copy(summary = "x".repeat(201)).validationError())
    assertNotNull(WikiDraft.forNew(title = "Valid").copy(body = "x".repeat(32_001)).validationError())

    val input = initial.copy(title = "  Todo  ", summary = "  Daily list  ", folder = "  ").toWriteInput()
    assertEquals("todo", input.slug)
    assertEquals("Todo", input.title)
    assertEquals("Daily list", input.summary)
    assertEquals("", input.folder)
    assertNull(input.base)
  }

  @Test
  fun `WikiDraft for existing page locks slug and carries base revision`() {
    val rev = "sha256:" + "a".repeat(64)
    val page =
      WikiPageView(
        slug = "home",
        title = "Home",
        summary = "Start here",
        folder = "General",
        body = "Hello [[projects]]",
      )
    val draft = WikiDraft.forExisting(page, rev)
    assertFalse(draft.isNew)
    assertEquals("home", draft.resolvedSlug())
    assertEquals("home", draft.withManualSlug("other").resolvedSlug())
    assertEquals("home", draft.withTitle("Updated Home").resolvedSlug())
    assertEquals(rev, draft.toWriteInput().base)
  }

  @Test
  fun `WikiHistoryStack pushes, deduplicates, pops, and removes deleted slugs`() {
    val empty = WikiHistoryStack()
    assertNull(empty.current)
    assertFalse(empty.canPop)

    val s1 = empty.push("home").push("home").push("projects").push("bokyapps")
    assertEquals(listOf("home", "projects", "bokyapps"), s1.entries)
    assertEquals("bokyapps", s1.current)
    assertTrue(s1.canPop)

    val s2 = s1.pop()
    assertEquals("projects", s2.current)
    assertEquals(empty, empty.push("only").pop())

    val withRepeat = WikiHistoryStack(listOf("home", "deleted", "home"))
    assertEquals(listOf("home"), withRepeat.removeSlug("deleted").entries)
    assertEquals(emptyList<String>(), s1.clear().entries)
  }

  @Test
  fun `pending wiki heading and reason match web parity`() {
    val write =
      WikiPendingWrite(
        id = "wkw_1",
        botId = "bot_1",
        kind = "write",
        reason = "tainted",
        slug = "server",
        title = "Home Server",
        preview = "Body",
        length = 4,
      )
    assertEquals("Home Server", pendingWikiHeading(write))
    assertTrue(pendingWikiReason(write).contains("outside your chat"))

    val ingest = write.copy(kind = "ingest", reason = "unattended", title = "Release Notes")
    assertEquals("New source: Release Notes", pendingWikiHeading(ingest))
    assertTrue(pendingWikiReason(ingest).contains("nobody was watching"))
  }
}
