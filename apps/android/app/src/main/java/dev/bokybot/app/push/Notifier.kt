package dev.bokybot.app.push

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Bundle
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import dev.bokybot.app.MainActivity
import dev.bokybot.app.PrefsKeyValue
import dev.bokybot.app.R
import dev.bokybot.app.core.Hub
import dev.bokybot.app.core.NotificationCancellation
import dev.bokybot.app.core.NotificationDeduplicator
import dev.bokybot.app.core.NotificationLineStore
import dev.bokybot.app.core.NotificationText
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
        activeNotifications()
          .filter { it.tag != null && it.channelId in NotificationText.ALERT_CHANNELS }
          .forEach { manager.cancel(it.tag, it.id) }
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

  /**
   * Clears chat/task/routine/error notifications for [conversationId] under [hub] (and forgets its
   * stored MessagingStyle lines). When [includeApprovals] is true (e.g. conversation deleted),
   * also cancels any active approval alerts tied to [conversationId]. Reconciles the group summary
   * afterwards so no empty summary notification ever lingers.
   */
  @Synchronized
  fun clearConversation(hub: Hub, conversationId: String?, includeApprovals: Boolean = false) {
    lines.clear(hub.id, conversationId)
    if (conversationId != null) {
      val ids =
        NotificationCancellation.idsForConversationClear(
          hub.id,
          conversationId,
          includeApprovals,
          activeNotifications(),
        )
      for (id in ids) {
        manager.cancel(hub.id, id)
      }
    }
    manager.cancel(hub.id, NotificationText.activityNotificationId(hub.id))
    reconcileGroupSummary(hub.id, hub.name)
  }

  /**
   * Clears a specific approval/secret/browser-help/desktop-help notification under [hub] without
   * touching unread chat messages or other pending approvals. Reconciles the group summary.
   */
  @Synchronized
  fun clearApproval(hub: Hub, approvalKey: String) {
    if (approvalKey.isBlank()) return
    val ids = NotificationCancellation.idsForApprovalClear(hub.id, approvalKey, activeNotifications())
    for (id in ids) {
      manager.cancel(hub.id, id)
    }
    reconcileGroupSummary(hub.id, hub.name)
  }

  /** Cancels any activity notification currently shown for [hubId]. */
  @Synchronized
  fun cancelActivity(hubId: String) {
    manager.cancel(hubId, NotificationText.activityNotificationId(hubId))
    if (NotificationCancellation.summaryDecision(hubId, activeNotifications()) ==
      NotificationCancellation.SummaryDecision.Cancel
    ) {
      manager.cancel(hubId, NotificationText.summaryNotificationId(hubId))
    }
  }

  /** Cancels every notification this Hub owns and forgets its lines (Hub removed or signed out). */
  @Synchronized
  fun cancelHub(hub: Hub) {
    val ids =
      NotificationCancellation.idsForHubCancel(
        hub.id,
        lines.conversations(hub.id),
        activeNotifications(),
      )
    for (id in ids) {
      manager.cancel(hub.id, id)
    }
    lines.clearHub(hub.id)
  }

  private fun showPreview(hub: Hub, preview: PushPayload.Preview, multipleHubs: Boolean) {
    val line = NotificationText.line(preview)
    val approval = preview.kind == PushPayload.Kind.APPROVAL
    val extras =
      Bundle().apply {
        preview.conversationId?.let { putString(NotificationText.EXTRA_CONVERSATION_ID, it) }
        putString(NotificationText.EXTRA_NOTIFICATION_KIND, if (approval) "approval" else "conversation")
        if (approval) {
          putString(NotificationText.EXTRA_APPROVAL_KEY, NotificationText.approvalKey(preview))
        }
      }
    val builder =
      if (approval) {
        val approvalKey = NotificationText.approvalKey(preview)
        NotificationCompat.Builder(context, NotificationText.channel(preview.kind))
          .setSmallIcon(R.drawable.ic_notification)
          .setContentTitle(line.sender)
          .setContentText(line.body)
          .setStyle(NotificationCompat.BigTextStyle().bigText(line.body))
          .setWhen(line.at)
          .setShowWhen(true)
          .setOnlyAlertOnce(false)
          .setAutoCancel(true)
          .setCategory(NotificationCompat.CATEGORY_REMINDER)
          .setPriority(NotificationCompat.PRIORITY_HIGH)
          .setGroup(NotificationText.groupKey(hub.id))
          .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
          .addExtras(extras)
          .setContentIntent(tap(hub, preview.conversationId, NotificationText.approvalNotificationId(hub.id, approvalKey)))
      } else {
        val kept = lines.append(hub.id, preview.conversationId, line)
        val user = Person.Builder().setName(context.getString(R.string.push_you)).build()
        val style =
          NotificationCompat.MessagingStyle(user)
            .setConversationTitle(NotificationText.conversationTitle(hub.name, multipleHubs))
        for (item in kept) {
          style.addMessage(item.body, item.at, Person.Builder().setName(item.sender).build())
        }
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
          .setCategory(NotificationCompat.CATEGORY_MESSAGE)
          .setPriority(priority(preview.kind))
          .setGroup(NotificationText.groupKey(hub.id))
          .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
          .addExtras(extras)
          .setContentIntent(tap(hub, preview.conversationId, NotificationText.conversationNotificationId(hub.id, preview.conversationId)))
      }
    // A real preview supersedes the content-free "New activity" notice for this Hub.
    manager.cancel(hub.id, NotificationText.activityNotificationId(hub.id))
    val notificationId =
      if (approval) {
        NotificationText.approvalNotificationId(hub.id, NotificationText.approvalKey(preview))
      } else {
        NotificationText.conversationNotificationId(hub.id, preview.conversationId)
      }
    post(hub.id, notificationId, builder.build())
    reconcileGroupSummary(hub.id, hub.name)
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
        .setGroup(NotificationText.groupKey(hub.id))
        .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
        .setContentIntent(tap(hub, null, NotificationText.activityNotificationId(hub.id)))
    post(hub.id, NotificationText.activityNotificationId(hub.id), builder.build())
    reconcileGroupSummary(hub.id, hub.name)
  }

  private fun reconcileGroupSummary(hubId: String, hubName: String?) {
    val summaryId = NotificationText.summaryNotificationId(hubId)
    when (val decision = NotificationCancellation.summaryDecision(hubId, activeNotifications())) {
      is NotificationCancellation.SummaryDecision.Show -> {
        val title = hubName?.takeIf { it.isNotBlank() } ?: context.getString(R.string.app_name)
        val summary =
          NotificationCompat.Builder(context, NotificationText.CHANNEL_MESSAGES)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText("${decision.childCount} notifications")
            .setGroup(NotificationText.groupKey(hubId))
            .setGroupSummary(true)
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
            .setAutoCancel(true)
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .build()
        post(hubId, summaryId, summary)
      }
      NotificationCancellation.SummaryDecision.Cancel -> {
        manager.cancel(hubId, summaryId)
      }
      NotificationCancellation.SummaryDecision.None -> Unit
    }
  }

  private fun activeNotifications(): List<NotificationCancellation.ActiveNotificationInfo> =
    try {
      context.getSystemService(NotificationManager::class.java)
        ?.activeNotifications
        ?.map { sbn ->
          val extras = sbn.notification.extras
          NotificationCancellation.ActiveNotificationInfo(
            tag = sbn.tag,
            id = sbn.id,
            channelId = sbn.notification.channelId,
            isGroupSummary = (sbn.notification.flags and Notification.FLAG_GROUP_SUMMARY) != 0,
            conversationId = extras?.getString(NotificationText.EXTRA_CONVERSATION_ID),
            approvalKey = extras?.getString(NotificationText.EXTRA_APPROVAL_KEY),
            kind = extras?.getString(NotificationText.EXTRA_NOTIFICATION_KIND),
          )
        }
        ?: emptyList()
    } catch (_: RuntimeException) {
      emptyList()
    }

  private fun tap(hub: Hub, conversationId: String?, requestCode: Int): PendingIntent {
    val intent =
      Intent(context, MainActivity::class.java)
        .putExtra(MainActivity.EXTRA_HUB_ID, hub.id)
        // MainActivity is singleTop: tapping a notification while already open routes via onNewIntent.
        .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    val fragment = NotificationText.conversationFragment(conversationId)
    if (fragment != null) intent.putExtra(MainActivity.EXTRA_FRAGMENT, fragment)
    return PendingIntent.getActivity(
      context,
      requestCode,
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
