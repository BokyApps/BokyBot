package dev.bokybot.app.network

import dev.bokybot.app.core.HubUrl
import dev.bokybot.app.core.Login
import java.util.concurrent.TimeUnit
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Response

/**
 * Attaches `Authorization: Bearer <token>` strictly when the request URL matches the active
 * Hub's exact canonical origin (scheme + host + port) and strips any `Authorization` header
 * otherwise so credentials can never leak to third-party hosts.
 */
class SameOriginBearerInterceptor(
  private val hubOriginProvider: () -> String?,
  private val tokenProvider: () -> String?,
) : Interceptor {
  override fun intercept(chain: Interceptor.Chain): Response {
    val request = chain.request()
    val url = request.url.toString()
    val origin = hubOriginProvider()
    val bearer =
      if (origin != null && request.url.username.isEmpty() && request.url.password.isEmpty() &&
        HubUrl.isSameOrigin(url, origin)
      ) {
        Login.bearerHeader(tokenProvider())
      } else {
        null
      }
    val next =
      request.newBuilder().apply {
        removeHeader("Authorization")
        if (bearer != null) {
          header("Authorization", bearer)
        }
      }.build()
    return chain.proceed(next)
  }
}

object HubHttpClients {
  fun baseClient(): OkHttpClient =
    OkHttpClient.Builder()
      .connectTimeout(15, TimeUnit.SECONDS)
      .readTimeout(30, TimeUnit.SECONDS)
      .writeTimeout(60, TimeUnit.SECONDS)
      .followRedirects(false)
      .followSslRedirects(false)
      .build()

  /** Same-origin authenticated client with redirects disabled so Bearer headers never follow hops. */
  fun authenticatedClient(
    base: OkHttpClient,
    hubOriginProvider: () -> String?,
    tokenProvider: () -> String?,
  ): OkHttpClient =
    base.newBuilder()
      .followRedirects(false)
      .followSslRedirects(false)
      .addInterceptor(SameOriginBearerInterceptor(hubOriginProvider, tokenProvider))
      .build()

  /** Persistent WebSocket client with protocol-level keepalive pings for background longevity. */
  fun webSocketClient(base: OkHttpClient): OkHttpClient =
    base.newBuilder()
      .readTimeout(0, TimeUnit.SECONDS)
      .pingInterval(25, TimeUnit.SECONDS)
      .build()
}
