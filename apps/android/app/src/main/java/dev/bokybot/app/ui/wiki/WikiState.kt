package dev.bokybot.app.ui.wiki

import dev.bokybot.app.protocol.WikiPageView
import dev.bokybot.app.protocol.WikiPendingWrite
import dev.bokybot.app.protocol.WikiWriteInput

/**
 * Editable wiki page state for both creating a new page (`base == null`) and updating an
 * existing page (`base != null`).
 */
data class WikiDraft(
  val slug: String = "",
  val title: String = "",
  val summary: String = "",
  val body: String = "",
  val folder: String = "",
  val base: String? = null,
  val slugCustomized: Boolean = false,
) {
  val isNew: Boolean get() = base == null

  fun resolvedSlug(): String =
    when {
      !isNew -> slug
      slugCustomized || slug.trim().isNotEmpty() -> slug.trim()
      else -> wikiSlugOf(title)
    }

  fun withTitle(nextTitle: String): WikiDraft {
    val clamped = nextTitle.take(WIKI_MAX_TITLE_LENGTH)
    val nextSlug = if (isNew && !slugCustomized) wikiSlugOf(clamped) else slug
    return copy(title = clamped, slug = nextSlug)
  }

  fun withManualSlug(nextSlug: String): WikiDraft =
    if (!isNew) this else copy(slug = nextSlug, slugCustomized = true)

  fun isDirty(initial: WikiDraft): Boolean =
    title != initial.title ||
      summary != initial.summary ||
      folder != initial.folder ||
      body != initial.body ||
      (isNew && resolvedSlug() != initial.resolvedSlug())

  fun validationError(): String? {
    val trimmedTitle = title.trim()
    if (trimmedTitle.isEmpty()) return "Give the page a title."
    if (trimmedTitle.length > WIKI_MAX_TITLE_LENGTH) {
      return "Title must be at most $WIKI_MAX_TITLE_LENGTH characters."
    }
    val finalSlug = resolvedSlug()
    if (finalSlug.isEmpty()) return "Give the page a title with letters or numbers."
    if (!isValidWikiSlug(finalSlug)) {
      return "Use lowercase letters, numbers, and hyphens, up to 80 characters."
    }
    val folderErr = wikiFolderError(folder.trim())
    if (folderErr != null) return folderErr
    if (summary.length > WIKI_MAX_SUMMARY_LENGTH) {
      return "Summary must be at most $WIKI_MAX_SUMMARY_LENGTH characters."
    }
    if (body.length > WIKI_MAX_BODY_LENGTH) {
      return "Body must be at most $WIKI_MAX_BODY_LENGTH characters."
    }
    return null
  }

  fun toWriteInput(): WikiWriteInput =
    WikiWriteInput(
      slug = resolvedSlug(),
      title = title.trim(),
      summary = summary.trim(),
      body = body,
      base = base,
      folder = folder.trim(),
    )

  companion object {
    fun forNew(
      slug: String = "",
      title: String = "",
      folder: String = "",
    ): WikiDraft {
      val trimmedSlug = slug.trim()
      val trimmedTitle = title.take(WIKI_MAX_TITLE_LENGTH)
      return WikiDraft(
        slug = if (trimmedSlug.isNotEmpty()) trimmedSlug else wikiSlugOf(trimmedTitle),
        title = trimmedTitle,
        folder = folder.trim(),
        base = null,
        slugCustomized = trimmedSlug.isNotEmpty(),
      )
    }

    fun forExisting(page: WikiPageView, revision: String): WikiDraft =
      WikiDraft(
        slug = page.slug,
        title = page.title,
        summary = page.summary,
        body = page.body,
        folder = wikiFolderOf(page),
        base = revision,
        slugCustomized = true,
      )
  }
}

/** Navigation stack for moving between wiki pages via `[[wikilinks]]` and Back. */
data class WikiHistoryStack(val entries: List<String> = emptyList()) {
  val current: String? get() = entries.lastOrNull()

  val canPop: Boolean get() = entries.isNotEmpty()

  fun push(slug: String): WikiHistoryStack {
    if (slug.isBlank()) return this
    if (entries.lastOrNull() == slug) return this
    return copy(entries = entries + slug)
  }

  fun pop(): WikiHistoryStack =
    if (entries.isEmpty()) this else copy(entries = entries.dropLast(1))

  fun removeSlug(slug: String): WikiHistoryStack {
    val filtered = mutableListOf<String>()
    for (entry in entries) {
      if (entry != slug && filtered.lastOrNull() != entry) {
        filtered.add(entry)
      }
    }
    return copy(entries = filtered)
  }

  fun clear(): WikiHistoryStack =
    if (entries.isEmpty()) this else WikiHistoryStack()
}

/** Card heading for a pending wiki change, matching `packages/ui/src/wiki/WikiPending.tsx`. */
fun pendingWikiHeading(write: WikiPendingWrite): String =
  if (write.kind == "write") write.title else "New source: ${write.title}"

/** Plain-language explanation of why a pending wiki change is waiting for review. */
fun pendingWikiReason(write: WikiPendingWrite): String =
  if (write.reason == "tainted") {
    "This came from a run that read something outside your chat, such as a web page, a file, a device or another page. Check it before it goes into your wiki."
  } else {
    "This came from a run nobody was watching, such as a routine or a background job. Check it before it goes into your wiki."
  }
