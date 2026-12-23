package dev.bokybot.app.core

import dev.bokybot.app.core.NotificationCancellation.ActiveNotificationInfo
import dev.bokybot.app.core.NotificationCancellation.SummaryDecision
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class NotificationCancellationTest {
  private val hubA = "hub_alpha"
  private val hubB = "hub_beta"
  private val conv1 = "cnv_chuck01"
  private val conv2 = "cnv_alfred2"

  private val bgConnectionFgs =
    ActiveNotificationInfo(
      tag = null,
      id = 41002,
      channelId = "bokybot_hub_connection",
      isGroupSummary = false,
    )

  private val nodeFgs =
    ActiveNotificationInfo(
      tag = null,
      id = 41001,
      channelId = "bokybot_node_fgs",
      isGroupSummary = false,
    )

  @Test
  fun `deterministic ids separate conversations, approvals, activity, and summary`() {
    val convId = NotificationText.conversationNotificationId(hubA, conv1)
    val apr1Id = NotificationText.approvalNotificationId(hubA, "approval:apr_1")
    val apr2Id = NotificationText.approvalNotificationId(hubA, "approval:apr_2")
    val activityId = NotificationText.activityNotificationId(hubA)
    val summaryId = NotificationText.summaryNotificationId(hubA)

    assertEquals(convId, NotificationText.conversationNotificationId(hubA, conv1))
    assertEquals(apr1Id, NotificationText.approvalNotificationId(hubA, "approval:apr_1"))
    assertEquals(setOf(convId, apr1Id, apr2Id, activityId, summaryId).size, 5)
    assertNotEquals(NotificationText.groupKey(hubA), NotificationText.groupKey(hubB))
  }

  @Test
  fun `clearing a conversation cancels only its message notification and never touches foreground services or pending approvals`() {
    val conv1Id = NotificationText.conversationNotificationId(hubA, conv1)
    val conv2Id = NotificationText.conversationNotificationId(hubA, conv2)
    val apr1Id = NotificationText.approvalNotificationId(hubA, "approval:apr_1")
    val otherHubConv1Id = NotificationText.conversationNotificationId(hubB, conv1)

    val active =
      listOf(
        bgConnectionFgs,
        nodeFgs,
        ActiveNotificationInfo(hubA, conv1Id, NotificationText.CHANNEL_MESSAGES, false, conv1, null, "conversation"),
        ActiveNotificationInfo(hubA, conv2Id, NotificationText.CHANNEL_MESSAGES, false, conv2, null, "conversation"),
        ActiveNotificationInfo(hubA, apr1Id, NotificationText.CHANNEL_APPROVALS, false, conv1, "approval:apr_1", "approval"),
        ActiveNotificationInfo(hubB, otherHubConv1Id, NotificationText.CHANNEL_MESSAGES, false, conv1, null, "conversation"),
      )

    val toCancel = NotificationCancellation.idsForConversationClear(hubA, conv1, includeApprovals = false, active = active)
    assertEquals(setOf(conv1Id), toCancel)
    assertFalse(toCancel.contains(bgConnectionFgs.id))
    assertFalse(toCancel.contains(nodeFgs.id))
    assertFalse(toCancel.contains(conv2Id))
    assertFalse(toCancel.contains(apr1Id))
    assertFalse(toCancel.contains(otherHubConv1Id))

    // When includeApprovals is true (e.g. conversation deleted), approvals for that conversation also clear.
    val withApprovals =
      NotificationCancellation.idsForConversationClear(hubA, conv1, includeApprovals = true, active = active)
    assertEquals(setOf(conv1Id, apr1Id), withApprovals)
    assertFalse(withApprovals.contains(bgConnectionFgs.id))
    assertFalse(withApprovals.contains(conv2Id))
  }

  @Test
  fun `clearing an approval cancels only that exact approval key`() {
    val conv1Id = NotificationText.conversationNotificationId(hubA, conv1)
    val apr1Id = NotificationText.approvalNotificationId(hubA, "approval:apr_1")
    val apr2Id = NotificationText.approvalNotificationId(hubA, "approval:apr_2")

    val active =
      listOf(
        bgConnectionFgs,
        ActiveNotificationInfo(hubA, conv1Id, NotificationText.CHANNEL_MESSAGES, false, conv1, null, "conversation"),
        ActiveNotificationInfo(hubA, apr1Id, NotificationText.CHANNEL_APPROVALS, false, conv1, "approval:apr_1", "approval"),
        ActiveNotificationInfo(hubA, apr2Id, NotificationText.CHANNEL_APPROVALS, false, conv1, "approval:apr_2", "approval"),
      )

    val toCancel = NotificationCancellation.idsForApprovalClear(hubA, "approval:apr_1", active)
    assertEquals(setOf(apr1Id), toCancel)
    assertFalse(toCancel.contains(conv1Id))
    assertFalse(toCancel.contains(apr2Id))
    assertFalse(toCancel.contains(bgConnectionFgs.id))
  }

  @Test
  fun `group summary shows for two or more alert children and cancels when dropping below two without counting foreground services`() {
    val conv1Id = NotificationText.conversationNotificationId(hubA, conv1)
    val conv2Id = NotificationText.conversationNotificationId(hubA, conv2)
    val summaryId = NotificationText.summaryNotificationId(hubA)

    // Two foreground services + 1 chat alert => NOT enough children for summary!
    val oneAlert =
      listOf(
        bgConnectionFgs,
        nodeFgs,
        ActiveNotificationInfo(hubA, conv1Id, NotificationText.CHANNEL_MESSAGES, false, conv1),
      )
    assertEquals(SummaryDecision.None, NotificationCancellation.summaryDecision(hubA, oneAlert))

    // Two chat alerts => show summary with childCount = 2.
    val twoAlerts =
      oneAlert + ActiveNotificationInfo(hubA, conv2Id, NotificationText.CHANNEL_MESSAGES, false, conv2)
    assertEquals(SummaryDecision.Show(2), NotificationCancellation.summaryDecision(hubA, twoAlerts))

    // After clearing one chat alert while summary is still showing => cancel summary (no ghost summary!).
    val oneAlertWithGhostSummary =
      oneAlert + ActiveNotificationInfo(hubA, summaryId, NotificationText.CHANNEL_MESSAGES, true)
    assertEquals(SummaryDecision.Cancel, NotificationCancellation.summaryDecision(hubA, oneAlertWithGhostSummary))

    // After clearing the last alert while summary is still showing => cancel summary.
    val zeroAlertsWithGhostSummary =
      listOf(
        bgConnectionFgs,
        nodeFgs,
        ActiveNotificationInfo(hubA, summaryId, NotificationText.CHANNEL_MESSAGES, true),
      )
    assertEquals(SummaryDecision.Cancel, NotificationCancellation.summaryDecision(hubA, zeroAlertsWithGhostSummary))
  }

  @Test
  fun `cancelHub clears all alerts and summary for that hub while keeping foreground services and other hubs untouched`() {
    val conv1Id = NotificationText.conversationNotificationId(hubA, conv1)
    val apr1Id = NotificationText.approvalNotificationId(hubA, "approval:apr_1")
    val summaryId = NotificationText.summaryNotificationId(hubA)
    val otherHubId = NotificationText.conversationNotificationId(hubB, conv1)

    val active =
      listOf(
        bgConnectionFgs,
        nodeFgs,
        ActiveNotificationInfo(hubA, conv1Id, NotificationText.CHANNEL_MESSAGES, false, conv1),
        ActiveNotificationInfo(hubA, apr1Id, NotificationText.CHANNEL_APPROVALS, false, conv1, "approval:apr_1"),
        ActiveNotificationInfo(hubA, summaryId, NotificationText.CHANNEL_MESSAGES, true),
        ActiveNotificationInfo(hubB, otherHubId, NotificationText.CHANNEL_MESSAGES, false, conv1),
      )

    val ids = NotificationCancellation.idsForHubCancel(hubA, listOf(conv1), active)
    assertTrue(ids.contains(conv1Id))
    assertTrue(ids.contains(apr1Id))
    assertTrue(ids.contains(summaryId))
    assertTrue(ids.contains(NotificationText.activityNotificationId(hubA)))
    assertFalse(ids.contains(bgConnectionFgs.id))
    assertFalse(ids.contains(nodeFgs.id))
    assertFalse(ids.contains(otherHubId))
  }
}
