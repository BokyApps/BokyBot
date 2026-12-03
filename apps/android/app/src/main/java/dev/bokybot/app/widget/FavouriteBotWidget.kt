package dev.bokybot.app.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.util.SizeF
import android.view.View
import android.webkit.CookieManager
import android.widget.RemoteViews
import androidx.annotation.RequiresApi
import dev.bokybot.app.BuildConfig
import dev.bokybot.app.HubActivity
import dev.bokybot.app.PrefsKeyValue
import dev.bokybot.app.R
import dev.bokybot.app.core.BotCache
import dev.bokybot.app.core.DeepLink
import dev.bokybot.app.core.Hub
import dev.bokybot.app.core.HubStore
import dev.bokybot.app.core.Login
import dev.bokybot.app.core.WidgetStore
import dev.bokybot.app.core.WidgetTarget

/**
 * The favourite-bot widget (AA-05, AA-09): a bot's avatar and name, resizable from 1×1 (the
 * avatar alone) to a chat-sized panel. A tap opens that bot's chat; a widget whose bot or Hub
 * is gone says so and opens the configure activity instead.
 *
 * The drawn name and avatar come from [BotCache], never from a saved label, so a rename or
 * a new avatar on the Hub's page reaches the widget on the next `bots` message
 * ([updateHub]). The chat panel's transcript comes from [WidgetTranscriptStore]: the page's
 * bridge pushes bot lists, the widget's own Refresh button and the chat overlay push the
 * words. All widths are in dp for [SizeF]; the host picks the layout on API 31+, by
 * [android.appwidget.AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH] before that.
 */
class FavouriteBotWidget : AppWidgetProvider() {
  override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
    draw(context, manager, ours(context, manager, ids))
  }

  override fun onAppWidgetOptionsChanged(
    context: Context,
    manager: AppWidgetManager,
    widgetId: Int,
    newOptions: Bundle,
  ) {
    // Pre-31 launchers only call back here when the widget is resized, and the size picks
    // the layout, so a resize has to redraw even though the target did not change.
    draw(context, manager, ours(context, manager, intArrayOf(widgetId)))
  }

  override fun onDeleted(context: Context, ids: IntArray) {
    val store = WidgetStores.widgets(context)
    for (id in ids) store.forget(id)
  }

  companion object {
    private const val COMPACT_WIDTH_DP = 80

    /** A cell at least this wide and tall draws the chat panel (API 31+ size map). */
    private const val CHAT_MIN_WIDTH_DP = 180f

    private const val CHAT_MIN_HEIGHT_DP = 140f

    /** The transcript lines the panel has room to draw. */
    private const val CHAT_LINES = 5

    private val LINE_IDS =
      intArrayOf(
        R.id.widget_line_1,
        R.id.widget_line_2,
        R.id.widget_line_3,
        R.id.widget_line_4,
        R.id.widget_line_5,
      )

    /** Redraws one widget, after the configure activity or the pin receiver saved it. */
    fun update(context: Context, widgetId: Int) {
      draw(context, AppWidgetManager.getInstance(context), intArrayOf(widgetId))
    }

    /** Redraws every widget of one Hub, after its page sent a new bot list (AA-05). */
    fun updateHub(context: Context, hubId: String) {
      val manager = AppWidgetManager.getInstance(context)
      val ids = liveIds(context, manager, WidgetStores.widgets(context).widgetsFor(hubId))
      draw(context, manager, ids)
    }

    /** Redraws every widget of this provider, after a Hub is renamed or removed. */
    fun updateAll(context: Context) {
      val manager = AppWidgetManager.getInstance(context)
      draw(context, manager, manager.getAppWidgetIds(ComponentName(context, FavouriteBotWidget::class.java)))
    }

    /**
     * The provider is exported (the launcher and the widget service send its broadcasts), and
     * `APPWIDGET_UPDATE` is not a protected broadcast: any app can send one with 200,000 ids
     * and make this redraw them on the main thread (Sol, AA-05 review). Only ids the widget
     * service says are ours are drawn, looked up with one call, never one per id. The
     * refresh receiver (review round 1) reuses the same check, so its fetches answer only
     * ids that are really this app's widgets.
     */
    internal fun ours(context: Context, manager: AppWidgetManager, ids: IntArray): IntArray {
      val live =
        manager.getAppWidgetIds(ComponentName(context, FavouriteBotWidget::class.java)).toHashSet()
      return ids.asSequence().filter { it in live }.distinct().take(MAX_WIDGETS).toList().toIntArray()
    }

    /** More favourite-bot widgets than anyone puts on a home screen. */
    private const val MAX_WIDGETS = 64

    private fun liveIds(
      context: Context,
      manager: AppWidgetManager,
      ids: Set<Int>,
    ): IntArray =
      ours(context, manager, ids.toIntArray())

    private fun draw(context: Context, manager: AppWidgetManager, ids: IntArray) {
      if (ids.isEmpty()) return
      val hubs = HubStore(PrefsKeyValue(context), BuildConfig.DEBUG).list()
      val cache = WidgetStores.bots(context)
      val store = WidgetStores.widgets(context)
      for (id in ids) {
        if (id <= 0) continue
        try {
          val views = views(context, manager, id, hubs, cache, store)
          manager.updateAppWidget(id, views)
        } catch (_: Exception) {
          // One unwritable widget must not stop the others from being redrawn.
        }
      }
    }

    private fun views(
      context: Context,
      manager: AppWidgetManager,
      widgetId: Int,
      hubs: List<Hub>,
      cache: BotCache,
      store: WidgetStore,
    ): RemoteViews {
      val compact = RemoteViews(context.packageName, R.layout.widget_favourite_bot_compact)
      val full = RemoteViews(context.packageName, R.layout.widget_favourite_bot)
      val chat = RemoteViews(context.packageName, R.layout.widget_favourite_bot_chat)
      val target = store.resolve(widgetId, hubs, cache)
      val click: PendingIntent
      val description: String
      when (target) {
        is WidgetTarget.Bot -> {
          click =
            botIntent(context, widgetId, target.hub.id, target.bot.id)
              ?: configIntent(context, widgetId)
          val bitmap = AvatarImages.load(target.bot.avatarFile)
          val drawn =
            if (bitmap != null) AvatarImages.circle(bitmap) else AvatarImages.initial(context, target.bot.name)
          compact.setImageViewBitmap(R.id.widget_avatar, drawn)
          full.setImageViewBitmap(R.id.widget_avatar, drawn)
          chat.setImageViewBitmap(R.id.widget_avatar, drawn)
          full.setTextViewText(R.id.widget_name, target.bot.name)
          full.setTextViewText(R.id.widget_hub, target.hub.name)
          description = context.getString(R.string.widget_open_bot, target.bot.name, target.hub.name)
          drawChat(context, chat, widgetId, target)
        }
        WidgetTarget.Gone, WidgetTarget.Unset -> {
          click = configIntent(context, widgetId)
          // An unconfigured widget ("configuration_optional") invites a choice; one whose
          // bot left the cache says so, as the design asks.
          description =
            context.getString(
              if (target == WidgetTarget.Gone) R.string.widget_not_found else R.string.widget_tap_to_choose,
            )
          val drawn = AvatarImages.initial(context, "?")
          compact.setImageViewBitmap(R.id.widget_avatar, drawn)
          full.setImageViewBitmap(R.id.widget_avatar, drawn)
          full.setTextViewText(R.id.widget_name, description)
          full.setTextViewText(R.id.widget_hub, "")
          // The panel without a bot is an invitation, not a chat: every tap configures.
          chat.setImageViewBitmap(R.id.widget_avatar, drawn)
          chat.setTextViewText(R.id.widget_name, description)
          chat.setTextViewText(R.id.widget_subtitle, "")
          chat.setOnClickPendingIntent(R.id.widget_root, click)
          chat.setOnClickPendingIntent(R.id.widget_refresh, click)
          chat.setOnClickPendingIntent(R.id.widget_open, click)
          chat.setOnClickPendingIntent(R.id.widget_composer, click)
          chat.setTextViewText(R.id.widget_message_hint, description)
          for (id in LINE_IDS) chat.setViewVisibility(id, View.GONE)
        }
      }
      compact.setOnClickPendingIntent(R.id.widget_root, click)
      full.setOnClickPendingIntent(R.id.widget_root, click)
      compact.setContentDescription(R.id.widget_root, description)
      full.setContentDescription(R.id.widget_root, description)
      chat.setContentDescription(R.id.widget_root, description)
      val options = manager.getAppWidgetOptions(widgetId)
      return sized(compact, full, chat, options)
    }

    /**
     * AA-09: the chat panel — the header, the cached transcript and the composer pill that
     * opens [WidgetChatActivity]. The lines are the cache's newest, truncated as the store
     * already capped them; an empty cache says "say hi", a signed-out one says "sign in".
     */
    private fun drawChat(
      context: Context,
      chat: RemoteViews,
      widgetId: Int,
      target: WidgetTarget.Bot,
    ) {
      val transcripts = WidgetStores.transcripts(context)
      val hasSession =
        try {
          Login.hasSessionCookie(CookieManager.getInstance().getCookie(target.hub.origin))
        } catch (_: Exception) {
          // If WebView/CookieManager is unavailable during early boot, fall back to cached state.
          true
        }
      if (!hasSession) {
        transcripts.markHubSignedOut(target.hub.id, target.bot.id)
      }
      val transcript = transcripts.transcript(target.hub.id, target.bot.id)
      chat.setTextViewText(R.id.widget_name, target.bot.name)
      val subtitle =
        when {
          transcript?.signedOut == true -> context.getString(R.string.widget_sign_in)
          transcript?.running == true -> context.getString(R.string.widget_thinking)
          else -> target.hub.name
        }
      chat.setTextViewText(R.id.widget_subtitle, subtitle)
      chat.setOnClickPendingIntent(R.id.widget_root, botIntent(context, widgetId, target.hub.id, target.bot.id)
          ?: configIntent(context, widgetId))
      chat.setOnClickPendingIntent(
        R.id.widget_refresh,
        refreshIntent(context, widgetId),
      )
      chat.setOnClickPendingIntent(
        R.id.widget_open,
        botIntent(context, widgetId + OPEN_REQUEST_OFFSET, target.hub.id, target.bot.id)
          ?: configIntent(context, widgetId),
      )
      chat.setOnClickPendingIntent(R.id.widget_composer, chatIntent(context, widgetId, target))
      chat.setOnClickPendingIntent(R.id.widget_send, chatIntent(context, widgetId, target))
      chat.setTextViewText(
        R.id.widget_message_hint,
        context.getString(R.string.widget_message_bot, target.bot.name),
      )
      val lines = ArrayList<Pair<String, String>>(CHAT_LINES)
      if (transcript?.signedOut == true) {
        // Review round 1: a signed-out panel shows the sign-in state and nothing else —
        // the cached words were readable only with the session that just lapsed, and a
        // home screen must not keep them once the Hub said 401.
        for (id in LINE_IDS) chat.setViewVisibility(id, View.GONE)
        chat.setViewVisibility(LINE_IDS[0], View.VISIBLE)
        chat.setTextViewText(LINE_IDS[0], context.getString(R.string.widget_sign_in))
        return
      }
      if (transcript != null) {
        for (message in transcript.messages.takeLast(CHAT_LINES)) {
          val sender =
            if (message.role == "user") context.getString(R.string.widget_chat_you) else target.bot.name
          lines.add(sender to message.text)
        }
      }
      if (lines.isEmpty()) {
        // No cached words yet: an invitation to say the first one.
        for (id in LINE_IDS) chat.setViewVisibility(id, View.GONE)
        chat.setViewVisibility(LINE_IDS[0], View.VISIBLE)
        chat.setTextViewText(LINE_IDS[0], context.getString(R.string.widget_say_hi, target.bot.name))
      } else {
        for (index in LINE_IDS.indices) {
          val id = LINE_IDS[index]
          val line = lines.getOrNull(lines.size - LINE_IDS.size + index)
          if (line == null) {
            chat.setViewVisibility(id, View.GONE)
          } else {
            chat.setViewVisibility(id, View.VISIBLE)
            chat.setTextViewText(id, "${line.first}: ${line.second}")
          }
        }
      }
    }

    private fun sized(
      compact: RemoteViews,
      full: RemoteViews,
      chat: RemoteViews,
      options: Bundle?,
    ): RemoteViews {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) return responsive(compact, full, chat)
      val minWidth = options?.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH) ?: 0
      val minHeight = options?.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT) ?: 0
      return when {
        minWidth >= CHAT_MIN_WIDTH_DP.toInt() && minHeight >= CHAT_MIN_HEIGHT_DP.toInt() -> chat
        minWidth in 1 until COMPACT_WIDTH_DP -> compact
        else -> full
      }
    }

    /**
     * The API 31+ size mapping: the host picks the largest entry that fits the cell. The
     * panel needs at least 180dp of width and 140dp of height; below that the chip, and at
     * one cell the avatar alone.
     */
    @RequiresApi(Build.VERSION_CODES.S)
    private fun responsive(
      compact: RemoteViews,
      full: RemoteViews,
      chat: RemoteViews,
    ): RemoteViews =
      RemoteViews(
        mapOf(
          SizeF(40f, 40f) to compact,
          SizeF(110f, 40f) to full,
          SizeF(CHAT_MIN_WIDTH_DP, CHAT_MIN_HEIGHT_DP) to chat,
        ),
      )

    /**
     * The bot's chat, in the Hub that is already signed in on this phone. One request code
     * per widget id keeps two widgets of the same bot from overwriting each other's extras.
     */
    private fun botIntent(context: Context, widgetId: Int, hubId: String, botId: String): PendingIntent? {
      val fragment = DeepLink.bot(botId) ?: return null
      val intent =
        Intent(context, HubActivity::class.java)
          .putExtra(HubActivity.EXTRA_HUB_ID, hubId)
          .putExtra(HubActivity.EXTRA_FRAGMENT, fragment)
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      return PendingIntent.getActivity(
        context,
        widgetId,
        intent,
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
      )
    }

    /** The configure activity, for a widget with no bot or one whose bot is gone. */
    private fun configIntent(context: Context, widgetId: Int): PendingIntent {
      val intent =
        Intent(context, WidgetConfigActivity::class.java)
          .setAction(AppWidgetManager.ACTION_APPWIDGET_CONFIGURE)
          .putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, widgetId)
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
      return PendingIntent.getActivity(
        context,
        widgetId + CONFIG_REQUEST_OFFSET,
        intent,
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
      )
    }

    /**
     * AA-09 (review round 1): the Refresh button's broadcast, addressed to the private
     * [WidgetRefreshReceiver] — never the exported provider. The id rides as the standard
     * `EXTRA_APPWIDGET_ID`, which the receiver re-checks against the live widget ids and
     * coalesces per id, so nothing outside this app can start or queue a fetch.
     */
    private fun refreshIntent(context: Context, widgetId: Int): PendingIntent {
      val intent =
        Intent(context, WidgetRefreshReceiver::class.java)
          .setAction(WidgetRefreshReceiver.ACTION_REFRESH)
          .putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, widgetId)
      return PendingIntent.getBroadcast(
        context,
        widgetId + REFRESH_REQUEST_OFFSET,
        intent,
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
      )
    }

    /** AA-09: the composer pill, into the floating chat card (never the WebView). */
    private fun chatIntent(
      context: Context,
      widgetId: Int,
      target: WidgetTarget.Bot,
    ): PendingIntent {
      val intent =
        Intent(context, WidgetChatActivity::class.java)
          .putExtra(WidgetChatActivity.EXTRA_HUB_ID, target.hub.id)
          .putExtra(WidgetChatActivity.EXTRA_BOT_ID, target.bot.id)
          .putExtra(WidgetChatActivity.EXTRA_WIDGET_ID, widgetId)
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      return PendingIntent.getActivity(
        context,
        widgetId + CHAT_REQUEST_OFFSET,
        intent,
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
      )
    }

    /** Keeps each button's request code away from the others of the same widget id. */
    private const val CONFIG_REQUEST_OFFSET = 0x10000

    private const val REFRESH_REQUEST_OFFSET = 0x20000

    private const val CHAT_REQUEST_OFFSET = 0x30000

    private const val OPEN_REQUEST_OFFSET = 0x40000
  }
}
