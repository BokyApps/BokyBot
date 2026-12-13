package dev.bokybot.app.ui.chats

/**
 * Converts Markdown-formatted chat messages into clean single-line plain-text previews
 * suitable for conversation list snippets.
 */
object PreviewFormatter {
  private val FENCE_LINE = Regex("(?m)^\\s*```[^\\n]*$")
  private val HORIZONTAL_RULE = Regex("(?m)^\\s*([-*_])(?:\\s*\\1){2,}\\s*$")
  private val TABLE_SEPARATOR = Regex("(?m)^\\s*\\|?(?:\\s*:?-{3,}:?\\s*\\|)+\\s*:?-{3,}:?\\s*\\|?\\s*$")
  private val HEADING_PREFIX = Regex("(?m)^\\s{0,3}#{1,6}\\s+")
  private val BLOCKQUOTE_PREFIX = Regex("(?m)^\\s*>+\\s?")
  private val LIST_PREFIX = Regex("(?m)^\\s*(?:[-*+]\\s+(?:\\[[ xX]\\]\\s+)?|\\d+\\.\\s+)")
  private val IMAGE_SYNTAX = Regex("!\\[([^\\]]*)]\\([^)]*\\)")
  private val LINK_SYNTAX = Regex("\\[([^\\]]+)]\\([^)]*\\)")
  private val INLINE_CODE = Regex("`+([^`]+)`+")
  private val BOLD_ITALIC_STAR = Regex("\\*{3}([^*\\n]+?)\\*{3}")
  private val BOLD_STAR = Regex("\\*{2}([^*\\n]+?)\\*{2}")
  private val BOLD_UNDER = Regex("(?<!\\w)__([^_\\n]+?)__(?!\\w)")
  private val STRIKETHROUGH = Regex("~~([^~\\n]+?)~~")
  private val ITALIC_STAR = Regex("(?<!\\*)\\*([^\\s*][^*\\n]*?[^\\s*]|[^\\s*])\\*(?!\\*)")
  private val ITALIC_UNDER = Regex("(?<!\\w)_([^\\s_][^_\\n]*?[^\\s_]|[^\\s_])_(?!\\w)")
  private val TABLE_PIPES = Regex("\\s*\\|\\s*")
  private val MULTI_WHITESPACE = Regex("\\s+")

  fun plainSnippet(raw: String, maxChars: Int = 140): String {
    if (raw.isBlank()) return ""
    var s = raw.replace("\r\n", "\n").replace('\r', '\n')
    s = FENCE_LINE.replace(s, " ")
    s = HORIZONTAL_RULE.replace(s, " ")
    s = TABLE_SEPARATOR.replace(s, " ")
    s = HEADING_PREFIX.replace(s, "")
    s = BLOCKQUOTE_PREFIX.replace(s, "")
    s = LIST_PREFIX.replace(s, "")
    s = IMAGE_SYNTAX.replace(s, "$1")
    s = LINK_SYNTAX.replace(s, "$1")
    s = INLINE_CODE.replace(s, "$1")
    s = BOLD_ITALIC_STAR.replace(s, "$1")
    s = BOLD_STAR.replace(s, "$1")
    s = BOLD_UNDER.replace(s, "$1")
    s = STRIKETHROUGH.replace(s, "$1")
    s = ITALIC_STAR.replace(s, "$1")
    s = ITALIC_UNDER.replace(s, "$1")
    // Strip any stray unclosed markdown emphasis markers left at token edges from truncated streams.
    s = s.replace("**", "").replace("~~", "")
    s = TABLE_PIPES.replace(s, " ")
    s = MULTI_WHITESPACE.replace(s, " ").trim()
    if (maxChars > 1 && s.length > maxChars) {
      return s.take(maxChars - 1).trimEnd() + "…"
    }
    return s
  }
}
