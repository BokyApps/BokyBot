package dev.bokybot.app.cache

import dev.bokybot.app.protocol.Approval
import dev.bokybot.app.protocol.Bot
import dev.bokybot.app.protocol.Conversation
import dev.bokybot.app.protocol.Device
import dev.bokybot.app.protocol.Message
import dev.bokybot.app.protocol.Run
import dev.bokybot.app.protocol.SecretRequest
import dev.bokybot.app.protocol.SecretUse
import dev.bokybot.app.protocol.Task
import dev.bokybot.app.protocol.TraceStep
import dev.bokybot.app.protocol.User
import dev.bokybot.app.state.HubCacheDelta
import dev.bokybot.app.state.HubState
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RoomHubCacheTest {
  private val hubA = "0123456789abcdef"
  private val hubB = "fedcba9876543210"

  private class FakeHubStateDao : HubStateDao {
    val metas = LinkedHashMap<String, SyncMetaEntity>()
    val bots = LinkedHashMap<Pair<String, String>, BotEntity>()
    val devices = LinkedHashMap<Pair<String, String>, DeviceEntity>()
    val tasks = LinkedHashMap<Pair<String, String>, TaskEntity>()
    val conversations = LinkedHashMap<Pair<String, String>, ConversationEntity>()
    val messages = LinkedHashMap<Pair<String, String>, MessageEntity>()
    val runs = LinkedHashMap<Pair<String, String>, RunEntity>()
    val approvals = LinkedHashMap<Pair<String, String>, ApprovalEntity>()
    val secrets = LinkedHashMap<Pair<String, String>, SecretRequestEntity>()

    var replaceCalls = 0
    var incrementalCalls = 0

    override fun getMeta(hubId: String): SyncMetaEntity? = metas[hubId]

    override fun getBots(hubId: String): List<BotEntity> =
      bots.values.filter { it.hubId == hubId }.sortedBy { it.position }

    override fun getDevices(hubId: String): List<DeviceEntity> =
      devices.values.filter { it.hubId == hubId }

    override fun getTasks(hubId: String): List<TaskEntity> =
      tasks.values.filter { it.hubId == hubId }.sortedByDescending { it.updatedAt }

    override fun getConversations(hubId: String): List<ConversationEntity> =
      conversations.values.filter { it.hubId == hubId }.sortedByDescending { it.updatedAt }

    override fun getMessages(hubId: String): List<MessageEntity> =
      messages.values.filter { it.hubId == hubId }.sortedWith(compareBy({ it.conversationId }, { it.createdAt }))

    override fun getRuns(hubId: String): List<RunEntity> =
      runs.values.filter { it.hubId == hubId }.sortedBy { it.startedAt }

    override fun getApprovals(hubId: String): List<ApprovalEntity> =
      approvals.values.filter { it.hubId == hubId }

    override fun getSecretRequests(hubId: String): List<SecretRequestEntity> =
      secrets.values.filter { it.hubId == hubId }

    override fun upsertMeta(meta: SyncMetaEntity) {
      metas[meta.hubId] = meta
    }

    override fun upsertBots(bots: List<BotEntity>) {
      for (b in bots) this.bots[b.hubId to b.botId] = b
    }

    override fun deleteBotsForHub(hubId: String) {
      bots.keys.removeAll { it.first == hubId }
    }

    override fun upsertDevices(devices: List<DeviceEntity>) {
      for (d in devices) this.devices[d.hubId to d.deviceId] = d
    }

    override fun deleteDevicesByIds(hubId: String, ids: List<String>) {
      for (id in ids) devices.remove(hubId to id)
    }

    override fun deleteDevicesForHub(hubId: String) {
      devices.keys.removeAll { it.first == hubId }
    }

    override fun upsertTasks(tasks: List<TaskEntity>) {
      for (t in tasks) this.tasks[t.hubId to t.taskId] = t
    }

    override fun deleteTasksByIds(hubId: String, ids: List<String>) {
      for (id in ids) tasks.remove(hubId to id)
    }

    override fun deleteTasksForHub(hubId: String) {
      tasks.keys.removeAll { it.first == hubId }
    }

    override fun upsertConversations(conversations: List<ConversationEntity>) {
      for (c in conversations) this.conversations[c.hubId to c.conversationId] = c
    }

    override fun deleteConversation(hubId: String, conversationId: String) {
      conversations.remove(hubId to conversationId)
    }

    override fun deleteConversationsForHub(hubId: String) {
      conversations.keys.removeAll { it.first == hubId }
    }

    override fun upsertMessages(messages: List<MessageEntity>) {
      for (m in messages) this.messages[m.hubId to m.messageId] = m
    }

    override fun deleteMessagesForConversation(hubId: String, conversationId: String) {
      messages.entries.removeAll { it.key.first == hubId && it.value.conversationId == conversationId }
    }

    override fun deleteMessagesForHub(hubId: String) {
      messages.keys.removeAll { it.first == hubId }
    }

    override fun upsertRuns(runs: List<RunEntity>) {
      for (r in runs) this.runs[r.hubId to r.runId] = r
    }

    override fun deleteRunsForConversation(hubId: String, conversationId: String) {
      runs.entries.removeAll { it.key.first == hubId && it.value.conversationId == conversationId }
    }

    override fun deleteRunsForHub(hubId: String) {
      runs.keys.removeAll { it.first == hubId }
    }

    override fun upsertApprovals(approvals: List<ApprovalEntity>) {
      for (a in approvals) this.approvals[a.hubId to a.approvalId] = a
    }

    override fun deleteApprovalsForConversation(hubId: String, conversationId: String) {
      approvals.entries.removeAll { it.key.first == hubId && it.value.conversationId == conversationId }
    }

    override fun deleteApprovalsForHub(hubId: String) {
      approvals.keys.removeAll { it.first == hubId }
    }

    override fun upsertSecretRequests(requests: List<SecretRequestEntity>) {
      for (s in requests) this.secrets[s.hubId to s.requestId] = s
    }

    override fun deleteSecretRequestsForConversation(hubId: String, conversationId: String) {
      secrets.entries.removeAll { it.key.first == hubId && it.value.conversationId == conversationId }
    }

    override fun deleteSecretRequestsForHub(hubId: String) {
      secrets.keys.removeAll { it.first == hubId }
    }

    override fun deleteMetaForHub(hubId: String) {
      metas.remove(hubId)
    }

    override fun replaceHub(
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
      replaceCalls++
      super.replaceHub(
        hubId,
        meta,
        bots,
        devices,
        tasks,
        conversations,
        messages,
        runs,
        approvals,
        secretRequests,
      )
    }

    override fun applyIncremental(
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
      incrementalCalls++
      super.applyIncremental(
        hubId,
        meta,
        replaceBots,
        deletedConversationIds,
        upsertedConversations,
        upsertedMessages,
        upsertedRuns,
        upsertedApprovals,
        upsertedSecretRequests,
        upsertedDevices,
        deletedDeviceIds,
        upsertedTasks,
        deletedTaskIds,
      )
    }
  }

  @Test
  fun replaceAllAndLoadStateRoundTripsWithoutPersistingTraceSteps() {
    val dao = FakeHubStateDao()
    val tmpDir = createTempDir(prefix = "boky_legacy_cache")
    val legacyFile = File(tmpDir, "$hubA.json").apply { writeText("{\"legacy\":true}") }
    val cache = RoomHubCache(dao, legacyCacheDir = tmpDir)

    val conv = Conversation(id = "cnv_1", botId = "bot_1", title = "Main", kind = "main", updatedAt = 500L)
    val msg = Message(id = "msg_1", conversationId = "cnv_1", role = "assistant", text = "hi", runId = "run_1", createdAt = 200L)
    val run = Run(id = "run_1", conversationId = "cnv_1", botId = "bot_1", status = "succeeded", startedAt = 150L)
    val trace = TraceStep(id = "stp_1", runId = "run_1", conversationId = "cnv_1", index = 0, kind = "reasoning", text = "secret thoughts")
    val bot = Bot(id = "bot_1", name = "Coder")
    val dev = Device(id = "dev_1", name = "Hilda", status = "online")
    val task = Task(id = "tsk_1", botId = "bot_1", conversationId = "cnv_1", title = "Build", state = "working", updatedAt = 400L)
    val approval = Approval(id = "apr_1", runId = "run_1", conversationId = "cnv_1", callId = "cll_1", tool = "shell", risk = "exec", summary = "ls", argsHash = "h", status = "pending")
    val secretReq = SecretRequest(id = "srq_1", botId = "bot_1", runId = "run_1", conversationId = "cnv_1", callId = "cll_2", label = "Key", use = SecretUse.Http("example.com"), status = "pending")

    val state =
      HubState(
        lastSeq = 42L,
        user = User(id = "usr_1", displayName = "Sarel", role = "owner"),
        bots = listOf(bot),
        primaryBotId = "bot_1",
        conversations = mapOf(conv.id to conv),
        messages = mapOf(conv.id to listOf(msg)),
        runs = mapOf(run.id to run),
        runIdsByConversation = mapOf(conv.id to listOf(run.id)),
        stepsByRun = mapOf(run.id to listOf(trace)),
        approvals = mapOf(approval.id to approval),
        secretRequests = mapOf(secretReq.id to secretReq),
        devices = mapOf(dev.id to dev),
        tasks = mapOf(task.id to task),
        lastReadAtByConversation = mapOf(conv.id to 200L),
        hasMoreMessagesByConversation = mapOf(conv.id to true),
      )

    cache.replaceAll(hubA, state)
    assertEquals(1, dao.replaceCalls)
    assertTrue("Legacy JSON file should be removed", !legacyFile.exists())

    val loaded = cache.loadState(hubA)
    assertNotNull(loaded)
    assertEquals(42L, loaded!!.lastSeq)
    assertEquals("Sarel", loaded.user?.displayName)
    assertEquals("bot_1", loaded.primaryBotId)
    assertEquals(listOf(bot), loaded.bots)
    assertEquals(listOf(msg), loaded.messages[conv.id])
    assertEquals(run, loaded.runs[run.id])
    assertEquals(dev, loaded.devices[dev.id])
    assertEquals(task, loaded.tasks[task.id])
    assertEquals(approval, loaded.approvals[approval.id])
    assertEquals(secretReq, loaded.secretRequests[secretReq.id])
    assertEquals(true, loaded.hasMoreMessagesByConversation[conv.id])
    assertEquals(200L, loaded.lastReadAtByConversation[conv.id])
    // Historical trace steps MUST NOT be persisted!
    assertTrue(loaded.stepsByRun.isEmpty())

    // Multi-hub isolation: hubB has no rows.
    assertNull(cache.loadState(hubB))
    tmpDir.deleteRecursively()
  }

  @Test
  fun applyDeltaUpdatesIncrementallyAndCascadesConversationDeletion() {
    val dao = FakeHubStateDao()
    val cache = RoomHubCache(dao)

    val conv1 = Conversation(id = "cnv_1", botId = "bot_1", title = "One", updatedAt = 100L)
    val conv2 = Conversation(id = "cnv_2", botId = "bot_1", title = "Two", updatedAt = 200L)
    val msg1 = Message(id = "msg_1", conversationId = "cnv_1", role = "user", text = "a", createdAt = 100L)
    val msg2 = Message(id = "msg_2", conversationId = "cnv_2", role = "user", text = "b", createdAt = 200L)

    val base =
      HubState(
        lastSeq = 10L,
        conversations = mapOf(conv1.id to conv1, conv2.id to conv2),
        messages = mapOf(conv1.id to listOf(msg1), conv2.id to listOf(msg2)),
      )
    cache.replaceAll(hubA, base)

    val msg3 = Message(id = "msg_3", conversationId = "cnv_2", role = "assistant", text = "c", createdAt = 300L)
    val afterDelta =
      base.copy(
        lastSeq = 12L,
        conversations = mapOf(conv2.id to conv2),
        messages = mapOf(conv2.id to listOf(msg2, msg3)),
        deletedConversations = setOf("cnv_1"),
      )
    cache.applyDelta(
      hubA,
      HubCacheDelta(
        metaChanged = true,
        deletedConversationIds = setOf("cnv_1"),
        upsertedMessages = listOf(msg3),
      ),
      afterDelta,
    )
    assertEquals(1, dao.incrementalCalls)

    val loaded = cache.loadState(hubA)!!
    assertEquals(12L, loaded.lastSeq)
    assertNull(loaded.conversations["cnv_1"])
    assertNull(loaded.messages["cnv_1"])
    assertEquals(listOf("msg_2", "msg_3"), loaded.messages["cnv_2"]?.map { it.id })
    assertTrue("cnv_1" in loaded.deletedConversations)

    cache.clear(hubA)
    assertNull(cache.loadState(hubA))
  }
}
