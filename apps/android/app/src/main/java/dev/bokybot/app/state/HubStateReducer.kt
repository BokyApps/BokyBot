package dev.bokybot.app.state

import dev.bokybot.app.protocol.Approval
import dev.bokybot.app.protocol.Bot
import dev.bokybot.app.protocol.BrowserHelp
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
 * Pure event-stream reducer matching `packages/client/src/store.ts`.
 *
 * Rules:
 * - Events apply in strictly increasing `seq` order (`seq <= lastSeq` is ignored).
 * - Gaps in `seq` are allowed and do not indicate loss.
 * - `conversation.deleted` purges the conversation and all dependent entities and records
 *   a bounded tombstone so out-of-order/late events cannot resurrect it.
 */
object HubStateReducer {
  const val MAX_TOMBSTONES = 1000

  fun apply(state: HubState, event: HubEvent): HubState {
    if (event.seq <= state.lastSeq) return state
    val next = state.copy(lastSeq = event.seq)
    return when (event) {
      is HubEvent.ConversationCreated -> putConversation(next, event.conversation)
      is HubEvent.ConversationUpdated -> putConversation(next, event.conversation)
      is HubEvent.ConversationDeleted -> removeConversation(next, event.conversationId)
      is HubEvent.MessageCreated -> putMessage(next, event.message)
      is HubEvent.MessageUpdated -> putMessage(next, event.message)
      is HubEvent.RunStarted -> putRun(next, event.run)
      is HubEvent.RunUpdated -> putRun(next, event.run)
      is HubEvent.RunFinished -> putRun(next, event.run)
      is HubEvent.TraceStepUpdated -> putStep(next, event.step)
      is HubEvent.ApprovalRequested -> putApproval(next, event.approval)
      is HubEvent.ApprovalResolved -> putApproval(next, event.approval)
      is HubEvent.SecretRequested -> putSecretRequest(next, event.request)
      is HubEvent.SecretResolved -> putSecretRequest(next, event.request)
      is HubEvent.BrowserHelpChanged -> putBrowserHelp(next, event.help)
      is HubEvent.DesktopHelpChanged -> putDesktopHelp(next, event.help)
      is HubEvent.DeviceUpdated -> putDevice(next, event.device)
      is HubEvent.DeviceStatusChanged -> updateDeviceStatus(next, event)
      is HubEvent.DeviceDeleted -> removeDevice(next, event.deviceId)
      is HubEvent.TaskUpdated -> putTask(next, event.task)
      is HubEvent.TaskDeleted -> removeTask(next, event.taskId)
      is HubEvent.BotChanged -> putBot(next, event.bot)
      is HubEvent.BotDeleted -> removeBot(next, event.botId)
      is HubEvent.Unknown -> next
    }
  }

  fun applyAll(state: HubState, events: List<HubEvent>): HubState {
    var current = state
    for (event in events) {
      current = apply(current, event)
    }
    return current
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

  private fun putConversation(state: HubState, conversation: Conversation): HubState {
    if (conversation.id in state.deletedConversations) return state
    val map = LinkedHashMap(state.conversations)
    map[conversation.id] = conversation
    return state.copy(conversations = map)
  }

  private fun removeConversation(state: HubState, conversationId: String): HubState {
    val tombstones = LinkedHashSet(state.deletedConversations)
    tombstones.add(conversationId)
    while (tombstones.size > MAX_TOMBSTONES) {
      val oldest = tombstones.firstOrNull() ?: break
      tombstones.remove(oldest)
    }

    val conversations = state.conversations - conversationId
    val messages = state.messages - conversationId
    val runIds = state.runIdsByConversation - conversationId

    val runs = state.runs.filterValues { it.conversationId != conversationId }
    val steps = state.stepsByRun.filterValues { list -> list.firstOrNull()?.conversationId != conversationId }
    val approvals = state.approvals.filterValues { it.conversationId != conversationId }
    val secretRequests = state.secretRequests.filterValues { it.conversationId != conversationId }
    val browserHelps = state.browserHelps.filterValues { it.conversationId != conversationId }
    val desktopHelps = state.desktopHelps.filterValues { it.conversationId != conversationId }
    val lastReads = state.lastReadAtByConversation - conversationId

    return state.copy(
      conversations = conversations,
      messages = messages,
      runs = runs,
      runIdsByConversation = runIds,
      stepsByRun = steps,
      approvals = approvals,
      secretRequests = secretRequests,
      browserHelps = browserHelps,
      desktopHelps = desktopHelps,
      deletedConversations = tombstones,
      lastReadAtByConversation = lastReads,
    )
  }

  private fun putMessage(state: HubState, message: Message): HubState {
    if (message.conversationId in state.deletedConversations) return state
    val prevList = state.messages[message.conversationId].orEmpty()
    val updatedList = upsertSorted(prevList, message, { it.id }, { it.createdAt })
    val messages = LinkedHashMap(state.messages)
    messages[message.conversationId] = updatedList
    return state.copy(messages = messages)
  }

  private fun putRun(state: HubState, run: Run): HubState {
    if (run.conversationId in state.deletedConversations) return state
    val isNew = !state.runs.containsKey(run.id)
    val runs = LinkedHashMap(state.runs)
    runs[run.id] = run
    if (!isNew) return state.copy(runs = runs)
    val runIds = LinkedHashMap(state.runIdsByConversation)
    val prevIds = runIds[run.conversationId].orEmpty()
    runIds[run.conversationId] = prevIds + run.id
    return state.copy(runs = runs, runIdsByConversation = runIds)
  }

  private fun putStep(state: HubState, step: TraceStep): HubState {
    if (step.conversationId in state.deletedConversations) return state
    val prevSteps = state.stepsByRun[step.runId].orEmpty()
    val updated = upsertSorted(prevSteps, step, { it.id }, { it.index.toLong() })
    val steps = LinkedHashMap(state.stepsByRun)
    steps[step.runId] = updated
    return state.copy(stepsByRun = steps)
  }

  private fun putApproval(state: HubState, approval: Approval): HubState {
    if (approval.conversationId in state.deletedConversations) return state
    val map = LinkedHashMap(state.approvals)
    map[approval.id] = approval
    return state.copy(approvals = map)
  }

  private fun putSecretRequest(state: HubState, request: SecretRequest): HubState {
    if (request.conversationId in state.deletedConversations) return state
    val map = LinkedHashMap(state.secretRequests)
    map[request.id] = request
    return state.copy(secretRequests = map)
  }

  private fun putBrowserHelp(state: HubState, help: BrowserHelp): HubState {
    if (help.conversationId in state.deletedConversations) return state
    val map = LinkedHashMap(state.browserHelps)
    map[help.id] = help
    return state.copy(browserHelps = map)
  }

  private fun putDesktopHelp(state: HubState, help: DesktopHelp): HubState {
    if (help.conversationId in state.deletedConversations) return state
    val map = LinkedHashMap(state.desktopHelps)
    map[help.id] = help
    return state.copy(desktopHelps = map)
  }

  private fun putDevice(state: HubState, device: Device): HubState {
    val map = LinkedHashMap(state.devices)
    map[device.id] = device
    return state.copy(devices = map)
  }

  private fun updateDeviceStatus(state: HubState, event: HubEvent.DeviceStatusChanged): HubState {
    val existing = state.devices[event.deviceId] ?: return state
    val updated =
      existing.copy(
        status = event.status,
        lastSeenAt = event.lastSeenAt ?: existing.lastSeenAt,
      )
    return putDevice(state, updated)
  }

  private fun removeDevice(state: HubState, deviceId: String): HubState {
    if (!state.devices.containsKey(deviceId)) return state
    return state.copy(devices = state.devices - deviceId)
  }

  private fun putTask(state: HubState, task: Task): HubState {
    val map = LinkedHashMap(state.tasks)
    map[task.id] = task
    return state.copy(tasks = map)
  }

  private fun removeTask(state: HubState, taskId: String): HubState {
    if (!state.tasks.containsKey(taskId)) return state
    return state.copy(tasks = state.tasks - taskId)
  }

  private fun putBot(state: HubState, bot: Bot): HubState {
    val list = state.bots.toMutableList()
    val idx = list.indexOfFirst { it.id == bot.id }
    if (bot.archivedAt != null) {
      if (idx >= 0) list.removeAt(idx)
    } else if (idx >= 0) {
      list[idx] = bot
    } else {
      list.add(bot)
    }
    return state.copy(
      bots = list,
      botsVersion = state.botsVersion + 1L,
    )
  }

  private fun removeBot(state: HubState, botId: String): HubState {
    val list = state.bots.filterNot { it.id == botId }
    return state.copy(
      bots = list,
      botsVersion = state.botsVersion + 1L,
    )
  }

  private fun <T> upsertSorted(
    list: List<T>,
    item: T,
    idOf: (T) -> String,
    orderOf: (T) -> Long,
  ): List<T> {
    val out = ArrayList<T>(list.size + 1)
    out.addAll(list)
    val itemId = idOf(item)
    val existingIndex = out.indexOfLast { idOf(it) == itemId }
    val itemOrder = orderOf(item)
    if (existingIndex >= 0) {
      if (orderOf(out[existingIndex]) == itemOrder) {
        out[existingIndex] = item
        return out
      }
      out.removeAt(existingIndex)
    }
    var insertAt = out.size
    while (insertAt > 0 && orderOf(out[insertAt - 1]) > itemOrder) {
      insertAt--
    }
    out.add(insertAt, item)
    return out
  }
}
