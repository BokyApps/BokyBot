package dev.bokybot.app.ui.tasks

import dev.bokybot.app.protocol.Routine
import dev.bokybot.app.protocol.Task
import org.junit.Assert.assertEquals
import org.junit.Test

class TaskUiTest {
  private fun task(
    id: String,
    state: String,
    updatedAt: Long,
    lastRunStatus: String? = null,
    conversationId: String = "cnv_$id",
    scheduledAt: Long? = null,
    checkinAt: Long? = null,
  ) = Task(
    id = id,
    botId = "bot_boss",
    conversationId = conversationId,
    title = "Task $id",
    state = state,
    lastRunStatus = lastRunStatus,
    scheduledAt = scheduledAt,
    checkinAt = checkinAt,
    updatedAt = updatedAt,
  )

  @Test
  fun `partitions tasks into working and settled in web order`() {
    val tasks =
      listOf(
        task("t_old", "settled", updatedAt = 5L),
        task("t_run", "working", updatedAt = 10L, lastRunStatus = "running"),
        task("t_new", "working", updatedAt = 50L),
        task("t_attn", "working", updatedAt = 1L, lastRunStatus = "awaiting_approval"),
        task("t_queued", "working", updatedAt = 9L, lastRunStatus = "queued"),
        task("t_settled_new", "settled", updatedAt = 80L),
      )

    val buckets = partitionTasks(tasks)

    // Attention first, then running/queued (updatedAt desc), then idle.
    assertEquals(listOf("t_attn", "t_run", "t_queued", "t_new"), buckets.working.map { it.id })
    assertEquals(listOf("t_settled_new", "t_old"), buckets.settled.map { it.id })
  }

  @Test
  fun `attention conversations outrank running tasks`() {
    val tasks =
      listOf(
        task("t_attn", "working", updatedAt = 1L, conversationId = "cnv_attn"),
        task("t_run", "working", updatedAt = 99L, lastRunStatus = "running"),
      )
    val buckets = partitionTasks(tasks, attentionConversationIds = setOf("cnv_attn"))
    assertEquals(listOf("t_attn", "t_run"), buckets.working.map { it.id })
  }

  @Test
  fun `task status kind maps run and schedule states`() {
    val base = task("t", "working", updatedAt = 10L)

    assertEquals(TaskStatusKind.ATTENTION, taskStatusKind(base.copy(lastRunStatus = "awaiting_approval")))
    assertEquals(TaskStatusKind.RUNNING, taskStatusKind(base.copy(lastRunStatus = "running")))
    assertEquals(TaskStatusKind.RUNNING, taskStatusKind(base.copy(lastRunStatus = "queued")))
    assertEquals(TaskStatusKind.SUCCEEDED, taskStatusKind(base.copy(lastRunStatus = "succeeded")))
    assertEquals(TaskStatusKind.FAILED, taskStatusKind(base.copy(lastRunStatus = "failed")))
    assertEquals(TaskStatusKind.FAILED, taskStatusKind(base.copy(lastRunStatus = "cancelled")))
    assertEquals(TaskStatusKind.SCHEDULED, taskStatusKind(base.copy(scheduledAt = 99L), now = 1L))
    assertEquals(TaskStatusKind.IDLE, taskStatusKind(base))
    assertEquals(TaskStatusKind.ATTENTION, taskStatusKind(base, needsAttention = true))
  }

  @Test
  fun `orders routines by next run then paused newest first`() {
    val routines =
      listOf(
        Routine(
          id = "r_later",
          botId = "bot_boss",
          conversationId = "cnv_later",
          title = "Later",
          prompt = "p",
          cron = "0 9 * * *",
          enabled = true,
          nextRunAt = 200L,
          createdAt = 10L,
        ),
        Routine(
          id = "r_soon",
          botId = "bot_boss",
          conversationId = "cnv_soon",
          title = "Soon",
          prompt = "p",
          cron = "0 8 * * *",
          enabled = true,
          nextRunAt = 100L,
          createdAt = 5L,
        ),
        Routine(
          id = "r_paused_old",
          botId = "bot_boss",
          conversationId = "cnv_po",
          title = "Paused old",
          prompt = "p",
          cron = "0 7 * * *",
          enabled = false,
          nextRunAt = null,
          createdAt = 1L,
        ),
        Routine(
          id = "r_paused_new",
          botId = "bot_boss",
          conversationId = "cnv_pn",
          title = "Paused new",
          prompt = "p",
          cron = "0 6 * * *",
          enabled = false,
          nextRunAt = null,
          createdAt = 50L,
        ),
      )

    assertEquals(listOf("r_soon", "r_later", "r_paused_new", "r_paused_old"), orderRoutines(routines).map { it.id })
  }

  @Test
  fun `formats relative and next run times like the web`() {
    assertEquals("just now", formatRelativeTime(now = 10_000L, ts = 9_000L))
    assertEquals("5m ago", formatRelativeTime(now = 10_000L, ts = 10_000L - 5 * 60_000L))
    assertEquals("2h ago", formatRelativeTime(now = 10_000L, ts = 10_000L - 2 * 3_600_000L))
    assertEquals("3d ago", formatRelativeTime(now = 10_000L, ts = 10_000L - 3 * 86_400_000L))

    assertEquals("soon", formatNextRun(now = 10_000L, ts = 10_000L))
    assertEquals("in 5m", formatNextRun(now = 10_000L, ts = 10_000L + 5 * 60_000L))
    assertEquals("in 2h", formatNextRun(now = 10_000L, ts = 10_000L + 2 * 3_600_000L))
    assertEquals("in 1d", formatNextRun(now = 10_000L, ts = 10_000L + 86_400_000L))
  }

  @Test
  fun `humanizes common cron expressions`() {
    assertEquals("Every hour", humanCron("0 * * * *"))
    assertEquals("Every minute", humanCron("* * * * *"))
    assertEquals("Weekdays at midnight", humanCron("0 0 * * MON-FRI"))
    assertEquals("0 7 * * MON-FRI", humanCron("0 7 * * MON-FRI"))
  }
}
