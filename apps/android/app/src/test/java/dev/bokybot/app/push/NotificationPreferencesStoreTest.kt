package dev.bokybot.app.push

import dev.bokybot.app.core.KeyValue
import dev.bokybot.app.protocol.HubEvent
import dev.bokybot.app.protocol.HubEventParser
import dev.bokybot.app.protocol.NotificationPreferences
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import org.junit.Test

class NotificationPreferencesStoreTest {
  private class MemoryKeyValue : KeyValue {
    val values = mutableMapOf<String, String>()
    override fun get(key: String) = values[key]
    override fun put(key: String, value: String?) {
      if (value == null) values.remove(key) else values[key] = value
    }
  }

  @Test fun `defaults match the Hub's DEFAULT_NOTIFICATION_PREFERENCES`() {
    val defaults = NotificationPreferences()
    assertTrue(defaults.messages)
    assertTrue(defaults.approvals)
    assertTrue(defaults.errors)
    assertTrue(defaults.routines)
    assertFalse(defaults.tasks)
    assertEquals(defaults, NotificationPreferencesStore(MemoryKeyValue()).get("hub_a"))
  }

  @Test fun `a Hub's answer persists per Hub across restarts and clears on sign out or removal`() {
    val kv = MemoryKeyValue()
    val store = NotificationPreferencesStore(kv)
    val tasksOn = NotificationPreferences(tasks = true, messages = false)
    store.set("hub_a", tasksOn)
    assertEquals(tasksOn, store.get("hub_a"))
    assertEquals(NotificationPreferences(), store.get("hub_b"))
    // A fresh process reads the same answer from disk.
    assertEquals(tasksOn, NotificationPreferencesStore(kv).get("hub_a"))
    store.clear("hub_a")
    assertEquals(NotificationPreferences(), store.get("hub_a"))
    assertEquals(NotificationPreferences(), NotificationPreferencesStore(kv).get("hub_a"))
    assertTrue(kv.values.isEmpty())
  }

  @Test fun `a corrupt row falls back to the Hub defaults, never to everything on`() {
    val kv = MemoryKeyValue()
    kv.values["notificationPreferences.hub_a"] = "{not json"
    assertFalse(NotificationPreferencesStore(kv).get("hub_a").tasks)
  }

  @Test fun `allows maps every category to its own switch`() {
    for (category in NotificationCategory.entries) {
      val only = NotificationPreferences(
        messages = category == NotificationCategory.MESSAGES,
        approvals = category == NotificationCategory.APPROVALS,
        errors = category == NotificationCategory.ERRORS,
        routines = category == NotificationCategory.ROUTINES,
        tasks = category == NotificationCategory.TASKS,
      )
      for (other in NotificationCategory.entries) assertEquals(other == category, only.allows(other))
    }
  }

  @Test fun `push preferences changed parses, and a malformed one is dropped`() {
    val event = HubEventParser.parse(buildJsonObject {
      put("seq", 7); put("ts", 100); put("type", "push.preferences.changed")
      putJsonObject("data") {
        putJsonObject("preferences") {
          put("messages", true); put("approvals", true); put("errors", false); put("routines", true); put("tasks", true)
        }
      }
    }) as HubEvent.PushPreferencesChanged
    assertEquals(NotificationPreferences(errors = false, tasks = true), event.preferences)
    assertNull(HubEventParser.parse(buildJsonObject {
      put("seq", 8); put("ts", 100); put("type", "push.preferences.changed")
      putJsonObject("data") { put("preferences", "tasks") }
    }))
  }

  @Test fun `setIfUnchanged rejects stale get after a newer live change or sign-out clear`() {
    val kv = MemoryKeyValue()
    val store = NotificationPreferencesStore(kv)
    val beforeGet = store.version("hub_a")
    // Newer live push.preferences.changed arrives while get is in flight.
    store.set("hub_a", NotificationPreferences(tasks = true))
    assertFalse(store.setIfUnchanged("hub_a", beforeGet, NotificationPreferences(tasks = false)))
    assertTrue(store.get("hub_a").tasks)

    val beforeSignOut = store.version("hub_a")
    store.clear("hub_a")
    assertFalse(store.setIfUnchanged("hub_a", beforeSignOut, NotificationPreferences(tasks = true)))
    assertFalse(store.get("hub_a").tasks)

    val fresh = store.version("hub_a")
    assertTrue(store.setIfUnchanged("hub_a", fresh, NotificationPreferences(tasks = true, routines = false)))
    assertEquals(NotificationPreferences(tasks = true, routines = false), store.get("hub_a"))
  }

  @Test fun `updates flow emits live changes for Settings UI`() = runTest {
    val store = NotificationPreferencesStore(MemoryKeyValue())
    val seen = mutableListOf<Pair<String, NotificationPreferences>>()
    val job = launch(UnconfinedTestDispatcher(testScheduler)) {
      store.updates.collect { seen += it }
    }
    store.set("hub_a", NotificationPreferences(tasks = true))
    assertEquals(listOf("hub_a" to NotificationPreferences(tasks = true)), seen)
    job.cancel()
  }
}
