package dev.bokybot.app.rpc

import dev.bokybot.app.core.HubUrl

/**
 * Converts a validated Hub origin (`https://...` or debug loopback `http://...`) into the
 * Hub's exact client (`/ws/client`) or node (`/ws/node`) WebSocket URL.
 */
object HubWsUrl {
  const val CLIENT_WS_PATH = "/ws/client"
  const val NODE_WS_PATH = "/ws/node"

  fun fromOrigin(origin: String, allowLoopbackHttp: Boolean = false): String? =
    wsUrlWithPath(origin, CLIENT_WS_PATH, allowLoopbackHttp)

  fun nodeUrlFromOrigin(origin: String, allowLoopbackHttp: Boolean = false): String? =
    wsUrlWithPath(origin, NODE_WS_PATH, allowLoopbackHttp)

  private fun wsUrlWithPath(origin: String, path: String, allowLoopbackHttp: Boolean): String? {
    val parsed = HubUrl.parseHubOrigin(origin, allowLoopbackHttp)
    val canonical = (parsed as? HubUrl.Result.Valid)?.origin ?: return null
    val wsOrigin =
      when {
        canonical.startsWith("https://") -> "wss://" + canonical.removePrefix("https://")
        canonical.startsWith("http://") -> "ws://" + canonical.removePrefix("http://")
        else -> return null
      }
    return wsOrigin + path
  }
}
