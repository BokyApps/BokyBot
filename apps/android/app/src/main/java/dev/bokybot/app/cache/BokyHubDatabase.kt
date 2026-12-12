package dev.bokybot.app.cache

import android.content.Context
import androidx.room.Dao
import androidx.room.Database
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.Transaction

@Dao
interface HubStateDao {
  // ── Reads ─────────────────────────────────────────────────────────────────────

  @Query("SELECT * FROM sync_meta WHERE hubId = :hubId LIMIT 1")
  fun getMeta(hubId: String): SyncMetaEntity?

  @Query("SELECT * FROM bots WHERE hubId = :hubId ORDER BY position ASC")
  fun getBots(hubId: String): List<BotEntity>

  @Query("SELECT * FROM devices WHERE hubId = :hubId")
  fun getDevices(hubId: String): List<DeviceEntity>

  @Query("SELECT * FROM tasks WHERE hubId = :hubId ORDER BY updatedAt DESC")
  fun getTasks(hubId: String): List<TaskEntity>

  @Query("SELECT * FROM conversations WHERE hubId = :hubId ORDER BY updatedAt DESC")
  fun getConversations(hubId: String): List<ConversationEntity>

  @Query("SELECT * FROM messages WHERE hubId = :hubId ORDER BY conversationId ASC, createdAt ASC")
  fun getMessages(hubId: String): List<MessageEntity>

  @Query("SELECT * FROM runs WHERE hubId = :hubId ORDER BY startedAt ASC")
  fun getRuns(hubId: String): List<RunEntity>

  @Query("SELECT * FROM approvals WHERE hubId = :hubId")
  fun getApprovals(hubId: String): List<ApprovalEntity>

  @Query("SELECT * FROM secret_requests WHERE hubId = :hubId")
  fun getSecretRequests(hubId: String): List<SecretRequestEntity>

  // ── Writes ────────────────────────────────────────────────────────────────────

  @Insert(onConflict = OnConflictStrategy.REPLACE)
  fun upsertMeta(meta: SyncMetaEntity)

  @Insert(onConflict = OnConflictStrategy.REPLACE)
  fun upsertBots(bots: List<BotEntity>)

  @Query("DELETE FROM bots WHERE hubId = :hubId")
  fun deleteBotsForHub(hubId: String)

  @Insert(onConflict = OnConflictStrategy.REPLACE)
  fun upsertDevices(devices: List<DeviceEntity>)

  @Query("DELETE FROM devices WHERE hubId = :hubId AND deviceId IN (:ids)")
  fun deleteDevicesByIds(hubId: String, ids: List<String>)

  @Query("DELETE FROM devices WHERE hubId = :hubId")
  fun deleteDevicesForHub(hubId: String)

  @Insert(onConflict = OnConflictStrategy.REPLACE)
  fun upsertTasks(tasks: List<TaskEntity>)

  @Query("DELETE FROM tasks WHERE hubId = :hubId AND taskId IN (:ids)")
  fun deleteTasksByIds(hubId: String, ids: List<String>)

  @Query("DELETE FROM tasks WHERE hubId = :hubId")
  fun deleteTasksForHub(hubId: String)

  @Insert(onConflict = OnConflictStrategy.REPLACE)
  fun upsertConversations(conversations: List<ConversationEntity>)

  @Query("DELETE FROM conversations WHERE hubId = :hubId AND conversationId = :conversationId")
  fun deleteConversation(hubId: String, conversationId: String)

  @Query("DELETE FROM conversations WHERE hubId = :hubId")
  fun deleteConversationsForHub(hubId: String)

  @Insert(onConflict = OnConflictStrategy.REPLACE)
  fun upsertMessages(messages: List<MessageEntity>)

  @Query("DELETE FROM messages WHERE hubId = :hubId AND conversationId = :conversationId")
  fun deleteMessagesForConversation(hubId: String, conversationId: String)

  @Query("DELETE FROM messages WHERE hubId = :hubId")
  fun deleteMessagesForHub(hubId: String)

  @Insert(onConflict = OnConflictStrategy.REPLACE)
  fun upsertRuns(runs: List<RunEntity>)

  @Query("DELETE FROM runs WHERE hubId = :hubId AND conversationId = :conversationId")
  fun deleteRunsForConversation(hubId: String, conversationId: String)

  @Query("DELETE FROM runs WHERE hubId = :hubId")
  fun deleteRunsForHub(hubId: String)

  @Insert(onConflict = OnConflictStrategy.REPLACE)
  fun upsertApprovals(approvals: List<ApprovalEntity>)

  @Query("DELETE FROM approvals WHERE hubId = :hubId AND conversationId = :conversationId")
  fun deleteApprovalsForConversation(hubId: String, conversationId: String)

  @Query("DELETE FROM approvals WHERE hubId = :hubId")
  fun deleteApprovalsForHub(hubId: String)

  @Insert(onConflict = OnConflictStrategy.REPLACE)
  fun upsertSecretRequests(requests: List<SecretRequestEntity>)

  @Query("DELETE FROM secret_requests WHERE hubId = :hubId AND conversationId = :conversationId")
  fun deleteSecretRequestsForConversation(hubId: String, conversationId: String)

  @Query("DELETE FROM secret_requests WHERE hubId = :hubId")
  fun deleteSecretRequestsForHub(hubId: String)

  @Query("DELETE FROM sync_meta WHERE hubId = :hubId")
  fun deleteMetaForHub(hubId: String)

  // ── Transactional Compound Operations ─────────────────────────────────────────

  @Transaction
  fun clearHub(hubId: String) {
    deleteSecretRequestsForHub(hubId)
    deleteApprovalsForHub(hubId)
    deleteRunsForHub(hubId)
    deleteMessagesForHub(hubId)
    deleteConversationsForHub(hubId)
    deleteTasksForHub(hubId)
    deleteDevicesForHub(hubId)
    deleteBotsForHub(hubId)
    deleteMetaForHub(hubId)
  }

  @Transaction
  fun replaceHub(
    hubId: String,
    meta: SyncMetaEntity,
    bots: List<BotEntity>,
    devices: List<DeviceEntity>,
    tasks: List<TaskEntity>,
    conversations: List<ConversationEntity>,
    messages: List<MessageEntity>,
    runs: List<RunEntity>,
    approvals: List<ApprovalEntity>,
    secretRequests: List<SecretRequestEntity>,
  ) {
    clearHub(hubId)
    upsertMeta(meta)
    if (bots.isNotEmpty()) upsertBots(bots)
    if (devices.isNotEmpty()) upsertDevices(devices)
    if (tasks.isNotEmpty()) upsertTasks(tasks)
    if (conversations.isNotEmpty()) upsertConversations(conversations)
    if (messages.isNotEmpty()) upsertMessages(messages)
    if (runs.isNotEmpty()) upsertRuns(runs)
    if (approvals.isNotEmpty()) upsertApprovals(approvals)
    if (secretRequests.isNotEmpty()) upsertSecretRequests(secretRequests)
  }

  @Transaction
  fun applyIncremental(
    hubId: String,
    meta: SyncMetaEntity?,
    replaceBots: List<BotEntity>?,
    deletedConversationIds: Set<String>,
    upsertedConversations: List<ConversationEntity>,
    upsertedMessages: List<MessageEntity>,
    upsertedRuns: List<RunEntity>,
    upsertedApprovals: List<ApprovalEntity>,
    upsertedSecretRequests: List<SecretRequestEntity>,
    upsertedDevices: List<DeviceEntity>,
    deletedDeviceIds: List<String>,
    upsertedTasks: List<TaskEntity>,
    deletedTaskIds: List<String>,
  ) {
    for (cid in deletedConversationIds) {
      deleteSecretRequestsForConversation(hubId, cid)
      deleteApprovalsForConversation(hubId, cid)
      deleteRunsForConversation(hubId, cid)
      deleteMessagesForConversation(hubId, cid)
      deleteConversation(hubId, cid)
    }
    if (replaceBots != null) {
      deleteBotsForHub(hubId)
      if (replaceBots.isNotEmpty()) upsertBots(replaceBots)
    }
    if (deletedDeviceIds.isNotEmpty()) deleteDevicesByIds(hubId, deletedDeviceIds)
    if (upsertedDevices.isNotEmpty()) upsertDevices(upsertedDevices)
    if (deletedTaskIds.isNotEmpty()) deleteTasksByIds(hubId, deletedTaskIds)
    if (upsertedTasks.isNotEmpty()) upsertTasks(upsertedTasks)
    if (upsertedConversations.isNotEmpty()) upsertConversations(upsertedConversations)
    if (upsertedMessages.isNotEmpty()) upsertMessages(upsertedMessages)
    if (upsertedRuns.isNotEmpty()) upsertRuns(upsertedRuns)
    if (upsertedApprovals.isNotEmpty()) upsertApprovals(upsertedApprovals)
    if (upsertedSecretRequests.isNotEmpty()) upsertSecretRequests(upsertedSecretRequests)
    if (meta != null) upsertMeta(meta)
  }
}

@Database(
  entities = [
    SyncMetaEntity::class,
    BotEntity::class,
    DeviceEntity::class,
    TaskEntity::class,
    ConversationEntity::class,
    MessageEntity::class,
    RunEntity::class,
    ApprovalEntity::class,
    SecretRequestEntity::class,
  ],
  version = 1,
  exportSchema = false,
)
abstract class BokyHubDatabase : RoomDatabase() {
  abstract fun hubStateDao(): HubStateDao

  companion object {
    const val DB_NAME = "bokybot_hub_state.db"

    fun create(context: Context): BokyHubDatabase =
      Room.databaseBuilder(context.applicationContext, BokyHubDatabase::class.java, DB_NAME)
        .fallbackToDestructiveMigration(dropAllTables = true)
        .build()
  }
}
