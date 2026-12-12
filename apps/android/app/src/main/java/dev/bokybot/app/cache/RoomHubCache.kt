package dev.bokybot.app.cache

import android.content.Context
import dev.bokybot.app.core.Ids
import dev.bokybot.app.protocol.Approval
import dev.bokybot.app.protocol.Bot
import dev.bokybot.app.protocol.Conversation
import dev.bokybot.app.protocol.Device
import dev.bokybot.app.protocol.Message
import dev.bokybot.app.protocol.RpcFrameCodec
import dev.bokybot.app.protocol.Run
import dev.bokybot.app.protocol.SecretRequest
import dev.bokybot.app.protocol.Task
import dev.bokybot.app.protocol.User
import dev.bokybot.app.state.HubCacheDelta
import dev.bokybot.app.state.HubState
import dev.bokybot.app.state.HubStateReducer
import java.io.File
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer

/**
 * Room-backed SQLite [HubCache] supporting atomic bootstrap replacement and incremental batched
 * delta transactions. Never persists historical `trace_steps` to disk.
 *
 * All operations are synchronous blocking SQLite calls and MUST be invoked off the main thread
 * (`Dispatchers.IO`).
 */
class RoomHubCache(
  private val dao: HubStateDao,
  private val legacyCacheDir: File? = null,
) : HubCache {
  private val json = RpcFrameCodec.JsonFormat
  private val stringListSer = ListSerializer(String.serializer())
  private val longMapSer = MapSerializer(String.serializer(), Long.serializer())
  private val boolMapSer = MapSerializer(String.serializer(), Boolean.serializer())

  companion object {
    fun create(context: Context): RoomHubCache {
      val db = BokyHubDatabase.create(context)
      return RoomHubCache(
        dao = db.hubStateDao(),
        legacyCacheDir = File(context.applicationContext.filesDir, "hub_cache"),
      )
    }
  }

  override fun load(hubId: String): HubSnapshot? =
    loadState(hubId)?.let { HubSnapshot.fromState(it) }

  override fun save(hubId: String, snapshot: HubSnapshot) {
    replaceAll(hubId, snapshot.toState())
  }

  override fun loadState(hubId: String): HubState? {
    if (!Ids.isHub(hubId)) return null
    return try {
      val meta = dao.getMeta(hubId) ?: return null
      val deleted =
        decodeOrNull(stringListSer, meta.deletedConversationsJson)
          ?.takeLast(HubStateReducer.MAX_TOMBSTONES)
          ?.toCollection(LinkedHashSet())
          ?: LinkedHashSet()
      val user = meta.userJson?.let { decodeOrNull(User.serializer(), it) }
      val readMap =
        decodeOrNull(longMapSer, meta.lastReadJson)
          ?.filterKeys { it !in deleted }
          ?: emptyMap()
      val hasMoreMap =
        decodeOrNull(boolMapSer, meta.hasMoreMessagesJson)
          ?.filter { (k, v) -> v && k !in deleted }
          ?: emptyMap()

      val bots = dao.getBots(hubId).mapNotNull { decodeOrNull(Bot.serializer(), it.payloadJson) }
      val devices = LinkedHashMap<String, Device>()
      for (row in dao.getDevices(hubId)) {
        decodeOrNull(Device.serializer(), row.payloadJson)?.let { devices[it.id] = it }
      }
      val tasks = LinkedHashMap<String, Task>()
      for (row in dao.getTasks(hubId)) {
        decodeOrNull(Task.serializer(), row.payloadJson)?.let { tasks[it.id] = it }
      }
      val conversations = LinkedHashMap<String, Conversation>()
      for (row in dao.getConversations(hubId)) {
        decodeOrNull(Conversation.serializer(), row.payloadJson)?.let { c ->
          if (c.id !in deleted) conversations[c.id] = c
        }
      }
      val messages = LinkedHashMap<String, MutableList<Message>>()
      for (row in dao.getMessages(hubId)) {
        decodeOrNull(Message.serializer(), row.payloadJson)?.let { m ->
          if (m.conversationId !in deleted) {
            messages.getOrPut(m.conversationId) { ArrayList() }.add(m)
          }
        }
      }
      for (list in messages.values) list.sortBy { it.createdAt }

      val runs = LinkedHashMap<String, Run>()
      val runIdsByConversation = LinkedHashMap<String, MutableList<String>>()
      for (row in dao.getRuns(hubId)) {
        decodeOrNull(Run.serializer(), row.payloadJson)?.let { r ->
          if (r.conversationId !in deleted) {
            runs[r.id] = r
            runIdsByConversation.getOrPut(r.conversationId) { ArrayList() }.add(r.id)
          }
        }
      }
      val approvals = LinkedHashMap<String, Approval>()
      for (row in dao.getApprovals(hubId)) {
        decodeOrNull(Approval.serializer(), row.payloadJson)?.let { a ->
          if (a.conversationId !in deleted) approvals[a.id] = a
        }
      }
      val secrets = LinkedHashMap<String, SecretRequest>()
      for (row in dao.getSecretRequests(hubId)) {
        decodeOrNull(SecretRequest.serializer(), row.payloadJson)?.let { s ->
          if (s.conversationId !in deleted) secrets[s.id] = s
        }
      }

      HubState(
        lastSeq = meta.lastSeq.coerceAtLeast(0L),
        user = user,
        bots = bots,
        primaryBotId = meta.primaryBotId,
        conversations = conversations,
        messages = messages,
        runs = runs,
        runIdsByConversation = runIdsByConversation,
        stepsByRun = emptyMap(),
        approvals = approvals,
        secretRequests = secrets,
        devices = devices,
        tasks = tasks,
        deletedConversations = deleted,
        lastReadAtByConversation = readMap,
        hasMoreMessagesByConversation = hasMoreMap,
      )
    } catch (_: Exception) {
      null
    }
  }

  override fun replaceAll(hubId: String, state: HubState) {
    if (!Ids.isHub(hubId)) return
    try {
      val meta = encodeMeta(hubId, state)
      val botRows =
        state.bots.mapIndexed { idx, bot ->
          BotEntity(
            hubId = hubId,
            botId = bot.id,
            position = idx,
            payloadJson = json.encodeToString(Bot.serializer(), bot),
          )
        }
      val deviceRows =
        state.devices.values.map { d ->
          DeviceEntity(hubId, d.id, json.encodeToString(Device.serializer(), d))
        }
      val taskRows =
        state.tasks.values.map { t ->
          TaskEntity(hubId, t.id, t.updatedAt, json.encodeToString(Task.serializer(), t))
        }
      val convRows =
        state.conversations.values.map { c ->
          ConversationEntity(hubId, c.id, c.updatedAt, json.encodeToString(Conversation.serializer(), c))
        }
      val msgRows =
        state.messages.values.flatMap { list ->
          list.map { m ->
            MessageEntity(
              hubId = hubId,
              messageId = m.id,
              conversationId = m.conversationId,
              createdAt = m.createdAt,
              payloadJson = json.encodeToString(Message.serializer(), m),
            )
          }
        }
      val runRows =
        state.runs.values.map { r ->
          RunEntity(
            hubId = hubId,
            runId = r.id,
            conversationId = r.conversationId,
            startedAt = r.startedAt,
            payloadJson = json.encodeToString(Run.serializer(), r),
          )
        }
      val approvalRows =
        state.approvals.values.map { a ->
          ApprovalEntity(
            hubId = hubId,
            approvalId = a.id,
            conversationId = a.conversationId,
            payloadJson = json.encodeToString(Approval.serializer(), a),
          )
        }
      val secretRows =
        state.secretRequests.values.map { s ->
          SecretRequestEntity(
            hubId = hubId,
            requestId = s.id,
            conversationId = s.conversationId,
            payloadJson = json.encodeToString(SecretRequest.serializer(), s),
          )
        }

      dao.replaceHub(
        hubId = hubId,
        meta = meta,
        bots = botRows,
        devices = deviceRows,
        tasks = taskRows,
        conversations = convRows,
        messages = msgRows,
        runs = runRows,
        approvals = approvalRows,
        secretRequests = secretRows,
      )
      deleteLegacyJsonFile(hubId)
    } catch (_: Exception) {
      // Best-effort cache persistence: never crash UI on SQLite failure.
    }
  }

  override fun applyDelta(hubId: String, delta: HubCacheDelta, state: HubState) {
    if (!Ids.isHub(hubId) || !delta.hasChanges) return
    try {
      val meta = encodeMeta(hubId, state)
      val botRows =
        if (delta.botsChanged) {
          state.bots.mapIndexed { idx, bot ->
            BotEntity(hubId, bot.id, idx, json.encodeToString(Bot.serializer(), bot))
          }
        } else {
          null
        }
      dao.applyIncremental(
        hubId = hubId,
        meta = meta,
        replaceBots = botRows,
        deletedConversationIds = delta.deletedConversationIds,
        upsertedConversations =
          delta.upsertedConversations.map { c ->
            ConversationEntity(hubId, c.id, c.updatedAt, json.encodeToString(Conversation.serializer(), c))
          },
        upsertedMessages =
          delta.upsertedMessages.map { m ->
            MessageEntity(
              hubId = hubId,
              messageId = m.id,
              conversationId = m.conversationId,
              createdAt = m.createdAt,
              payloadJson = json.encodeToString(Message.serializer(), m),
            )
          },
        upsertedRuns =
          delta.upsertedRuns.map { r ->
            RunEntity(
              hubId = hubId,
              runId = r.id,
              conversationId = r.conversationId,
              startedAt = r.startedAt,
              payloadJson = json.encodeToString(Run.serializer(), r),
            )
          },
        upsertedApprovals =
          delta.upsertedApprovals.map { a ->
            ApprovalEntity(
              hubId = hubId,
              approvalId = a.id,
              conversationId = a.conversationId,
              payloadJson = json.encodeToString(Approval.serializer(), a),
            )
          },
        upsertedSecretRequests =
          delta.upsertedSecretRequests.map { s ->
            SecretRequestEntity(
              hubId = hubId,
              requestId = s.id,
              conversationId = s.conversationId,
              payloadJson = json.encodeToString(SecretRequest.serializer(), s),
            )
          },
        upsertedDevices =
          delta.upsertedDevices.map { d ->
            DeviceEntity(hubId, d.id, json.encodeToString(Device.serializer(), d))
          },
        deletedDeviceIds = delta.deletedDeviceIds.toList(),
        upsertedTasks =
          delta.upsertedTasks.map { t ->
            TaskEntity(hubId, t.id, t.updatedAt, json.encodeToString(Task.serializer(), t))
          },
        deletedTaskIds = delta.deletedTaskIds.toList(),
      )
    } catch (_: Exception) {
      // Best-effort incremental write.
    }
  }

  override fun clear(hubId: String) {
    if (!Ids.isHub(hubId)) return
    try {
      dao.clearHub(hubId)
    } catch (_: Exception) {
      // Ignore.
    }
    deleteLegacyJsonFile(hubId)
  }

  private fun encodeMeta(hubId: String, state: HubState): SyncMetaEntity =
    SyncMetaEntity(
      hubId = hubId,
      lastSeq = state.lastSeq.coerceAtLeast(0L),
      userJson = state.user?.let { json.encodeToString(User.serializer(), it) },
      primaryBotId = state.primaryBotId,
      deletedConversationsJson =
        json.encodeToString(stringListSer, state.deletedConversations.toList()),
      lastReadJson = json.encodeToString(longMapSer, state.lastReadAtByConversation),
      hasMoreMessagesJson =
        json.encodeToString(
          boolMapSer,
          state.hasMoreMessagesByConversation.filterValues { it },
        ),
    )

  private fun <T> decodeOrNull(
    serializer: kotlinx.serialization.KSerializer<T>,
    raw: String,
  ): T? =
    try {
      json.decodeFromString(serializer, raw)
    } catch (_: Exception) {
      null
    }

  private fun deleteLegacyJsonFile(hubId: String) {
    val dir = legacyCacheDir ?: return
    if (!Ids.isPathSafe(hubId)) return
    try {
      val legacy = File(dir, "$hubId.json")
      if (legacy.parentFile == dir && legacy.isFile) {
        legacy.delete()
      }
    } catch (_: Exception) {
      // Ignore.
    }
  }
}
