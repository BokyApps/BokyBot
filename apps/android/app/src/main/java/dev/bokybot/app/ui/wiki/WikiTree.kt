package dev.bokybot.app.ui.wiki

import dev.bokybot.app.protocol.WikiPageMetaView
import dev.bokybot.app.protocol.WikiPageView
import java.text.Normalizer
import java.util.Locale

const val WIKI_PLATFORM_FOLDER = "BokyBot"
const val WIKI_MAX_FOLDER_DEPTH = 4
const val WIKI_MAX_FOLDER_NAME = 40
const val WIKI_MAX_TITLE_LENGTH = 120
const val WIKI_MAX_SUMMARY_LENGTH = 200
const val WIKI_MAX_BODY_LENGTH = 32_000

private val NON_SLUG_CHARS = Regex("[^a-z0-9]+")
private val WIKI_SLUG_REGEX = Regex("^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$")

/**
 * Derives a wiki page slug from a title or link target using the exact rule shared by the Hub
 * and Web UI (`packages/ui/src/wiki/slug.ts`): NFKD normalize, ASCII lowercase, collapse runs
 * of non-`[a-z0-9]` to `-`, trim dashes, cap at 80 chars, and trim any trailing dash.
 */
fun wikiSlugOf(title: String): String =
  Normalizer.normalize(title, Normalizer.Form.NFKD)
    .lowercase(Locale.ROOT)
    .replace(NON_SLUG_CHARS, "-")
    .trim('-')
    .take(80)
    .trimEnd('-')

/** Validates a wiki slug against the protocol's `WikiSlug` regex. */
fun isValidWikiSlug(slug: String): Boolean = WIKI_SLUG_REGEX.matches(slug)

/** `BokyBot` itself or anything below it: reserved for the Hub's read-only platform docs. */
fun isPlatformWikiFolder(folder: String): Boolean =
  folder.equals(WIKI_PLATFORM_FOLDER, ignoreCase = true) ||
    folder.startsWith("$WIKI_PLATFORM_FOLDER/", ignoreCase = true)

/**
 * Returns a plain-language reason why [folder] is rejected, or `null` when valid under
 * the protocol's `WikiFolder` rules and outside the read-only `BokyBot` folder.
 * Never quotes user text back in the error string.
 */
fun wikiFolderError(folder: String): String? {
  if (folder.isEmpty()) return null
  if (isPlatformWikiFolder(folder)) {
    return "The BokyBot folder ships with the app; changes there are refused."
  }
  val names = folder.split('/')
  val valid =
    names.size in 1..WIKI_MAX_FOLDER_DEPTH &&
      names.all { name ->
        name.length in 1..WIKI_MAX_FOLDER_NAME &&
          name == name.trim() &&
          name != "." &&
          name != ".." &&
          name.none { ch -> ch == '\\' || ch.isISOControl() || ch.category == CharCategory.FORMAT }
      }
  if (!valid) {
    return "Use up to 4 folder levels, each up to 40 characters, with no leading or trailing spaces."
  }
  return null
}

/** Splits a folder path into non-empty segments; `""` yields an empty list. */
fun wikiSegmentsOf(folder: String): List<String> =
  if (folder.isEmpty()) emptyList() else folder.split('/').filter { it.isNotEmpty() }

/** `Projects/Home server` -> `Projects`; a top-level folder's parent is `""`. */
fun wikiParentOf(folder: String): String = wikiSegmentsOf(folder).dropLast(1).joinToString("/")

/** Every ancestor path from shallowest to [folder] itself: `A/B` -> `["A", "A/B"]`. */
fun wikiAncestorsOf(folder: String): List<String> {
  val names = wikiSegmentsOf(folder)
  return names.indices.map { i -> names.subList(0, i + 1).joinToString("/") }
}

fun wikiFolderOf(page: WikiPageMetaView): String = page.folder.orEmpty()

fun wikiFolderOf(page: WikiPageView): String = page.folder.orEmpty()

/** Remaps [path] when folder [from] is renamed to [to]. */
fun wikiRemapFolderPath(path: String, from: String, to: String): String =
  if (path == from || path.startsWith("$from/")) {
    "$to${path.substring(from.length)}"
  } else {
    path
  }

/** Locale-independent case-insensitive comparator matching `packages/ui/src/wiki/tree.ts`. */
fun wikiCompareText(a: String, b: String): Int {
  val lowerA = a.lowercase(Locale.ROOT)
  val lowerB = b.lowercase(Locale.ROOT)
  if (lowerA != lowerB) return lowerA.compareTo(lowerB)
  return a.compareTo(b)
}

data class WikiFolderNode(
  val name: String,
  val path: String,
  val readOnly: Boolean,
  val folders: List<WikiFolderNode>,
  val pages: List<WikiPageMetaView>,
  val count: Int,
)

sealed interface WikiTreeRow {
  data class FolderRow(
    val node: WikiFolderNode,
    val depth: Int,
    val expanded: Boolean,
  ) : WikiTreeRow

  data class PageRow(
    val page: WikiPageMetaView,
    val depth: Int,
  ) : WikiTreeRow
}

private class MutableFolderBuilder(
  val name: String,
  val path: String,
  val readOnly: Boolean,
) {
  val folders = mutableListOf<MutableFolderBuilder>()
  val pages = mutableListOf<WikiPageMetaView>()

  fun toImmutable(): WikiFolderNode {
    val sortedFolders =
      folders
        .map { it.toImmutable() }
        .sortedWith { a, b ->
          if (a.readOnly != b.readOnly) {
            if (a.readOnly) 1 else -1
          } else {
            wikiCompareText(a.name, b.name)
          }
        }
    val sortedPages =
      pages.sortedWith { a, b ->
        val byTitle = wikiCompareText(a.title, b.title)
        if (byTitle != 0) byTitle else wikiCompareText(a.slug, b.slug)
      }
    val total = sortedPages.size + sortedFolders.sumOf { it.count }
    return WikiFolderNode(
      name = name,
      path = path,
      readOnly = readOnly,
      folders = sortedFolders,
      pages = sortedPages,
      count = total,
    )
  }
}

private fun pageMatchesQuery(page: WikiPageMetaView, lowerQuery: String): Boolean =
  page.title.lowercase(Locale.ROOT).contains(lowerQuery) ||
    page.slug.lowercase(Locale.ROOT).contains(lowerQuery) ||
    page.summary.lowercase(Locale.ROOT).contains(lowerQuery) ||
    page.folder.orEmpty().lowercase(Locale.ROOT).contains(lowerQuery)

private fun filterFolderNode(node: WikiFolderNode, lowerQuery: String): WikiFolderNode? {
  val matchingPages = node.pages.filter { pageMatchesQuery(it, lowerQuery) }
  val matchingFolders = node.folders.mapNotNull { filterFolderNode(it, lowerQuery) }
  if (matchingPages.isEmpty() && matchingFolders.isEmpty()) return null
  return node.copy(
    folders = matchingFolders,
    pages = matchingPages,
    count = matchingPages.size + matchingFolders.sumOf { it.count },
  )
}

/**
 * Builds the nested folder hierarchy from [pages] and any UI-local [extraFolders].
 * Folders sort alphabetically with `BokyBot` (`readOnly = true`) always last; pages sort by
 * title then slug. When [query] is non-blank, filters across title, slug, summary, and folder
 * and prunes empty branches.
 */
fun buildWikiTree(
  pages: List<WikiPageMetaView>,
  extraFolders: List<String> = emptyList(),
  query: String = "",
): WikiFolderNode {
  val root = MutableFolderBuilder(name = "", path = "", readOnly = false)
  val byPath = linkedMapOf("" to root)

  fun ensure(folder: String): MutableFolderBuilder {
    var current = root
    var path = ""
    for (segment in wikiSegmentsOf(folder)) {
      path = if (path.isEmpty()) segment else "$path/$segment"
      val existing = byPath[path]
      if (existing != null) {
        current = existing
      } else {
        val child =
          MutableFolderBuilder(
            name = segment,
            path = path,
            readOnly = isPlatformWikiFolder(path),
          )
        byPath[path] = child
        current.folders.add(child)
        current = child
      }
    }
    return current
  }

  for (page in pages) {
    ensure(wikiFolderOf(page)).pages.add(page)
  }
  for (folder in extraFolders) {
    ensure(folder)
  }

  val built = root.toImmutable()
  val trimmedQuery = query.trim().lowercase(Locale.ROOT)
  if (trimmedQuery.isEmpty()) return built
  return filterFolderNode(built, trimmedQuery)
    ?: WikiFolderNode(
      name = "",
      path = "",
      readOnly = false,
      folders = emptyList(),
      pages = emptyList(),
      count = 0,
    )
}

/**
 * Flattens [root] into visible rows in Obsidian order (folders before pages at each level).
 * When [query] is non-blank, every folder containing matches is auto-expanded so hits are
 * never hidden behind collapsed branches.
 */
fun flattenWikiTree(
  root: WikiFolderNode,
  openFolders: Set<String>,
  query: String = "",
): List<WikiTreeRow> {
  val rows = mutableListOf<WikiTreeRow>()
  val searching = query.trim().isNotEmpty()

  fun walk(node: WikiFolderNode, depth: Int) {
    for (folder in node.folders) {
      val expanded = searching || folder.path in openFolders
      rows.add(WikiTreeRow.FolderRow(node = folder, depth = depth, expanded = expanded))
      if (expanded) {
        walk(folder, depth + 1)
      }
    }
    for (page in node.pages) {
      rows.add(WikiTreeRow.PageRow(page = page, depth = depth))
    }
  }

  walk(root, 0)
  return rows
}

/** Pages whose `links` reference [slug] (excluding self), sorted by title then slug. */
fun wikiBacklinksOf(
  pages: List<WikiPageMetaView>,
  slug: String,
): List<WikiPageMetaView> =
  pages
    .filter { it.slug != slug && it.links.orEmpty().contains(slug) }
    .sortedWith { a, b ->
      val byTitle = wikiCompareText(a.title, b.title)
      if (byTitle != 0) byTitle else wikiCompareText(a.slug, b.slug)
    }

/** Sorted unique non-platform folder paths across [pages] and [extraFolders]. */
fun wikiAllFolders(
  pages: List<WikiPageMetaView>,
  extraFolders: List<String> = emptyList(),
): List<String> {
  val paths = linkedSetOf<String>()
  for (page in pages) {
    for (ancestor in wikiAncestorsOf(wikiFolderOf(page))) {
      if (!isPlatformWikiFolder(ancestor)) paths.add(ancestor)
    }
  }
  for (folder in extraFolders) {
    for (ancestor in wikiAncestorsOf(folder)) {
      if (!isPlatformWikiFolder(ancestor)) paths.add(ancestor)
    }
  }
  return paths.sortedWith(::wikiCompareText)
}
