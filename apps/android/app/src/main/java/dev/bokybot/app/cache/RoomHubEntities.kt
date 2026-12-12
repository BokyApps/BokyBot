package dev.bokybot.app.cache

import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey

/**
 * Room SQLite entities for per-Hub incremental state persistence.
 *
 * Notice there is intentionally NO `trace_steps` table: historical trace steps are fetched on
 * demand via `run.traceSteps` and held only in a bounded in-memory LRU.
 */

@Entity(tableName = "sync_meta")
data class SyncMetaEntity(
  @PrimaryKey val hubId: String,
  val lastSeq: Long,
  val userJson: String?,
  val primaryBotId: String?,
  val deletedConversationsJson: String,
  val lastReadJson: String,
  val hasMoreMessagesJson: String,
)

@Entity(
  tableName = "bots",
  primaryKeys = ["hubId", "botId"],
  indices = [Index(value = ["hubId", "position"])],
)
data class BotEntity(
  val hubId: String,
  val botId: String,
  val position: Int,
  val payloadJson: String,
)

@Entity(
  tableName = "devices",
  primaryKeys = ["hubId", "deviceId"],
  indices = [Index(value = ["hubId"])],
)
data class DeviceEntity(
  val hubId: String,
  val deviceId: String,
  val payloadJson: String,
)

@Entity(
  tableName = "tasks",
  primaryKeys = ["hubId", "taskId"],
  indices = [Index(value = ["hubId", "updatedAt"])],
)
data class TaskEntity(
  val hubId: String,
  val taskId: String,
  val updatedAt: Long,
  val payloadJson: String,
)

@Entity(
  tableName = "conversations",
  primaryKeys = ["hubId", "conversationId"],
  indices = [Index(value = ["hubId", "updatedAt"])],
)
data class ConversationEntity(
  val hubId: String,
  val conversationId: String,
  val updatedAt: Long,
  val payloadJson: String,
)

@Entity(
  tableName = "messages",
  primaryKeys = ["hubId", "messageId"],
  indices = [
    Index(value = ["hubId", "conversationId", "createdAt"]),
    Index(value = ["hubId"]),
  ],
)
data class MessageEntity(
  val hubId: String,
  val messageId: String,
  val conversationId: String,
  val createdAt: Long,
  val payloadJson: String,
)

@Entity(
  tableName = "runs",
  primaryKeys = ["hubId", "runId"],
  indices = [
    Index(value = ["hubId", "conversationId", "startedAt"]),
    Index(value = ["hubId"]),
  ],
)
data class RunEntity(
  val hubId: String,
  val runId: String,
  val conversationId: String,
  val startedAt: Long,
  val payloadJson: String,
)

@Entity(
  tableName = "approvals",
  primaryKeys = ["hubId", "approvalId"],
  indices = [Index(value = ["hubId", "conversationId"])],
)
data class ApprovalEntity(
  val hubId: String,
  val approvalId: String,
  val conversationId: String,
  val payloadJson: String,
)

@Entity(
  tableName = "secret_requests",
  primaryKeys = ["hubId", "requestId"],
  indices = [Index(value = ["hubId", "conversationId"])],
)
data class SecretRequestEntity(
  val hubId: String,
  val requestId: String,
  val conversationId: String,
  val payloadJson: String,
)
