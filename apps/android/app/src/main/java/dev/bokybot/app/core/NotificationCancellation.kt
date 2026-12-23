package dev.bokybot.app.core

/**
 * Pure, JVM-testable notification cancellation & group-summary planner for [Notifier].
 *
 * Guarantees:
 * - Never touches notifications with `tag == null` or non-alert channels (so persistent
 *   foreground services like `HubConnectionService` and `NodeForegroundService` are always safe).
 * - Never touches notifications belonging to a different Hub (`it.tag != hubId`).
 * - Cancels the group summary whenever fewer than 2 child alert notifications remain so no
 *   empty ghost summary ever lingers in the Android shade.
 */
object NotificationCancellation {
  data class ActiveNotificationInfo(
    val tag: String?,
    val id: Int,
    val channelId: String?,
    val isGroupSummary: Boolean,
    val conversationId: String? = null,
    val approvalKey: String? = null,
    val kind: String? = null,
  )

  sealed interface SummaryDecision {
    data class Show(val childCount: Int) : SummaryDecision

    data object Cancel : SummaryDecision

    data object None : SummaryDecision
  }

  /**
   * Decides whether a Hub's alert group summary should be shown/updated, cancelled, or left alone.
   * Only alert-channel notifications tagged with [hubId] are counted; ongoing service notifications
   * (`tag == null`, `bokybot_hub_connection`, `bokybot_node_fgs`) are always ignored.
   */
  fun summaryDecision(
    hubId: String,
    active: List<ActiveNotificationInfo>,
  ): SummaryDecision {
    val summaryId = NotificationText.summaryNotificationId(hubId)
    val hubAlerts = active.filter { isHubAlert(hubId, it) }
    val hasSummary = hubAlerts.any { it.id == summaryId || it.isGroupSummary }
    val childCount = hubAlerts.count { it.id != summaryId && !it.isGroupSummary }
    return when {
      childCount >= 2 -> SummaryDecision.Show(childCount)
      hasSummary -> SummaryDecision.Cancel
      else -> SummaryDecision.None
    }
  }

  /**
   * Returns every notification id under [hubId] to cancel when clearing a conversation.
   * Always cancels the deterministic conversation notification id; when [includeApprovals] is true
   * (e.g. conversation deleted), also cancels active approval alerts tied to [conversationId].
   */
  fun idsForConversationClear(
    hubId: String,
    conversationId: String,
    includeApprovals: Boolean,
    active: List<ActiveNotificationInfo>,
  ): Set<Int> {
    val summaryId = NotificationText.summaryNotificationId(hubId)
    val ids = LinkedHashSet<Int>()
    ids.add(NotificationText.conversationNotificationId(hubId, conversationId))
    for (item in active) {
      if (!isHubAlert(hubId, item)) continue
      if (item.id == summaryId || item.isGroupSummary) continue
      if (item.conversationId != conversationId) continue
      val isApproval = item.channelId == NotificationText.CHANNEL_APPROVALS || item.kind == "approval"
      if (!isApproval || includeApprovals) {
        ids.add(item.id)
      }
    }
    return ids
  }

  /**
   * Returns every notification id under [hubId] to cancel when resolving an approval/secret/help item.
   */
  fun idsForApprovalClear(
    hubId: String,
    approvalKey: String,
    active: List<ActiveNotificationInfo>,
  ): Set<Int> {
    val summaryId = NotificationText.summaryNotificationId(hubId)
    val ids = LinkedHashSet<Int>()
    ids.add(NotificationText.approvalNotificationId(hubId, approvalKey))
    for (item in active) {
      if (!isHubAlert(hubId, item)) continue
      if (item.id == summaryId || item.isGroupSummary) continue
      if (item.approvalKey == approvalKey) {
        ids.add(item.id)
      }
    }
    return ids
  }

  /**
   * Returns every notification id under [hubId] to cancel when a Hub is removed or signed out.
   * Never returns ids for `tag == null` or other Hubs.
   */
  fun idsForHubCancel(
    hubId: String,
    storedConversations: List<String?>,
    active: List<ActiveNotificationInfo>,
  ): Set<Int> {
    val ids = LinkedHashSet<Int>()
    for (conversationId in storedConversations) {
      ids.add(NotificationText.conversationNotificationId(hubId, conversationId))
    }
    ids.add(NotificationText.activityNotificationId(hubId))
    ids.add(NotificationText.summaryNotificationId(hubId))
    for (item in active) {
      if (isHubAlert(hubId, item)) {
        ids.add(item.id)
      }
    }
    return ids
  }

  fun isHubAlert(hubId: String, item: ActiveNotificationInfo): Boolean {
    if (item.tag != hubId) return false
    val channel = item.channelId ?: return false
    return channel in NotificationText.ALERT_CHANNELS
  }
}
