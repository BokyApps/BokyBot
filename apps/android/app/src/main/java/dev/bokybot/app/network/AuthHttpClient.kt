package dev.bokybot.app.network

import dev.bokybot.app.core.HubUrl
import dev.bokybot.app.core.Login
import java.io.IOException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

/**
 * Native HTTP auth client for PKCE code exchange (`POST /api/auth/app/exchange`) and
 * Bearer sign-out (`POST /api/auth/logout`). Never sends cookies or follows redirects.
 */
class AuthHttpClient(
  baseClient: OkHttpClient,
  private val allowLoopbackHttp: Boolean = false,
) {
  companion object {
    private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
    private const val MAX_EXCHANGE_BYTES = 16 * 1024L
  }

  sealed interface ExchangeResult {
    data class Success(val token: String) : ExchangeResult

    data object Invalid : ExchangeResult

    data class Network(val message: String?) : ExchangeResult
  }

  private val client =
    baseClient.newBuilder()
      .followRedirects(false)
      .followSslRedirects(false)
      .build()

  suspend fun exchangeCode(
    origin: String,
    code: String,
    verifier: String,
    reauthToken: String? = null,
  ): ExchangeResult =
    withContext(Dispatchers.IO) {
      val base =
        (HubUrl.parseHubOrigin(origin, allowLoopbackHttp) as? HubUrl.Result.Valid)?.origin
          ?: return@withContext ExchangeResult.Invalid
      val bearer = Login.bearerHeader(reauthToken)
      if (reauthToken != null && bearer == null) return@withContext ExchangeResult.Invalid
      val payload =
        Login.exchangeBody(code, verifier, reauth = bearer != null)
          ?: return@withContext ExchangeResult.Invalid
      val request =
        Request.Builder()
          .url(base + Login.EXCHANGE_PATH)
          .post(payload.toRequestBody(JSON_MEDIA_TYPE))
          .header("Accept", "application/json")
          .apply { if (bearer != null) header("Authorization", bearer) }
          .build()
      try {
        client.newCall(request).execute().use { response ->
          if (response.code != 200) {
            return@withContext if (response.code == 400 || response.code == 401 || response.code == 403) {
              ExchangeResult.Invalid
            } else {
              ExchangeResult.Network("HTTP ${response.code}")
            }
          }
          val body = response.body ?: return@withContext ExchangeResult.Invalid
          val source = body.source()
          if (!source.request(MAX_EXCHANGE_BYTES + 1)) {
            val text = source.buffer.readUtf8()
            val token = Login.parseToken(text)
            if (token != null && (reauthToken == null || token == reauthToken)) {
              ExchangeResult.Success(token)
            } else {
              ExchangeResult.Invalid
            }
          } else {
            ExchangeResult.Invalid
          }
        }
      } catch (e: IOException) {
        ExchangeResult.Network(e.message)
      }
    }

  suspend fun logout(
    origin: String,
    token: String?,
  ): Boolean =
    withContext(Dispatchers.IO) {
      val base =
        (HubUrl.parseHubOrigin(origin, allowLoopbackHttp) as? HubUrl.Result.Valid)?.origin
          ?: return@withContext false
      val bearer = Login.bearerHeader(token) ?: return@withContext true
      val request =
        Request.Builder()
          .url(base + Login.LOGOUT_PATH)
          .post("{}".toRequestBody(JSON_MEDIA_TYPE))
          .header("Authorization", bearer)
          .header("Accept", "application/json")
          .build()
      try {
        client.newCall(request).execute().use { response ->
          response.code in 200..299 || response.code == 401
        }
      } catch (_: IOException) {
        false
      }
    }
}
