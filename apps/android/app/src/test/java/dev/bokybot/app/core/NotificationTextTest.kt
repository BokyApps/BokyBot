package dev.bokybot.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NotificationTextTest {
  private fun preview(
    kind: PushPayload.Kind = PushPayload.Kind.MESSAGE,
    conversationId: String? = "cnv_abc",
    botName: String? = "Boss",
    title: String = "Boss",
    body: String = "Done — the server bot is up",
    at: Long = 1_762_750_000_000,
  ) = PushPayload.Preview(kind, conversationId, "bot_abc", botName, title, body, at)

  private class MapStore : KeyValue {
    private val values = HashMap<String, String?>()

    override fun get(key: String): String? = values[key]

    override fun put(key: String, value: String?) {
      if (value == null) values.remove(key) else values[key] = value
    }
  }

  @Test
  fun `the sender is the bot name, falling back to the title`() {
    assertEquals("Boss", NotificationText.sender(preview()))
    assertEquals("Boss", NotificationText.sender(preview(botName = null)))
    assertEquals("Boss", NotificationText.sender(preview(botName = null, title = "Boss")))
  }

  @Test
  fun `a message line is the body as it arrived`() {
    val line = NotificationText.line(preview(body = "Hello"))
    assertEquals(NotificationText.Line("Boss", "Hello", 1_762_750_000_000), line)
  }

  @Test
  fun `an approval line names the bot and the request`() {
    val line = NotificationText.line(preview(kind = PushPayload.Kind.APPROVAL, body = "shell on laptop"))
    assertEquals("Boss needs approval: shell on laptop", line.body)
  }

  @Test
  fun `kinds map to the design's channels`() {
    assertEquals(NotificationText.CHANNEL_MESSAGES, NotificationText.channel(PushPayload.Kind.MESSAGE))
    assertEquals(NotificationText.CHANNEL_MESSAGES, NotificationText.channel(PushPayload.Kind.NOTE))
    assertEquals(NotificationText.CHANNEL_APPROVALS, NotificationText.channel(PushPayload.Kind.APPROVAL))
    assertEquals(NotificationText.CHANNEL_ROUTINES, NotificationText.channel(PushPayload.Kind.ROUTINE))
  }

  @Test
  fun `the conversation title is the hub name only with more than one hub`() {
    assertEquals("Home", NotificationText.conversationTitle("Home", multipleHubs = true))
    assertNull(NotificationText.conversationTitle("Home", multipleHubs = false))
  }

  @Test
  fun `the content-free notice names the hub`() {
    assertEquals("New activity in Home", NotificationText.activityTitle("Home"))
  }

  @Test
  fun `a preview with a conversation taps into that conversation`() {
    val fragment = NotificationText.fragment(preview())
    assertEquals("chats&conversation=cnv_abc", fragment)
    assertTrue(DeepLink.valid(requireNotNull(fragment)))
    assertEquals("cnv_abc", DeepLink.conversationOf(requireNotNull(fragment)))
  }

  @Test
  fun `a preview without a conversation taps into the hub page`() {
    assertNull(NotificationText.fragment(preview(conversationId = null)))
  }

  @Test
  fun `a bot fragment is built and read with the same id rule`() {
    val fragment = requireNotNull(DeepLink.botFragment("bot_abc"))
    assertEquals("chats&bot=bot_abc", fragment)
    assertTrue(DeepLink.valid(fragment))
    assertEquals("bot_abc", DeepLink.botOf(fragment))
    assertNull(DeepLink.botFragment("../etc/passwd"))
    assertNull(DeepLink.botOf("chats&bot=not an id"))
  }

  @Test
  fun `a notification id is stable for one conversation and differs otherwise`() {
    val id = NotificationText.conversationNotificationId("HUBlongenough", "cnv_abc")
    assertEquals(id, NotificationText.conversationNotificationId("HUBlongenough", "cnv_abc"))
    assertNotEquals(id, NotificationText.conversationNotificationId("HUBlongenough", "cnv_def"))
    assertNotEquals(id, NotificationText.conversationNotificationId("OTHERhub", "cnv_abc"))
    assertNotEquals(id, NotificationText.activityNotificationId("HUBlongenough"))
  }

  @Test
  fun `the line store keeps only the last five lines per conversation`() {
    val store = NotificationLineStore(MapStore())
    for (index in 1..6) {
      store.append("HUBlongenough", "cnv_abc", NotificationText.Line("Boss", "line $index", index.toLong()))
    }
    val kept = store.lines("HUBlongenough", "cnv_abc")
    assertEquals(listOf("line 2", "line 3", "line 4", "line 5", "line 6"), kept.map { it.body })
    assertEquals(NotificationText.MAX_LINES, kept.size)
  }

  @Test
  fun `lines survive a new store instance and stay apart per hub and conversation`() {
    val backing = MapStore()
    NotificationLineStore(backing).append("HUBlongenough", "cnv_abc", NotificationText.Line("Boss", "one", 1))
    NotificationLineStore(backing).append("OTHERhub", "cnv_abc", NotificationText.Line("Helper", "two", 2))
    NotificationLineStore(backing).append("HUBlongenough", null, NotificationText.Line("Boss", "three", 3))

    assertEquals(listOf("one"), NotificationLineStore(backing).lines("HUBlongenough", "cnv_abc").map { it.body })
    assertEquals(listOf("two"), NotificationLineStore(backing).lines("OTHERhub", "cnv_abc").map { it.body })
    assertEquals(listOf("three"), NotificationLineStore(backing).lines("HUBlongenough", null).map { it.body })
  }

  @Test
  fun `clearing a conversation forgets its lines and its index entry`() {
    val store = NotificationLineStore(MapStore())
    store.append("HUBlongenough", "cnv_abc", NotificationText.Line("Boss", "one", 1))
    store.append("HUBlongenough", "cnv_def", NotificationText.Line("Boss", "two", 2))
    store.clear("HUBlongenough", "cnv_abc")

    assertTrue(store.lines("HUBlongenough", "cnv_abc").isEmpty())
    assertEquals(listOf("cnv_def"), store.conversations("HUBlongenough"))
  }

  @Test
  fun `clearing a hub forgets every conversation it has`() {
    val store = NotificationLineStore(MapStore())
    store.append("HUBlongenough", "cnv_abc", NotificationText.Line("Boss", "one", 1))
    store.append("HUBlongenough", null, NotificationText.Line("Boss", "two", 2))
    store.append("OTHERhub", "cnv_abc", NotificationText.Line("Boss", "three", 3))
    store.clearHub("HUBlongenough")

    assertTrue(store.conversations("HUBlongenough").isEmpty())
    assertTrue(store.lines("HUBlongenough", "cnv_abc").isEmpty())
    assertTrue(store.lines("HUBlongenough", null).isEmpty())
    assertEquals(listOf("cnv_abc"), store.conversations("OTHERhub"))
  }

  @Test
  fun `the conversation index is capped and drops the oldest`() {
    val store = NotificationLineStore(MapStore())
    for (index in 0 until NotificationLineStore.MAX_CONVERSATIONS_PER_HUB) {
      store.append("HUBlongenough", "cnv_$index", NotificationText.Line("Boss", "line", index.toLong()))
    }
    assertEquals(NotificationLineStore.MAX_CONVERSATIONS_PER_HUB, store.conversations("HUBlongenough").size)

    store.append("HUBlongenough", "cnv_new", NotificationText.Line("Boss", "new", 99))
    val conversations = store.conversations("HUBlongenough")
    assertEquals(NotificationLineStore.MAX_CONVERSATIONS_PER_HUB, conversations.size)
    assertFalse(conversations.contains("cnv_0"))
    assertTrue(store.lines("HUBlongenough", "cnv_0").isEmpty())
    assertTrue(conversations.contains("cnv_new"))
  }

  @Test
  fun `a corrupt line document is ignored rather than crashing`() {
    val backing = MapStore()
    backing.put("push.lines.HUBlongenough.cnv_abc", """{"not":"a list"}""")
    assertTrue(NotificationLineStore(backing).lines("HUBlongenough", "cnv_abc").isEmpty())
  }
}
