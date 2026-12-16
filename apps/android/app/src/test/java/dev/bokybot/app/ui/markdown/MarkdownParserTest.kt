package dev.bokybot.app.ui.markdown

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class MarkdownParserTest {
  @Test
  fun `parses headings, fenced code blocks, lists, and GFM tables`() {
    val md =
      """
      # Heading One
      
      Paragraph with **bold**, *italic*, ~~strike~~, and `inline`.
      
      ```kotlin
      fun hi() = println("ok")
      ```
      
      | Name | Value |
      | ---- | ----- |
      | a | 1 |
      """.trimIndent()

    val blocks = MarkdownParser.parse(md)
    assertTrue(blocks[0] is MdBlock.HeadingBlock)
    assertEquals(1, (blocks[0] as MdBlock.HeadingBlock).level)

    val para = blocks[1] as MdBlock.ParagraphBlock
    assertTrue(para.inlines.any { it is MdInline.StrongSpan })
    assertTrue(para.inlines.any { it is MdInline.EmphasisSpan })
    assertTrue(para.inlines.any { it is MdInline.StrikethroughSpan })
    assertTrue(para.inlines.any { it is MdInline.CodeSpan && it.code == "inline" })

    val code = blocks[2] as MdBlock.CodeBlock
    assertEquals("kotlin", code.language)
    assertEquals("""fun hi() = println("ok")""", code.code)

    val table = blocks[3] as MdBlock.Table
    assertEquals(2, table.headers.size)
    assertEquals(1, table.rows.size)
  }

  @Test
  fun `allows safe https links and strips unsafe schemes to plain text`() {
    val safeBlocks = MarkdownParser.parse("[Docs](https://bokybot.dev/docs)")
    val safePara = safeBlocks.single() as MdBlock.ParagraphBlock
    val link = safePara.inlines.single() as MdInline.LinkSpan
    assertEquals("https://bokybot.dev/docs", link.url)

    val unsafeTargets = listOf(
      "[Bad](javascript:alert(1))",
      "[Intent](intent://scan/#Intent;end)",
      "[File](file:///etc/passwd)",
      "[Data](data:text/html,hi)",
    )
    for (raw in unsafeTargets) {
      val para = MarkdownParser.parse(raw).single() as MdBlock.ParagraphBlock
      assertTrue("Unsafe link should not produce LinkSpan: $raw", para.inlines.none { it is MdInline.LinkSpan })
    }
  }

  @Test
  fun `renders raw HTML strictly as plain text`() {
    val blocks = MarkdownParser.parse("<script>alert(1)</script>")
    val para = blocks.single() as MdBlock.ParagraphBlock
    val span = para.inlines.single() as MdInline.TextSpan
    assertEquals("<script>alert(1)</script>", span.text)
  }

  @Test
  fun `autolinks bare http and https urls cleanly while excluding punctuation, parens, and code`() {
    val para = MarkdownParser.parse("Check https://example.com/docs?a=1#top. And (http://bokybot.dev/wiki/Foo_(bar)).").single() as MdBlock.ParagraphBlock
    val links = para.inlines.filterIsInstance<MdInline.LinkSpan>()
    assertEquals(
      listOf("https://example.com/docs?a=1#top", "http://bokybot.dev/wiki/Foo_(bar)"),
      links.map { it.url },
    )
    assertEquals(".", (para.inlines.last() as MdInline.TextSpan).text.takeLast(1))

    val inlineCodePara = MarkdownParser.parse("Run `https://example.com/in-code` now").single() as MdBlock.ParagraphBlock
    assertTrue(inlineCodePara.inlines.none { it is MdInline.LinkSpan })

    val fencedCode = MarkdownParser.parse("```\nhttps://example.com/in-fence\n```").single() as MdBlock.CodeBlock
    assertEquals("https://example.com/in-fence", fencedCode.code)

    val existingLinkPara = MarkdownParser.parse("[https://label.example/a](https://target.example/b)").single() as MdBlock.ParagraphBlock
    val singleLink = existingLinkPara.inlines.single() as MdInline.LinkSpan
    assertEquals("https://target.example/b", singleLink.url)
    assertTrue(singleLink.children.single() is MdInline.TextSpan)

    val refusedPara = MarkdownParser.parse("Bad https://user:pass@example.com/ and foohttps://not-boundary.example").single() as MdBlock.ParagraphBlock
    assertTrue(refusedPara.inlines.none { it is MdInline.LinkSpan })
  }

  @Test
  fun `parses wikilinks only when enabled and coalesces split CommonMark bracket nodes`() {
    val chatPara = MarkdownParser.parse("See [[home]] and [[projects|My Projects]]").single() as MdBlock.ParagraphBlock
    assertTrue("Chat mode must keep wikilinks literal", chatPara.inlines.none { it is MdInline.WikiLinkSpan })

    val wikiPara =
      MarkdownParser.parse(
        "See [[home]], [[projects|My Projects]], [[Projects/Note]], and [[my-page|]].",
        parseWikiLinks = true,
      ).single() as MdBlock.ParagraphBlock
    val links = wikiPara.inlines.filterIsInstance<MdInline.WikiLinkSpan>()
    assertEquals(
      listOf(
        MdInline.WikiLinkSpan(slug = "home", label = "home"),
        MdInline.WikiLinkSpan(slug = "projects", label = "My Projects"),
        MdInline.WikiLinkSpan(slug = "projects-note", label = "Projects/Note"),
        MdInline.WikiLinkSpan(slug = "my-page", label = "my-page"),
      ),
      links,
    )
  }

  @Test
  fun `keeps raw citations, code spans, unclosed brackets, and nested links literal for wikilinks`() {
    val rawPara =
      MarkdownParser.parse("Source [[raw/123]] and [[RAW/abc]] stay literal.", parseWikiLinks = true)
        .single() as MdBlock.ParagraphBlock
    assertTrue(rawPara.inlines.none { it is MdInline.WikiLinkSpan })

    val codePara =
      MarkdownParser.parse("Use `[[home]]` in code and [[!!!]] invalid.", parseWikiLinks = true)
        .single() as MdBlock.ParagraphBlock
    assertTrue(codePara.inlines.none { it is MdInline.WikiLinkSpan })
    assertTrue(codePara.inlines.any { it is MdInline.CodeSpan && it.code == "[[home]]" })

    val fenced =
      MarkdownParser.parse("```\n[[home]]\n```", parseWikiLinks = true).single() as MdBlock.CodeBlock
    assertEquals("[[home]]", fenced.code)

    val unclosed =
      MarkdownParser.parse("Broken [[unclosed and [[line\nbreak]]", parseWikiLinks = true)
        .single() as MdBlock.ParagraphBlock
    assertTrue(unclosed.inlines.none { it is MdInline.WikiLinkSpan })

    val nestedInExternal =
      MarkdownParser.parse("[[[home]]](https://example.com)", parseWikiLinks = true)
        .single() as MdBlock.ParagraphBlock
    val ext = nestedInExternal.inlines.single() as MdInline.LinkSpan
    assertTrue(ext.children.none { it is MdInline.WikiLinkSpan })
  }

  @Test
  fun `parses labeled wikilinks inside GFM tables without breaking inline code or fenced blocks`() {
    val md =
      """
      | Page | Notes |
      | ---- | ----- |
      | [[home|Home Page]] | other |
      """.trimIndent()
    val table = MarkdownParser.parse(md, parseWikiLinks = true).single() as MdBlock.Table
    assertEquals(2, table.headers.size)
    assertEquals(1, table.rows.size)
    val row = table.rows.single()
    assertEquals(2, row.size)
    assertEquals(
      listOf(MdInline.WikiLinkSpan(slug = "home", label = "Home Page")),
      row[0],
    )
    assertEquals(listOf(MdInline.TextSpan("other")), row[1])

    // Inline code spans inside tables are never rewritten by the pipe escaper.
    val inlineCodeTable =
      """
      | Code | Notes |
      | ---- | ----- |
      | `[[a|b]]` | ok |
      """.trimIndent()
    assertEquals(inlineCodeTable, MarkdownParser.escapeWikiLinkPipesInTables(inlineCodeTable))
    val parsedUnescapedCode = MarkdownParser.parse(inlineCodeTable, parseWikiLinks = true).single() as MdBlock.Table
    assertTrue(parsedUnescapedCode.rows.flatten().flatten().none { it is MdInline.WikiLinkSpan })

    // Standard GFM escaped pipe in inline code stays a CodeSpan with literal `[[a|b]]`.
    val escapedCodeTable =
      """
      | Code | Notes |
      | ---- | ----- |
      | `[[a\|b]]` | ok |
      """.trimIndent()
    val parsedEscapedCode = MarkdownParser.parse(escapedCodeTable, parseWikiLinks = true).single() as MdBlock.Table
    assertEquals(listOf(MdInline.CodeSpan("[[a|b]]")), parsedEscapedCode.rows.single()[0])
    assertEquals(listOf(MdInline.TextSpan("ok")), parsedEscapedCode.rows.single()[1])

    // Fenced code blocks containing table-like wikilinks remain untouched.
    val fenced =
      """
      ```markdown
      | Page | Notes |
      | ---- | ----- |
      | [[home|Home Page]] | other |
      ```
      """.trimIndent()
    val codeBlock = MarkdownParser.parse(fenced, parseWikiLinks = true).single() as MdBlock.CodeBlock
    assertTrue(codeBlock.code.contains("| [[home|Home Page]] | other |"))
  }

  @Test
  fun `caps oversized GFM tables by row and total cell count`() {
    val manyRows =
      buildString {
        appendLine("| A | B |")
        appendLine("| - | - |")
        repeat(150) { idx -> appendLine("| r$idx | v$idx |") }
      }
    val rowCapped = MarkdownParser.parse(manyRows).single() as MdBlock.Table
    assertEquals(MarkdownParser.MAX_TABLE_ROWS, rowCapped.rows.size)

    val wideHeader = (1..10).joinToString(" | ", prefix = "| ", postfix = " |") { "H$it" }
    val wideDelim = (1..10).joinToString(" | ", prefix = "| ", postfix = " |") { "---" }
    val wideBody = (1..10).joinToString(" | ", prefix = "| ", postfix = " |") { "c$it" }
    val cellHeavy =
      buildString {
        appendLine(wideHeader)
        appendLine(wideDelim)
        repeat(80) { appendLine(wideBody) }
      }
    val cellCapped = MarkdownParser.parse(cellHeavy).single() as MdBlock.Table
    val totalCells = cellCapped.headers.size + cellCapped.rows.sumOf { it.size }
    assertTrue("Total cells ($totalCells) must not exceed ${MarkdownParser.MAX_TABLE_CELLS}", totalCells <= MarkdownParser.MAX_TABLE_CELLS)
    assertEquals(49, cellCapped.rows.size)
  }
}
