package dev.bokybot.app.rpc

import dev.bokybot.app.security.InMemoryHubSecretStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class HubKeyPinningTest {
  private val hubId = "0123456789abcdef"
  private val key1 = "sha256:" + "1".repeat(64)
  private val key2 = "sha256:" + "2".repeat(64)

  @Test
  fun `pins key on first connect and matches subsequent connects`() {
    val store = InMemoryHubSecretStore()
    assertEquals(HubKeyPinning.Result.Pinned(key1), HubKeyPinning.verify(store, hubId, key1))
    assertEquals(key1, store.getPinnedHubKeyId(hubId))
    assertEquals(HubKeyPinning.Result.Matched(key1), HubKeyPinning.verify(store, hubId, key1))
  }

  @Test
  fun `fails closed on changed key or missing key once pinned`() {
    val store = InMemoryHubSecretStore()
    store.setPinnedHubKeyId(hubId, key1)

    val changed = HubKeyPinning.verify(store, hubId, key2)
    assertEquals(HubKeyPinning.Result.Mismatch(key1, key2), changed)
    assertEquals(key1, store.getPinnedHubKeyId(hubId))

    val missing = HubKeyPinning.verify(store, hubId, null)
    assertEquals(HubKeyPinning.Result.Mismatch(key1, null), missing)
  }

  @Test
  fun `rejects malformed key fingerprints and allows explicit re-trust`() {
    val store = InMemoryHubSecretStore()
    assertTrue(HubKeyPinning.verify(store, hubId, "bad-key") is HubKeyPinning.Result.InvalidOfferedKey)

    store.setPinnedHubKeyId(hubId, key1)
    assertTrue(HubKeyPinning.trustNewKey(store, hubId, key2))
    assertEquals(HubKeyPinning.Result.Matched(key2), HubKeyPinning.verify(store, hubId, key2))
  }
}
