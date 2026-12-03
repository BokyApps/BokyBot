package dev.bokybot.app.core

import java.util.Locale

/**
 * A Hub's origin: scheme, host and port, and nothing else (AA-01).
 *
 * The WebView navigation lock, the cookie jar and the bridge's origin allowlist all compare
 * against this string, so the address is parsed and normalized once here and never rebuilt
 * from a page or an intent's URL. Failures are named reasons, never the input: the input can
 * be a credential.
 */
object HubUrl {
  /** Longer than any Hub address a person pastes, short of a denial-of-service. */
  const val MAX_INPUT = 2048

  /** DNS's own limit: a longer host name cannot resolve. */
  const val MAX_HOST = 253

  enum class Problem {
    EMPTY,
    TOO_LONG,
    BAD_SCHEME,
    USERINFO,
    BAD_HOST,
    BAD_PORT,
    NOT_HTTPS,
  }

  sealed interface Result {
    data class Valid(val origin: String) : Result

    data class Invalid(val problem: Problem) : Result
  }

  // A host name, not an IPv6 literal: the app has no IPv6 story yet and `[::1]` in a
  // WebView cookie jar is more trouble than a personal Hub is worth.
  private val HOST =
    Regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$")

  /**
   * Chromium canonicalizes a numeric host with the WHATWG URL IPv4 parser, so
   * `3232235777`, `0xc0a80101`, `192.168.1.01`, `192.168.257` and `1.2.3` all reach
   * `192.168.1.1`. The WebView would compare that address, this parser the text, and the
   * origin lock and same-host rule would disagree. Only a dotted quad with four decimal
   * parts and no leading zeros is an IPv4 address here; every other numeric-looking host is
   * refused rather than guessed at.
   */
  private val IPV4 =
    Regex(
      "^(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])(\\.(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])){3}$",
    )

  /** A host whose last label Chromium would read as part of an IPv4 number. */
  private val HEX_NUMBER = Regex("^0x[0-9a-f]*$")

  /**
   * The development loopback hosts: homelab itself, the emulator's alias for it, and the
   * localhost name. Nothing else may use cleartext (INV-18, U-21).
   */
  private val LOOPBACK = setOf("localhost", "127.0.0.1", "10.0.2.2")

  private data class Parts(val scheme: String, val host: String, val port: Int)

  private sealed interface Parsed {
    data class Ok(val parts: Parts) : Parsed

    data class Bad(val problem: Problem) : Parsed
  }

  /**
   * The normalized origin for [input], or the reason it was refused. A bare host means
   * `https`; a path, query or fragment is dropped (a person pastes a page's address).
   * [allowLoopbackHttp] is `BuildConfig.DEBUG` in the app, so a release build refuses
   * cleartext even on loopback.
   */
  fun parseHubOrigin(input: String, allowLoopbackHttp: Boolean = false): Result =
    when (val parsed = parse(input)) {
      is Parsed.Bad -> Result.Invalid(parsed.problem)
      is Parsed.Ok -> {
        val parts = parsed.parts
        when {
          parts.scheme == "http" && (!allowLoopbackHttp || parts.host !in LOOPBACK) ->
            Result.Invalid(Problem.NOT_HTTPS)
          else -> Result.Valid(canonical(parts))
        }
      }
    }

  /**
   * Whether [url] is on the same origin as [origin]: scheme, host and effective port must
   * all match, exactly. `https://hub.example.com.evil.com`, another port, a cleartext
   * downgrade and schemeless inputs (such as a WebView's opaque `"null"` origin) are all a
   * different origin. Anything that does not parse is not the origin.
   */
  fun isSameOrigin(url: String, origin: String): Boolean {
    val a = (parse(url, requireScheme = true) as? Parsed.Ok)?.parts ?: return false
    val b = (parse(origin, requireScheme = true) as? Parsed.Ok)?.parts ?: return false
    return a.scheme == b.scheme && a.host == b.host && a.port == b.port
  }

  private fun canonical(parts: Parts): String {
    val defaultPort = if (parts.scheme == "https") 443 else 80
    val authority = if (parts.port == defaultPort) parts.host else "${parts.host}:${parts.port}"
    return "${parts.scheme}://$authority"
  }

  private fun parse(input: String, requireScheme: Boolean = false): Parsed {
    val raw = input.trim()
    if (raw.isEmpty()) return Parsed.Bad(Problem.EMPTY)
    if (raw.length > MAX_INPUT) return Parsed.Bad(Problem.TOO_LONG)
    // Printable ASCII only: whitespace splits an address in ways a browser and this parser
    // would disagree on, and a non-ASCII host is a homograph waiting to happen.
    if (!raw.all { it.code in 0x21..0x7e }) return Parsed.Bad(Problem.BAD_HOST)

    val lower = raw.lowercase(Locale.ROOT)
    val scheme: String
    val rest: String
    when {
      lower.startsWith("https://") -> {
        scheme = "https"
        rest = raw.substring(8)
      }
      lower.startsWith("http://") -> {
        scheme = "http"
        rest = raw.substring(7)
      }
      requireScheme || raw.contains("://") -> return Parsed.Bad(Problem.BAD_SCHEME)
      else -> {
        scheme = "https"
        rest = raw
      }
    }

    val end = rest.indexOfFirst { it == '/' || it == '?' || it == '#' }
    val authority = if (end >= 0) rest.substring(0, end) else rest
    if (authority.isEmpty()) return Parsed.Bad(Problem.BAD_HOST)
    if (authority.contains('@')) return Parsed.Bad(Problem.USERINFO)

    val colon = authority.lastIndexOf(':')
    val host = if (colon >= 0) authority.substring(0, colon) else authority
    val port =
      if (colon >= 0) {
        val text = authority.substring(colon + 1)
        if (text.isEmpty() || text.length > 5 || !text.all { it.isDigit() }) {
          return Parsed.Bad(Problem.BAD_PORT)
        }
        val value = text.toIntOrNull() ?: return Parsed.Bad(Problem.BAD_PORT)
        if (value !in 1..65535) return Parsed.Bad(Problem.BAD_PORT)
        value
      } else {
        if (scheme == "https") 443 else 80
      }

    val name = host.lowercase(Locale.ROOT)
    if (name.isEmpty() || name.length > MAX_HOST || !HOST.matches(name)) {
      return Parsed.Bad(Problem.BAD_HOST)
    }
    // The WebView's own parser would turn a numeric last label into an IPv4 address; a
    // name that only looks numeric must therefore be a dotted quad or not be a Hub at all.
    val last = name.substringAfterLast('.')
    if ((last.isNotEmpty() && last.all { it.isDigit() }) || HEX_NUMBER.matches(last)) {
      if (!IPV4.matches(name)) return Parsed.Bad(Problem.BAD_HOST)
    }
    return Parsed.Ok(Parts(scheme, name, port))
  }
}
