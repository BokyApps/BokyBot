package dev.bokybot.app.cache

import dev.bokybot.app.protocol.Bot
import dev.bokybot.app.protocol.Conversation
import dev.bokybot.app.protocol.Message
import dev.bokybot.app.protocol.Run
import dev.bokybot.app.protocol.User
import dev.bokybot.app.state.HubState
import java.io.File
import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

class FileHubCacheTest {
  private val hubId = "0123456789abcdef"

  @Test
  fun `saves, reloads, handles corrupt json, and clears disk cache`() {
    val dir = Files.createTempDirectory("boky-hub-cache").toFile()
    try {
      val cache = FileHubCache(dir)
      val state =
        HubState(
          lastSeq = 42L,
          user = User(id = "usr_123456", displayName = "Sarel"),
          bots = listOf(Bot(id = "bot_123456", name = "Boss", avatar = "preset:boss")),
          primaryBotId = "bot_123456",
          conversations = mapOf("cnv_123456" to Conversation(id = "cnv_123456", botId = "bot_123456", title = "Main", kind = "main", createdAt = 10L, updatedAt = 20L)),
          messages = mapOf("cnv_123456" to listOf(Message(id = "msg_123456", conversationId = "cnv_123456", role = "user", text = "hello", final = true, createdAt = 15L))),
          runs = mapOf("run_123456" to Run(id = "run_123456", conversationId = "cnv_123456", botId = "bot_123456", status = "succeeded", startedAt = 15L, finishedAt = 20L)),
          lastReadAtByConversation = mapOf("cnv_123456" to 15L),
        )

      cache.save(hubId, HubSnapshot.fromState(state))
      val loaded = cache.load(hubId)!!.toState()
      assertEquals(42L, loaded.lastSeq)
      assertEquals("Sarel", loaded.user?.displayName)
      assertEquals("Boss", loaded.bots.single().name)
      assertEquals("hello", loaded.messages["cnv_123456"]?.single()?.text)
      assertEquals(15L, loaded.lastReadAtByConversation["cnv_123456"])

      // Corrupt JSON recovers safely to null.
      File(dir, "$hubId.json").writeText("{not valid json")
      assertNull(cache.load(hubId))

      cache.clear(hubId)
      assertFalse(File(dir, "$hubId.json").exists())
    } finally {
      dir.deleteRecursively()
    }
  }
}
