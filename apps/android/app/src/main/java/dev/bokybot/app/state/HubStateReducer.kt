package dev.bokybot.app.state

import dev.bokybot.app.protocol.Approval
import dev.bokybot.app.protocol.Bot
import dev.bokybot.app.protocol.BrowserHelp
import dev.bokybot.app.protocol.ClientBootstrapResponse
import dev.bokybot.app.protocol.Conversation
import dev.bokybot.app.protocol.DesktopHelp
import dev.bokybot.app.protocol.Device
import dev.bokybot.app.protocol.HubEvent
import dev.bokybot.app.protocol.Message
import dev.bokybot.app.protocol.Run
import dev.bokybot.app.protocol.SecretRequest
import dev.bokybot.app.protocol.Task
import dev.bokybot.app.protocol.TraceStep

/**
 * Describes the incremental persistent changes produced by one batched reducer pass so the cache can
 * apply a minimal update instead of rewriting the whole state snapshot.
 *
 * Historical `trace_steps` are NEVER included here — traces remain purely in-memory LRU.
 */
data class HubCacheDelta(
  val metaChanged: Boolean = false,
  val botsChanged: Boolean = false,
  val upsertedConversations: List<Conversation> = emptyList(),
  val deletedConversationIds: Set<String> = emptySet(),
  val upsertedMessages: List<Message> = emptyList(),
  val upsertedRuns: List<Run> = emptyList(),
  val upsertedApprovals: List<Approval> = emptyList(),
  val upsertedSecretRequests: List<SecretRequest> = emptyList(),
  val upsertedDevices: List<Device> = emptyList(),
  val deletedDeviceIds: Set<String> = emptySet(),
  val upsertedTasks: List<Task> = emptyList(),
  val deletedTaskIds: Set<String> = emptySet(),
) {
  val hasChanges: Boolean
    get() =
      metaChanged ||
        botsChanged ||
        upsertedConversations.isNotEmpty() ||
        deletedConversationIds.isNotEmpty() ||
        upsertedMessages.isNotEmpty() ||
        upsertedRuns.isNotEmpty() ||
        upsertedApprovals.isNotEmpty() ||
        upsertedSecretRequests.isNotEmpty() ||
        upsertedDevices.isNotEmpty() ||
        deletedDeviceIds.isNotEmpty() ||
        upsertedTasks.isNotEmpty() ||
        deletedTaskIds.isNotEmpty()
}

data class BatchReduceResult(
  val state: HubState,
  val delta: HubCacheDelta,
  val changed: Boolean,
)

/**
 * Pure event-stream reducer matching `packages/client/src/store.ts`, upgraded with a single-pass
 * mutable-draft batch reducer (`applyBatch`) to eliminate O(N^2) map copying during event bursts,
 * plus bounded in-memory LRU eviction for finished runs' trace steps.
 */
object HubStateReducer {
  const val MAX_TOMBSTONES = 1000
  const val DEFAULT_MAX_FINISHED_TRACE_RUNS = 12

  fun apply(state: HubState, event: HubEvent): HubState =
    applyBatch(state, listOf(event)).state

  fun applyAll(state: HubState, events: List<HubEvent>): HubState =
    applyBatch(state, events).state

  /**
   * Reduces a batch of events in a single mutable-draft pass, copying only the top-level maps
   * actually mutated by events in the batch and producing a [HubCacheDelta] for the cache.
   */
  fun applyBatch(
    state: HubState,
    events: List<HubEvent>,
    maxFinishedTraceRuns: Int = DEFAULT_MAX_FINISHED_TRACE_RUNS,
  ): BatchReduceResult {
    if (events.isEmpty()) {
      return BatchReduceResult(state = state, delta = HubCacheDelta(), changed = false)
    }

    var lastSeq = state.lastSeq
    var user = state.user
    var botsVersion = state.botsVersion
    var changed = false

    // Lazy mutable copies of top-level collections — allocated only when mutated.
    var bots: MutableList<Bot>? = null
    var conversations: LinkedHashMap<String, Conversation>? = null
    var messages: LinkedHashMap<String, MutableList<Message>>? = null
    var runs: LinkedHashMap<String, Run>? = null
    var runIdsByConversation: LinkedHashMap<String, MutableList<String>>? = null
    var stepsByRun: LinkedHashMap<String, MutableList<TraceStep>>? = null
    var approvals: LinkedHashMap<String, Approval>? = null
    var secretRequests: LinkedHashMap<String, SecretRequest>? = null
    var browserHelps: LinkedHashMap<String, BrowserHelp>? = null
    var desktopHelps: LinkedHashMap<String, DesktopHelp>? = null
    var devices: LinkedHashMap<String, Device>? = null
    var tasks: LinkedHashMap<String, Task>? = null
    var deletedConversations: LinkedHashSet<String>? = null
    var lastReadAtByConversation: LinkedHashMap<String, Long>? = null
    var hasMoreMessagesByConversation: LinkedHashMap<String, Boolean>? = null
    var loadedTraceRunIds: LinkedHashSet<String>? = null

    // Incremental persistence tracking.
    var botsChanged = false
    val upsertedConversations = LinkedHashMap<String, Conversation>()
    val deletedConvIds = LinkedHashSet<String>()
    val upsertedMessages = LinkedHashMap<String, Message>()
    val upsertedRuns = LinkedHashMap<String, Run>()
    val upsertedApprovals = LinkedHashMap<String, Approval>()
    val upsertedSecrets = LinkedHashMap<String, SecretRequest>()
    val upsertedDevices = LinkedHashMap<String, Device>()
    val deletedDeviceIds = LinkedHashSet<String>()
    val upsertedTasks = LinkedHashMap<String, Task>()
    val deletedTaskIds = LinkedHashSet<String>()
    var stepsTouched = false

    fun isDeleted(conversationId: String): Boolean =
      (deletedConversations ?: state.deletedConversations).contains(conversationId)

    fun mutableConversations(): LinkedHashMap<String, Conversation> {
      if (conversations == null) conversations = LinkedHashMap(state.conversations)
      return conversations!!
    }

    fun mutableMessages(): LinkedHashMap<String, MutableList<Message>> {
      if (messages == null) {
        val m = LinkedHashMap<String, MutableList<Message>>(state.messages.size)
        for ((k, v) in state.messages) m[k] = v.toMutableList()
        messages = m
      }
      return messages!!
    }

    fun mutableRuns(): LinkedHashMap<String, Run> {
      if (runs == null) runs = LinkedHashMap(state.runs)
      return runs!!
    }

    fun mutableRunIds(): LinkedHashMap<String, MutableList<String>> {
      if (runIdsByConversation == null) {
        val m = LinkedHashMap<String, MutableList<String>>(state.runIdsByConversation.size)
        for ((k, v) in state.runIdsByConversation) m[k] = v.toMutableList()
        runIdsByConversation = m
      }
      return runIdsByConversation!!
    }

    fun mutableSteps(): LinkedHashMap<String, MutableList<TraceStep>> {
      if (stepsByRun == null) {
        val m = LinkedHashMap<String, MutableList<TraceStep>>(state.stepsByRun.size)
        for ((k, v) in state.stepsByRun) m[k] = v.toMutableList()
        stepsByRun = m
      }
      return stepsByRun!!
    }

    fun mutableApprovals(): LinkedHashMap<String, Approval> {
      if (approvals == null) approvals = LinkedHashMap(state.approvals)
      return approvals!!
    }

    fun mutableSecrets(): LinkedHashMap<String, SecretRequest> {
      if (secretRequests == null) secretRequests = LinkedHashMap(state.secretRequests)
      return secretRequests!!
    }

    fun mutableBrowserHelps(): LinkedHashMap<String, BrowserHelp> {
      if (browserHelps == null) browserHelps = LinkedHashMap(state.browserHelps)
      return browserHelps!!
    }

    fun mutableDesktopHelps(): LinkedHashMap<String, DesktopHelp> {
      if (desktopHelps == null) desktopHelps = LinkedHashMap(state.desktopHelps)
      return desktopHelps!!
    }

    fun mutableDevices(): LinkedHashMap<String, Device> {
      if (devices == null) devices = LinkedHashMap(state.devices)
      return devices!!
    }

    fun mutableTasks(): LinkedHashMap<String, Task> {
      if (tasks == null) tasks = LinkedHashMap(state.tasks)
      return tasks!!
    }

    fun mutableBots(): MutableList<Bot> {
      if (bots == null) bots = state.bots.toMutableList()
      return bots!!
    }

    for (event in events) {
      if (event.seq <= lastSeq) continue
      lastSeq = event.seq
      changed = true

      when (event) {
        is HubEvent.ConversationCreated -> {
          val c = event.conversation
          if (!isDeleted(c.id)) {
            mutableConversations()[c.id] = c
            upsertedConversations[c.id] = c
          }
        }
        is HubEvent.ConversationUpdated -> {
          val c = event.conversation
          if (!isDeleted(c.id)) {
            mutableConversations()[c.id] = c
            upsertedConversations[c.id] = c
          }
        }
        is HubEvent.ConversationDeleted -> {
          val cid = event.conversationId
          if (deletedConversations == null) {
            deletedConversations = LinkedHashSet(state.deletedConversations)
          }
          deletedConversations!!.add(cid)
          while (deletedConversations!!.size > MAX_TOMBSTONES) {
            val oldest = deletedConversations!!.firstOrNull() ?: break
            deletedConversations!!.remove(oldest)
          }
          deletedConvIds.add(cid)
          upsertedConversations.remove(cid)
          upsertedMessages.values.removeAll { it.conversationId == cid }
          upsertedRuns.values.removeAll { it.conversationId == cid }
          upsertedApprovals.values.removeAll { it.conversationId == cid }
          upsertedSecrets.values.removeAll { it.conversationId == cid }

          mutableConversations().remove(cid)
          mutableMessages().remove(cid)
          val removedRunIds = mutableRunIds().remove(cid).orEmpty()
          val runsMap = mutableRuns()
          val removedIdsSet = HashSet<String>(removedRunIds)
          val runIter = runsMap.entries.iterator()
          while (runIter.hasNext()) {
            val e = runIter.next()
            if (e.value.conversationId == cid) {
              removedIdsSet.add(e.key)
              runIter.remove()
            }
          }
          if (stepsByRun != null || state.stepsByRun.isNotEmpty()) {
            val stMap = mutableSteps()
            for (rid in removedIdsSet) stMap.remove(rid)
            stMap.entries.removeAll { (_, list) -> list.firstOrNull()?.conversationId == cid }
          }
          if (loadedTraceRunIds != null || state.loadedTraceRunIds.isNotEmpty()) {
            if (loadedTraceRunIds == null) loadedTraceRunIds = LinkedHashSet(state.loadedTraceRunIds)
            loadedTraceRunIds!!.removeAll(removedIdsSet)
          }
          mutableApprovals().entries.removeAll { it.value.conversationId == cid }
          mutableSecrets().entries.removeAll { it.value.conversationId == cid }
          mutableBrowserHelps().entries.removeAll { it.value.conversationId == cid }
          mutableDesktopHelps().entries.removeAll { it.value.conversationId == cid }
          if (lastReadAtByConversation == null) {
            lastReadAtByConversation = LinkedHashMap(state.lastReadAtByConversation)
          }
          lastReadAtByConversation!!.remove(cid)
          if (hasMoreMessagesByConversation == null) {
            hasMoreMessagesByConversation = LinkedHashMap(state.hasMoreMessagesByConversation)
          }
          hasMoreMessagesByConversation!!.remove(cid)
        }
        is HubEvent.MessageCreated -> {
          val msg = event.message
          if (!isDeleted(msg.conversationId)) {
            val list = mutableMessages().getOrPut(msg.conversationId) { ArrayList() }
            upsertSortedInPlace(list, msg, { it.id }, { it.createdAt })
            upsertedMessages[msg.id] = msg
          }
        }
        is HubEvent.MessageUpdated -> {
          val msg = event.message
          if (!isDeleted(msg.conversationId)) {
            val list = mutableMessages().getOrPut(msg.conversationId) { ArrayList() }
            upsertSortedInPlace(list, msg, { it.id }, { it.createdAt })
            upsertedMessages[msg.id] = msg
          }
        }
        is HubEvent.RunStarted -> {
          val r = event.run
          if (!isDeleted(r.conversationId)) {
            val runsMap = mutableRuns()
            val isNew = !runsMap.containsKey(r.id)
            runsMap[r.id] = r
            if (isNew) {
              mutableRunIds().getOrPut(r.conversationId) { ArrayList() }.add(r.id)
            }
            upsertedRuns[r.id] = r
          }
        }
        is HubEvent.RunUpdated -> {
          val r = event.run
          if (!isDeleted(r.conversationId)) {
            val runsMap = mutableRuns()
            val isNew = !runsMap.containsKey(r.id)
            runsMap[r.id] = r
            if (isNew) {
              mutableRunIds().getOrPut(r.conversationId) { ArrayList() }.add(r.id)
            }
            upsertedRuns[r.id] = r
          }
        }
        is HubEvent.RunFinished -> {
          val r = event.run
          if (!isDeleted(r.conversationId)) {
            val runsMap = mutableRuns()
            val isNew = !runsMap.containsKey(r.id)
            runsMap[r.id] = r
            if (isNew) {
              mutableRunIds().getOrPut(r.conversationId) { ArrayList() }.add(r.id)
            }
            upsertedRuns[r.id] = r
            stepsTouched = true
          }
        }
        is HubEvent.TraceStepUpdated -> {
          val step = event.step
          if (!isDeleted(step.conversationId)) {
            val stMap = mutableSteps()
            // Move runId to tail of LinkedHashMap for LRU recency ordering.
            val list = stMap.remove(step.runId) ?: ArrayList()
            upsertSortedInPlace(list, step, { it.id }, { it.index.toLong() })
            stMap[step.runId] = list
            stepsTouched = true
          }
        }
        is HubEvent.ApprovalRequested -> {
          val a = event.approval
          if (!isDeleted(a.conversationId)) {
            mutableApprovals()[a.id] = a
            upsertedApprovals[a.id] = a
          }
        }
        is HubEvent.ApprovalResolved -> {
          val a = event.approval
          if (!isDeleted(a.conversationId)) {
            mutableApprovals()[a.id] = a
            upsertedApprovals[a.id] = a
          }
        }
        is HubEvent.SecretRequested -> {
          val req = event.request
          if (!isDeleted(req.conversationId)) {
            mutableSecrets()[req.id] = req
            upsertedSecrets[req.id] = req
          }
        }
        is HubEvent.SecretResolved -> {
          val req = event.request
          if (!isDeleted(req.conversationId)) {
            mutableSecrets()[req.id] = req
            upsertedSecrets[req.id] = req
          }
        }
        is HubEvent.BrowserHelpChanged -> {
          val h = event.help
          if (!isDeleted(h.conversationId)) {
            mutableBrowserHelps()[h.id] = h
          }
        }
        is HubEvent.DesktopHelpChanged -> {
          val h = event.help
          if (!isDeleted(h.conversationId)) {
            mutableDesktopHelps()[h.id] = h
          }
        }
        is HubEvent.DeviceUpdated -> {
          val d = event.device
          mutableDevices()[d.id] = d
          deletedDeviceIds.remove(d.id)
          upsertedDevices[d.id] = d
        }
        is HubEvent.DeviceStatusChanged -> {
          val currentDev = (devices ?: state.devices)[event.deviceId]
          if (currentDev != null) {
            val updated =
              currentDev.copy(
                status = event.status,
                lastSeenAt = event.lastSeenAt ?: currentDev.lastSeenAt,
              )
            mutableDevices()[updated.id] = updated
            upsertedDevices[updated.id] = updated
          }
        }
        is HubEvent.DeviceDeleted -> {
          if ((devices ?: state.devices).containsKey(event.deviceId)) {
            mutableDevices().remove(event.deviceId)
            upsertedDevices.remove(event.deviceId)
            deletedDeviceIds.add(event.deviceId)
          }
        }
        is HubEvent.TaskUpdated -> {
          val t = event.task
          mutableTasks()[t.id] = t
          deletedTaskIds.remove(t.id)
          upsertedTasks[t.id] = t
        }
        is HubEvent.TaskDeleted -> {
          if ((tasks ?: state.tasks).containsKey(event.taskId)) {
            mutableTasks().remove(event.taskId)
            upsertedTasks.remove(event.taskId)
            deletedTaskIds.add(event.taskId)
          }
        }
        is HubEvent.BotChanged -> {
          val b = event.bot
          val list = mutableBots()
          val idx = list.indexOfFirst { it.id == b.id }
          if (b.archivedAt != null) {
            if (idx >= 0) list.removeAt(idx)
          } else if (idx >= 0) {
            list[idx] = b
          } else {
            list.add(b)
          }
          botsVersion++
          botsChanged = true
        }
        is HubEvent.BotDeleted -> {
          val list = mutableBots()
          list.removeAll { it.id == event.botId }
          botsVersion++
          botsChanged = true
        }
        // Notification categories live in the per-Hub preference cache, not in HubState.
        is HubEvent.PushPreferencesChanged -> Unit
        // Notification clear events are handled by Notifier outside HubState.
        is HubEvent.NotificationsCleared -> Unit
        is HubEvent.ApprovalModeChanged -> user = user?.copy(approvalMode = event.mode)
        is HubEvent.Unknown -> Unit
      }
    }

    if (!changed) {
      return BatchReduceResult(state = state, delta = HubCacheDelta(), changed = false)
    }

    val effectiveRuns = runs ?: state.runs
    if (stepsTouched && (stepsByRun != null || state.stepsByRun.isNotEmpty())) {
      val stMap = mutableSteps()
      val evicted = evictFinishedTracesLru(stMap, effectiveRuns, maxFinishedTraceRuns)
      if (evicted.isNotEmpty() && (loadedTraceRunIds != null || state.loadedTraceRunIds.isNotEmpty())) {
        if (loadedTraceRunIds == null) loadedTraceRunIds = LinkedHashSet(state.loadedTraceRunIds)
        loadedTraceRunIds!!.removeAll(evicted)
      }
    }

    val nextState =
      state.copy(
        lastSeq = lastSeq,
        user = user,
        bots = bots ?: state.bots,
        conversations = conversations ?: state.conversations,
        messages = messages ?: state.messages,
        runs = runs ?: state.runs,
        runIdsByConversation = runIdsByConversation ?: state.runIdsByConversation,
        stepsByRun = stepsByRun ?: state.stepsByRun,
        approvals = approvals ?: state.approvals,
        secretRequests = secretRequests ?: state.secretRequests,
        browserHelps = browserHelps ?: state.browserHelps,
        desktopHelps = desktopHelps ?: state.desktopHelps,
        devices = devices ?: state.devices,
        tasks = tasks ?: state.tasks,
        deletedConversations = deletedConversations ?: state.deletedConversations,
        botsVersion = botsVersion,
        lastReadAtByConversation = lastReadAtByConversation ?: state.lastReadAtByConversation,
        hasMoreMessagesByConversation =
          hasMoreMessagesByConversation ?: state.hasMoreMessagesByConversation,
        loadedTraceRunIds = loadedTraceRunIds ?: state.loadedTraceRunIds,
      )

    val delta =
      HubCacheDelta(
        metaChanged = true,
        botsChanged = botsChanged,
        upsertedConversations = upsertedConversations.values.toList(),
        deletedConversationIds = deletedConvIds,
        upsertedMessages = upsertedMessages.values.toList(),
        upsertedRuns = upsertedRuns.values.toList(),
        upsertedApprovals = upsertedApprovals.values.toList(),
        upsertedSecretRequests = upsertedSecrets.values.toList(),
        upsertedDevices = upsertedDevices.values.toList(),
        deletedDeviceIds = deletedDeviceIds,
        upsertedTasks = upsertedTasks.values.toList(),
        deletedTaskIds = deletedTaskIds,
      )

    return BatchReduceResult(state = nextState, delta = delta, changed = true)
  }

  /**
   * Builds a clean [HubState] from a lean `GET /api/client/bootstrap` response while preserving
   * local read timestamps. Historical `trace_steps` are never included in bootstrap.
   */
  fun applyBootstrap(
    prev: HubState,
    payload: ClientBootstrapResponse,
  ): HubState {
    val convMap = LinkedHashMap<String, Conversation>(payload.conversations.size)
    for (c in payload.conversations) {
      convMap[c.id] = c
    }

    val msgMap = LinkedHashMap<String, List<Message>>(payload.recentMessages.size)
    for ((cid, list) in payload.recentMessages) {
      if (cid in convMap) {
        msgMap[cid] = list.sortedBy { it.createdAt }
      }
    }

    val combinedRuns =
      (payload.activeRuns + payload.recentRuns)
        .distinctBy { it.id }
        .sortedBy { it.startedAt }
    val runMap = LinkedHashMap<String, Run>(combinedRuns.size)
    val runIdMap = LinkedHashMap<String, MutableList<String>>()
    for (r in combinedRuns) {
      if (r.conversationId in convMap) {
        runMap[r.id] = r
        runIdMap.getOrPut(r.conversationId) { ArrayList() }.add(r.id)
      }
    }

    val approvalMap = LinkedHashMap<String, Approval>(payload.pendingApprovals.size)
    for (a in payload.pendingApprovals) {
      approvalMap[a.id] = a
    }

    val secretMap = LinkedHashMap<String, SecretRequest>(payload.pendingSecrets.size)
    for (s in payload.pendingSecrets) {
      secretMap[s.id] = s
    }

    val deviceMap = LinkedHashMap<String, Device>(payload.devices.size)
    for (d in payload.devices) {
      deviceMap[d.id] = d
    }

    val taskMap = LinkedHashMap<String, Task>(payload.tasks.size)
    for (t in payload.tasks) {
      taskMap[t.id] = t
    }

    val hasMoreMap = LinkedHashMap<String, Boolean>(payload.hasMoreMessages.size)
    for ((cid, hasMore) in payload.hasMoreMessages) {
      if (cid in convMap && hasMore) hasMoreMap[cid] = true
    }

    val preservedReads = prev.lastReadAtByConversation.filterKeys { it in convMap }

    return HubState(
      lastSeq = payload.headSeq.coerceAtLeast(0L),
      user = payload.user ?: prev.user,
      bots = payload.bots,
      primaryBotId = payload.primaryBotId,
      conversations = convMap,
      messages = msgMap,
      runs = runMap,
      runIdsByConversation = runIdMap,
      stepsByRun = emptyMap(),
      approvals = approvalMap,
      secretRequests = secretMap,
      browserHelps = emptyMap(),
      desktopHelps = emptyMap(),
      devices = deviceMap,
      tasks = taskMap,
      deletedConversations = emptySet(),
      botsVersion = prev.botsVersion + 1L,
      lastReadAtByConversation = preservedReads,
      hasMoreMessagesByConversation = hasMoreMap,
      loadingOlderMessages = emptySet(),
      loadingTraceRunIds = emptySet(),
      loadedTraceRunIds = emptySet(),
    )
  }

  /**
   * Merges a page of older messages fetched via `conversation.messages` into [state] without
   * duplicating existing messages, preserving chronological order.
   */
  fun prependMessages(
    state: HubState,
    conversationId: String,
    older: List<Message>,
    hasMore: Boolean,
  ): HubState {
    if (conversationId in state.deletedConversations) return state
    val existing = state.messages[conversationId].orEmpty()
    val merged = ArrayList<Message>(existing.size + older.size)
    val seen = HashSet<String>(existing.size + older.size)
    for (m in older) {
      if (seen.add(m.id)) merged.add(m)
    }
    for (m in existing) {
      if (seen.add(m.id)) merged.add(m)
    }
    merged.sortBy { it.createdAt }
    val nextMessages = LinkedHashMap(state.messages)
    nextMessages[conversationId] = merged
    val nextHasMore = LinkedHashMap(state.hasMoreMessagesByConversation)
    if (hasMore) {
      nextHasMore[conversationId] = true
    } else {
      nextHasMore.remove(conversationId)
    }
    return state.copy(
      messages = nextMessages,
      hasMoreMessagesByConversation = nextHasMore,
      loadingOlderMessages = state.loadingOlderMessages - conversationId,
    )
  }

  /**
   * Stores on-demand trace steps fetched via `run.traceSteps` in the bounded in-memory LRU.
   */
  fun setRunTraceSteps(
    state: HubState,
    runId: String,
    steps: List<TraceStep>,
    maxFinishedTraceRuns: Int = DEFAULT_MAX_FINISHED_TRACE_RUNS,
  ): HubState {
    val sorted = steps.sortedBy { it.index }.toMutableList()
    val nextSteps = LinkedHashMap<String, MutableList<TraceStep>>(state.stepsByRun.size + 1)
    for ((k, v) in state.stepsByRun) {
      if (k != runId) nextSteps[k] = v.toMutableList()
    }
    nextSteps[runId] = sorted
    val evicted = evictFinishedTracesLru(nextSteps, state.runs, maxFinishedTraceRuns)
    val nextLoaded = LinkedHashSet(state.loadedTraceRunIds)
    nextLoaded.removeAll(evicted)
    nextLoaded.add(runId)
    return state.copy(
      stepsByRun = nextSteps,
      loadingTraceRunIds = state.loadingTraceRunIds - runId,
      loadedTraceRunIds = nextLoaded,
    )
  }

  fun pruneDevices(state: HubState, validDeviceIds: Set<String>): HubState {
    if (state.devices.isEmpty()) return state
    val filtered = state.devices.filterKeys { it in validDeviceIds }
    return if (filtered.size == state.devices.size) state else state.copy(devices = filtered)
  }

  fun markConversationRead(state: HubState, conversationId: String, readAt: Long): HubState {
    val prev = state.lastReadAtByConversation[conversationId] ?: 0L
    if (readAt <= prev) return state
    val nextMap = LinkedHashMap(state.lastReadAtByConversation)
    nextMap[conversationId] = readAt
    return state.copy(lastReadAtByConversation = nextMap)
  }

  /**
   * Keeps ALL active runs' trace steps plus at most [maxFinishedTraceRuns] most-recently-touched
   * finished runs in memory, evicting older finished runs from the front of [stepsByRun].
   */
  private fun evictFinishedTracesLru(
    stepsByRun: LinkedHashMap<String, MutableList<TraceStep>>,
    runs: Map<String, Run>,
    maxFinishedTraceRuns: Int,
  ): Set<String> {
    if (maxFinishedTraceRuns < 0 || stepsByRun.size <= maxFinishedTraceRuns) return emptySet()
    val finishedKeys = ArrayList<String>()
    for (runId in stepsByRun.keys) {
      val run = runs[runId]
      if (run == null || !run.isActive) {
        finishedKeys.add(runId)
      }
    }
    val overflow = finishedKeys.size - maxFinishedTraceRuns
    if (overflow <= 0) return emptySet()
    val evicted = LinkedHashSet<String>(overflow)
    for (i in 0 until overflow) {
      val rid = finishedKeys[i]
      stepsByRun.remove(rid)
      evicted.add(rid)
    }
    return evicted
  }

  private fun <T> upsertSortedInPlace(
    list: MutableList<T>,
    item: T,
    idOf: (T) -> String,
    orderOf: (T) -> Long,
  ) {
    val itemId = idOf(item)
    val existingIndex = list.indexOfLast { idOf(it) == itemId }
    val itemOrder = orderOf(item)
    if (existingIndex >= 0) {
      if (orderOf(list[existingIndex]) == itemOrder) {
        list[existingIndex] = item
        return
      }
      list.removeAt(existingIndex)
    }
    var insertAt = list.size
    while (insertAt > 0 && orderOf(list[insertAt - 1]) > itemOrder) {
      insertAt--
    }
    list.add(insertAt, item)
  }
}
