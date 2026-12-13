package dev.bokybot.app.ui.chats

import org.junit.Assert.assertEquals
import org.junit.Test

class PreviewFormatterTest {
  @Test
  fun `strips headings bold italic inline code and links into clean plain text`() {
    assertEquals("Yes, it's live now.", PreviewFormatter.plainSnippet("**Yes, it's live now.**"))
    assertEquals(
      "Root Cause: Missing indicator",
      PreviewFormatter.plainSnippet("### Root Cause: **Missing** _indicator_"),
    )
    assertEquals(
      "Check ChatsScreen.kt and the docs",
      PreviewFormatter.plainSnippet("Check `ChatsScreen.kt` and [the docs](https://example.com/docs)"),
    )
  }

  @Test
  fun `preserves snake_case identifiers while stripping italic underscores`() {
    assertEquals(
      "Update bot_chat_groups and keep it clean",
      PreviewFormatter.plainSnippet("Update bot_chat_groups and keep it _clean_"),
    )
  }

  @Test
  fun `handles fenced code blocks lists blockquotes images strikethrough and newlines`() {
    val md =
      """
      > Quick summary:
      - ~~Old approach~~
      - **New approach** with ![icon](https://example.com/a.png)

      ```kotlin
      val x = 1
      ```
      """.trimIndent()
    assertEquals(
      "Quick summary: Old approach New approach with icon val x = 1",
      PreviewFormatter.plainSnippet(md),
    )
  }

  @Test
  fun `collapses whitespace and truncates long snippets with ellipsis`() {
    val longText = "Hello   world\n\n" + "a".repeat(200)
    val result = PreviewFormatter.plainSnippet(longText, maxChars = 25)
    assertEquals(25, result.length)
    assertEquals("Hello world aaaaaaaaaaaa…", result)
  }

  @Test
  fun `returns empty string for blank input`() {
    assertEquals("", PreviewFormatter.plainSnippet("   \n\t  "))
  }
}
