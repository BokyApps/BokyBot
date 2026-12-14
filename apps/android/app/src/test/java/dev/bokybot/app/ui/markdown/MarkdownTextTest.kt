package dev.bokybot.app.ui.markdown

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.style.TextDecoration
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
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
}
