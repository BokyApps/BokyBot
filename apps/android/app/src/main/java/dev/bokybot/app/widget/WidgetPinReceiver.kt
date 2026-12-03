package dev.bokybot.app.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import dev.bokybot.app.core.Ids

/**
 * The success callback of `requestPinAppWidget` (AA-05).
 *
 * The system adds `AppWidgetManager.EXTRA_APPWIDGET_ID` to the callback intent, which is why
 * the [PendingIntent] is `FLAG_MUTABLE` — the one deliberate mutable intent in the app, and
 * the pattern the platform documents for pinned widgets. It can only reach this explicit,
 * non-exported component of ours, so no other app can supply the widget id it fills in.
 *
 * The Hub and bot ids travel in the same intent (the launcher's extras are read by the launcher,
 * not by us), and this receiver saves them for the widget id the system chose.
 */
class WidgetPinReceiver : BroadcastReceiver() {
  companion object {
    const val ACTION_PINNED = "dev.bokybot.app.action.WIDGET_PINNED"

    const val EXTRA_HUB_ID = "dev.bokybot.app.extra.pin.HUB_ID"

    const val EXTRA_BOT_ID = "dev.bokybot.app.extra.pin.BOT_ID"

    /**
     * The callback for one pin request. `null` when either id is not Hub-shaped: the page's
     * ids are untrusted, and a malformed one must never be persisted.
     */
    fun callback(context: Context, hubId: String, botId: String, requestCode: Int): PendingIntent? {
      if (!Ids.isHub(hubId) || !Ids.isBot(botId)) return null
      val intent =
        Intent(context, WidgetPinReceiver::class.java)
          .setAction(ACTION_PINNED)
          .putExtra(EXTRA_HUB_ID, hubId)
          .putExtra(EXTRA_BOT_ID, botId)
      return PendingIntent.getBroadcast(
        context,
        requestCode,
        intent,
        PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
      )
    }
  }

  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != ACTION_PINNED) return
    val widgetId =
      intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID)
    if (widgetId <= 0) return
    val hubId = intent.getStringExtra(EXTRA_HUB_ID) ?: return
    val botId = intent.getStringExtra(EXTRA_BOT_ID) ?: return
    // Only a widget this receiver (or the configure activity) may have created is written:
    // the id the system filled in could name another app's widget.
    val info = AppWidgetManager.getInstance(context).getAppWidgetInfo(widgetId) ?: return
    if (info.provider != ComponentName(context, FavouriteBotWidget::class.java)) return
    if (!WidgetStores.widgets(context).save(widgetId, hubId, botId)) return
    FavouriteBotWidget.update(context, widgetId)
  }
}
