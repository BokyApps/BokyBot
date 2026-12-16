package dev.bokybot.app.ui.usage

import dev.bokybot.app.protocol.ErrorCode
import dev.bokybot.app.protocol.SubscriptionUsage
import dev.bokybot.app.protocol.SubscriptionUsageResult
import dev.bokybot.app.rpc.ConnectionState
import dev.bokybot.app.rpc.RpcCallException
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

/** One `usage.subscriptions` call bound to one Hub session: `null` takes the Hub's cache. */
typealias UsageFetcher = suspend (refresh: Boolean?) -> SubscriptionUsageResult

/** Whose usage a state belongs to: a screen shows it only while this is still the active session. */
data class UsageSessionKey(val hubId: String?, val userId: String?)

/** What every subscription-usage surface (top bar, Settings, Brains › Usage) shows. */
data class SubscriptionUsageUiState(
  /** The session these numbers belong to; null before the first [SubscriptionUsageController.updateSession]. */
  val sessionKey: UsageSessionKey? = null,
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
  /** When the shown numbers were read: the oldest `checkedAt` the Hub reported, else arrival time. */
  val lastUpdatedAtMs: Long? = null,
) {
  val busy: Boolean get() = loading || refreshing

  /** This state if it belongs to [key], else an empty one, so a switch never flashes old numbers. */
  fun forSession(key: UsageSessionKey): SubscriptionUsageUiState =
    if (sessionKey == key) this else SubscriptionUsageUiState(sessionKey = key)
}

/** The Hub refused the caller (not the owner, or signed out): drop what was shown. */
fun isUsageAuthFailure(error: Throwable): Boolean =
  error is RpcCallException &&
    (error.code == ErrorCode.FORBIDDEN || error.code == ErrorCode.PERMISSION_DENIED || error.code == ErrorCode.UNAUTHENTICATED)

/**
 * The time the shown numbers were read: the oldest positive `checkedAt` (the Hub may answer
 * from a cache up to 5 minutes old), or [fallbackMs] when none is usable.
 */
fun usageCheckedAt(subscriptions: List<SubscriptionUsage>, fallbackMs: Long): Long =
  subscriptions.map { it.checkedAt }.filter { it > 0L }.minOrNull() ?: fallbackMs

/**
 * Live subscription usage from the Hub's `usage.subscriptions` (owner only), shared by every
 * usage surface so they all show the same numbers and one poll serves them all.
 *
 * Scoped to one session through [updateSession]:
 * - a different Hub or user, losing ownership, `AuthRequired` or `Closed` wipes everything at
 *   once and bumps a generation, so a reply still in flight for the old session is dropped;
 * - a member never calls `usage.subscriptions`;
 * - an owner on a `Live` connection in the foreground ([setForeground]) reads once (no
 *   `refresh`, so the Hub's 5-minute cache answers) and again every [pollIntervalMs];
 * - each live stretch takes its own fetcher from [fetcherFor] at its start, so a read is always
 *   sent on the session it belongs to, never on whichever Hub became active since;
 * - a `FORBIDDEN` / `PERMISSION_DENIED` / `UNAUTHENTICATED` answer clears the numbers and stops
 *   polling until a new session or an explicit [refresh].
 *
 * Leaving `Live` (reconnecting, backgrounded) keeps what's shown but bumps the generation too,
 * so a late reply from before can't clobber the next read's state.
 *
 * [refresh] asks the Hub to read the providers again now (`refresh: true`; the Hub allows that
 * at most every 30 s). Reads never overlap: a refresh while one runs is dropped.
 *
 * Confined to one thread (the main thread in the app, the test dispatcher in tests): [scope]
 * must run on it, and every public method must be called from it.
 */
class SubscriptionUsageController(
  private val scope: CoroutineScope,
  private val fetcherFor: (UsageSessionKey) -> UsageFetcher?,
  private val clockMs: () -> Long = System::currentTimeMillis,
  private val pollIntervalMs: Long = USAGE_POLL_MS,
  private val errorFormatter: (Throwable) -> String = ::settingsErrorText,
  private val isAuthFailure: (Throwable) -> Boolean = ::isUsageAuthFailure,
) {
  private val _state = MutableStateFlow(SubscriptionUsageUiState())
  val state: StateFlow<SubscriptionUsageUiState> = _state.asStateFlow()

  private var key: UsageSessionKey? = null
  private var isOwner = false
  private var connectionLive = false
  private var foreground = true
  private var closed = false

  /** The Hub refused this session: no polling until a new session or an explicit refresh. */
  private var suspended = false

  /** The current live stretch's fetcher; null while not live. */
  private var fetcher: UsageFetcher? = null

  /** Bumped on every wipe and every stop; a reply from an older generation is discarded. */
  private var generation = 0L
  private var pollJob: Job? = null
  private var inFlight: Job? = null

  private val active: Boolean get() = !closed && isOwner && connectionLive && foreground

  /**
   * Rescopes to the given session. Idempotent; call it whenever any input changes. [foreground]
   * (when given) is applied in the same step, so a session that just ended is never resumed.
   */
  fun updateSession(
    hubId: String?,
    userId: String?,
    isOwner: Boolean,
    connectionState: ConnectionState,
    foreground: Boolean? = null,
  ) {
    if (closed) return
    if (foreground != null) this.foreground = foreground
    val newKey = UsageSessionKey(hubId, userId)
    val changed = key != null && (newKey != key || isOwner != this.isOwner)
    key = newKey
    this.isOwner = isOwner
    val signedOut = connectionState is ConnectionState.AuthRequired || connectionState == ConnectionState.Closed
    if (changed || !isOwner || signedOut || _state.value.sessionKey != newKey) wipe(newKey)
    connectionLive = connectionState == ConnectionState.Live
    reconcile()
  }

  /** Whether the UI is at least STARTED; polling pauses below it and resumes on return. */
  fun setForeground(foreground: Boolean) {
    if (closed || this.foreground == foreground) return
    this.foreground = foreground
    reconcile()
  }

  /**
   * Reads again now. [force] asks the Hub to bypass its cache (`refresh: true`); otherwise the
   * Hub's cached answer is fine. Dropped for a member, while not live, or while a read runs.
   * After an authorization refusal this is the owner's explicit retry and resumes polling.
   */
  fun refresh(force: Boolean = true) {
    if (!active) return
    val refresh = if (force) true else null
    if (suspended) {
      suspended = false
      startPolling(refresh)
    } else {
      launchFetch(refresh)
    }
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
    fetcher = null
  }

  private fun reconcile() {
    if (active) {
      if (pollJob?.isActive != true && !suspended) startPolling(null)
    } else {
      stopActivity()
    }
  }

  private fun startPolling(firstRefresh: Boolean?) {
    val sessionKey = key ?: return
    if (fetcher == null) fetcher = fetcherFor(sessionKey)
    if (fetcher == null) return
    pollJob?.cancel()
    // The first read starts now, so `loading` shows at once; a read already running counts.
    val first = launchFetch(firstRefresh) ?: inFlight
    pollJob =
      scope.launch {
        first?.join()
        while (true) {
          delay(pollIntervalMs)
          if (suspended) break
          (launchFetch(null) ?: inFlight)?.join()
        }
      }
  }

  /** Starts one read unless one is running; returns its job, or null when dropped. */
  private fun launchFetch(refresh: Boolean?): Job? {
    if (inFlight?.isActive == true) return null
    val fetch = fetcher ?: return null
    val gen = generation
    _state.update { it.copy(loading = !it.loaded, refreshing = it.loaded) }
    val job =
      scope.launch {
        try {
          val result = fetch(refresh)
          if (gen != generation) return@launch
          _state.update {
            it.copy(
              subscriptions = result.subscriptions,
              loaded = true,
              loading = false,
              refreshing = false,
              error = null,
              lastUpdatedAtMs = usageCheckedAt(result.subscriptions, clockMs()),
            )
          }
        } catch (cancel: CancellationException) {
          if (gen == generation) _state.update { it.copy(loading = false, refreshing = false) }
          throw cancel
        } catch (error: Exception) {
          if (gen != generation) return@launch
          if (isAuthFailure(error)) {
            // Not (or no longer) allowed: never keep another account's emails on screen.
            suspended = true
            pollJob?.cancel()
            pollJob = null
            _state.update {
              SubscriptionUsageUiState(sessionKey = it.sessionKey, error = errorFormatter(error))
            }
          } else {
            // Keep the last answer on screen; say what went wrong in plain words.
            _state.update { it.copy(loading = false, refreshing = false, error = errorFormatter(error)) }
          }
        }
      }
    inFlight = job
    return job
  }

  /** Stops polling and any read, keeping what's on screen; replies from before are dropped. */
  private fun stopActivity() {
    generation++
    pollJob?.cancel()
    pollJob = null
    inFlight?.cancel()
    inFlight = null
    fetcher = null
    _state.update { if (it.loading || it.refreshing) it.copy(loading = false, refreshing = false) else it }
  }

  /** Forgets everything shown and drops any reply still in flight. */
  private fun wipe(newKey: UsageSessionKey) {
    stopActivity()
    suspended = false
    _state.value = SubscriptionUsageUiState(sessionKey = newKey)
  }
}
