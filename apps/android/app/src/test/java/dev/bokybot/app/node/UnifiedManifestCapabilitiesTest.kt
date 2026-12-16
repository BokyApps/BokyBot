package dev.bokybot.app.node

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Verifies that the unified Android manifest declares all Device Access, persistent background
 * connection, push, and self-update permissions and components in `src/main/AndroidManifest.xml`,
 * and that the legacy `foss` and `play` flavor splits no longer exist.
 */
class UnifiedManifestCapabilitiesTest {
  private fun file(path: String): File {
    var dir = File(System.getProperty("user.dir") ?: ".")
    repeat(4) {
      val direct = File(dir, path)
      if (direct.exists()) return direct
      dir = dir.parentFile ?: dir
    }
    throw IllegalStateException("cannot find $path from working directory")
  }

  private fun parseXml(path: String) =
    DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(file(path))

  @Test
  fun `unified manifest declares all Device Access, background notification, and updater components`() {
    val doc = parseXml("src/main/AndroidManifest.xml")
    val perms =
      doc.getElementsByTagName("uses-permission").let { nodes ->
        (0 until nodes.length).map { nodes.item(it).attributes.getNamedItem("android:name").nodeValue }
      }.toSet()

    assertTrue("android.permission.POST_NOTIFICATIONS" in perms)
    assertTrue("android.permission.FOREGROUND_SERVICE" in perms)
    assertTrue("android.permission.FOREGROUND_SERVICE_SPECIAL_USE" in perms)
    assertTrue("android.permission.RECEIVE_BOOT_COMPLETED" in perms)
    assertTrue("android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS" in perms)
    assertTrue("android.permission.REQUEST_INSTALL_PACKAGES" in perms)
    assertTrue("android.permission.MANAGE_EXTERNAL_STORAGE" in perms)
    assertTrue("android.permission.QUERY_ALL_PACKAGES" in perms)
    assertTrue("android.permission.PACKAGE_USAGE_STATS" in perms)

    val services =
      doc.getElementsByTagName("service").let { nodes ->
        (0 until nodes.length).map { nodes.item(it) }
      }
    val nodeFgs =
      services.firstOrNull {
        it.attributes.getNamedItem("android:name").nodeValue == ".node.NodeForegroundService"
      }
    assertTrue(nodeFgs != null)
    assertTrue(nodeFgs!!.attributes.getNamedItem("android:foregroundServiceType").nodeValue == "specialUse")

    val bgFgs =
      services.firstOrNull {
        it.attributes.getNamedItem("android:name").nodeValue == ".background.HubConnectionService"
      }
    assertTrue(bgFgs != null)
    assertTrue(bgFgs!!.attributes.getNamedItem("android:foregroundServiceType").nodeValue == "specialUse")

    val watchdog =
      services.firstOrNull {
        it.attributes.getNamedItem("android:name").nodeValue == ".background.HubWatchdogJobService"
      }
    assertTrue(watchdog != null)
    assertTrue(watchdog!!.attributes.getNamedItem("android:permission").nodeValue == "android.permission.BIND_JOB_SERVICE")

    assertTrue(services.any { it.attributes.getNamedItem("android:name").nodeValue == ".push.BokyPushService" })
    assertTrue(
      services.any {
        it.attributes.getNamedItem("android:name").nodeValue == ".node.accessibility.BokyAccessibilityService"
      },
    )
    assertTrue(
      services.any {
        it.attributes.getNamedItem("android:name").nodeValue == ".node.notifications.BokyNotificationListenerService"
      },
    )

    val receivers =
      doc.getElementsByTagName("receiver").let { nodes ->
        (0 until nodes.length).map { nodes.item(it).attributes.getNamedItem("android:name").nodeValue }
      }.toSet()
    assertTrue(".background.HubBootReceiver" in receivers)

    val providers =
      doc.getElementsByTagName("provider").let { nodes ->
        (0 until nodes.length).map { nodes.item(it).attributes.getNamedItem("android:name").nodeValue }
      }.toSet()
    assertTrue("rikka.shizuku.ShizukuProvider" in providers)
  }

  @Test
  fun `voice dictation can record through the WebView`() {
    val doc = parseXml("src/main/AndroidManifest.xml")
    val perms =
      doc.getElementsByTagName("uses-permission").let { nodes ->
        (0 until nodes.length).map { nodes.item(it).attributes.getNamedItem("android:name").nodeValue }
      }.toSet()
    assertTrue("android.permission.RECORD_AUDIO" in perms)
    assertTrue("android.permission.MODIFY_AUDIO_SETTINGS" in perms)
  }

  @Test
  fun `legacy foss and play flavor directories are removed`() {
    val srcDir = file("src/main/AndroidManifest.xml").parentFile.parentFile
    assertFalse("src/foss must be removed", File(srcDir, "foss").exists())
    assertFalse("src/play must be removed", File(srcDir, "play").exists())
  }
}
