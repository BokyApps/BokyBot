package dev.bokybot.app.core

import java.net.URI
import java.util.Locale

/**
 * Where a download may go next (AA-01).
 *
 * A `DownloadManager` request re-sends its custom headers on every redirect, the session
 * cookie included, so a Hub page that answers a download with `Location: https://evil.example`
 * would hand that cookie to another origin. The downloader follows redirects itself and
 * asks this policy for each hop: the target is resolved against the URL it came from and is
 * only followed when it is still on the Hub's origin, over the scheme the Hub uses.
 */
object DownloadPolicy {
  /** The most redirects a download follows before it is refused. */
  const val MAX_HOPS = 5

  /**
   * The next URL for a [location] returned by [current], or `null` when the hop must not be
   * followed. [origin] is the Hub's normalized origin; [allowLoopbackHttp] is the debug
   * build's cleartext allowance, the same one `HubUrl.parseHubOrigin` takes.
   */
  fun nextHop(
    current: String,
    location: String?,
    origin: String,
    allowLoopbackHttp: Boolean = false,
  ): String? {
    if (location.isNullOrBlank() || location.length > HubUrl.MAX_INPUT) return null
    val hub =
      (HubUrl.parseHubOrigin(origin, allowLoopbackHttp) as? HubUrl.Result.Valid)?.origin ?: return null
    if (!HubUrl.isSameOrigin(current, hub)) return null
    val resolved =
      try {
        URI(current).resolve(location.trim())
      } catch (_: Exception) {
        return null
      }
    val scheme = resolved.scheme?.lowercase(Locale.ROOT) ?: return null
    if (scheme != "http" && scheme != "https") return null
    val next = resolved.toString()
    if (next.length > HubUrl.MAX_INPUT) return null
    return next.takeIf { HubUrl.isSameOrigin(it, hub) }
  }
}
