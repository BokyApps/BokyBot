package dev.bokybot.app.node

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Verifies strict Play vs FOSS flavor isolation at the manifest level:
 * `src/main/AndroidManifest.xml` (inherited by `play`) MUST contain ZERO elevated permissions
 * or node services, while `src/foss/AndroidManifest.xml` isolates them all cleanly.
 */
class FlavorManifestIsolationTest {
  private fun file(path: String): File {
    var dir = File(System.getProperty("user.dir") ?: ".")
    repeat(4) {
      val direct = File(dir, path)
      if (direct.isFile) return direct
      dir = dir.parentFile ?: dir
    }
    throw IllegalStateException("cannot find $path from working directory")
  }

  private fun parseXml(path: String) =
    DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(file(path))

  @Test
  fun `main and play manifests declare zero elevated device access permissions or services`() {
    val mainXml = file("src/main/AndroidManifest.xml").readText()
    val elevatedTokens =
      listOf(
        "MANAGE_EXTERNAL_STORAGE",
        "QUERY_ALL_PACKAGES",
        "PACKAGE_USAGE_STATS",
        "FOREGROUND_SERVICE",
        "FOREGROUND_SERVICE_SPECIAL_USE",
        "BIND_ACCESSIBILITY_SERVICE",
        "BIND_NOTIFICATION_LISTENER_SERVICE",
        "ShizukuProvider",
        "NodeForegroundService",
        "HubConnectionService",
        "HubBootReceiver",
        "RECEIVE_BOOT_COMPLETED",
        "REQUEST_IGNORE_BATTERY_OPTIMIZATIONS",
        "BokyAccessibilityService",
        "BokyNotificationListenerService",
      )
    for (token in elevatedTokens) {
      assertFalse("src/main/AndroidManifest.xml must not contain $token", mainXml.contains(token))
    }

    val playManifest = File(file("src/main/AndroidManifest.xml").parentFile.parentFile, "play/AndroidManifest.xml")
    if (playManifest.isFile) {
      val playXml = playManifest.readText()
      for (token in elevatedTokens) {
        assertFalse("src/play/AndroidManifest.xml must not contain $token", playXml.contains(token))
      }
    }
  }

  @Test
  fun `foss manifest declares all required isolated permissions, services, and specialUse property`() {
    val doc = parseXml("src/foss/AndroidManifest.xml")
    val perms =
      doc.getElementsByTagName("uses-permission").let { nodes ->
        (0 until nodes.length).map { nodes.item(it).attributes.getNamedItem("android:name").nodeValue }
      }.toSet()
    assertTrue("android.permission.FOREGROUND_SERVICE" in perms)
    assertTrue("android.permission.FOREGROUND_SERVICE_SPECIAL_USE" in perms)
    assertTrue("android.permission.RECEIVE_BOOT_COMPLETED" in perms)
    assertTrue("android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS" in perms)
    assertTrue("android.permission.MANAGE_EXTERNAL_STORAGE" in perms)
    assertTrue("android.permission.QUERY_ALL_PACKAGES" in perms)
    assertTrue("android.permission.PACKAGE_USAGE_STATS" in perms)

    val services =
      doc.getElementsByTagName("service").let { nodes ->
        (0 until nodes.length).map { nodes.item(it) }
      }
    val fgs =
      services.firstOrNull {
        it.attributes.getNamedItem("android:name").nodeValue == ".node.NodeForegroundService"
      }
    assertTrue(fgs != null)
    assertTrue(fgs!!.attributes.getNamedItem("android:foregroundServiceType").nodeValue == "specialUse")
    val bgFgs =
      services.firstOrNull {
        it.attributes.getNamedItem("android:name").nodeValue == ".background.HubConnectionService"
      }
    assertTrue(bgFgs != null)
    assertTrue(bgFgs!!.attributes.getNamedItem("android:foregroundServiceType").nodeValue == "specialUse")
    val receivers =
      doc.getElementsByTagName("receiver").let { nodes ->
        (0 until nodes.length).map { nodes.item(it) }
      }
    assertTrue(
      receivers.any {
        it.attributes.getNamedItem("android:name").nodeValue == ".background.HubBootReceiver"
      },
    )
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
  }
}
