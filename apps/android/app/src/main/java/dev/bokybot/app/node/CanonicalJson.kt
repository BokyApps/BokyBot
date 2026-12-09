package dev.bokybot.app.node

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Deterministic canonical JSON encoding matching `packages/protocol/src/tools.ts#canonicalJson`:
 * object keys sorted by UTF-16 code units, zero whitespace, numbers/strings formatted as in
 * JavaScript `JSON.stringify`.
 */
object CanonicalJson {
  fun encode(element: JsonElement): String =
    buildString {
      write(element, this)
    }

  private fun write(element: JsonElement, out: StringBuilder) {
    when (element) {
      is JsonNull -> out.append("null")
      is JsonPrimitive -> {
        if (element.isString) {
          quote(element.content, out)
        } else {
          out.append(element.content)
        }
      }
      is JsonArray -> {
        out.append('[')
        element.forEachIndexed { index, item ->
          if (index > 0) out.append(',')
          write(item, out)
        }
        out.append(']')
      }
      is JsonObject -> {
        out.append('{')
        // Kotlin String.compareTo compares UTF-16 code units, matching JS Array.prototype.sort().
        val keys = element.keys.sorted()
        var first = true
        for (key in keys) {
          val value = element[key] ?: continue
          if (!first) out.append(',')
          first = false
          quote(key, out)
          out.append(':')
          write(value, out)
        }
        out.append('}')
      }
    }
  }

  private fun quote(value: String, out: StringBuilder) {
    out.append('"')
    for (ch in value) {
      when {
        ch == '"' -> out.append("\\\"")
        ch == '\\' -> out.append("\\\\")
        ch == '\b' -> out.append("\\b")
        ch == '\u000C' -> out.append("\\f")
        ch == '\n' -> out.append("\\n")
        ch == '\r' -> out.append("\\r")
        ch == '\t' -> out.append("\\t")
        ch.code < 0x20 -> {
          out.append("\\u")
          val hex = ch.code.toString(16)
          repeat(4 - hex.length) { out.append('0') }
          out.append(hex)
        }
        else -> out.append(ch)
      }
    }
    out.append('"')
  }
}
