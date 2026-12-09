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
}
