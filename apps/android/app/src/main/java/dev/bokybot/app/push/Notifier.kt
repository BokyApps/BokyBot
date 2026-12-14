package dev.bokybot.app.push

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import dev.bokybot.app.MainActivity
import dev.bokybot.app.PrefsKeyValue
import dev.bokybot.app.R
import dev.bokybot.app.core.Hub
import dev.bokybot.app.core.NotificationLineStore
import dev.bokybot.app.core.NotificationText
import dev.bokybot.app.core.NotificationDeduplicator
import dev.bokybot.app.core.PushPayload

/**
 * Shared renderer for local Hub events and UnifiedPush delivery.
 *
 * A preview becomes one `MessagingStyle` notification per conversation, with the bot as the
 * `Person` and earlier lines appended from [NotificationLineStore]. An approval asks on the
 * high-importance *Approvals* channel and names the bot; a routine is low; a note shares the
 * default *Messages* channel. A content-free wake-up, or a payload the app could not use,
 * shows the fixed *Activity* notice instead. The text is always plain.
 *
 * The tag is the Hub id, so removing a Hub can cancel exactly its notifications.
 */
class Notifier(context: Context) {
  private val context = context.applicationContext
  private val manager = NotificationManagerCompat.from(this.context)
  private val lines = NotificationLineStore(PrefsKeyValue(this.context, "push"))
  private val prefs = PrefsKeyValue(this.context, "push")
  private val receipts = NotificationDeduplicator(prefs)

  fun isEnabled(): Boolean = prefs.get("notifications.enabled") != "false"

  fun setEnabled(enabled: Boolean) {
    prefs.put("notifications.enabled", enabled.toString())
    if (!enabled) {
      try {
        val channels = setOf(NotificationText.CHANNEL_MESSAGES, NotificationText.CHANNEL_APPROVALS,
          NotificationText.CHANNEL_ROUTINES, NotificationText.CHANNEL_ACTIVITY)
        context.getSystemService(NotificationManager::class.java)?.activeNotifications
          ?.filter { it.tag != null && it.notification.channelId in channels }
          ?.forEach { manager.cancel(it.tag, it.id) }
      } catch (_: RuntimeException) {
        // Keep the preference even if Android is tearing down its notification service.
      }
    }
  }

  @Synchronized
  fun show(hub: Hub, payload: PushPayload, multipleHubs: Boolean) {
    if (!isEnabled() || !manager.areNotificationsEnabled()) return
    ensureChannels()
    when (payload) {
      PushPayload.Wake -> if (!ForegroundHub.isForeground(hub.id)) showActivity(hub)
      is PushPayload.Preview -> {
        if (!receipts.claim(hub.id, payload)) return
        if (payload.conversationId != null &&
          ForegroundHub.activeConversation(hub.id) == payload.conversationId) return
        showPreview(hub, payload, multipleHubs)
      }
    }
  }

  /** Forgets the stored lines of a conversation that is now open (a notification was tapped). */
  fun clearConversation(hub: Hub, conversationId: String?) {
    lines.clear(hub.id, conversationId)
    if (conversationId != null) {
      manager.cancel(hub.id, NotificationText.conversationNotificationId(hub.id, conversationId))
    }
  }

  /** Cancels any activity notification currently shown for [hubId]. */
  fun cancelActivity(hubId: String) {
    manager.cancel(hubId, NotificationText.activityNotificationId(hubId))
  }

  /** Cancels every notification this Hub owns and forgets its lines (Hub removed or signed out). */
  fun cancelHub(hub: Hub) {
    for (conversationId in lines.conversations(hub.id)) {
      manager.cancel(hub.id, NotificationText.conversationNotificationId(hub.id, conversationId))
    }
    manager.cancel(hub.id, NotificationText.activityNotificationId(hub.id))
    // The line store forgets conversations past its cap, so also cancel whatever is still
    // showing under this Hub's tag (Sol, AA-04 review: an evicted preview stayed visible).
    try {
      context.getSystemService(NotificationManager::class.java)
        ?.activeNotifications
        ?.filter { it.tag == hub.id }
        ?.forEach { manager.cancel(it.tag, it.id) }
    } catch (_: RuntimeException) {
      // The system service can refuse while the app is being torn down; the stored ones went.
    }
    lines.clearHub(hub.id)
  }

  private fun showPreview(hub: Hub, preview: PushPayload.Preview, multipleHubs: Boolean) {
    val line = NotificationText.line(preview)
    val kept = lines.append(hub.id, preview.conversationId, line)
    val user = Person.Builder().setName(context.getString(R.string.push_you)).build()
    val style =
      NotificationCompat.MessagingStyle(user)
        .setConversationTitle(NotificationText.conversationTitle(hub.name, multipleHubs))
    for (item in kept) {
      style.addMessage(item.body, item.at, Person.Builder().setName(item.sender).build())
    }
    val approval = preview.kind == PushPayload.Kind.APPROVAL
    val builder =
      NotificationCompat.Builder(context, NotificationText.channel(preview.kind))
        .setSmallIcon(R.drawable.ic_notification)
        .setStyle(style)
        .setContentTitle(line.sender)
        .setContentText(line.body)
        .setWhen(line.at)
        .setShowWhen(true)
        .setNumber(kept.size)
        // Receipts suppress duplicate deliveries; each distinct event may alert normally.
        .setOnlyAlertOnce(false)
        .setAutoCancel(true)
        .setCategory(if (approval) NotificationCompat.CATEGORY_REMINDER else NotificationCompat.CATEGORY_MESSAGE)
        .setPriority(if (approval) NotificationCompat.PRIORITY_HIGH else priority(preview.kind))
        .setContentIntent(tap(hub, preview.conversationId))
    // A real preview supersedes the content-free "New activity" notice for this Hub.
    manager.cancel(hub.id, NotificationText.activityNotificationId(hub.id))
    post(hub.id, NotificationText.conversationNotificationId(hub.id, preview.conversationId), builder.build())
  }

  private fun showActivity(hub: Hub) {
    val builder =
      NotificationCompat.Builder(context, NotificationText.CHANNEL_ACTIVITY)
        .setSmallIcon(R.drawable.ic_notification)
        .setContentTitle(context.getString(R.string.push_new_activity, hub.name))
        .setShowWhen(false)
        .setAutoCancel(true)
        .setCategory(NotificationCompat.CATEGORY_EVENT)
        .setPriority(NotificationCompat.PRIORITY_LOW)
        .setContentIntent(tap(hub, null))
    post(hub.id, NotificationText.activityNotificationId(hub.id), builder.build())
  }

  private fun tap(hub: Hub, conversationId: String?): PendingIntent {
    val intent =
      Intent(context, MainActivity::class.java)
        .putExtra(MainActivity.EXTRA_HUB_ID, hub.id)
        // MainActivity is singleTop: tapping a notification while already open routes via onNewIntent.
        .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    val fragment = NotificationText.conversationFragment(conversationId)
    if (fragment != null) intent.putExtra(MainActivity.EXTRA_FRAGMENT, fragment)
    val request =
      if (conversationId == null) {
        NotificationText.activityNotificationId(hub.id)
      } else {
        NotificationText.conversationNotificationId(hub.id, conversationId)
      }
    return PendingIntent.getActivity(
      context,
      request,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
  }

  private fun priority(kind: PushPayload.Kind): Int =
    when (kind) {
      PushPayload.Kind.APPROVAL -> NotificationCompat.PRIORITY_HIGH
      PushPayload.Kind.ROUTINE, PushPayload.Kind.MESSAGE, PushPayload.Kind.NOTE ->
        NotificationCompat.PRIORITY_DEFAULT
    }

  private fun post(tag: String, id: Int, notification: Notification) {
    // POST_NOTIFICATIONS can be revoked after a registration (AA-04): ask before showing,
    // so a revoked permission is a quiet skip rather than an exception per push.
    if (!manager.areNotificationsEnabled()) return
    try {
      manager.notify(tag, id, notification)
    } catch (_: SecurityException) {
      // The backstop: the answer raced the revoke; the notice is simply not shown.
    }
  }

  fun ensureChannels() {
    val system = context.getSystemService(NotificationManager::class.java) ?: return
    system.deleteNotificationChannel("routines")
    create(system, NotificationText.CHANNEL_MESSAGES, R.string.push_channel_messages, R.string.push_channel_messages_body, NotificationManager.IMPORTANCE_DEFAULT)
    create(system, NotificationText.CHANNEL_APPROVALS, R.string.push_channel_approvals, R.string.push_channel_approvals_body, NotificationManager.IMPORTANCE_HIGH)
    create(system, NotificationText.CHANNEL_ROUTINES, R.string.push_channel_routines, R.string.push_channel_routines_body, NotificationManager.IMPORTANCE_DEFAULT)
    create(system, NotificationText.CHANNEL_ACTIVITY, R.string.push_channel_activity, R.string.push_channel_activity_body, NotificationManager.IMPORTANCE_LOW)
  }

  private fun create(
    system: NotificationManager,
    id: String,
    name: Int,
    description: Int,
    importance: Int,
  ) {
    if (system.getNotificationChannel(id) != null) return
    system.createNotificationChannel(
      NotificationChannel(id, context.getString(name), importance).apply {
        setDescription(context.getString(description))
        if (importance <= NotificationManager.IMPORTANCE_LOW) setShowBadge(false)
      },
    )
  }
}
