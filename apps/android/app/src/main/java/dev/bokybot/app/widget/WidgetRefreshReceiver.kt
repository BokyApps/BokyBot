package dev.bokybot.app.widget

import android.appwidget.AppWidgetManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.webkit.CookieManager
import dev.bokybot.app.BuildConfig
import dev.bokybot.app.PrefsKeyValue
import dev.bokybot.app.core.CachedBot
import dev.bokybot.app.core.Hub
import dev.bokybot.app.core.HubStore
import dev.bokybot.app.core.Login
import dev.bokybot.app.core.WidgetTarget
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * AA-09 (review rounds 1 and 2): the chat panel's Refresh button, as a receiver of its own.
 *
 * The provider itself is exported (the launcher and the widget service send it
 * `APPWIDGET_UPDATE`), so handling the refresh there let any app queue repeated explicit
 * broadcasts — each one an authenticated fetch holding a `PendingResult` open. This
 * receiver is declared `exported="false"` and is reachable only through this app's own
 * `PendingIntent`.
 *
 * Round 2: admission is decided before `goAsync()`, on [RefreshGate] — an id already
 * refreshing coalesces into the running one, and the pad holds at most [MAX_IN_FLIGHT]
 * refreshes, each on its own thread with 3s/4s HTTP timeouts, so every opened
 * `PendingResult` finishes well inside Android's ~10s broadcast window no matter how
 * slow the Hub is or how many widgets ask at once. A refused broadcast ends at once,
 * with no `PendingResult` to hold.
 *
 * Round 3: per-read timeouts do not bound a request against a Hub that trickles one
 * byte every few seconds, so the fetch also has a 6s overall deadline (checked between
 * reads) and a 7s watchdog that finishes the `PendingResult` — once, guarded — and
 * interrupts the worker still inside the broadcast window.
 *
 * The widget id in the intent is still re-checked against the widget service's live ids
 * (`FavouriteBotWidget.ours`), so even a forged start can at worst refresh a widget that
 * already exists — and now it cannot start one at all.
 */
class WidgetRefreshReceiver : BroadcastReceiver() {
  companion object {
    /** The refresh button's explicit broadcast, addressed to this receiver alone. */
    const val ACTION_REFRESH = "dev.bokybot.app.action.WIDGET_REFRESH"

    /**
     * The whole pad of concurrent refreshes: one per thread, so a refresh never waits
     * behind another and each `PendingResult`'s life is one fetch's own.
     */
    const val MAX_IN_FLIGHT = 4

    /** One refresh may not outlive the broadcast window it was sent in. */
    const val CONNECT_TIMEOUT_MS = 3_000

    const val READ_TIMEOUT_MS = 4_000

    /**
     * The fetch's own budget (review round 3): past it the client stops reading between
     * bytes, so a Hub that trickles one byte every few seconds cannot stretch a
     * per-read timeout into an unbounded request.
     */
    const val OVERALL_TIMEOUT_MS = 6_000

    /**
     * The broadcast's hard backstop: whatever the fetch is doing at this point, the
     * `PendingResult` is finished (once) and the worker is interrupted — still safely
     * inside Android's ~10s window.
     */
    const val WATCHDOG_MS = 7_000L

    private val gate = RefreshGate(MAX_IN_FLIGHT)

    private val executor = Executors.newFixedThreadPool(MAX_IN_FLIGHT)

    private val watchdog = Executors.newSingleThreadScheduledExecutor()

    private val main = Handler(Looper.getMainLooper())
  }

  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != ACTION_REFRESH) return
    val id = intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, 0)
    if (id <= 0) return
    val manager = AppWidgetManager.getInstance(context)
    if (FavouriteBotWidget.ours(context, manager, intArrayOf(id)).isEmpty()) return
    // Both gates before goAsync(): a refused broadcast opens no PendingResult at all.
    if (!gate.admit(id)) return
    val pending = goAsync()
    // `finish()` runs exactly once: the worker's finally, or the watchdog if the fetch
    // is still going — never both, and never twice.
    val finished = AtomicBoolean(false)
    val worker = AtomicReference<Thread?>(null)
    val alarm =
      watchdog.schedule(
        {
          if (finished.compareAndSet(false, true)) {
            // Interrupt the blocked read; the worker's finally closes the stream, and the
            // gate slot is released there too.
            worker.get()?.interrupt()
            pending.finish()
          }
        },
        WATCHDOG_MS,
        TimeUnit.MILLISECONDS,
      )
    val appContext = context.applicationContext
    try {
      executor.execute {
        worker.set(Thread.currentThread())
        try {
          refresh(appContext, id)
        } catch (_: Exception) {
          // Interrupted (the watchdog) or a failed refresh: the cache keeps what it had.
        } finally {
          worker.set(null)
          gate.release(id)
          alarm.cancel(false)
          if (finished.compareAndSet(false, true)) pending.finish()
        }
      }
    } catch (_: Exception) {
      // The process is going; the broadcast ends and the widget keeps its cache.
      gate.release(id)
      alarm.cancel(false)
      if (finished.compareAndSet(false, true)) pending.finish()
    }
  }

  /**
   * Fetches the transcript for one widget from its Hub and redraws it, off the main
   * thread. The Hub's own session cookie is the credential; a signed-out widget caches
   * *that* and no messages (a 401 wipes the transcript: the words are private, and a
   * revoked session has no business showing them on a home screen).
   */
  private fun refresh(context: Context, id: Int) {
    val hubs = HubStore(PrefsKeyValue(context), BuildConfig.DEBUG).list()
    val cache = WidgetStores.bots(context)
    val store = WidgetStores.widgets(context)
    val transcripts = WidgetStores.transcripts(context)
    val target =
      try {
        store.resolve(id, hubs, cache)
      } catch (_: Exception) {
        null
      }
    if (target !is WidgetTarget.Bot) return
    val cookie =
      try {
        CookieManager.getInstance().getCookie(target.hub.origin)
      } catch (_: Exception) {
        return
      }
    if (!Login.hasSessionCookie(cookie)) {
      transcripts.markHubSignedOut(target.hub.id, target.bot.id)
      main.post {
        try {
          FavouriteBotWidget.updateHub(context, target.hub.id)
        } catch (_: Exception) {
          // The widgets went away mid-refresh; nothing to update.
        }
      }
      return
    }
    val epoch = transcripts.epoch(target.hub.id)
    val transcript = fetchTranscript(target.hub, target.bot, cookie)
    if (transcript?.signedOut == true) {
      if (!hubStillExists(context, target.hub.id)) return
      transcripts.markHubSignedOut(target.hub.id, target.bot.id)
      main.post {
        try {
          FavouriteBotWidget.updateHub(context, target.hub.id)
        } catch (_: Exception) {
          // The widgets went away mid-refresh; nothing to update.
        }
      }
      return
    }
    if (transcript != null) {
      if (!hubStillExists(context, target.hub.id)) return
      val currentCookie =
        try {
          CookieManager.getInstance().getCookie(target.hub.origin)
        } catch (_: Exception) {
          null
        }
      if (!Login.hasSessionCookie(currentCookie)) {
        transcripts.markHubSignedOut(target.hub.id, target.bot.id)
        main.post {
          try {
            FavouriteBotWidget.updateHub(context, target.hub.id)
          } catch (_: Exception) {
            // The widgets went away mid-refresh; nothing to update.
          }
        }
        return
      }
      if (!transcripts.saveIfCurrent(target.hub.id, target.bot.id, epoch, transcript)) {
        // A concurrent sign-out or Hub removal advanced the epoch while this fetch was in flight;
        // do not overwrite the wipe or redraw with stale data.
        return
      }
    } else if (
      !hubStillExists(context, target.hub.id) || transcripts.epoch(target.hub.id) != epoch
    ) {
      return
    }
    main.post {
      try {
        FavouriteBotWidget.update(context, id)
      } catch (_: Exception) {
        // The widget went away mid-refresh; nothing to update.
      }
    }
  }

  private fun hubStillExists(context: Context, hubId: String): Boolean =
    HubStore(PrefsKeyValue(context), BuildConfig.DEBUG).list().any { it.id == hubId }

  /** One Hub's answer for one bot, as the panel draws it; null leaves the cache alone. */
  private fun fetchTranscript(hub: Hub, bot: CachedBot, cookie: String?): BotTranscript? {
    val client =
      WidgetChatClient(
        hub.origin,
        cookie,
        WidgetHttpConnection(CONNECT_TIMEOUT_MS, READ_TIMEOUT_MS, OVERALL_TIMEOUT_MS),
        BuildConfig.DEBUG,
        overallTimeoutMs = OVERALL_TIMEOUT_MS,
      )
    if (!client.valid) return null
    return when (val state = client.fetch(bot.id)) {
      is WidgetChatClient.ChatState.Chat ->
        BotTranscript(
          botName = state.botName,
          conversationId = state.conversationId,
          signedOut = false,
          running = state.running,
          messages =
            state.messages.map { m ->
              StoredLine(m.id, m.role, m.text, m.at)
            },
        )
      WidgetChatClient.ChatState.SignedOut ->
        // A 401 wipes the messages: the transcript was readable only with the session
        // that just lapsed, so the panel shows the sign-in state and nothing else.
        BotTranscript(
          botName = null,
          conversationId = null,
          signedOut = true,
          running = false,
          messages = emptyList(),
        )
      WidgetChatClient.ChatState.Missing,
      WidgetChatClient.ChatState.Unusable,
      -> null
    }
  }
}
