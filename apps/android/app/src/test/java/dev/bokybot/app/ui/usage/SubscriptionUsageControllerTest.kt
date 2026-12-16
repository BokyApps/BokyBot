package dev.bokybot.app.ui.usage

import dev.bokybot.app.protocol.SubscriptionAccountUsage
import dev.bokybot.app.protocol.SubscriptionUsage
import dev.bokybot.app.protocol.SubscriptionUsageResult
import dev.bokybot.app.protocol.UsageWindow
import dev.bokybot.app.rpc.ConnectionState
import java.io.IOException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class SubscriptionUsageControllerTest {
  private fun result(id: String, used: Double) =
    SubscriptionUsageResult(
      listOf(
        SubscriptionUsage(
          id = id,
          accounts = listOf(SubscriptionAccountUsage("me@example.com", listOf(UsageWindow("Weekly", used)))),
          checkedAt = 1L,
        ),
      ),
    )

  /** A fake `usage.subscriptions`: records every `refresh` and answers from [next]. */
  private class FakeHub {
    val calls = mutableListOf<Boolean?>()
    var next: suspend (Boolean?) -> SubscriptionUsageResult = { SubscriptionUsageResult() }

    suspend fun fetch(refresh: Boolean?): SubscriptionUsageResult {
      calls += refresh
      return next(refresh)
    }
  }

  private fun TestScope.controller(hub: FakeHub, scope: CoroutineScope = backgroundScope) =
    SubscriptionUsageController(
      scope = scope,
      fetchUsage = hub::fetch,
      clockMs = { testScheduler.currentTime + 1_000L },
      pollIntervalMs = USAGE_POLL_MS,
      errorFormatter = { "Could not read usage." },
    )

  @Test
  fun `an owner on a live connection reads once without refresh`() = runTest(StandardTestDispatcher()) {
    val hub = FakeHub().apply { next = { result("codex", 40.0) } }
    val usage = controller(hub)
    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
    assertTrue(usage.state.value.loading)
    runCurrent()

    assertEquals(listOf<Boolean?>(null), hub.calls)
    val state = usage.state.value
    assertTrue(state.loaded)
    assertFalse(state.busy)
    assertEquals("codex", state.subscriptions.single().id)
    assertEquals(1_000L, state.lastUpdatedAtMs)
    assertNull(state.error)
  }

  @Test
  fun `a member never calls usage subscriptions`() = runTest(StandardTestDispatcher()) {
    val hub = FakeHub()
    val usage = controller(hub)
    usage.updateSession("hub_1", "usr_2", isOwner = false, ConnectionState.Live)
    runCurrent()
    usage.refresh(force = true)
    advanceTimeBy(3 * USAGE_POLL_MS)
    runCurrent()

    assertEquals(emptyList<Boolean?>(), hub.calls)
    assertEquals(SubscriptionUsageUiState(), usage.state.value)
  }

  @Test
  fun `nothing is read until the connection is live`() = runTest(StandardTestDispatcher()) {
    val hub = FakeHub().apply { next = { result("grok", 10.0) } }
    val usage = controller(hub)
    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Connecting)
    usage.refresh(force = true)
    advanceTimeBy(USAGE_POLL_MS * 2)
    runCurrent()
    assertEquals(emptyList<Boolean?>(), hub.calls)

    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
    runCurrent()
    assertEquals(listOf<Boolean?>(null), hub.calls)
  }

  @Test
  fun `switching Hub wipes at once and drops the old reply still in flight`() = runTest(StandardTestDispatcher()) {
    val first = CompletableDeferred<SubscriptionUsageResult>()
    val second = CompletableDeferred<SubscriptionUsageResult>()
    val replies = ArrayDeque(listOf(first, second))
    val hub = FakeHub().apply { next = { replies.removeFirst().await() } }
    val usage = controller(hub)
    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
    runCurrent()
    assertEquals(1, hub.calls.size)

    usage.updateSession("hub_2", "usr_1", isOwner = true, ConnectionState.Live)
    assertEquals(emptyList<SubscriptionUsage>(), usage.state.value.subscriptions)
    assertFalse(usage.state.value.loaded)
    runCurrent()
    assertEquals(2, hub.calls.size)

    first.complete(result("codex", 99.0))
    runCurrent()
    assertTrue(usage.state.value.subscriptions.isEmpty())

    second.complete(result("grok", 5.0))
    runCurrent()
    assertEquals("grok", usage.state.value.subscriptions.single().id)
  }

  @Test
  fun `a different user or sign-out wipes cached usage`() = runTest(StandardTestDispatcher()) {
    val hub = FakeHub().apply { next = { result("codex", 40.0) } }
    val usage = controller(hub)
    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
    runCurrent()
    assertTrue(usage.state.value.loaded)

    usage.updateSession("hub_1", "usr_9", isOwner = true, ConnectionState.Connecting)
    assertEquals(SubscriptionUsageUiState(), usage.state.value)

    usage.updateSession("hub_1", "usr_9", isOwner = true, ConnectionState.Live)
    runCurrent()
    assertTrue(usage.state.value.loaded)

    usage.updateSession("hub_1", "usr_9", isOwner = true, ConnectionState.AuthRequired("signed out"))
    assertEquals(SubscriptionUsageUiState(), usage.state.value)
    val callsAfterSignOut = hub.calls.size
    advanceTimeBy(USAGE_POLL_MS * 2)
    runCurrent()
    assertEquals(callsAfterSignOut, hub.calls.size)

    usage.updateSession("hub_1", "usr_9", isOwner = true, ConnectionState.Live)
    runCurrent()
    usage.updateSession("hub_1", "usr_9", isOwner = true, ConnectionState.Closed)
    assertEquals(SubscriptionUsageUiState(), usage.state.value)
  }

  @Test
  fun `losing ownership wipes and stops reading`() = runTest(StandardTestDispatcher()) {
    val hub = FakeHub().apply { next = { result("codex", 40.0) } }
    val usage = controller(hub)
    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
    runCurrent()
    usage.updateSession("hub_1", "usr_1", isOwner = false, ConnectionState.Live)
    assertEquals(SubscriptionUsageUiState(), usage.state.value)
    advanceTimeBy(USAGE_POLL_MS * 2)
    runCurrent()
    assertEquals(1, hub.calls.size)
  }

  @Test
  fun `refresh asks the Hub to read again, and refresh false takes its cache`() = runTest(StandardTestDispatcher()) {
    val hub = FakeHub().apply { next = { result("codex", 40.0) } }
    val usage = controller(hub)
    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
    runCurrent()

    usage.refresh(force = true)
    assertTrue(usage.state.value.refreshing)
    runCurrent()
    usage.refresh(force = false)
    runCurrent()
    usage.refresh()
    runCurrent()

    assertEquals(listOf(null, true, null, true), hub.calls)
    assertFalse(usage.state.value.busy)
  }

  @Test
  fun `overlapping refreshes are dropped while one runs`() = runTest(StandardTestDispatcher()) {
    val gate = CompletableDeferred<SubscriptionUsageResult>()
    val hub = FakeHub().apply { next = { gate.await() } }
    val usage = controller(hub)
    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
    runCurrent()
    usage.refresh(force = true)
    usage.refresh(force = true)
    runCurrent()
    usage.refresh(force = true)
    runCurrent()
    assertEquals(listOf<Boolean?>(null), hub.calls)

    gate.complete(result("codex", 10.0))
    runCurrent()
    assertTrue(usage.state.value.loaded)
    usage.refresh(force = true)
    runCurrent()
    assertEquals(listOf(null, true), hub.calls)
  }

  @Test
  fun `a failed refresh keeps the last answer and says what went wrong`() = runTest(StandardTestDispatcher()) {
    val hub = FakeHub().apply { next = { result("codex", 40.0) } }
    val usage = controller(hub)
    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
    runCurrent()
    val before = usage.state.value

    hub.next = { throw IOException("socket closed with token=abc") }
    usage.refresh(force = true)
    runCurrent()

    val after = usage.state.value
    assertEquals(before.subscriptions, after.subscriptions)
    assertEquals(before.lastUpdatedAtMs, after.lastUpdatedAtMs)
    assertTrue(after.loaded)
    assertFalse(after.busy)
    assertEquals("Could not read usage.", after.error)

    hub.next = { result("codex", 50.0) }
    usage.refresh(force = true)
    runCurrent()
    assertNull(usage.state.value.error)
    assertEquals(50.0, usage.state.value.subscriptions.single().accounts.single().windows.single().usedPercent, 0.0)
  }

  @Test
  fun `a first read that fails leaves nothing loaded but an error`() = runTest(StandardTestDispatcher()) {
    val hub = FakeHub().apply { next = { throw IOException("nope") } }
    val usage = controller(hub)
    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
    runCurrent()
    val state = usage.state.value
    assertFalse(state.loaded)
    assertFalse(state.loading)
    assertEquals("Could not read usage.", state.error)
  }

  @Test
  fun `polls every five minutes while live and stops when not`() = runTest(StandardTestDispatcher()) {
    val hub = FakeHub().apply { next = { result("codex", 40.0) } }
    val usage = controller(hub)
    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
    runCurrent()
    assertEquals(1, hub.calls.size)

    advanceTimeBy(USAGE_POLL_MS - 1)
    runCurrent()
    assertEquals(1, hub.calls.size)
    advanceTimeBy(1)
    runCurrent()
    assertEquals(2, hub.calls.size)
    advanceTimeBy(USAGE_POLL_MS)
    runCurrent()
    assertEquals(3, hub.calls.size)
    assertEquals(listOf<Boolean?>(null, null, null), hub.calls)

    // Repeating the same live session neither restarts nor doubles the loop.
    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
    runCurrent()
    assertEquals(3, hub.calls.size)

    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Reconnecting(1, 0L))
    advanceTimeBy(USAGE_POLL_MS * 3)
    runCurrent()
    assertEquals(3, hub.calls.size)
    // Reconnecting keeps what was shown.
    assertTrue(usage.state.value.loaded)

    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
    runCurrent()
    assertEquals(4, hub.calls.size)
  }

  @Test
  fun `close cancels polling and reads for good`() = runTest(StandardTestDispatcher()) {
    val gate = CompletableDeferred<SubscriptionUsageResult>()
    val hub = FakeHub().apply { next = { gate.await() } }
    val usage = controller(hub)
    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
    runCurrent()
    usage.close()
    gate.complete(result("codex", 40.0))
    advanceTimeBy(USAGE_POLL_MS * 2)
    runCurrent()
    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
    usage.refresh(force = true)
    runCurrent()

    assertEquals(1, hub.calls.size)
    assertFalse(usage.state.value.loaded)
  }
}
