package dev.bokybot.app.widget

import dev.bokybot.app.MainActivity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

/**
 * AA-06/AA-09: the manifest and shortcut declarations the Sharesheet fix and the widget
 * chat lean on. These are the parts a review cannot see in the compiled APK: every SEND
 * MIME type in a filter of its own with `CATEGORY_DEFAULT`, the share-target, and the
 * chat overlay's window flags. The merged manifest is checked by the build; this keeps
 * the source honest.
 */
class ManifestShareTargetTest {
  private fun file(path: String): File {
    var dir = File(System.getProperty("user.dir") ?: ".")
    repeat(4) {
      val direct = File(dir, path)
      if (direct.isFile) return direct
      dir = dir.parentFile ?: dir
    }
    throw IllegalStateException("cannot find $path from the working directory")
  }

  private fun document(path: String) =
    DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(file(path))

  @Test
  fun `every share MIME type has its own SEND filter with the default category`() {
    val manifest = document("src/main/AndroidManifest.xml")
    val share = manifest.getElementsByTagName("activity").let { nodes ->
      (0 until nodes.length).map { nodes.item(it) }
    }.first { it.attributes.getNamedItem("android:name").nodeValue == ".ShareActivity" }
    // The Sharesheet shows the target's own label and icon (AA-06b), not the app's.
    assertEquals("@string/app_name", share.attributes.getNamedItem("android:label").nodeValue)
    assertEquals("@mipmap/ic_launcher", share.attributes.getNamedItem("android:icon").nodeValue)

    val mimesOf = { action: String ->
      val filters = share.childNodes.let { nodes ->
        (0 until nodes.length).map { nodes.item(it) }
      }.filter { it.nodeName == "intent-filter" }
      val send = filters.filter { filter ->
        val acts = filter.childNodes.let { c -> (0 until c.length).map { c.item(it) } }
          .filter { it.nodeName == "action" }
        acts.any { it.attributes.getNamedItem("android:name").nodeValue == action }
      }
      // A filter that mixes two MIME types is exactly what the launchers matched badly.
      send.forEach { filter ->
        val data =
          filter.childNodes.let { c -> (0 until c.length).map { c.item(it) } }
            .filter { it.nodeName == "data" }
        assertEquals(1, data.size)
        val categories =
          filter.childNodes.let { c -> (0 until c.length).map { c.item(it) } }
            .filter { it.nodeName == "category" }
        assertTrue(
          categories.any { it.attributes.getNamedItem("android:name").nodeValue == "android.intent.category.DEFAULT" },
        )
      }
      send.flatMap { filter ->
        filter.childNodes.let { c -> (0 until c.length).map { c.item(it) } }
          .filter { it.nodeName == "data" }
          .map { it.attributes.getNamedItem("android:mimeType").nodeValue }
      }
    }
    assertEquals(
      listOf("text/plain", "text/*", "image/*", "video/*", "audio/*", "application/*", "*/*"),
      mimesOf("android.intent.action.SEND"),
    )
    assertEquals(
      listOf("image/*", "video/*", "audio/*", "application/*", "text/*", "*/*"),
      mimesOf("android.intent.action.SEND_MULTIPLE"),
    )
  }

  @Test
  fun `a static launcher shortcut always reaches Phone Controls`() {
    val shortcuts = document("src/main/res/xml/shortcuts.xml")
    val list = shortcuts.getElementsByTagName("shortcut")
    assertEquals(1, list.length)
    val shortcut = list.item(0)
    assertEquals("phone_controls", shortcut.attributes.getNamedItem("android:shortcutId").nodeValue)
    val intent =
      shortcut.childNodes.let { c -> (0 until c.length).map { c.item(it) } }.single { it.nodeName == "intent" }
    assertEquals(MainActivity.ACTION_OPEN_PHONE_CONTROLS, intent.attributes.getNamedItem("android:action").nodeValue)
    assertEquals("dev.bokybot.app.MainActivity", intent.attributes.getNamedItem("android:targetClass").nodeValue)
    assertEquals("dev.bokybot.app", intent.attributes.getNamedItem("android:targetPackage").nodeValue)
  }

  @Test
  fun `the static share target names ShareActivity and the widget category`() {
    val shortcuts = document("src/main/res/xml/shortcuts.xml")
    val targets = shortcuts.getElementsByTagName("share-target")
    assertEquals(1, targets.length)
    val target = targets.item(0)
    assertEquals("dev.bokybot.app.ShareActivity", target.attributes.getNamedItem("android:targetClass").nodeValue)
    val mimes =
      target.childNodes.let { c -> (0 until c.length).map { c.item(it) } }
        .filter { it.nodeName == "data" }
        .map { it.attributes.getNamedItem("android:mimeType").nodeValue }
    assertEquals(
      listOf("text/plain", "image/*", "video/*", "audio/*", "application/*", "*/*"),
      mimes,
    )
    val categories =
      target.childNodes.let { c -> (0 until c.length).map { c.item(it) } }
        .filter { it.nodeName == "category" }
        .map { it.attributes.getNamedItem("android:name").nodeValue }
    assertEquals(listOf(BotShortcuts.SHARE_TARGET_CATEGORY), categories)

    // The launcher activity points the system at the file.
    val manifest = document("src/main/AndroidManifest.xml")
    val hubs = manifest.getElementsByTagName("activity").let { nodes ->
      (0 until nodes.length).map { nodes.item(it) }
    }.first { it.attributes.getNamedItem("android:name").nodeValue == ".MainActivity" }
    val metas =
      hubs.childNodes.let { c -> (0 until c.length).map { c.item(it) } }
        .filter { it.nodeName == "meta-data" }
    assertTrue(
      metas.any {
        it.attributes.getNamedItem("android:name").nodeValue == "android.app.shortcuts" &&
          it.attributes.getNamedItem("android:resource").nodeValue == "@xml/shortcuts"
      },
    )
  }

  @Test
  fun `the chat overlay is private, out of recents, and resizes around the keyboard`() {
    val manifest = document("src/main/AndroidManifest.xml")
    val activity = manifest.getElementsByTagName("activity").let { nodes ->
      (0 until nodes.length).map { nodes.item(it) }
    }.first { it.attributes.getNamedItem("android:name").nodeValue == ".widget.WidgetChatActivity" }
    assertEquals("false", activity.attributes.getNamedItem("android:exported").nodeValue)
    assertEquals("true", activity.attributes.getNamedItem("android:excludeFromRecents").nodeValue)
    val softInput = activity.attributes.getNamedItem("android:windowSoftInputMode").nodeValue
    assertTrue(softInput.contains("adjustResize"))
    assertTrue(softInput.contains("stateVisible"))
  }

  @Test
  fun `the refresh receiver is not exported, so no other app can queue a fetch`() {
    val manifest = document("src/main/AndroidManifest.xml")
    val receivers = manifest.getElementsByTagName("receiver").let { nodes ->
      (0 until nodes.length).map { nodes.item(it) }
    }
    val refresh =
      receivers.first { it.attributes.getNamedItem("android:name").nodeValue == ".widget.WidgetRefreshReceiver" }
    assertEquals("false", refresh.attributes.getNamedItem("android:exported").nodeValue)
    // And the exported provider itself no longer answers any refresh action: its filters
    // say only what the launcher and the widget service send.
    val provider =
      receivers.first { it.attributes.getNamedItem("android:name").nodeValue == ".widget.FavouriteBotWidget" }
    val actions =
      provider.childNodes.let { c -> (0 until c.length).map { c.item(it) } }
        .filter { it.nodeName == "intent-filter" }
        .flatMap { filter ->
          filter.childNodes.let { f -> (0 until f.length).map { f.item(it) } }
            .filter { it.nodeName == "action" }
            .map { it.attributes.getNamedItem("android:name").nodeValue }
        }
    assertEquals(listOf("android.appwidget.action.APPWIDGET_UPDATE"), actions)
  }

  @Test
  fun `a newly placed widget targets a chat-sized cell and stays fully resizable`() {
    val info = document("src/main/res/xml/favourite_bot_widget_info.xml")
    val provider = info.getElementsByTagName("appwidget-provider").item(0)
    val attribute = { name: String -> provider.attributes.getNamedItem(name).nodeValue }
    assertEquals("4", attribute("android:targetCellWidth"))
    assertEquals("3", attribute("android:targetCellHeight"))
    assertEquals("40dp", attribute("android:minWidth"))
    assertEquals("40dp", attribute("android:minHeight"))
    assertEquals("horizontal|vertical", attribute("android:resizeMode"))
    assertEquals("@layout/widget_favourite_bot_chat", attribute("android:previewLayout"))
  }
}
