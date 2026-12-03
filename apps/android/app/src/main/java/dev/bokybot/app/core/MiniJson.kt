package dev.bokybot.app.core

/**
 * A tiny JSON reader and writer for the Hub list (AA-01).
 *
 * `org.json` is an Android platform class, so it is unavailable to JVM unit tests, and the
 * Hub list is one fixed shape: a version and an array of `{id, origin, name}` objects. A
 * hand-rolled parser keeps that shape testable with no dependency; anything malformed is
 * refused (`null`) instead of throwing at the caller.
 *
 * Values are [Map], [List], [String], [Boolean], [Long] and `null`. Numbers are integers only:
 * the shape has no other kind, so a decimal or exponent is malformed.
 */
internal object MiniJson {
  private const val MAX_LENGTH = 1_000_000

  fun encode(value: Any?): String = buildString { write(value, this) }

  fun decode(text: String): Any? {
    if (text.length > MAX_LENGTH) return null
    // The parser below has its own depth counter, but a corrupt store must also be refused
    // before `org.json`-style recursion could be a problem for a future caller.
    if (!JsonDepth.within(text)) return null
    return try {
      val parser = Parser(text)
      val value = parser.value()
      parser.finish()
      value
    } catch (_: Malformed) {
      null
    }
  }

  private fun write(value: Any?, out: StringBuilder) {
    when (value) {
      null -> out.append("null")
      is String -> quote(value, out)
      is Boolean -> out.append(value)
      is Int -> out.append(value)
      is Long -> out.append(value)
      is Map<*, *> -> {
        out.append('{')
        var first = true
        for ((key, item) in value) {
          if (key !is String) throw IllegalArgumentException("a JSON object key must be a string")
          if (!first) out.append(',')
          first = false
          quote(key, out)
          out.append(':')
          write(item, out)
        }
        out.append('}')
      }
      is List<*> -> {
        out.append('[')
        value.forEachIndexed { index, item ->
          if (index > 0) out.append(',')
          write(item, out)
        }
        out.append(']')
      }
      else -> throw IllegalArgumentException("the value is not JSON")
    }
  }

  private fun quote(value: String, out: StringBuilder) {
    out.append('"')
    for (char in value) {
      when {
        char == '"' -> out.append("\\\"")
        char == '\\' -> out.append("\\\\")
        char == '\n' -> out.append("\\n")
        char == '\r' -> out.append("\\r")
        char == '\t' -> out.append("\\t")
        char == '\b' -> out.append("\\b")
        char == '\u000C' -> out.append("\\f")
        char.code < 0x20 -> out.append("\\u%04x".format(char.code))
        else -> out.append(char)
      }
    }
    out.append('"')
  }

  private class Malformed : Exception()

  private const val MAX_DEPTH = 16

  private class Parser(private val text: String) {
    private var index = 0
    private var depth = 0

    fun finish() {
      skipWhitespace()
      if (index != text.length) throw Malformed()
    }

    fun value(): Any? {
      // A corrupt file of nothing but brackets must not overflow the stack.
      if (depth >= MAX_DEPTH) throw Malformed()
      depth++
      try {
        skipWhitespace()
        return when (peek()) {
          '{' -> obj()
          '[' -> array()
          '"' -> string()
          't' -> literal("true", true)
          'f' -> literal("false", false)
          'n' -> literal("null", null)
          '-', in '0'..'9' -> number()
          else -> throw Malformed()
        }
      } finally {
        depth--
      }
    }

    private fun peek(): Char {
      if (index >= text.length) throw Malformed()
      return text[index]
    }

    private fun skipWhitespace() {
      while (index < text.length) {
        when (text[index]) {
          ' ',
          '\n',
          '\r',
          '\t' -> index++
          else -> return
        }
      }
    }

    private fun literal(word: String, value: Any?): Any? {
      if (!text.startsWith(word, index)) throw Malformed()
      index += word.length
      return value
    }

    private fun obj(): Map<String, Any?> {
      expect('{')
      val result = LinkedHashMap<String, Any?>()
      skipWhitespace()
      if (peek() == '}') {
        index++
        return result
      }
      while (true) {
        skipWhitespace()
        val key = string()
        skipWhitespace()
        expect(':')
        result[key] = value()
        skipWhitespace()
        when (peek()) {
          ',' -> index++
          '}' -> {
            index++
            return result
          }
          else -> throw Malformed()
        }
      }
    }

    private fun array(): List<Any?> {
      expect('[')
      val result = ArrayList<Any?>()
      skipWhitespace()
      if (peek() == ']') {
        index++
        return result
      }
      while (true) {
        result.add(value())
        skipWhitespace()
        when (peek()) {
          ',' -> index++
          ']' -> {
            index++
            return result
          }
          else -> throw Malformed()
        }
      }
    }

    private fun string(): String {
      expect('"')
      val out = StringBuilder()
      while (true) {
        if (index >= text.length) throw Malformed()
        val char = text[index++]
        when {
          char == '"' -> return out.toString()
          char == '\\' -> {
            if (index >= text.length) throw Malformed()
            when (val escaped = text[index++]) {
              '"' -> out.append('"')
              '\\' -> out.append('\\')
              '/' -> out.append('/')
              'b' -> out.append('\b')
              'f' -> out.append('\u000C')
              'n' -> out.append('\n')
              'r' -> out.append('\r')
              't' -> out.append('\t')
              'u' -> {
                if (index + 4 > text.length) throw Malformed()
                val code = text.substring(index, index + 4).toIntOrNull(16) ?: throw Malformed()
                out.append(code.toChar())
                index += 4
              }
              else -> throw Malformed()
            }
          }
          char.code < 0x20 -> throw Malformed()
          else -> out.append(char)
        }
      }
    }

    private fun number(): Long {
      val start = index
      if (text[index] == '-') index++
      val digits = index
      while (index < text.length && text[index] in '0'..'9') index++
      if (index == digits) throw Malformed()
      return text.substring(start, index).toLongOrNull() ?: throw Malformed()
    }

    private fun expect(char: Char) {
      skipWhitespace()
      if (peek() != char) throw Malformed()
      index++
    }
  }
}
