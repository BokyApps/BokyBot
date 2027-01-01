package dev.bokybot.app.update

import java.io.ByteArrayInputStream
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AppUpdatePolicyTest {
  private val sampleSha = "a".repeat(64)

  @Test
  fun `parses valid unified android metadata over https and debug loopback`() {
    val json =
      """
      {
        "available": true,
        "versionName": "0.6.0",
        "versionCode": 7,
        "sha256": "$sampleSha",
        "sizeBytes": 30800123,
        "downloadPath": "/install/android/bokybot.apk",
        "play": true,
        "foss": true
      }
      """.trimIndent()

    val httpsRelease =
      AppUpdatePolicy.parseReleaseJson(json, "https://bokybot.example.com/", allowLoopbackHttp = false)
    assertNotNull(httpsRelease)
    assertEquals("0.6.0", httpsRelease!!.versionName)
    assertEquals(7, httpsRelease.versionCode)
    assertEquals(sampleSha, httpsRelease.sha256)
    assertEquals(30800123L, httpsRelease.sizeBytes)
    assertEquals("https://bokybot.example.com/install/android/bokybot.apk", httpsRelease.downloadUrl)
    assertEquals("https://bokybot.example.com", httpsRelease.hubOrigin)

    val loopbackRelease =
      AppUpdatePolicy.parseReleaseJson(json, "http://127.0.0.1:8080", allowLoopbackHttp = true)
    assertNotNull(loopbackRelease)
    assertEquals("http://127.0.0.1:8080/install/android/bokybot.apk", loopbackRelease!!.downloadUrl)

    // Loopback HTTP disallowed in release mode
    assertNull(
      AppUpdatePolicy.parseReleaseJson(json, "http://127.0.0.1:8080", allowLoopbackHttp = false),
    )
  }

  @Test
  fun `rejects unavailable, invalid version, bad sha256, oversized apk, and unsafe download paths`() {
    fun payload(
      available: Boolean = true,
      versionName: String = "0.6.0",
      versionCode: Int = 7,
      sha256: String = sampleSha,
      sizeBytes: Long = 1024L,
      downloadPath: String = "/install/android/bokybot.apk",
    ): String =
      """
      {
        "available": $available,
        "versionName": "$versionName",
        "versionCode": $versionCode,
        "sha256": "$sha256",
        "sizeBytes": $sizeBytes,
        "downloadPath": "$downloadPath"
      }
      """.trimIndent()

    val origin = "https://hub.example.com"
    assertNull(AppUpdatePolicy.parseReleaseJson(payload(available = false), origin))
    assertNull(AppUpdatePolicy.parseReleaseJson(payload(versionCode = 0), origin))
    assertNull(AppUpdatePolicy.parseReleaseJson(payload(versionCode = -2), origin))
    assertNull(AppUpdatePolicy.parseReleaseJson(payload(versionName = "0.6.0;evil"), origin))
    assertNull(AppUpdatePolicy.parseReleaseJson(payload(versionName = ""), origin))
    assertNull(AppUpdatePolicy.parseReleaseJson(payload(sha256 = "A".repeat(64)), origin))
    assertNull(AppUpdatePolicy.parseReleaseJson(payload(sha256 = "a".repeat(63)), origin))
    assertNull(AppUpdatePolicy.parseReleaseJson(payload(sizeBytes = 0L), origin))
    assertNull(
      AppUpdatePolicy.parseReleaseJson(
        payload(sizeBytes = AppUpdatePolicy.MAX_APK_BYTES + 1L),
        origin,
      ),
    )
    assertNull(
      AppUpdatePolicy.parseReleaseJson(
        payload(downloadPath = "https://evil.example/install/android/bokybot.apk"),
        origin,
      ),
    )
    assertNull(
      AppUpdatePolicy.parseReleaseJson(
        payload(downloadPath = "/install/android/../bokybot.apk"),
        origin,
      ),
    )
    assertNull(
      AppUpdatePolicy.parseReleaseJson(
        payload(downloadPath = "/install/android/bokybot.txt"),
        origin,
      ),
    )
    assertNull(
      AppUpdatePolicy.parseReleaseJson(
        payload(downloadPath = "/install/android/bokybot.apk?token=1"),
        origin,
      ),
    )
  }

  @Test
  fun `version comparison and auto check throttling work cleanly`() {
    val release =
      RemoteApkRelease(
        versionName = "0.6.0",
        versionCode = 7,
        sha256 = sampleSha,
        sizeBytes = 100L,
        downloadUrl = "https://hub.example.com/install/android/bokybot.apk",
        hubOrigin = "https://hub.example.com",
      )
    assertTrue(AppUpdatePolicy.isUpdateAvailable(6, release))
    assertFalse(AppUpdatePolicy.isUpdateAvailable(7, release))
    assertFalse(AppUpdatePolicy.isUpdateAvailable(8, release))

    val interval = AppUpdatePolicy.AUTO_CHECK_INTERVAL_MS
    assertTrue(AppUpdatePolicy.shouldAutoCheck(nowMs = 1_000L, lastCheckedMs = 0L))
    assertFalse(AppUpdatePolicy.shouldAutoCheck(nowMs = 1_000L + interval - 1L, lastCheckedMs = 1_000L))
    assertTrue(AppUpdatePolicy.shouldAutoCheck(nowMs = 1_000L + interval, lastCheckedMs = 1_000L))
  }

  @Test
  fun `sha256Hex matches known test vector and rejects streams over cap`() {
    val abc = AppUpdatePolicy.sha256Hex(ByteArrayInputStream("abc".toByteArray(Charsets.UTF_8)))
    assertNotNull(abc)
    assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", abc!!.first)
    assertEquals(3L, abc.second)

    val overflow = AppUpdatePolicy.sha256Hex(ByteArrayInputStream("abcd".toByteArray(Charsets.UTF_8)), maxBytes = 3L)
    assertNull(overflow)
  }

  @Test
  fun `classifies a-only updates and suppresses passive reminders while allowing z y x reminders`() {
    assertEquals(
      AppUpdatePolicy.VersionBumpLevel.A,
      AppUpdatePolicy.classifyVersionBump("0.9.0.0", "0.9.0.1"),
    )
    assertEquals(
      AppUpdatePolicy.VersionBumpLevel.A,
      AppUpdatePolicy.classifyVersionBump("0.8.2", "0.8.2.1"),
    )
    assertEquals(
      AppUpdatePolicy.VersionBumpLevel.A,
      AppUpdatePolicy.classifyVersionBump("0.9.0.1", "0.9.0.3"),
    )
    assertTrue(AppUpdatePolicy.isAOnlyUpdate("0.9.0.0", "0.9.0.1"))
    assertTrue(AppUpdatePolicy.isAOnlyUpdate("0.8.2", "0.8.2.1"))

    assertEquals(
      AppUpdatePolicy.VersionBumpLevel.Z,
      AppUpdatePolicy.classifyVersionBump("0.9.0.2", "0.9.1.0"),
    )
    assertEquals(
      AppUpdatePolicy.VersionBumpLevel.Y,
      AppUpdatePolicy.classifyVersionBump("0.9.1.0", "0.10.0.0"),
    )
    assertEquals(
      AppUpdatePolicy.VersionBumpLevel.X,
      AppUpdatePolicy.classifyVersionBump("0.10.0.0", "1.0.0.0"),
    )
    assertEquals(
      AppUpdatePolicy.VersionBumpLevel.NONE,
      AppUpdatePolicy.classifyVersionBump("0.9.0.1", "0.9.0.1"),
    )
    assertEquals(
      AppUpdatePolicy.VersionBumpLevel.NONE,
      AppUpdatePolicy.classifyVersionBump("0.9.0.2", "0.9.0.1"),
    )
    assertNull(AppUpdatePolicy.classifyVersionBump("dev", "0.9.0.1"))

    val aRelease =
      RemoteApkRelease(
        versionName = "0.9.0.1",
        versionCode = 16,
        sha256 = sampleSha,
        sizeBytes = 100L,
        downloadUrl = "https://hub.example.com/install/android/bokybot.apk",
        hubOrigin = "https://hub.example.com",
      )
    assertTrue(AppUpdatePolicy.isUpdateAvailable(15, aRelease))
    assertFalse(AppUpdatePolicy.shouldNotifyInApp("0.9.0.0", 15, aRelease))
    assertFalse(AppUpdatePolicy.shouldNotifyInApp("0.9.0", 15, aRelease))

    val zRelease = aRelease.copy(versionName = "0.9.1.0", versionCode = 17)
    assertTrue(AppUpdatePolicy.shouldNotifyInApp("0.9.0.1", 15, zRelease))
  }
}
