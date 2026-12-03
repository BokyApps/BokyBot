package dev.bokybot.app.core

import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BotCacheTest {
  private val hub = "0123456789abcdef"

  private class MemoryKeyValue : KeyValue {
    val values = LinkedHashMap<String, String>()

    override fun get(key: String): String? = values[key]

    override fun put(key: String, value: String?) {
      if (value == null) values.remove(key) else values[key] = value
    }
  }

  private class MemoryAvatars : AvatarFiles {
    val files = LinkedHashMap<String, ByteArray>()

    override fun existing(hubId: String, botId: String): String? =
      if (files.containsKey("$hubId/$botId")) "$hubId/$botId" else null

    override fun write(hubId: String, botId: String, png: ByteArray): Boolean {
      files["$hubId/$botId"] = png
      return true
    }

    override fun delete(hubId: String, botId: String) {
      files.remove("$hubId/$botId")
    }

    override fun deleteHub(hubId: String) {
      files.keys.removeAll { it.startsWith("$hubId/") }
    }
  }

  private fun cache(
    store: KeyValue = MemoryKeyValue(),
    avatars: AvatarFiles = MemoryAvatars(),
  ): BotCache = BotCache(store, avatars, now = { 1_700_000_000_000L })

  /** A PNG header whose IHDR chunk says [width]×[height]; enough for the size check. */
  private fun png(width: Int, height: Int): ByteArray {
    val out = ByteArrayOutputStream()
    out.write(byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A))
    out.write(byteArrayOf(0, 0, 0, 13))
    out.write("IHDR".toByteArray(Charsets.US_ASCII))
    out.write(intBytes(width))
    out.write(intBytes(height))
    out.write(byteArrayOf(8, 6, 0, 0, 0))
    return out.toByteArray()
  }

  private fun intBytes(value: Int): ByteArray =
    byteArrayOf(
      ((value ushr 24) and 0xff).toByte(),
      ((value ushr 16) and 0xff).toByte(),
      ((value ushr 8) and 0xff).toByte(),
      (value and 0xff).toByte(),
    )

  @Test
  fun `a bots message replaces the whole list, so a bot the page dropped disappears`() {
    val cache = cache()
    cache.replace(hub, listOf(BotInfo("bot_old", "Old", null), BotInfo("bot_keep", "Keep", null)))
    assertEquals(listOf("bot_old", "bot_keep"), cache.list(hub).map { it.id })

    cache.replace(hub, listOf(BotInfo("bot_keep", "Keep", null), BotInfo("bot_new", "New", null)))
    // Order is the page's, not the previous list's.
    assertEquals(listOf("bot_keep", "bot_new"), cache.list(hub).map { it.id })
  }

  @Test
  fun `the cache keeps at most sixty-four bots`() {
    val cache = cache()
    val bots = (0 until 70).map { BotInfo("bot_$it", "Bot $it", null) }
    assertEquals(64, cache.replace(hub, bots).size)
    assertEquals(64, cache.list(hub).size)
  }

  @Test
  fun `a 96 by 96 avatar is written and its path is kept`() {
    val avatars = MemoryAvatars()
    val cache = cache(avatars = avatars)
    val stored = cache.replace(hub, listOf(BotInfo("bot_boss", "Boss", png(96, 96))))
    assertEquals("$hub/bot_boss", stored[0].avatarFile)
    assertTrue(avatars.files.containsKey("$hub/bot_boss"))
    assertEquals(stored, cache.list(hub))
  }

  @Test
  fun `a 4096 by 1 avatar is refused and the bot is kept without one`() {
    val avatars = MemoryAvatars()
    val cache = cache(avatars = avatars)
    val stored = cache.replace(hub, listOf(BotInfo("bot_wide", "Wide", png(4096, 1))))
    assertEquals(1, stored.size)
    assertEquals("Wide", stored[0].name)
    assertNull(stored[0].avatarFile)
    assertTrue(avatars.files.isEmpty())
  }

  @Test
  fun `an avatar that is not a PNG header is refused, not decoded`() {
    val cache = cache()
    val notPng = ByteArray(32) { 0x41 }
    assertNull(cache.replace(hub, listOf(BotInfo("bot_x", "X", notPng)))[0].avatarFile)
  }

  @Test
  fun `the avatar of a bot the page no longer sends is deleted`() {
    val avatars = MemoryAvatars()
    val cache = cache(avatars = avatars)
    cache.replace(hub, listOf(BotInfo("bot_a", "A", png(96, 96)), BotInfo("bot_b", "B", png(96, 96))))
    assertEquals(2, avatars.files.size)

    cache.replace(hub, listOf(BotInfo("bot_a", "A", png(96, 96))))
    assertTrue(avatars.files.containsKey("$hub/bot_a"))
    assertFalse(avatars.files.containsKey("$hub/bot_b"))
  }

  @Test
  fun `a bot whose id could escape the avatar directory is never written`() {
    val avatars = MemoryAvatars()
    val cache = cache(avatars = avatars)
    val stored = cache.replace(hub, listOf(BotInfo("bot_../escape", "Escape", png(96, 96))))
    assertTrue(stored.isEmpty())
    assertTrue(avatars.files.isEmpty())
  }

  @Test
  fun `a stored avatar path that is not this bot's file is ignored`() {
    val store = MemoryKeyValue()
    val avatars = MemoryAvatars()
    avatars.files["$hub/bot_boss"] = png(96, 96)
    val document =
      linkedMapOf<String, Any?>(
        "version" to 1L,
        "bots" to
          listOf(
            linkedMapOf<String, Any?>(
              "id" to "bot_boss",
              "name" to "Boss",
              "avatarFile" to "/data/data/dev.bokybot.app/files/avatars/other/bot.png",
              "seenAt" to 0L,
            ),
          ),
      )
    store.put("bots.$hub", MiniJson.encode(document))
    assertNull(BotCache(store, avatars).list(hub)[0].avatarFile)
  }

  @Test
  fun `removing a Hub clears its bots and every avatar file`() {
    val avatars = MemoryAvatars()
    val store = MemoryKeyValue()
    val cache = cache(store, avatars)
    cache.replace(hub, listOf(BotInfo("bot_a", "A", png(96, 96)), BotInfo("bot_b", "B", null)))
    cache.clear(hub)
    assertTrue(cache.list(hub).isEmpty())
    assertTrue(avatars.files.isEmpty())
    assertNull(store.get("bots.$hub"))
  }

  @Test
  fun `one Hub's cache never answers for another`() {
    val cache = cache()
    cache.replace(hub, listOf(BotInfo("bot_a", "A", null)))
    assertTrue(cache.list("fedcba9876543210").isEmpty())
  }

  @Test
  fun `a corrupt stored document is read as an empty list`() {
    val store = MemoryKeyValue()
    store.put("bots.$hub", "{not json")
    assertTrue(BotCache(store, MemoryAvatars()).list(hub).isEmpty())
  }

  @Test
  fun `the file store refuses ids that are separators or dot-dot`() {
    val root = Files.createTempDirectory("boky-avatars").toFile()
    try {
      val files = FileAvatarFiles(root)
      assertFalse(files.write("../../etc", "bot_a", png(96, 96)))
      assertFalse(files.write(hub, "../escape", png(96, 96)))
      assertNull(files.existing(hub, "../../passwd"))
      assertTrue(files.write(hub, "bot_a", png(96, 96)))
      val child = File(File(root, hub), "bot_a.png")
      assertEquals(child.absolutePath, files.existing(hub, "bot_a"))
      // Nothing was created outside the avatar root.
      assertFalse(File(root.parentFile, "etc").exists())
      files.deleteHub(hub)
      assertFalse(child.exists())
      assertFalse(File(root, hub).exists())
    } finally {
      root.deleteRecursively()
    }
  }
}
