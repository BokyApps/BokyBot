package dev.bokybot.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class DownloadPolicyTest {
  private val origin = "https://hub.example.com"
  private val current = "https://hub.example.com/api/attachments/att_abc?download=1"

  private fun next(location: String?, from: String = current): String? =
    DownloadPolicy.nextHop(from, location, origin)

  @Test
  fun `a same-origin relative redirect is followed`() {
    assertEquals("https://hub.example.com/files/report.pdf", next("/files/report.pdf"))
    assertEquals("https://hub.example.com/api/attachments/report.pdf", next("report.pdf"))
  }

  @Test
  fun `a same-origin absolute redirect is followed`() {
    assertEquals("https://hub.example.com/files/report.pdf", next("https://hub.example.com/files/report.pdf"))
    assertEquals(
      "https://hub.example.com:8443/files/report.pdf",
      DownloadPolicy.nextHop(
        "https://hub.example.com:8443/a",
        "/files/report.pdf",
        "https://hub.example.com:8443",
      ),
    )
  }

  @Test
  fun `a cross-origin redirect is refused`() {
    assertNull(next("https://evil.example/report.pdf"))
    assertNull(next("https://hub.example.com.evil.example/report.pdf"))
    assertNull(next("https://evil.example/report.pdf", from = "https://evil.example/a"))
  }

  @Test
  fun `a scheme downgrade on the same host is refused`() {
    assertNull(next("http://hub.example.com/files/report.pdf"))
  }

  @Test
  fun `a protocol-relative redirect to another host is refused`() {
    assertNull(next("//evil.example/report.pdf"))
    assertEquals("https://hub.example.com/report.pdf", next("//hub.example.com/report.pdf"))
  }

  @Test
  fun `a javascript or non-http redirect is refused`() {
    assertNull(next("javascript:alert(1)"))
    assertNull(next("data:text/plain,hi"))
    assertNull(next("file:///sdcard/report.pdf"))
  }

  @Test
  fun `a missing, blank or oversized location is refused`() {
    assertNull(next(null))
    assertNull(next("   "))
    assertNull(next("https://hub.example.com/" + "a".repeat(HubUrl.MAX_INPUT)))
  }

  @Test
  fun `an origin that is not a valid Hub origin refuses every hop`() {
    assertNull(DownloadPolicy.nextHop(current, "/files/report.pdf", "ftp://hub.example.com"))
  }

  @Test
  fun `the loopback cleartext origin keeps its own scheme`() {
    val loopback = "http://localhost:8086"
    assertEquals(
      "http://localhost:8086/files/report.pdf",
      DownloadPolicy.nextHop(
        "$loopback/api/attachments/att_abc?download=1",
        "/files/report.pdf",
        loopback,
        allowLoopbackHttp = true,
      ),
    )
    assertNull(
      DownloadPolicy.nextHop(
        "https://localhost:8086/api/attachments/att_abc",
        "/files/report.pdf",
        loopback,
        allowLoopbackHttp = true,
      ),
    )
  }
}
