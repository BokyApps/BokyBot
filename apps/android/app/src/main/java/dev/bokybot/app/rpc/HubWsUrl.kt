package dev.bokybot.app.rpc

import dev.bokybot.app.core.HubUrl

/**
 * Converts a validated Hub origin (`https://...` or debug loopback `http://...`) into the
 * Hub's exact client WebSocket URL (`/ws/client`).
 */
object HubWsUrl {
  const val CLIENT_WS_PATH = "/ws/client"

  fun fromOrigin(origin: String, allowLoopbackHttp: Boolean = false): String? {
    val parsed = HubUrl.parseHubOrigin(origin, allowLoopbackHttp)
    val canonical = (parsed as? HubUrl.Result.Valid)?.origin ?: return null
    val wsOrigin =
      when {
        canonical.startsWith("https://") -> "wss://" + canonical.removePrefix("https://")
        canonical.startsWith("http://") -> "ws://" + canonical.removePrefix("http://")
        else -> return null
      }
    return wsOrigin + CLIENT_WS_PATH
  }
}
