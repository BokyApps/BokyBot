package dev.bokybot.app.ui.markdown

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.style.TextDecoration
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MarkdownTextTest {
  @Test
  fun `links receive LinkAnnotation, distinct color, underline, and callback while soft breaks preserve newlines`() {
    val blocks = MarkdownParser.parse("line one\nSee [Docs](https://example.com/docs) and https://example.org.")
    val para = blocks.single() as MdBlock.ParagraphBlock
    val linkColor = Color(0xFF0A47B5)
    val clicked = mutableListOf<String>()

    val annotated =
      buildMarkdownAnnotatedString(
        inlines = para.inlines,
        codeBackground = Color(0xFFE0E0E0),
        linkColor = linkColor,
        onOpenExternalUrl = { clicked.add(it) },
      )

    assertTrue("Soft break should render as newline", annotated.text.contains("line one\nSee "))

    val links = annotated.getLinkAnnotations(0, annotated.text.length)
    assertEquals(2, links.size)
    val docSpan = annotated.spanStyles.first {
      annotated.text.substring(it.start, it.end) == "Docs"
    }
    assertEquals(linkColor, docSpan.item.color)
    assertEquals(TextDecoration.Underline, docSpan.item.textDecoration)

    val bareSpan = annotated.spanStyles.first {
      annotated.text.substring(it.start, it.end) == "https://example.org"
    }
    assertEquals(linkColor, bareSpan.item.color)
    assertEquals(TextDecoration.Underline, bareSpan.item.textDecoration)

    val firstLink = links.first().item as LinkAnnotation.Clickable
    firstLink.linkInteractionListener?.onClick(firstLink)
    assertEquals(listOf("https://example.com/docs"), clicked)
  }

  @Test
  fun `resolveMarkdownLinkColor picks high-contrast distinct colors across light and dark bubbles`() {
    val lightAssistantBg = Color(0xFFF5F3F8)
    val lightUserBg = Color(0xFFD9E2FF)
    val darkAssistantBg = Color(0xFF1A1B20)
    val darkUserBg = Color(0xFF134385)

    val lightAssistantLink = resolveMarkdownLinkColor(lightAssistantBg, isUserBubble = false)
    val lightUserLink = resolveMarkdownLinkColor(lightUserBg, isUserBubble = true)
    val darkAssistantLink = resolveMarkdownLinkColor(darkAssistantBg, isUserBubble = false)
    val darkUserLink = resolveMarkdownLinkColor(darkUserBg, isUserBubble = true)

    assertNotEquals(Color(0xFF1A1B20), lightAssistantLink)
    assertNotEquals(Color(0xFF001944), lightUserLink)
    assertNotEquals(Color(0xFFE3E2E8), darkAssistantLink)
    assertNotEquals(Color(0xFFD9E2FF), darkUserLink)
  }

  @Test
  fun `wikilinks attach open and create clickable annotations with distinct styles`() {
    val para =
      MarkdownParser.parse(
        "Open [[home|Home Page]] or draft [[missing-note|Missing Note]].",
        parseWikiLinks = true,
      ).single() as MdBlock.ParagraphBlock
    val linkColor = Color(0xFF0B57D0)
    val missingColor = Color(0xFF6B7280)
    val opened = mutableListOf<String>()
    val created = mutableListOf<Pair<String, String>>()

    val annotated =
      buildMarkdownAnnotatedString(
        inlines = para.inlines,
        codeBackground = Color(0xFFE0E0E0),
        linkColor = linkColor,
        onOpenExternalUrl = {},
        missingWikiLinkColor = missingColor,
        knownWikiSlugs = setOf("home"),
        onOpenWikiPage = { opened.add(it) },
        onCreateWikiPage = { slug, label -> created.add(slug to label) },
      )

    assertEquals("Open Home Page or draft Missing Note.", annotated.text)
    val links = annotated.getLinkAnnotations(0, annotated.text.length)
    assertEquals(2, links.size)

    val openLink = links[0].item as LinkAnnotation.Clickable
    assertEquals("wiki:home", openLink.tag)
    openLink.linkInteractionListener?.onClick(openLink)
    assertEquals(listOf("home"), opened)

    val createLink = links[1].item as LinkAnnotation.Clickable
    assertEquals("wiki-create:missing-note", createLink.tag)
    createLink.linkInteractionListener?.onClick(createLink)
    assertEquals(listOf("missing-note" to "Missing Note"), created)

    val missingSpan = annotated.spanStyles.first {
      annotated.text.substring(it.start, it.end) == "Missing Note"
    }
    assertEquals(missingColor, missingSpan.item.color)
    assertEquals(FontStyle.Italic, missingSpan.item.fontStyle)
    assertEquals(TextDecoration.Underline, missingSpan.item.textDecoration)
  }

  @Test
  fun `extractTaskListItem strips checkbox prefix while preserving wikilinks and normal bullets`() {
    val list =
      MarkdownParser.parse(
        """
        - [ ] Plan [[roadmap|Roadmap]]
        - [x] Done item
        - [X] Also done
        - Normal bullet
        - [note] Not a task
        """.trimIndent(),
        parseWikiLinks = true,
      ).single() as MdBlock.BulletListBlock

    val unchecked = extractTaskListItem(list.items[0])
    assertNotNull(unchecked)
    assertFalse(unchecked!!.checked)
    val firstPara = unchecked.blocks.single() as MdBlock.ParagraphBlock
    assertEquals(
      listOf(MdInline.TextSpan("Plan "), MdInline.WikiLinkSpan("roadmap", "Roadmap")),
      firstPara.inlines,
    )

    val doneLower = extractTaskListItem(list.items[1])
    assertNotNull(doneLower)
    assertTrue(doneLower!!.checked)

    val doneUpper = extractTaskListItem(list.items[2])
    assertNotNull(doneUpper)
    assertTrue(doneUpper!!.checked)

    assertNull(extractTaskListItem(list.items[3]))
    assertNull(extractTaskListItem(list.items[4]))
  }
}
