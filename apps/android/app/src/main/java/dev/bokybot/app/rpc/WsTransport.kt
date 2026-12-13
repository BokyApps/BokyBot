package dev.bokybot.app.rpc

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString

interface WsSocket {
  fun send(text: String): Boolean

  fun close(code: Int, reason: String)

  /** Abort a dead connection without waiting for a WebSocket close handshake. */
  fun cancel() = close(4000, "connection timeout")
}

interface WsListener {
  fun onOpen(socket: WsSocket)

  fun onMessage(text: String)

  fun onFailure(error: Throwable?)

  fun onClosed(code: Int, reason: String)
}

fun interface WsTransport {
  fun connect(url: String, listener: WsListener): WsSocket
}

/**
 * OkHttp WebSocket transport for `/ws/client`.
 *
 * Intentionally sends no `Origin` and no `Cookie` headers on upgrade; authentication happens
 * exclusively inside JSON-RPC `client.auth` after verifying `hubKeyId`.
 */
class OkHttpWsTransport(
  private val okHttpClient: OkHttpClient,
) : WsTransport {
  override fun connect(url: String, listener: WsListener): WsSocket {
    val request = Request.Builder().url(url).build()
    var activeSocket: WsSocket? = null
    val webSocket =
      okHttpClient.newWebSocket(
        request,
        object : WebSocketListener() {
          override fun onOpen(webSocket: WebSocket, response: Response) {
            val wrapped =
              object : WsSocket {
                override fun send(text: String): Boolean = webSocket.send(text)

                override fun close(code: Int, reason: String) {
                  webSocket.close(code, reason)
                }

                override fun cancel() = webSocket.cancel()
              }
            activeSocket = wrapped
            listener.onOpen(wrapped)
          }

          override fun onMessage(webSocket: WebSocket, text: String) {
            listener.onMessage(text)
          }

          override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            // Protocol allows text frames only; close on unexpected binary frame.
            webSocket.close(1003, "binary frames not supported")
          }

          override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            listener.onFailure(t)
          }

          override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            listener.onClosed(code, reason)
          }
        },
      )
    return activeSocket
      ?: object : WsSocket {
        override fun send(text: String): Boolean = webSocket.send(text)

        override fun close(code: Int, reason: String) {
          webSocket.close(code, reason)
        }

        override fun cancel() = webSocket.cancel()
      }
  }
}
