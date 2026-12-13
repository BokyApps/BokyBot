package dev.bokybot.app.ui.tasks

import dev.bokybot.app.protocol.Routine
import dev.bokybot.app.protocol.Task

enum class TaskStatusKind {
  ATTENTION,
  RUNNING,
  SCHEDULED,
  SUCCEEDED,
  FAILED,
  IDLE,
}

data class TaskBuckets(
  val working: List<Task>,
  val settled: List<Task>,
)

/**
 * Mirrors `packages/ui/src/projects/TasksPanel.tsx`: Working and Settled are the only task
 * states, Working is sorted by attention/running tier then `updatedAt` desc, and Settled is
 * sorted purely by `updatedAt` desc. `attentionConversationIds` mark conversations with a
 * pending approval or secret request.
 */
fun partitionTasks(
  tasks: Collection<Task>,
  attentionConversationIds: Set<String> = emptySet(),
): TaskBuckets {
  val working = ArrayList<Task>()
  val settled = ArrayList<Task>()
  for (task in tasks) {
    if (task.state == "working") working.add(task) else settled.add(task)
  }

  fun tier(task: Task): Int {
    val status = task.lastRunStatus
    if (task.conversationId in attentionConversationIds || status == "awaiting_approval") return 0
    if (status == "running" || status == "queued") return 1
    return 2
  }

  working.sortWith(
    compareBy<Task> { tier(it) }
      .thenByDescending { it.updatedAt }
      .thenBy { it.id },
  )
  settled.sortWith(compareByDescending<Task> { it.updatedAt }.thenBy { it.id })
  return TaskBuckets(working, settled)
}

/**
 * Maps a task to the same status dot used by the web sidebar: attention, running, scheduled,
 * succeeded, failed, or idle.
 */
fun taskStatusKind(
  task: Task,
  now: Long = System.currentTimeMillis(),
  latestRunStatus: String? = null,
  needsAttention: Boolean = false,
): TaskStatusKind {
  val runStatus = latestRunStatus ?: task.lastRunStatus
  return when {
    needsAttention || runStatus == "awaiting_approval" -> TaskStatusKind.ATTENTION
    runStatus == "running" || runStatus == "queued" -> TaskStatusKind.RUNNING
    (task.scheduledAt != null && task.scheduledAt > now) ||
      (task.checkinAt != null && task.checkinAt > now) -> TaskStatusKind.SCHEDULED
    runStatus == "succeeded" -> TaskStatusKind.SUCCEEDED
    runStatus == "failed" || runStatus == "cancelled" -> TaskStatusKind.FAILED
    else -> TaskStatusKind.IDLE
  }
}

/**
 * Orders routines the way `routine.list` does on the Hub: enabled first by soonest `nextRunAt`,
 * then paused routines newest-created first. Mirrors `packages/hub/src/routines/repo.ts`.
 */
fun orderRoutines(routines: Collection<Routine>): List<Routine> =
  routines.sortedWith(
    compareBy<Routine> { if (it.nextRunAt == null) 1 else 0 }
      .thenBy { it.nextRunAt ?: Long.MAX_VALUE }
      .thenByDescending { it.createdAt }
      .thenBy { it.id },
  )

fun formatRelativeTime(ts: Long, now: Long = System.currentTimeMillis()): String {
  val diff = (now - ts).coerceAtLeast(0L)
  return when {
    diff < 60_000L -> "just now"
    diff < 3_600_000L -> "${diff / 60_000L}m ago"
    diff < 86_400_000L -> "${diff / 3_600_000L}h ago"
    else -> "${diff / 86_400_000L}d ago"
  }
}

fun formatNextRun(ts: Long, now: Long = System.currentTimeMillis()): String {
  val diff = ts - now
  return when {
    diff <= 60_000L -> "soon"
    diff < 3_600_000L -> "in ${((diff + 30_000L) / 60_000L)}m"
    diff < 86_400_000L -> "in ${((diff + 1_800_000L) / 3_600_000L)}h"
    else -> "in ${((diff + 43_200_000L) / 86_400_000L)}d"
  }
}

/**
 * Turns common 5-field cron expressions into a short human label, falling back to the raw cron
 * string for custom schedules.
 */
fun humanCron(cron: String): String =
  when (cron.trim()) {
    "0 * * * *" -> "Every hour"
    "* * * * *" -> "Every minute"
    "0 0 * * *" -> "Every day at midnight"
    "0 0 * * MON-FRI" -> "Weekdays at midnight"
    "0 9 * * *" -> "Every day at 9:00"
    else -> cron.trim()
  }
