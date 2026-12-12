package dev.bokybot.app.network

import dev.bokybot.app.core.HubUrl
import dev.bokybot.app.core.Login
import dev.bokybot.app.protocol.ClientBootstrapResponse
import dev.bokybot.app.protocol.RpcFrameCodec
import java.io.IOException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request

sealed interface BootstrapFetchResult {
  data class Success(val payload: ClientBootstrapResponse) : BootstrapFetchResult

  data class Unauthorized(val message: String?) : BootstrapFetchResult

  /** Older Hub that does not expose `GET /api/client/bootstrap` yet. */
  data object NotSupported : BootstrapFetchResult

  data class Failed(val message: String?) : BootstrapFetchResult
}

interface HubBootstrapClient {
  suspend fun fetch(
    origin: String,
    token: String,
    messagesPerConversation: Int = DEFAULT_MESSAGES_PER_CONVERSATION,
  ): BootstrapFetchResult

  companion object {
    const val BOOTSTRAP_PATH = "/api/client/bootstrap"
    const val DEFAULT_MESSAGES_PER_CONVERSATION = 40
  }
}

/**
 * Fetches the lean gzipped client bootstrap snapshot (`GET /api/client/bootstrap`).
 *
 * OkHttp automatically negotiates `Accept-Encoding: gzip` and transparently gunzips the response
 * stream. Never sends cookies, never follows redirects, and guards against OOM/oversized payloads.
 */
class HttpBootstrapClient(
  baseClient: OkHttpClient,
  private val allowLoopbackHttp: Boolean = false,
) : HubBootstrapClient {
  companion object {
    /** Hard cap on decoded bootstrap JSON (16 MiB) to avoid OOM on abnormal payloads. */
    private const val MAX_BOOTSTRAP_BYTES = 16L * 1024L * 1024L
  }

  private val client =
    baseClient.newBuilder()
      .followRedirects(false)
      .followSslRedirects(false)
      .build()

  override suspend fun fetch(
    origin: String,
    token: String,
    messagesPerConversation: Int,
  ): BootstrapFetchResult =
    withContext(Dispatchers.IO) {
      val base =
        (HubUrl.parseHubOrigin(origin, allowLoopbackHttp) as? HubUrl.Result.Valid)?.origin
          ?: return@withContext BootstrapFetchResult.Failed("Invalid Hub address")
      val bearer =
        Login.bearerHeader(token)
          ?: return@withContext BootstrapFetchResult.Unauthorized("Missing session token")
      val clamped = messagesPerConversation.coerceIn(1, 100)
      val url = "$base${HubBootstrapClient.BOOTSTRAP_PATH}?messagesPerConversation=$clamped"
      val request =
        Request.Builder()
          .url(url)
          .get()
          .header("Authorization", bearer)
          .header("Accept", "application/json")
          .build()
      try {
        client.newCall(request).execute().use { response ->
          when (response.code) {
            200 -> {
              val body = response.body ?: return@withContext BootstrapFetchResult.Failed("Empty bootstrap body")
              val source = body.source()
              if (source.request(MAX_BOOTSTRAP_BYTES + 1L)) {
                return@withContext BootstrapFetchResult.Failed("Bootstrap payload exceeded size cap")
              }
              val raw = source.buffer.readUtf8()
              val parsed =
                RpcFrameCodec.JsonFormat.decodeFromString(
                  ClientBootstrapResponse.serializer(),
                  raw,
                )
              BootstrapFetchResult.Success(parsed)
            }
            401, 403 -> BootstrapFetchResult.Unauthorized("Session expired (HTTP ${response.code})")
            404, 405, 501 -> BootstrapFetchResult.NotSupported
            else -> BootstrapFetchResult.Failed("Bootstrap HTTP ${response.code}")
          }
        }
      } catch (e: IOException) {
        BootstrapFetchResult.Failed(e.message ?: "Bootstrap network error")
      } catch (_: OutOfMemoryError) {
        BootstrapFetchResult.Failed("Out of memory decoding bootstrap")
      } catch (e: Exception) {
        BootstrapFetchResult.Failed(e.message ?: "Invalid bootstrap response")
      }
    }
}
