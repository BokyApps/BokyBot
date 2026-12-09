package dev.bokybot.app.ui.markdown

import dev.bokybot.app.core.SafeLinks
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

  fun parse(markdown: String): List<MdBlock> {
    if (markdown.isEmpty()) return emptyList()
    val doc = parser.parse(markdown) as? Document ?: return emptyList()
    return collectBlocks(doc)
  }

  private fun collectBlocks(parent: Node): List<MdBlock> {
    val out = ArrayList<MdBlock>()
    var child = parent.firstChild
    while (child != null) {
      when (child) {
        is Heading -> out.add(MdBlock.HeadingBlock(child.level, collectInlines(child)))
        is Paragraph -> out.add(MdBlock.ParagraphBlock(collectInlines(child)))
        is FencedCodeBlock -> {
          val lang = child.info?.trim()?.substringBefore(' ')?.takeIf { it.isNotEmpty() }
          out.add(MdBlock.CodeBlock(lang, child.literal.trimEnd('\n')))
        }
        is IndentedCodeBlock -> {
          out.add(MdBlock.CodeBlock(null, child.literal.trimEnd('\n')))
        }
        is BlockQuote -> out.add(MdBlock.QuoteBlock(collectBlocks(child)))
        is BulletList -> {
          val items = collectListItems(child)
          if (items.isNotEmpty()) out.add(MdBlock.BulletListBlock(items))
        }
        is OrderedList -> {
          val items = collectListItems(child)
          val start = child.markerStartNumber ?: 1
          if (items.isNotEmpty()) out.add(MdBlock.OrderedListBlock(start, items))
        }
        is TableBlock -> parseTable(child)?.let { out.add(it) }
        is ThematicBreak -> out.add(MdBlock.ThematicBreakBlock)
        is HtmlBlock -> {
          val raw = child.literal?.trimEnd('\n').orEmpty()
          if (raw.isNotEmpty()) {
            out.add(MdBlock.ParagraphBlock(listOf(MdInline.TextSpan(raw))))
          }
        }
        else -> {
          val nested = collectBlocks(child)
          if (nested.isNotEmpty()) out.addAll(nested)
        }
      }
      child = child.next
    }
    return out
  }

  private fun collectListItems(listNode: Node): List<List<MdBlock>> {
    val items = ArrayList<List<MdBlock>>()
    var item = listNode.firstChild
    while (item != null) {
      if (item is ListItem) {
        items.add(collectBlocks(item))
      }
      item = item.next
    }
    return items
  }

  private fun parseTable(table: TableBlock): MdBlock.Table? {
    val headers = ArrayList<List<MdInline>>()
    val rows = ArrayList<List<List<MdInline>>>()
    var child = table.firstChild
    while (child != null) {
      when (child) {
        is TableHead -> {
          var row = child.firstChild
          while (row != null) {
            if (row is TableRow && headers.isEmpty()) {
              headers.addAll(collectRowCells(row))
            }
            row = row.next
          }
        }
        is TableBody -> {
          var row = child.firstChild
          while (row != null) {
            if (row is TableRow) {
              rows.add(collectRowCells(row))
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

  private fun collectRowCells(row: TableRow): List<List<MdInline>> {
    val cells = ArrayList<List<MdInline>>()
    var cell = row.firstChild
    while (cell != null) {
      if (cell is TableCell) {
        cells.add(collectInlines(cell))
      }
      cell = cell.next
    }
    return cells
  }

  private fun collectInlines(parent: Node): List<MdInline> {
    val out = ArrayList<MdInline>()
    var child = parent.firstChild
    while (child != null) {
      when (child) {
        is Text -> out.add(MdInline.TextSpan(child.literal))
        is StrongEmphasis -> out.add(MdInline.StrongSpan(collectInlines(child)))
        is Emphasis -> out.add(MdInline.EmphasisSpan(collectInlines(child)))
        is Strikethrough -> out.add(MdInline.StrikethroughSpan(collectInlines(child)))
        is Code -> out.add(MdInline.CodeSpan(child.literal))
        is Link -> {
          val children = collectInlines(child)
          val safe = SafeLinks.parseSafeExternalUrl(child.destination)
          if (safe != null) {
            out.add(MdInline.LinkSpan(safe, children))
          } else {
            out.addAll(children)
          }
        }
        is Image -> {
          val alt = collectInlines(child)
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
        else -> out.addAll(collectInlines(child))
      }
      child = child.next
    }
    return out
  }
}
