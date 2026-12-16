package dev.bokybot.app.ui.wiki

import dev.bokybot.app.protocol.WikiPageMetaView
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WikiTreeTest {
  private fun page(
    slug: String,
    title: String = slug,
    summary: String = "",
    folder: String? = null,
    platform: Boolean? = null,
    links: List<String>? = null,
  ) =
    WikiPageMetaView(
      slug = slug,
      title = title,
      summary = summary,
      updated = "2026-12-15",
      platform = platform,
      folder = folder,
      links = links,
    )

  @Test
  fun `wikiSlugOf matches hub and web slug rules`() {
    assertEquals("the-title", wikiSlugOf("  The -- Title!  "))
    assertEquals("cafe", wikiSlugOf("Café"))
    assertEquals("etc-passwd", wikiSlugOf("../../etc/passwd"))
    assertEquals("projects-note", wikiSlugOf("Projects/Note"))
    assertEquals("", wikiSlugOf("!!!"))
    assertEquals("", wikiSlugOf("   "))

    val longTitle = "a".repeat(79) + " bbbbb"
    val slug = wikiSlugOf(longTitle)
    assertTrue(slug.length <= 80)
    assertFalse(slug.endsWith("-"))
    assertEquals("a".repeat(79), slug)
  }

  @Test
  fun `isValidWikiSlug enforces protocol WikiSlug regex`() {
    assertTrue(isValidWikiSlug("a"))
    assertTrue(isValidWikiSlug("9"))
    assertTrue(isValidWikiSlug("home-server-2"))
    assertTrue(isValidWikiSlug("a".repeat(80)))

    assertFalse(isValidWikiSlug(""))
    assertFalse(isValidWikiSlug("-home"))
    assertFalse(isValidWikiSlug("home-"))
    assertFalse(isValidWikiSlug("Home"))
    assertFalse(isValidWikiSlug("home_page"))
    assertFalse(isValidWikiSlug("a".repeat(81)))
  }

  @Test
  fun `isPlatformWikiFolder detects BokyBot folder case-insensitively`() {
    assertTrue(isPlatformWikiFolder("BokyBot"))
    assertTrue(isPlatformWikiFolder("bokybot"))
    assertTrue(isPlatformWikiFolder("BokyBot/Guides"))
    assertTrue(isPlatformWikiFolder("BOKYBOT/Getting Started"))

    assertFalse(isPlatformWikiFolder(""))
    assertFalse(isPlatformWikiFolder("Projects"))
    assertFalse(isPlatformWikiFolder("Projects/BokyBot"))
    assertFalse(isPlatformWikiFolder("BokyBot2"))
  }

  @Test
  fun `wikiFolderError validates protocol bounds and never quotes user input`() {
    assertNull(wikiFolderError(""))
    assertNull(wikiFolderError("Projects"))
    assertNull(wikiFolderError("Projects/Home server"))
    assertNull(wikiFolderError("a/b/c/d"))

    val platformErr = wikiFolderError("BokyBot/Secret")
    assertEquals("The BokyBot folder ships with the app; changes there are refused.", platformErr)
    assertFalse(platformErr!!.contains("Secret"))

    val expectedFormatErr =
      "Use up to 4 folder levels, each up to 40 characters, with no leading or trailing spaces."
    val invalidFolders =
      listOf(
        "Home//Other",
        "/Projects",
        "Projects/",
        "a/b/c/d/e",
        ".",
        "..",
        "a/../b",
        " alpha-sentinel",
        "omega-sentinel ",
        "a\\b",
        "bad\u0007name",
        "bad\u200Bname",
        "x".repeat(41),
      )
    for (bad in invalidFolders) {
      val err = wikiFolderError(bad)
      assertNotNull("Expected error for: $bad", err)
      assertEquals("Unexpected message for: $bad", expectedFormatErr, err)
      val token = bad.trim()
      if (token.length > 5) {
        assertFalse("Error must not echo input: $bad", err!!.contains(token))
      }
    }
  }

  @Test
  fun `folder path helpers split, find parent, find ancestors, and remap`() {
    assertEquals(emptyList<String>(), wikiSegmentsOf(""))
    assertEquals(listOf("Projects", "BokyApps"), wikiSegmentsOf("Projects/BokyApps"))
    assertEquals("", wikiParentOf("Projects"))
    assertEquals("Projects", wikiParentOf("Projects/BokyApps"))
    assertEquals(listOf("Projects", "Projects/BokyApps", "Projects/BokyApps/Android"), wikiAncestorsOf("Projects/BokyApps/Android"))

    assertEquals("Work", wikiRemapFolderPath("Projects", "Projects", "Work"))
    assertEquals("Work/BokyApps", wikiRemapFolderPath("Projects/BokyApps", "Projects", "Work"))
    assertEquals("Projects2/Other", wikiRemapFolderPath("Projects2/Other", "Projects", "Work"))
  }

  @Test
  fun `buildWikiTree builds nested folders, sorts BokyBot last, and counts recursively`() {
    val pages =
      listOf(
        page("z-root", title = "Zeta", folder = null),
        page("a-root", title = "Alpha", folder = ""),
        page("app", title = "BokyApps", folder = "Projects/BokyApps"),
        page("overview", title = "Overview", folder = "Projects"),
        page("guide", title = "Getting Started", folder = "BokyBot", platform = true),
        page("server", title = "Home Server", folder = "Systems"),
      )

    val tree = buildWikiTree(pages, extraFolders = listOf("How-to"))
    assertEquals(6, tree.count)
    assertEquals(listOf("How-to", "Projects", "Systems", "BokyBot"), tree.folders.map { it.name })
    assertTrue(tree.folders.last().readOnly)
    assertFalse(tree.folders.first().readOnly)

    val projects = tree.folders.first { it.name == "Projects" }
    assertEquals(2, projects.count)
    assertEquals(listOf("BokyApps"), projects.folders.map { it.name })
    assertEquals(listOf("overview"), projects.pages.map { it.slug })
    assertEquals(listOf("a-root", "z-root"), tree.pages.map { it.slug })
  }

  @Test
  fun `flattenWikiTree respects openFolders and auto-expands matches during search`() {
    val pages =
      listOf(
        page("root-note", title = "Root Note"),
        page("nas", title = "NAS Setup", summary = "Synology backup guide", folder = "Systems/Storage"),
        page("recipe", title = "Pasta", summary = "Dinner idea", folder = "Personal"),
      )
    val tree = buildWikiTree(pages)

    // Collapsed by default: folders appear before top-level pages, children stay hidden.
    val collapsedRows = flattenWikiTree(tree, openFolders = emptySet())
    assertEquals(
      listOf("folder:Personal:0:false", "folder:Systems:0:false", "page:root-note:0"),
      collapsedRows.map { rowKey(it) },
    )

    // Expanding Systems reveals Systems/Storage, still keeping Storage collapsed.
    val partialRows = flattenWikiTree(tree, openFolders = setOf("Systems"))
    assertEquals(
      listOf("folder:Personal:0:false", "folder:Systems:0:true", "folder:Systems/Storage:1:false", "page:root-note:0"),
      partialRows.map { rowKey(it) },
    )

    // Searching by summary auto-expands Systems and Systems/Storage and prunes non-matches.
    val searchTree = buildWikiTree(pages, query = "synology")
    val searchRows = flattenWikiTree(searchTree, openFolders = emptySet(), query = "synology")
    assertEquals(
      listOf("folder:Systems:0:true", "folder:Systems/Storage:1:true", "page:nas:2"),
      searchRows.map { rowKey(it) },
    )

    // Searching by folder name matches pages inside that folder.
    val folderSearch = buildWikiTree(pages, query = "storage")
    assertEquals(1, folderSearch.count)
    val slugSearch = buildWikiTree(pages, query = "root-note")
    assertEquals(1, slugSearch.count)
    assertEquals("root-note", slugSearch.pages.single().slug)
  }

  @Test
  fun `wikiBacklinksOf excludes self and sorts by title`() {
    val pages =
      listOf(
        page("home", title = "Home", links = listOf("home", "projects")),
        page("z-ref", title = "Zebra", links = listOf("home")),
        page("a-ref", title = "Alpha", links = listOf("home", "other")),
        page("unrelated", title = "Unrelated", links = listOf("other")),
      )

    val backlinks = wikiBacklinksOf(pages, "home")
    assertEquals(listOf("a-ref", "z-ref"), backlinks.map { it.slug })
  }

  @Test
  fun `wikiAllFolders returns sorted unique writable folders including ancestors`() {
    val pages =
      listOf(
        page("p1", folder = "Projects/BokyApps"),
        page("p2", folder = "Systems"),
        page("p3", folder = "BokyBot/Docs", platform = true),
      )

    val folders = wikiAllFolders(pages, extraFolders = listOf("How-to", "Projects"))
    assertEquals(listOf("How-to", "Projects", "Projects/BokyApps", "Systems"), folders)
  }

  private fun rowKey(row: WikiTreeRow): String =
    when (row) {
      is WikiTreeRow.FolderRow -> "folder:${row.node.path}:${row.depth}:${row.expanded}"
      is WikiTreeRow.PageRow -> "page:${row.page.slug}:${row.depth}"
    }
}
