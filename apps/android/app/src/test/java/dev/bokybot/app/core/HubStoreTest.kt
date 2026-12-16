package dev.bokybot.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HubStoreTest {
  private class MemoryKeyValue : KeyValue {
    val values = LinkedHashMap<String, String>()

    override fun get(key: String): String? = values[key]

    override fun put(key: String, value: String?) {
      if (value == null) values.remove(key) else values[key] = value
    }
  }

  private fun store(
    kv: KeyValue = MemoryKeyValue(),
    allowLoopbackHttp: Boolean = false,
  ): HubStore {
    var next = 0
    return HubStore(kv, allowLoopbackHttp) { "%016d".format(next++) }
  }

  @Test
  fun `a Hub is stored with its normalized origin and chosen name`() {
    val store = store()
    val result = store.add("hub.example.com/app", "Home")
    assertTrue(result is AddResult.Added)
    val hubs = store.list()
    assertEquals(1, hubs.size)
    assertEquals("https://hub.example.com", hubs[0].origin)
    assertEquals("Home", hubs[0].name)
    assertEquals(hubs[0], (result as AddResult.Added).hub)
  }

  @Test
  fun `a Hub added without a name is named after its host`() {
    val store = store()
    store.add("https://hub.example.com:8443")
    assertEquals("hub.example.com:8443", store.list()[0].name)
  }

  @Test
  fun `the same origin twice is refused, even written differently`() {
    val store = store()
    assertTrue(store.add("https://hub.example.com") is AddResult.Added)
    assertTrue(store.add("HUB.example.com/other") is AddResult.Duplicate)
    assertEquals(1, store.list().size)
  }

  @Test
  fun `a second Hub on the same host with another port or scheme is refused`() {
    val store = store()
    val first = (store.add("https://hub.example.com:8443", "Staging") as AddResult.Added).hub
    for (input in listOf("https://hub.example.com:9443", "https://hub.example.com", "HUB.EXAMPLE.COM:7000")) {
      val result = store.add(input)
      assertTrue(input, result is AddResult.SameHost)
      assertEquals(first, (result as AddResult.SameHost).existing)
    }
    // Other hosts, subdomains included, have their own host-only cookies.
    assertTrue(store.add("https://other.example.com") is AddResult.Added)
    assertTrue(store.add("https://sub.hub.example.com") is AddResult.Added)
    assertEquals(3, store.list().size)
    // The same canonical origin is still a plain duplicate.
    assertTrue(store.add("HTTPS://HUB.EXAMPLE.COM:8443/chat") is AddResult.Duplicate)
    assertEquals(3, store.list().size)
  }

  @Test
  fun `loopback Hubs on different ports share one host and are refused in debug`() {
    val debug = store(allowLoopbackHttp = true)
    assertTrue(debug.add("http://localhost:8086") is AddResult.Added)
    assertTrue(debug.add("http://localhost:8087") is AddResult.SameHost)
    assertTrue(debug.add("http://localhost:8086/path") is AddResult.Duplicate)
    assertTrue(debug.add("http://127.0.0.1:8087") is AddResult.Added)
    assertEquals(2, debug.list().size)
  }

  @Test
  fun `hostOf drops scheme and port`() {
    assertEquals("hub.example.com", HubStore.hostOf("https://hub.example.com"))
    assertEquals("hub.example.com", HubStore.hostOf("https://HUB.example.com:8443"))
    assertEquals("localhost", HubStore.hostOf("http://localhost:8086"))
    assertEquals("192.168.1.10", HubStore.hostOf("https://192.168.1.10:443"))
  }

  @Test
  fun `a cleartext Hub is refused in a release build and accepted on loopback in debug`() {
    val release = store()
    assertTrue(release.add("http://localhost:8086") is AddResult.InvalidUrl)
    val debug = store(allowLoopbackHttp = true)
    assertTrue(debug.add("http://localhost:8086") is AddResult.Added)
  }

  @Test
  fun `rename changes the name and refuses a blank one`() {
    val store = store()
    val hub = (store.add("hub.example.com") as AddResult.Added).hub
    assertTrue(store.rename(hub.id, "  Home   Hub "))
    assertEquals("Home Hub", store.list()[0].name)
    assertFalse(store.rename(hub.id, "   "))
    assertFalse(store.rename("9999999999999999", "Other"))
    assertEquals("Home Hub", store.list()[0].name)
  }

  @Test
  fun `remove drops the Hub and forgets it as the last opened one`() {
    val store = store()
    val hub = (store.add("hub.example.com") as AddResult.Added).hub
    store.setLastOpened(hub.id)
    assertEquals(hub.id, store.lastOpenedId())
    assertTrue(store.remove(hub.id))
    assertFalse(store.remove(hub.id))
    assertTrue(store.list().isEmpty())
    assertNull(store.lastOpenedId())
  }

  @Test
  fun `the list is capped at twenty Hubs`() {
    val store = store()
    repeat(HubStore.MAX_HUBS) { index ->
      assertTrue(store.add("https://hub$index.example.com") is AddResult.Added)
    }
    assertEquals(HubStore.MAX_HUBS, store.list().size)
    assertTrue(store.add("https://one-too-many.example.com") is AddResult.Full)
  }

  @Test
  fun `the list survives a new store over the same storage`() {
    val kv = MemoryKeyValue()
    val first = store(kv)
    val hub = (first.add("https://hub.example.com", "Home") as AddResult.Added).hub
    first.setLastOpened(hub.id)

    val second = store(kv)
    assertEquals(listOf(hub), second.list())
    assertEquals(hub.id, second.lastOpenedId())
  }

  @Test
  fun `a deeply nested document is refused instead of overflowing the stack`() {
    val kv = MemoryKeyValue()
    kv.values["hubs.list"] =
      "{\"version\":1,\"hubs\":" + "[".repeat(1000) + "]".repeat(1000) + "}"
    assertTrue(store(kv).list().isEmpty())
  }

  @Test
  fun `a corrupt document is an empty list instead of a crash`() {
    val kv = MemoryKeyValue()
    kv.values["hubs.list"] = "{not json"
    assertTrue(store(kv).list().isEmpty())
    kv.values["hubs.list"] = "{\"version\":2,\"hubs\":[]}"
    assertTrue(store(kv).list().isEmpty())
  }

  @Test
  fun `a corrupt entry is dropped and the other Hubs are kept`() {
    val kv = MemoryKeyValue()
    val store = store(kv)
    store.add("https://one.example.com")
    store.add("https://two.example.com")
    val stored = requireNotNull(kv.values["hubs.list"])
    kv.values["hubs.list"] =
      stored.replace("\"origin\":\"https://one.example.com\"", "\"origin\":\"http://one.example.com\"")

    val hubs = store(kv).list()
    assertEquals(1, hubs.size)
    assertEquals("https://two.example.com", hubs[0].origin)
  }

  @Test
  fun `a stored origin that is not canonical is refused`() {
    // The stored form is the key the WebView and cookies use; a variant is a bug or a
    // tampered file, and re-normalizing it here would hide that.
    val kv = MemoryKeyValue()
    kv.values["hubs.list"] =
      "{\"version\":1,\"hubs\":[{\"id\":\"0000000000000000\"," +
        "\"origin\":\"https://HUB.example.com\",\"name\":\"Home\"}]}"
    assertTrue(store(kv).list().isEmpty())
  }

  @Test
  fun `last opened only remembers a Hub that is still in the list`() {
    val store = store()
    val hub = (store.add("hub.example.com") as AddResult.Added).hub
    store.setLastOpened("does-not-exist")
    assertNull(store.lastOpenedId())
    store.setLastOpened(hub.id)
    assertNotNull(store.lastOpenedId())
  }

  @Test
  fun `the generated ids are sixteen base64url characters`() {
    val id = HubStore.randomId()
    assertEquals(16, id.length)
    assertTrue(id.all { it.isLetterOrDigit() || it == '-' || it == '_' })
  }
}
