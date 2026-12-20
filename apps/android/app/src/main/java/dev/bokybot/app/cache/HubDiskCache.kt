package dev.bokybot.app.cache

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
import dev.bokybot.app.protocol.TraceStep
import dev.bokybot.app.protocol.User
import dev.bokybot.app.state.HubCacheDelta
import dev.bokybot.app.state.HubState
import dev.bokybot.app.state.HubStateReducer
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import kotlinx.serialization.Serializable

/**
 * Serializable snapshot of non-secret Hub state. Never stores tokens, secret values,
 * ephemeral help cards, or historical `trace_steps`.
 */
@Serializable
data class HubSnapshot(
  val version: Int = VERSION,
  val lastSeq: Long = 0L,
  val user: User? = null,
  val bots: List<Bot> = emptyList(),
  val primaryBotId: String? = null,
  val conversations: List<Conversation> = emptyList(),
  val messages: List<Message> = emptyList(),
  val runs: List<Run> = emptyList(),
  val steps: List<TraceStep> = emptyList(),
  val approvals: List<Approval> = emptyList(),
  val secretRequests: List<SecretRequest> = emptyList(),
  val devices: List<Device> = emptyList(),
  val tasks: List<Task> = emptyList(),
  val deletedConversations: List<String> = emptyList(),
  val lastReadAtByConversation: Map<String, Long> = emptyMap(),
  val hasMoreMessagesByConversation: Map<String, Boolean> = emptyMap(),
) {
  companion object {
    const val VERSION = 1

    fun fromState(state: HubState): HubSnapshot =
      HubSnapshot(
        version = VERSION,
        lastSeq = state.lastSeq,
        user = state.user,
        bots = state.bots,
        primaryBotId = state.primaryBotId,
        conversations = state.conversations.values.toList(),
        messages = state.messages.values.flatten(),
        runs = state.runs.values.toList(),
        // Historical trace_steps are NEVER persisted to disk.
        steps = emptyList(),
        approvals = state.approvals.values.toList(),
        secretRequests = state.secretRequests.values.toList(),
        devices = state.devices.values.toList(),
        tasks = state.tasks.values.toList(),
        deletedConversations = state.deletedConversations.toList(),
        lastReadAtByConversation = state.lastReadAtByConversation,
        hasMoreMessagesByConversation = state.hasMoreMessagesByConversation,
      )
  }

  fun toState(): HubState {
    if (version != VERSION) return HubState()
    val deleted = LinkedHashSet<String>(deletedConversations.takeLast(HubStateReducer.MAX_TOMBSTONES))
    val convMap = LinkedHashMap<String, Conversation>(conversations.size)
    for (c in conversations) {
      if (c.id !in deleted) convMap[c.id] = c
    }
    val msgMap = LinkedHashMap<String, MutableList<Message>>()
    for (m in messages) {
      if (m.conversationId !in deleted) {
        msgMap.getOrPut(m.conversationId) { ArrayList() }.add(m)
      }
    }
    for (list in msgMap.values) {
      list.sortBy { it.createdAt }
    }
    val runMap = LinkedHashMap<String, Run>(runs.size)
    val runIdMap = LinkedHashMap<String, MutableList<String>>()
    for (r in runs.sortedBy { it.startedAt }) {
      if (r.conversationId !in deleted) {
        runMap[r.id] = r
        runIdMap.getOrPut(r.conversationId) { ArrayList() }.add(r.id)
      }
    }
    val approvalMap = LinkedHashMap<String, Approval>(approvals.size)
    for (a in approvals) {
      if (a.conversationId !in deleted) approvalMap[a.id] = a
    }
    val secretMap = LinkedHashMap<String, SecretRequest>(secretRequests.size)
    for (s in secretRequests) {
      if (s.conversationId !in deleted) secretMap[s.id] = s
    }
    val deviceMap = LinkedHashMap<String, Device>(devices.size)
    for (d in devices) {
      deviceMap[d.id] = d
    }
    val taskMap = LinkedHashMap<String, Task>(tasks.size)
    for (t in tasks) {
      taskMap[t.id] = t
    }
    val readMap = lastReadAtByConversation.filterKeys { it !in deleted }
    val hasMoreMap = hasMoreMessagesByConversation.filter { (k, v) -> v && k !in deleted }
    return HubState(
      lastSeq = lastSeq.coerceAtLeast(0L),
      user = user,
      bots = bots,
      primaryBotId = primaryBotId,
      conversations = convMap,
      messages = msgMap,
      runs = runMap,
      runIdsByConversation = runIdMap,
      // Historical trace_steps are kept in-memory only and fetched on demand.
      stepsByRun = emptyMap(),
      approvals = approvalMap,
      secretRequests = secretMap,
      devices = deviceMap,
      tasks = taskMap,
      deletedConversations = deleted,
      lastReadAtByConversation = readMap,
      hasMoreMessagesByConversation = hasMoreMap,
    )
  }
}

interface HubCache {
  fun load(hubId: String): HubSnapshot?

  fun save(hubId: String, snapshot: HubSnapshot)

  fun clear(hubId: String)

  /** Hydrates full [HubState] from cache (must be called off the main thread). */
  fun loadState(hubId: String): HubState? = load(hubId)?.toState()

  /** Atomically replaces all cached state for [hubId] (e.g. after `/api/client/bootstrap`). */
  fun replaceAll(hubId: String, state: HubState) = save(hubId, HubSnapshot.fromState(state))

  /** Applies an incremental [HubCacheDelta] for [hubId] in a single transaction. */
  fun applyDelta(hubId: String, delta: HubCacheDelta, state: HubState) {
    if (delta.hasChanges) save(hubId, HubSnapshot.fromState(state))
  }
}

class InMemoryHubCache : HubCache {
  private val snapshots = ConcurrentHashMap<String, HubSnapshot>()

  override fun load(hubId: String): HubSnapshot? =
    if (Ids.isHub(hubId)) snapshots[hubId] else null

  override fun save(hubId: String, snapshot: HubSnapshot) {
    if (Ids.isHub(hubId)) snapshots[hubId] = snapshot.copy(steps = emptyList())
  }

  override fun clear(hubId: String) {
    snapshots.remove(hubId)
  }
}

/**
 * Per-Hub JSON disk cache retained for tests; the WebView shell keeps the background
 * connection's state in [InMemoryHubCache] only (the page renders chats itself).
 */
class FileHubCache(private val rootDir: File) : HubCache {
  private val lock = Any()
  private val json = RpcFrameCodec.JsonFormat

  override fun load(hubId: String): HubSnapshot? {
    val file = fileFor(hubId) ?: return null
    val raw =
      synchronized(lock) {
        if (!file.isFile) return null
        try {
          file.readText(Charsets.UTF_8)
        } catch (_: Exception) {
          return null
        }
      }
    return try {
      val parsed = json.decodeFromString(HubSnapshot.serializer(), raw)
      parsed.takeIf { it.version == HubSnapshot.VERSION }?.copy(steps = emptyList())
    } catch (_: Exception) {
      null
    }
  }

  override fun save(hubId: String, snapshot: HubSnapshot) {
    val file = fileFor(hubId) ?: return
    val encoded =
      try {
        json.encodeToString(HubSnapshot.serializer(), snapshot.copy(steps = emptyList()))
      } catch (_: Exception) {
        return
      }
    synchronized(lock) {
      try {
        rootDir.mkdirs()
        val tmp = File(rootDir, ".$hubId.${System.nanoTime()}.tmp")
        tmp.writeText(encoded, Charsets.UTF_8)
        if (!tmp.renameTo(file)) {
          file.writeText(encoded, Charsets.UTF_8)
          tmp.delete()
        }
      } catch (_: Exception) {
        // Best-effort disk cache: never crash UI on storage failure.
      }
    }
  }

  override fun clear(hubId: String) {
    val file = fileFor(hubId) ?: return
    synchronized(lock) {
      try {
        file.delete()
      } catch (_: Exception) {
        // Ignore.
      }
    }
  }

  private fun fileFor(hubId: String): File? {
    if (!Ids.isHub(hubId) || !Ids.isPathSafe(hubId)) return null
    val candidate = File(rootDir, "$hubId.json")
    return if (candidate.parentFile == rootDir) candidate else null
  }
}
