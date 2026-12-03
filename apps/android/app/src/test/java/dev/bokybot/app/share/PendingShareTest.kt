package dev.bokybot.app.share

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PendingShareTest {
  private val hubId = "0123456789abcdef"
  private val otherHub = "fedcba9876543210"

  private var now = 0L

  private val deleted = ArrayList<String>()

  private val store = PendingShareStore(now = { now }, deleteFiles = { paths -> deleted.addAll(paths) })

  private fun share(
    hub: String = hubId,
    text: String? = "hi",
    paths: List<String> = listOf("/cache/share/a/0"),
    at: Long = now,
  ): StagedShare =
    StagedShare(hub, text, paths.mapIndexed { index, path -> SharedFile(path, "f$index", "text/plain") }, at)

  @Test
  fun `a newer share for one Hub replaces the older one and deletes its files`() {
    store.put(share(paths = listOf("/cache/share/old/0")))
    val newer = share(paths = listOf("/cache/share/new/0"))
    store.put(newer)

    assertEquals(newer, store.peek(hubId))
    assertEquals(listOf("/cache/share/old/0"), deleted)
  }

  @Test
  fun `a newer share for one Hub leaves another Hub's share alone`() {
    val other = share(hub = otherHub, paths = listOf("/cache/share/other/0"))
    store.put(other)
    store.put(share(hub = hubId))

    assertEquals(other, store.peek(otherHub))
    assertTrue(deleted.isEmpty())
  }

  @Test
  fun `a share that no page took in ten minutes is deleted`() {
    store.put(share(paths = listOf("/cache/share/a/0")))

    now = PendingShareStore.MAX_AGE_MS
    assertEquals("just inside the expiry", "hi", store.peek(hubId)?.text)

    now = PendingShareStore.MAX_AGE_MS + 1
    assertNull(store.peek(hubId))
    assertEquals(listOf("/cache/share/a/0"), deleted)
  }

  @Test
  fun `the holder's purge deletes an expired share and keeps a fresh one`() {
    store.put(share(hub = hubId, paths = listOf("/cache/share/old/0")))
    now = PendingShareStore.MAX_AGE_MS + 1
    store.put(share(hub = otherHub, paths = listOf("/cache/share/new/0")))

    assertEquals("hi", store.peek(otherHub)?.text)
    assertNull(store.peek(hubId))
    assertEquals(listOf("/cache/share/old/0"), deleted)
  }

  @Test
  fun `a delivered share is cleared and its files are deleted`() {
    val staged = share(paths = listOf("/cache/share/a/0", "/cache/share/a/1"))
    store.put(staged)

    assertTrue(store.delivered(hubId, staged))
    assertNull(store.peek(hubId))
    assertEquals(listOf("/cache/share/a/0", "/cache/share/a/1"), deleted)
  }

  @Test
  fun `delivering an older share does not clear the newer one that replaced it`() {
    val older = share(paths = listOf("/cache/share/old/0"))
    store.put(older)
    val newer = share(paths = listOf("/cache/share/new/0"))
    store.put(newer)

    assertFalse(store.delivered(hubId, older))
    assertEquals(newer, store.peek(hubId))
    assertEquals(listOf("/cache/share/old/0"), deleted)
  }

  @Test
  fun `dropping a removed Hub's share deletes its files`() {
    store.put(share(paths = listOf("/cache/share/a/0")))
    store.drop(hubId)

    assertNull(store.peek(hubId))
    assertEquals(listOf("/cache/share/a/0"), deleted)
  }

  @Test
  fun `the staged paths are the ones a cache cleanup must not touch`() {
    store.put(share(hub = hubId, paths = listOf("/cache/share/a/0")))
    store.put(share(hub = otherHub, paths = listOf("/cache/share/b/1")))
    assertEquals(setOf("/cache/share/a/0", "/cache/share/b/1"), store.paths())
  }
}
