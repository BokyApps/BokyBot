package dev.bokybot.app.core

/**
 * A nesting ceiling for JSON that a page or a Hub sent (AA-01).
 *
 * `org.json` parses containers recursively, so a 60 KB message of `[` is enough to throw
 * `StackOverflowError`, which is an `Error` and slips past a `catch (JSONException)`. One
 * linear pass before the parser turns that into `false`, and the caller refuses the text.
 *
 * Brackets inside string literals do not nest, and a backslash escape (`\"`) keeps the
 * literal open: a message may carry as many `[` in a string as the size cap allows.
 */
object JsonDepth {
  /** Deep enough for every bridge and Hub-list shape; shallow enough for `org.json`. */
  const val MAX = 16

  /** Whether [text] opens at most [max] containers at once. Malformed text may pass. */
  fun within(text: String, max: Int = MAX): Boolean {
    var depth = 0
    var inString = false
    var escaped = false
    for (char in text) {
      if (inString) {
        when {
          escaped -> escaped = false
          char == '\\' -> escaped = true
          char == '"' -> inString = false
        }
        continue
      }
      when (char) {
        '"' -> inString = true
        '{',
        '[' -> {
          depth++
          if (depth > max) return false
        }
        '}',
        ']' -> if (depth > 0) depth--
      }
    }
    return true
  }
}
