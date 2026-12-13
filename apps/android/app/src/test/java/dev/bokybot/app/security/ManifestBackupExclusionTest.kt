package dev.bokybot.app.security

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.w3c.dom.Element
import org.w3c.dom.Node

/**
 * Verifies that BokyBot disables Android Auto Backup and explicitly excludes all app data
 * domains from both legacy full backup (API <= 30) and Android 12+ cloud backup +
 * device-to-device (D2D) transfers.
 */
class ManifestBackupExclusionTest {
  private val allBackupDomains = setOf("root", "file", "database", "sharedpref", "external")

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

  private fun childElements(parent: Node): List<Element> =
    parent.childNodes.let { nodes ->
      (0 until nodes.length).mapNotNull { nodes.item(it) as? Element }
    }

  @Test
  fun `main manifest disables allowBackup and wires both backup and data extraction rules`() {
    val doc = parseXml("src/main/AndroidManifest.xml")
    val app = doc.getElementsByTagName("application").item(0) as Element

    assertEquals("false", app.getAttribute("android:allowBackup"))
    assertEquals("@xml/backup_rules", app.getAttribute("android:fullBackupContent"))
    assertEquals("@xml/data_extraction_rules", app.getAttribute("android:dataExtractionRules"))
  }

  @Test
  fun `debug and flavor manifests never re-enable backup or override exclusion rules`() {
    val srcDir = file("src/main/AndroidManifest.xml").parentFile.parentFile
    for (variant in listOf("debug", "foss", "play", "release")) {
      val manifestFile = File(srcDir, "$variant/AndroidManifest.xml")
      if (!manifestFile.isFile) continue
      val doc = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(manifestFile)
      val apps = doc.getElementsByTagName("application")
      for (i in 0 until apps.length) {
        val app = apps.item(i) as Element
        assertNull(
          "$variant manifest must not override android:allowBackup",
          app.attributes.getNamedItem("android:allowBackup"),
        )
        assertNull(
          "$variant manifest must not override android:fullBackupContent",
          app.attributes.getNamedItem("android:fullBackupContent"),
        )
        assertNull(
          "$variant manifest must not override android:dataExtractionRules",
          app.attributes.getNamedItem("android:dataExtractionRules"),
        )
      }
    }
  }

  @Test
  fun `backup_rules excludes every app storage domain with zero includes`() {
    val doc = parseXml("src/main/res/xml/backup_rules.xml")
    val root = doc.documentElement
    assertEquals("full-backup-content", root.tagName)

    val children = childElements(root)
    assertTrue("backup_rules.xml must not contain any <include> rules", children.none { it.tagName == "include" })

    val excluded =
      children
        .filter { it.tagName == "exclude" }
        .associate { it.getAttribute("domain") to it.getAttribute("path") }

    assertEquals(allBackupDomains, excluded.keys)
    for (domain in allBackupDomains) {
      assertEquals("domain=$domain must exclude '.'", ".", excluded[domain])
    }
  }

  @Test
  fun `data_extraction_rules excludes every domain for both cloud-backup and device-transfer`() {
    val doc = parseXml("src/main/res/xml/data_extraction_rules.xml")
    val root = doc.documentElement
    assertEquals("data-extraction-rules", root.tagName)

    val sections = childElements(root).associateBy { it.tagName }
    val cloudBackup = sections["cloud-backup"]
    val deviceTransfer = sections["device-transfer"]
    assertNotNull("cloud-backup section required", cloudBackup)
    assertNotNull("device-transfer section required", deviceTransfer)
    assertEquals("true", cloudBackup!!.getAttribute("disableIfNoEncryptionCapabilities"))

    for ((name, section) in listOf("cloud-backup" to cloudBackup, "device-transfer" to deviceTransfer!!)) {
      val children = childElements(section)
      assertTrue("$name must not contain any <include> rules", children.none { it.tagName == "include" })

      val excluded =
        children
          .filter { it.tagName == "exclude" }
          .associate { it.getAttribute("domain") to it.getAttribute("path") }

      assertEquals("$name must exclude all storage domains", allBackupDomains, excluded.keys)
      for (domain in allBackupDomains) {
        assertEquals("$name domain=$domain must exclude '.'", ".", excluded[domain])
      }
    }
  }
}
