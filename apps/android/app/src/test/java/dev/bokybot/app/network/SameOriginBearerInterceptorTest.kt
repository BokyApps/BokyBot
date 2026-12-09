package dev.bokybot.app.network

import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SameOriginBearerInterceptorTest {
  private val token = "session_token_0123456789abcdef"

  private fun execute(
    url: String,
    activeOrigin: String?,
    storedToken: String?,
    preExistingAuth: String? = null,
  ): Request {
    lateinit var seenRequest: Request
    val client =
      OkHttpClient.Builder()
        .addInterceptor(SameOriginBearerInterceptor({ activeOrigin }, { storedToken }))
        .addInterceptor { chain ->
          seenRequest = chain.request()
          Response.Builder()
            .request(seenRequest)
            .protocol(Protocol.HTTP_1_1)
            .code(200)
            .message("OK")
            .body("".toResponseBody(null))
            .build()
        }
        .build()
    val builder = Request.Builder().url(url)
    if (preExistingAuth != null) builder.header("Authorization", preExistingAuth)
    client.newCall(builder.build()).execute().close()
    return seenRequest
  }

  @Test
  fun `attaches Authorization Bearer only for exact matching hub origin`() {
    val req = execute(
      url = "https://hub.example.com/api/attachments/att_123",
      activeOrigin = "https://hub.example.com",
      storedToken = token,
    )
    assertEquals("Bearer $token", req.header("Authorization"))

    val defaultPortReq = execute(
      url = "https://hub.example.com:443/api/attachments/att_123",
      activeOrigin = "https://hub.example.com",
      storedToken = token,
    )
    assertEquals("Bearer $token", defaultPortReq.header("Authorization"))
  }

  @Test
  fun `never leaks token to different host, port, subdomain, or scheme downgrade`() {
    val targets = listOf(
      "https://evil.example.com/api/attachments/att_123",
      "https://sub.hub.example.com/api/attachments/att_123",
      "https://hub.example.com:8443/api/attachments/att_123",
      "http://hub.example.com/api/attachments/att_123",
      "https://user:pass@hub.example.com/api/attachments/att_123",
    )
    for (target in targets) {
      val req = execute(
        url = target,
        activeOrigin = "https://hub.example.com",
        storedToken = token,
        preExistingAuth = "Bearer stale",
      )
      assertNull("Token leaked to $target", req.header("Authorization"))
    }
  }
}
