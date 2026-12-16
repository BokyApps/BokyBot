package dev.bokybot.app.ui.markdown

import dev.bokybot.app.core.SafeLinks
import dev.bokybot.app.ui.wiki.wikiSlugOf
import org.commonmark.ext.gfm.strikethrough.Strikethrough
import org.commonmark.ext.gfm.strikethrough.StrikethroughExtension
import org.commonmark.ext.gfm.tables.TableBlock
import org.commonmark.ext.gfm.tables.TableBody
import org.commonmark.ext.gfm.tables.TableCell
import org.commonmark.ext.gfm.tables.TableHead
import org.commonmark.ext.gfm.tables.TableRow
import org.commonmark.ext.gfm.tables.TablesExtension
import org.commonmark.node.BlockQuote
import org.commonmark.node.BulletList
import org.commonmark.node.Code
import org.commonmark.node.Document
import org.commonmark.node.Emphasis
import org.commonmark.node.FencedCodeBlock
import org.commonmark.node.HardLineBreak
import org.commonmark.node.Heading
import org.commonmark.node.HtmlBlock
import org.commonmark.node.HtmlInline
import org.commonmark.node.Image
import org.commonmark.node.IndentedCodeBlock
import org.commonmark.node.Link
import org.commonmark.node.ListItem
import org.commonmark.node.Node
import org.commonmark.node.OrderedList
import org.commonmark.node.Paragraph
import org.commonmark.node.SoftLineBreak
import org.commonmark.node.StrongEmphasis
import org.commonmark.node.Text
import org.commonmark.node.ThematicBreak
import org.commonmark.parser.Parser

sealed interface MdBlock {
  data class HeadingBlock(val level: Int, val inlines: List<MdInline>) : MdBlock

  data class ParagraphBlock(val inlines: List<MdInline>) : MdBlock

  data class CodeBlock(val language: String?, val code: String) : MdBlock

  data class QuoteBlock(val blocks: List<MdBlock>) : MdBlock

  data class BulletListBlock(val items: List<List<MdBlock>>) : MdBlock

  data class OrderedListBlock(val startNumber: Int, val items: List<List<MdBlock>>) : MdBlock

  data class Table(
    val headers: List<List<MdInline>>,
    val rows: List<List<List<MdInline>>>,
  ) : MdBlock

  data object ThematicBreakBlock : MdBlock
}

sealed interface MdInline {
  data class TextSpan(val text: String) : MdInline

  data class StrongSpan(val children: List<MdInline>) : MdInline

  data class EmphasisSpan(val children: List<MdInline>) : MdInline

  data class StrikethroughSpan(val children: List<MdInline>) : MdInline

  data class CodeSpan(val code: String) : MdInline

  /** Strictly validated external link (`http` or `https` only). */
  data class LinkSpan(val url: String, val children: List<MdInline>) : MdInline

  /** Internal wiki link (`[[slug]]` or `[[slug|Label]]`), only emitted when `parseWikiLinks = true`. */
  data class WikiLinkSpan(val slug: String, val label: String) : MdInline

  data object HardBreakSpan : MdInline

  data object SoftBreakSpan : MdInline
}

/**
 * Pure-Kotlin CommonMark + GFM parser producing safe, immutable UI blocks.
 *
 * Security invariants:
 * - Raw HTML blocks and inline HTML are kept strictly as literal plain text.
 * - Links are validated via [SafeLinks.parseSafeExternalUrl]; unsafe schemes (`javascript:`,
 *   `intent:`, `file:`, `content:`, `data:`) degrade to plain text with no clickable target.
 */
object MarkdownParser {
  private val parser: Parser =
    Parser.builder()
      .extensions(listOf(StrikethroughExtension.create(), TablesExtension.create()))
      .build()

  fun parse(
    markdown: String,
    parseWikiLinks: Boolean = false,
  ): List<MdBlock> {
    if (markdown.isEmpty()) return emptyList()
    val doc = parser.parse(markdown) as? Document ?: return emptyList()
    return collectBlocks(doc, parseWikiLinks)
  }

  private fun collectBlocks(parent: Node, parseWikiLinks: Boolean): List<MdBlock> {
    val out = ArrayList<MdBlock>()
    var child = parent.firstChild
    while (child != null) {
      when (child) {
        is Heading -> out.add(MdBlock.HeadingBlock(child.level, collectInlines(child, parseWikiLinks = parseWikiLinks)))
        is Paragraph -> out.add(MdBlock.ParagraphBlock(collectInlines(child, parseWikiLinks = parseWikiLinks)))
        is FencedCodeBlock -> {
          val lang = child.info?.trim()?.substringBefore(' ')?.takeIf { it.isNotEmpty() }
          out.add(MdBlock.CodeBlock(lang, child.literal.trimEnd('\n')))
        }
        is IndentedCodeBlock -> {
          out.add(MdBlock.CodeBlock(null, child.literal.trimEnd('\n')))
        }
        is BlockQuote -> out.add(MdBlock.QuoteBlock(collectBlocks(child, parseWikiLinks)))
        is BulletList -> {
          val items = collectListItems(child, parseWikiLinks)
          if (items.isNotEmpty()) out.add(MdBlock.BulletListBlock(items))
        }
        is OrderedList -> {
          val items = collectListItems(child, parseWikiLinks)
          val start = child.markerStartNumber ?: 1
          if (items.isNotEmpty()) out.add(MdBlock.OrderedListBlock(start, items))
        }
        is TableBlock -> parseTable(child, parseWikiLinks)?.let { out.add(it) }
        is ThematicBreak -> out.add(MdBlock.ThematicBreakBlock)
        is HtmlBlock -> {
          val raw = child.literal?.trimEnd('\n').orEmpty()
          if (raw.isNotEmpty()) {
            out.add(MdBlock.ParagraphBlock(listOf(MdInline.TextSpan(raw))))
          }
        }
        else -> {
          val nested = collectBlocks(child, parseWikiLinks)
          if (nested.isNotEmpty()) out.addAll(nested)
        }
      }
      child = child.next
    }
    return out
  }

  private fun collectListItems(listNode: Node, parseWikiLinks: Boolean): List<List<MdBlock>> {
    val items = ArrayList<List<MdBlock>>()
    var item = listNode.firstChild
    while (item != null) {
      if (item is ListItem) {
        items.add(collectBlocks(item, parseWikiLinks))
      }
      item = item.next
    }
    return items
  }

  private fun parseTable(table: TableBlock, parseWikiLinks: Boolean): MdBlock.Table? {
    val headers = ArrayList<List<MdInline>>()
    val rows = ArrayList<List<List<MdInline>>>()
    var child = table.firstChild
    while (child != null) {
      when (child) {
        is TableHead -> {
          var row = child.firstChild
          while (row != null) {
            if (row is TableRow && headers.isEmpty()) {
              headers.addAll(collectRowCells(row, parseWikiLinks))
            }
            row = row.next
          }
        }
        is TableBody -> {
          var row = child.firstChild
          while (row != null) {
            if (row is TableRow) {
              rows.add(collectRowCells(row, parseWikiLinks))
            }
            row = row.next
          }
        }
      }
      child = child.next
    }
    if (headers.isEmpty() && rows.isEmpty()) return null
    return MdBlock.Table(headers, rows)
  }

  private fun collectRowCells(row: TableRow, parseWikiLinks: Boolean): List<List<MdInline>> {
    val cells = ArrayList<List<MdInline>>()
    var cell = row.firstChild
    while (cell != null) {
      if (cell is TableCell) {
        cells.add(collectInlines(cell, parseWikiLinks = parseWikiLinks))
      }
      cell = cell.next
    }
    return cells
  }

  private fun collectInlines(
    parent: Node,
    inLink: Boolean = false,
    parseWikiLinks: Boolean = false,
  ): List<MdInline> {
    val out = ArrayList<MdInline>()
    var child = parent.firstChild
    while (child != null) {
      when (child) {
        is Text -> {
          // CommonMark splits bracket sequences such as `[[slug]]` across adjacent Text siblings.
          // Coalesce consecutive Text nodes before scanning for wikilinks and bare URLs.
          val merged = StringBuilder(child.literal)
          var cursor: Node = child
          while (true) {
            val nextNode = cursor.next
            if (nextNode is Text) {
              merged.append(nextNode.literal)
              cursor = nextNode
            } else {
              break
            }
          }
          child = cursor
          val literal = merged.toString()
          if (inLink) {
            out.add(MdInline.TextSpan(literal))
          } else {
            collectTextWithLinks(literal, parseWikiLinks, out)
          }
        }
        is StrongEmphasis -> out.add(MdInline.StrongSpan(collectInlines(child, inLink, parseWikiLinks)))
        is Emphasis -> out.add(MdInline.EmphasisSpan(collectInlines(child, inLink, parseWikiLinks)))
        is Strikethrough -> out.add(MdInline.StrikethroughSpan(collectInlines(child, inLink, parseWikiLinks)))
        is Code -> out.add(MdInline.CodeSpan(child.literal))
        is Link -> {
          val children = collectInlines(child, inLink = true, parseWikiLinks = parseWikiLinks)
          val safe = SafeLinks.parseSafeExternalUrl(child.destination)
          if (safe != null) {
            out.add(MdInline.LinkSpan(safe, children))
          } else {
            out.addAll(children)
          }
        }
        is Image -> {
          val alt = collectInlines(child, inLink = true, parseWikiLinks = parseWikiLinks)
          val safe = SafeLinks.parseSafeExternalUrl(child.destination)
          if (safe != null) {
            out.add(MdInline.LinkSpan(safe, alt.ifEmpty { listOf(MdInline.TextSpan(safe)) }))
          } else if (alt.isNotEmpty()) {
            out.addAll(alt)
          }
        }
        is HtmlInline -> out.add(MdInline.TextSpan(child.literal))
        is HardLineBreak -> out.add(MdInline.HardBreakSpan)
        is SoftLineBreak -> out.add(MdInline.SoftBreakSpan)
        else -> out.addAll(collectInlines(child, inLink, parseWikiLinks))
      }
      child = child.next
    }
    return out
  }

  private fun collectTextWithLinks(
    text: String,
    parseWikiLinks: Boolean,
    out: MutableList<MdInline>,
  ) {
    if (text.isEmpty()) return
    val plain = StringBuilder()
    var i = 0
    while (i < text.length) {
      if (parseWikiLinks && text.startsWith("[[", i)) {
        val searchStart = i + 2
        val windowEnd = minOf(text.length, searchStart + WIKI_LINK_WINDOW)
        val close = findClosingWikiBrackets(text, searchStart, windowEnd)
        if (close > searchStart) {
          val rawBody = text.substring(searchStart, close)
          val bar = rawBody.indexOf('|')
          val target = (if (bar < 0) rawBody else rawBody.substring(0, bar)).trim()
          val label = (if (bar < 0) rawBody else rawBody.substring(bar + 1)).trim().ifEmpty { target }
          val slug = wikiSlugOf(target)
          if (slug.isNotEmpty() && !target.startsWith("raw/", ignoreCase = true)) {
            if (plain.isNotEmpty()) {
              out.add(MdInline.TextSpan(plain.toString()))
              plain.setLength(0)
            }
            out.add(MdInline.WikiLinkSpan(slug = slug, label = label))
            i = close + 2
            continue
          }
        }
      }
      val startsScheme =
        (text.regionMatches(i, "https://", 0, 8, ignoreCase = true) ||
          text.regionMatches(i, "http://", 0, 7, ignoreCase = true)) &&
          (i == 0 || !text[i - 1].isLetterOrDigit())
      if (startsScheme) {
        var j = i
        var openParens = 0
        while (j < text.length && j - i < MAX_AUTOLINK_LENGTH) {
          val ch = text[j]
          if (ch.isWhitespace() || ch in AUTOLINK_STOP_CHARS) break
          if (ch == '(') {
            openParens += 1
          } else if (ch == ')') {
            if (openParens == 0) break
            openParens -= 1
          }
          j += 1
        }
        var rawEnd = j
        while (rawEnd > i && text[rawEnd - 1] in TRAILING_PUNCTUATION) {
          rawEnd -= 1
        }
        val raw = text.substring(i, rawEnd)
        val safe = SafeLinks.parseSafeExternalUrl(raw)
        if (safe != null) {
          if (plain.isNotEmpty()) {
            out.add(MdInline.TextSpan(plain.toString()))
            plain.setLength(0)
          }
          out.add(MdInline.LinkSpan(safe, listOf(MdInline.TextSpan(raw))))
          i = rawEnd
          continue
        }
        // Advance past the full scanned token so rejected URLs are never rescanned character by character.
        plain.append(text, i, j)
        i = j
        continue
      }
      plain.append(text[i])
      i += 1
    }
    if (plain.isNotEmpty()) {
      out.add(MdInline.TextSpan(plain.toString()))
    }
  }

  private fun findClosingWikiBrackets(
    text: String,
    start: Int,
    endExclusive: Int,
  ): Int {
    var idx = start
    while (idx + 1 < endExclusive) {
      val ch = text[idx]
      if (ch == '\n' || ch == '\r') return -1
      if (ch == ']' && text[idx + 1] == ']') return idx
      idx += 1
    }
    return -1
  }

  private const val MAX_AUTOLINK_LENGTH = 2048
  private const val WIKI_LINK_WINDOW = 300
  private const val AUTOLINK_STOP_CHARS = "<>\"'`[]"
  private const val TRAILING_PUNCTUATION = ".,;:!?"
}
