package dev.bokybot.app.ui.usage

import dev.bokybot.app.protocol.SubscriptionUsage
import dev.bokybot.app.protocol.SubscriptionUsageResult
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.ui.settings.settingsErrorText
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** What every subscription-usage surface (top bar, Settings, Brains › Usage) shows. */
data class SubscriptionUsageUiState(
  /** The Hub's answer, in its canonical order. Kept on screen while a refresh runs or fails. */
  val subscriptions: List<SubscriptionUsage> = emptyList(),
  /** At least one answer arrived for the current session. */
  val loaded: Boolean = false,
  /** The first read for this session is running (nothing to show yet). */
  val loading: Boolean = false,
  /** A later read is running while the last answer stays on screen. */
  val refreshing: Boolean = false,
  /** Plain words for the last failure ([settingsErrorText]); never a raw payload. */
  val error: String? = null,
  /** When the shown answer arrived, by [SubscriptionUsageController]'s clock. */
  val lastUpdatedAtMs: Long? = null,
) {
  val busy: Boolean get() = loading || refreshing
}

/**
 * Live subscription usage from the Hub's `usage.subscriptions` (owner only), shared by every
 * usage surface so they all show the same numbers and one poll serves them all.
 *
 * Scoped to one `(hubId, userId, isOwner, connectionState)` session through [updateSession]:
 * - a different Hub or user, losing ownership, `AuthRequired` or `Closed` wipes everything at
 *   once and bumps a generation, so a reply still in flight for the old session is dropped;
 * - a member never calls `usage.subscriptions`;
 * - an owner on a `Live` connection reads once (no `refresh`, so the Hub's 5-minute cache
 *   answers) and again every [pollIntervalMs] while live.
 *
 * [refresh] asks the Hub to read the providers again now (`refresh: true`; the Hub allows that
 * at most every 30 s). Reads never overlap: a refresh while one runs is dropped.
 *
 * Confined to one thread (the main thread in the app, the test dispatcher in tests): [scope]
 * must run on it, and every public method must be called from it.
 */
class SubscriptionUsageController(
  private val scope: CoroutineScope,
  private val fetchUsage: suspend (refresh: Boolean?) -> SubscriptionUsageResult,
  private val clockMs: () -> Long = System::currentTimeMillis,
  private val pollIntervalMs: Long = USAGE_POLL_MS,
  private val errorFormatter: (Throwable) -> String = ::settingsErrorText,
) {
  private val _state = MutableStateFlow(SubscriptionUsageUiState())
  val state: StateFlow<SubscriptionUsageUiState> = _state.asStateFlow()

  private var hubId: String? = null
  private var userId: String? = null
  private var isOwner: Boolean = false
  private var live: Boolean = false
  private var started = false
  private var closed = false

  /** Bumped on every wipe; a reply from an older generation is discarded. */
  private var generation = 0L
  private var pollJob: Job? = null
  private var inFlight: Job? = null

  /** Rescopes to the given session. Idempotent; call it whenever any input changes. */
  fun updateSession(
    hubId: String?,
    userId: String?,
    isOwner: Boolean,
    connectionState: ConnectionState,
  ) {
    if (closed) return
    val changed = started && (hubId != this.hubId || userId != this.userId || isOwner != this.isOwner)
    started = true
    this.hubId = hubId
    this.userId = userId
    this.isOwner = isOwner
    val signedOut = connectionState is ConnectionState.AuthRequired || connectionState == ConnectionState.Closed
    if (changed || !isOwner || signedOut) wipe()

    val nowLive = isOwner && connectionState == ConnectionState.Live
    live = nowLive
    if (nowLive) {
      if (pollJob?.isActive != true) startPolling()
    } else {
      stopActivity()
    }
  }

  /**
   * Reads again now. [force] asks the Hub to bypass its cache (`refresh: true`); otherwise the
   * Hub's cached answer is fine. Dropped for a member, while not live, or while a read runs.
   */
  fun refresh(force: Boolean = true) {
    if (closed || !isOwner || !live) return
    launchFetch(if (force) true else null)
  }

  /** Stops polling and any read for good. */
  fun close() {
    if (closed) return
    closed = true
    generation++
    pollJob?.cancel()
    inFlight?.cancel()
    pollJob = null
    inFlight = null
  }

  private fun startPolling() {
    // The first read starts now, so `loading` shows at once; a read already running counts.
    val first = launchFetch(null) ?: inFlight
    pollJob =
      scope.launch {
        first?.join()
        while (true) {
          delay(pollIntervalMs)
          (launchFetch(null) ?: inFlight)?.join()
        }
      }
  }

  /** Starts one read unless one is running; returns its job, or null when dropped. */
  private fun launchFetch(refresh: Boolean?): Job? {
    if (inFlight?.isActive == true) return null
    val gen = generation
    _state.update { it.copy(loading = !it.loaded, refreshing = it.loaded) }
    val job =
      scope.launch {
        try {
          val result = fetchUsage(refresh)
          if (gen != generation) return@launch
          _state.update {
            it.copy(
              subscriptions = result.subscriptions,
              loaded = true,
              loading = false,
              refreshing = false,
              error = null,
              lastUpdatedAtMs = clockMs(),
            )
          }
        } catch (cancel: CancellationException) {
          if (gen == generation) _state.update { it.copy(loading = false, refreshing = false) }
          throw cancel
        } catch (error: Exception) {
          if (gen != generation) return@launch
          // Keep the last answer on screen; say what went wrong in plain words.
          _state.update { it.copy(loading = false, refreshing = false, error = errorFormatter(error)) }
        }
      }
    inFlight = job
    return job
  }

  /** Stops polling and any read, keeping what's on screen. */
  private fun stopActivity() {
    pollJob?.cancel()
    pollJob = null
    inFlight?.cancel()
    inFlight = null
    _state.update { if (it.loading || it.refreshing) it.copy(loading = false, refreshing = false) else it }
  }

  /** Forgets everything shown and drops any reply still in flight. */
  private fun wipe() {
    generation++
    pollJob?.cancel()
    pollJob = null
    inFlight?.cancel()
    inFlight = null
    _state.value = SubscriptionUsageUiState()
  }
}
