package dev.bokybot.app.ui.usage

import dev.bokybot.app.protocol.SubscriptionAccountUsage
import dev.bokybot.app.protocol.SubscriptionUsage
import dev.bokybot.app.protocol.SubscriptionUsageResult
import dev.bokybot.app.protocol.UsageWindow
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.protocol.ErrorCode
import dev.bokybot.app.rpc.RpcCallException
import java.io.IOException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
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
  private fun result(id: String, used: Double, checkedAt: Long = 0L) =
    SubscriptionUsageResult(
      listOf(
        SubscriptionUsage(
          id = id,
          accounts = listOf(SubscriptionAccountUsage("me@example.com", listOf(UsageWindow("Weekly", used)))),
          checkedAt = checkedAt,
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

  private fun TestScope.controller(
    hub: FakeHub,
    scope: CoroutineScope = backgroundScope,
    fetcherFor: (UsageSessionKey) -> UsageFetcher? = {
      val bound: UsageFetcher = hub::fetch
      bound
    },
  ) =
    SubscriptionUsageController(
      scope = scope,
      fetcherFor = fetcherFor,
      clockMs = { testScheduler.currentTime + 1_000L },
      pollIntervalMs = USAGE_POLL_MS,
      errorFormatter = { if (it is RpcCallException) "Only the Hub's owner can do that." else "Could not read usage." },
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
    assertEquals(UsageSessionKey("hub_1", "usr_1"), state.sessionKey)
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
    assertEquals(SubscriptionUsageUiState(sessionKey = UsageSessionKey("hub_1", "usr_2")), usage.state.value)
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
    val usr9 = UsageSessionKey("hub_1", "usr_9")
    val hub = FakeHub().apply { next = { result("codex", 40.0) } }
    val usage = controller(hub)
    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
    runCurrent()
    assertTrue(usage.state.value.loaded)

    usage.updateSession("hub_1", "usr_9", isOwner = true, ConnectionState.Connecting)
    assertEquals(SubscriptionUsageUiState(sessionKey = usr9), usage.state.value)

    usage.updateSession("hub_1", "usr_9", isOwner = true, ConnectionState.Live)
    runCurrent()
    assertTrue(usage.state.value.loaded)

    usage.updateSession("hub_1", "usr_9", isOwner = true, ConnectionState.AuthRequired("signed out"))
    assertEquals(SubscriptionUsageUiState(sessionKey = usr9), usage.state.value)
    val callsAfterSignOut = hub.calls.size
    advanceTimeBy(USAGE_POLL_MS * 2)
    runCurrent()
    assertEquals(callsAfterSignOut, hub.calls.size)

    usage.updateSession("hub_1", "usr_9", isOwner = true, ConnectionState.Live)
    runCurrent()
    usage.updateSession("hub_1", "usr_9", isOwner = true, ConnectionState.Closed)
    assertEquals(SubscriptionUsageUiState(sessionKey = usr9), usage.state.value)
  }

  @Test
  fun `losing ownership wipes and stops reading`() = runTest(StandardTestDispatcher()) {
    val hub = FakeHub().apply { next = { result("codex", 40.0) } }
    val usage = controller(hub)
    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
    runCurrent()
    usage.updateSession("hub_1", "usr_1", isOwner = false, ConnectionState.Live)
    assertEquals(SubscriptionUsageUiState(sessionKey = UsageSessionKey("hub_1", "usr_1")), usage.state.value)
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

  @Test
  fun `a stale reply is dropped even when the fetch ignores cancellation`() = runTest(StandardTestDispatcher()) {
    val stale = CompletableDeferred<SubscriptionUsageResult>()
    val fresh = CompletableDeferred<SubscriptionUsageResult>()
    val replies = ArrayDeque(listOf(stale, fresh))
    // Cancellation-insensitive: the old reply still arrives after the switch.
    val hub = FakeHub().apply { next = { val reply = replies.removeFirst(); withContext(NonCancellable) { reply.await() } } }
    val usage = controller(hub)
    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
    runCurrent()
    usage.updateSession("hub_2", "usr_1", isOwner = true, ConnectionState.Live)
    runCurrent()
    assertEquals(2, hub.calls.size)

    stale.complete(result("codex", 99.0))
    runCurrent()
    assertTrue(usage.state.value.subscriptions.isEmpty())
    assertTrue(usage.state.value.loading)

    fresh.complete(result("grok", 5.0))
    runCurrent()
    assertEquals("grok", usage.state.value.subscriptions.single().id)
    assertEquals(UsageSessionKey("hub_2", "usr_1"), usage.state.value.sessionKey)
  }

  @Test
  fun `a rapid reconnect never lets the old read clobber the new one`() = runTest(StandardTestDispatcher()) {
    val old = CompletableDeferred<SubscriptionUsageResult>()
    val latest = CompletableDeferred<SubscriptionUsageResult>()
    val replies = ArrayDeque(listOf(CompletableDeferred(result("codex", 10.0)), old, latest))
    val hub = FakeHub().apply { next = { val reply = replies.removeFirst(); withContext(NonCancellable) { reply.await() } } }
    val usage = controller(hub)
    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
    runCurrent()
    usage.refresh(force = true)
    runCurrent()
    assertTrue(usage.state.value.refreshing)

    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Reconnecting(1, 0L))
    assertFalse(usage.state.value.busy)
    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
    runCurrent()
    assertEquals(listOf(null, true, null), hub.calls)
    assertTrue(usage.state.value.refreshing)

    // The read from before the reconnect lands late: ignored, the new read stays busy.
    old.complete(result("codex", 90.0))
    runCurrent()
    assertTrue(usage.state.value.refreshing)
    assertEquals(10.0, usage.state.value.subscriptions.single().accounts.single().windows.single().usedPercent, 0.0)

    latest.complete(result("codex", 20.0))
    runCurrent()
    assertFalse(usage.state.value.busy)
    assertEquals(20.0, usage.state.value.subscriptions.single().accounts.single().windows.single().usedPercent, 0.0)
  }

  @Test
  fun `an authorization refusal clears usage and stops polling until an explicit retry`() = runTest(StandardTestDispatcher()) {
    for (code in listOf(ErrorCode.FORBIDDEN, ErrorCode.PERMISSION_DENIED, ErrorCode.UNAUTHENTICATED)) {
      val hub = FakeHub().apply { next = { result("codex", 40.0) } }
      val usage = controller(hub)
      usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
      runCurrent()
      assertTrue(usage.state.value.loaded)

      hub.next = { throw RpcCallException(code, "nope") }
      usage.refresh(force = true)
      runCurrent()
      val refused = usage.state.value
      assertTrue(refused.subscriptions.isEmpty())
      assertFalse(refused.loaded)
      assertFalse(refused.busy)
      assertNull(refused.lastUpdatedAtMs)
      assertEquals("Only the Hub's owner can do that.", refused.error)
      assertEquals(UsageSessionKey("hub_1", "usr_1"), refused.sessionKey)

      // Polling is suspended, through a reconnect of the same session too.
      advanceTimeBy(USAGE_POLL_MS * 3)
      runCurrent()
      usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Reconnecting(1, 0L))
      usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
      advanceTimeBy(USAGE_POLL_MS * 3)
      runCurrent()
      assertEquals(2, hub.calls.size)

      // The owner's explicit retry resumes reading and polling.
      hub.next = { result("codex", 30.0) }
      usage.refresh(force = true)
      runCurrent()
      assertEquals(listOf(null, true, true), hub.calls)
      assertTrue(usage.state.value.loaded)
      advanceTimeBy(USAGE_POLL_MS)
      runCurrent()
      assertEquals(4, hub.calls.size)
      usage.close()
    }
  }

  @Test
  fun `an authorization refusal is lifted by a new session`() = runTest(StandardTestDispatcher()) {
    val hub = FakeHub().apply { next = { throw RpcCallException(ErrorCode.FORBIDDEN, "nope") } }
    val usage = controller(hub)
    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
    runCurrent()
    assertEquals(1, hub.calls.size)

    hub.next = { result("codex", 40.0) }
    usage.updateSession("hub_1", "usr_2", isOwner = true, ConnectionState.Live)
    runCurrent()
    assertEquals(2, hub.calls.size)
    assertTrue(usage.state.value.loaded)
  }

  @Test
  fun `polling pauses in the background and resumes in the foreground`() = runTest(StandardTestDispatcher()) {
    val hub = FakeHub().apply { next = { result("codex", 40.0) } }
    val usage = controller(hub)
    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live, foreground = true)
    runCurrent()
    assertEquals(1, hub.calls.size)

    usage.setForeground(false)
    advanceTimeBy(USAGE_POLL_MS * 3)
    runCurrent()
    usage.refresh(force = true)
    runCurrent()
    assertEquals(1, hub.calls.size)
    assertTrue(usage.state.value.loaded)

    usage.setForeground(true)
    runCurrent()
    assertEquals(2, hub.calls.size)
    advanceTimeBy(USAGE_POLL_MS)
    runCurrent()
    assertEquals(3, hub.calls.size)

    // Starting in the background reads nothing until foregrounded.
    usage.updateSession("hub_2", "usr_1", isOwner = true, ConnectionState.Live, foreground = false)
    advanceTimeBy(USAGE_POLL_MS * 2)
    runCurrent()
    assertEquals(3, hub.calls.size)
    usage.updateSession("hub_2", "usr_1", isOwner = true, ConnectionState.Live, foreground = true)
    runCurrent()
    assertEquals(4, hub.calls.size)
  }

  @Test
  fun `each session reads through its own fetcher`() = runTest(StandardTestDispatcher()) {
    val hub1 = FakeHub().apply { next = { result("codex", 10.0) } }
    val hub2 = FakeHub().apply { next = { result("grok", 20.0) } }
    val fetch1: UsageFetcher = hub1::fetch
    val fetch2: UsageFetcher = hub2::fetch
    val asked = mutableListOf<UsageSessionKey>()
    val usage =
      controller(hub1, fetcherFor = { key ->
        asked += key
        when (key.hubId) {
          "hub_1" -> fetch1
          "hub_2" -> fetch2
          else -> null
        }
      })
    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
    runCurrent()
    usage.updateSession("hub_2", "usr_1", isOwner = true, ConnectionState.Live)
    runCurrent()
    advanceTimeBy(USAGE_POLL_MS)
    runCurrent()

    assertEquals(1, hub1.calls.size)
    assertEquals(2, hub2.calls.size)
    assertEquals(listOf(UsageSessionKey("hub_1", "usr_1"), UsageSessionKey("hub_2", "usr_1")), asked)
    assertEquals("grok", usage.state.value.subscriptions.single().id)

    // No fetcher for a session (its client is gone): nothing is read and nothing is shown.
    usage.updateSession("hub_3", "usr_1", isOwner = true, ConnectionState.Live)
    advanceTimeBy(USAGE_POLL_MS)
    runCurrent()
    assertEquals(1, hub1.calls.size)
    assertEquals(2, hub2.calls.size)
    assertFalse(usage.state.value.busy)
    assertTrue(usage.state.value.subscriptions.isEmpty())
  }

  @Test
  fun `freshness is the oldest checkedAt the Hub reported`() = runTest(StandardTestDispatcher()) {
    val reply =
      SubscriptionUsageResult(
        listOf(
          SubscriptionUsage(id = "claude-code", checkedAt = 9_000L),
          SubscriptionUsage(id = "codex", checkedAt = 0L),
          SubscriptionUsage(id = "grok", checkedAt = 7_000L),
        ),
      )
    val hub = FakeHub().apply { next = { reply } }
    val usage = controller(hub)
    usage.updateSession("hub_1", "usr_1", isOwner = true, ConnectionState.Live)
    runCurrent()
    assertEquals(7_000L, usage.state.value.lastUpdatedAtMs)

    assertEquals(5L, usageCheckedAt(emptyList(), 5L))
    assertEquals(5L, usageCheckedAt(listOf(SubscriptionUsage(id = "codex", checkedAt = -3L)), 5L))
  }

  @Test
  fun `a state shows only for the session it belongs to`() {
    val key = UsageSessionKey("hub_1", "usr_1")
    val shown = SubscriptionUsageUiState(sessionKey = key, loaded = true, subscriptions = result("codex", 1.0).subscriptions)
    assertEquals(shown, shown.forSession(key))
    val other = UsageSessionKey("hub_2", "usr_1")
    assertEquals(SubscriptionUsageUiState(sessionKey = other), shown.forSession(other))
  }

  @Test
  fun `only refusals count as authorization failures`() {
    assertTrue(isUsageAuthFailure(RpcCallException(ErrorCode.FORBIDDEN, "x")))
    assertTrue(isUsageAuthFailure(RpcCallException(ErrorCode.PERMISSION_DENIED, "x")))
    assertTrue(isUsageAuthFailure(RpcCallException(ErrorCode.UNAUTHENTICATED, "x")))
    assertFalse(isUsageAuthFailure(RpcCallException(ErrorCode.RATE_LIMITED, "x")))
    assertFalse(isUsageAuthFailure(IOException("x")))
  }
}
