package dev.bokybot.app.protocol

import dev.bokybot.app.core.Ids
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonEncoder
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

@Serializable
data class User(
  val id: String,
  val displayName: String,
  val avatar: String? = null,
  val role: String = "owner",
  val createdAt: Long = 0L,
  val disabled: Boolean = false,
  val approvalMode: String? = null,
)

@Serializable
data class ModelRef(
  val providerId: String,
  val model: String,
)

@Serializable
data class Bot(
  val id: String,
  val userId: String = "",
  val name: String,
  val avatar: String = "preset:default",
  val instructions: String = "",
  val personality: String? = null,
  val model: ModelRef? = null,
  val modelPresetId: String? = null,
  val reasoningEffort: String? = null,
  val tools: List<String> = emptyList(),
  val skills: List<String> = emptyList(),
  val visibility: String = "personal",
  val createdAt: Long = 0L,
  val updatedAt: Long = 0L,
  val archivedAt: Long? = null,
  val primary: Boolean = false,
  // Settings parity (domain.ts `Bot`): appended with defaults so cached rows and older Hubs
  // still decode, and existing constructor call sites stay source-compatible.
  val brain: BotBrain? = null,
  val backupBrain: BotBrain? = null,
  val capabilities: CapabilitySelections? = null,
  val allowedDevices: AllOrList? = null,
  val repos: List<BotRepoAccess>? = null,
  val sharedWith: List<String>? = null,
  val ownerReadSince: Long? = null,
  val sharedMemory: Boolean? = null,
  val safetyPreset: String? = null,
  val sandbox: BotSandbox? = null,
  val sandboxMigrated: Boolean? = null,
  val untrustedModelAck: String? = null,
  val proactive: BotProactive? = null,
)

@Serializable
data class Conversation(
  val id: String,
  val userId: String = "",
  val botId: String,
  val title: String = "",
  val createdAt: Long = 0L,
  val updatedAt: Long = 0L,
  val archivedAt: Long? = null,
  val participantBotIds: List<String> = emptyList(),
  val kind: String = "topic",
  val expiryDays: Int? = null,
  /** External Bot Bridge: set only on an app's dedicated thread with [botId]. */
  val externalApp: ConversationExternalApp? = null,
) {
  val isMain: Boolean get() = kind == "main"

  val allBotIds: List<String>
    get() = if (participantBotIds.isNotEmpty()) participantBotIds else listOf(botId)
}

/** `ConversationExternalApp`: the app a bridge thread belongs to. */
@Serializable
data class ConversationExternalApp(
  val id: String,
  val name: String = "",
  val slug: String = "",
)

@Serializable
data class Attachment(
  val id: String,
  val mediaType: String,
  val size: Long,
  val name: String? = null,
) {
  val isImage: Boolean get() = mediaType.startsWith("image/")
}

@Serializable
data class MessageBoundary(
  val kind: String,
  val label: String? = null,
)

@Serializable
data class MessageRequestedBy(
  val botId: String,
  val name: String,
)

@Serializable
data class MessageEmail(
  val from: String,
  val subject: String? = null,
  val verified: Boolean = false,
)

@Serializable
data class Message(
  val id: String,
  val userId: String = "",
  val conversationId: String,
  val role: String,
  val text: String = "",
  val final: Boolean = true,
  val runId: String? = null,
  val deviceId: String? = null,
  val attachments: List<Attachment> = emptyList(),
  val requestedBy: MessageRequestedBy? = null,
  val email: MessageEmail? = null,
  val boundary: MessageBoundary? = null,
  val waiting: Boolean = false,
  val createdAt: Long = 0L,
  val clientMessageId: String? = null,
)

@Serializable
data class RunError(
  val code: String,
  val message: String,
)

@Serializable
data class RunWaiting(
  val runtimeId: String,
  val until: Long,
)

@Serializable
data class Run(
  val id: String,
  val userId: String = "",
  val conversationId: String,
  val botId: String,
  val triggerMessageId: String? = null,
  val status: String,
  val model: ModelRef? = null,
  val trigger: String = "user",
  val parentRunId: String? = null,
  val routineId: String? = null,
  val originDeviceId: String? = null,
  val tainted: Boolean = false,
  val taintSources: List<String> = emptyList(),
  val error: RunError? = null,
  val waiting: RunWaiting? = null,
  val startedAt: Long = 0L,
  val finishedAt: Long? = null,
) {
  val isTerminal: Boolean
    get() = status == "succeeded" || status == "failed" || status == "cancelled"

  val isActive: Boolean get() = !isTerminal
}

@Serializable
data class TraceStep(
  val id: String,
  val userId: String = "",
  val runId: String,
  val conversationId: String,
  val index: Int = 0,
  val kind: String,
  val text: String? = null,
  val callId: String? = null,
  val tool: String? = null,
  val args: JsonObject? = null,
  val deviceId: String? = null,
  val risk: String? = null,
  val status: String? = null,
  val output: String? = null,
  val truncated: Boolean = false,
  val exitCode: Int? = null,
  val error: RunError? = null,
  val trust: String? = null,
  val source: String? = null,
  val level: String? = null,
  val attachments: List<Attachment> = emptyList(),
  val startedAt: Long = 0L,
  val endedAt: Long? = null,
)

@Serializable
data class Approval(
  val id: String,
  val userId: String = "",
  val deciderId: String? = null,
  val runId: String,
  val conversationId: String,
  val callId: String,
  val deviceId: String? = null,
  val tool: String,
  val risk: String,
  val summary: String,
  val args: JsonObject = JsonObject(emptyMap()),
  val argsHash: String,
  val reason: String = "policy",
  val privileged: Boolean = false,
  val taintSources: List<String> = emptyList(),
  val status: String,
  val decidedBy: String? = null,
  val decidedAt: Long? = null,
  val scope: String? = null,
  val userVerified: Boolean? = null,
  val createdAt: Long = 0L,
  val expiresAt: Long = 0L,
  /**
   * Auto mode: why Boss thinks this action should be denied, in plain English. Present only when
   * Boss escalated the call to the person; absent for ordinary asks.
   */
  val bossReason: String? = null,
)

@Serializable(with = SecretUseSerializer::class)
sealed interface SecretUse {
  val kind: String

  data class Provider(
    val preset: String? = null,
    val host: String? = null,
    val name: String? = null,
  ) : SecretUse {
    override val kind: String = "provider"
  }

  data class Http(val host: String) : SecretUse {
    override val kind: String = "http"
  }

  data class Store(val backend: String, val name: String) : SecretUse {
    override val kind: String = "store"
  }

  data object Vault : SecretUse {
    override val kind: String = "vault"
  }

  data class File(val deviceId: String, val path: String) : SecretUse {
    override val kind: String = "file"
  }

  data class Terminal(
    val sessionId: String,
    val deviceId: String,
    val command: String? = null,
  ) : SecretUse {
    override val kind: String = "terminal"
  }

  data class Sudo(val deviceId: String) : SecretUse {
    override val kind: String = "sudo"
  }

  data class Unknown(
    override val kind: String,
    val raw: JsonObject,
  ) : SecretUse
}

object SecretUseSerializer : KSerializer<SecretUse> {
  override val descriptor: SerialDescriptor = JsonObject.serializer().descriptor

  override fun serialize(encoder: Encoder, value: SecretUse) {
    val jsonEncoder = encoder as? JsonEncoder
      ?: error("SecretUseSerializer only supports JSON")
    val obj =
      when (value) {
        is SecretUse.Provider -> buildJsonObject {
          put("kind", "provider")
          value.preset?.let { put("preset", it) }
          value.host?.let { put("host", it) }
          value.name?.let { put("name", it) }
        }
        is SecretUse.Http -> buildJsonObject {
          put("kind", "http")
          put("host", value.host)
        }
        is SecretUse.Store -> buildJsonObject {
          put("kind", "store")
          put("backend", value.backend)
          put("name", value.name)
        }
        SecretUse.Vault -> buildJsonObject { put("kind", "vault") }
        is SecretUse.File -> buildJsonObject {
          put("kind", "file")
          put("deviceId", value.deviceId)
          put("path", value.path)
        }
        is SecretUse.Terminal -> buildJsonObject {
          put("kind", "terminal")
          put("sessionId", value.sessionId)
          put("deviceId", value.deviceId)
          value.command?.let { put("command", it) }
        }
        is SecretUse.Sudo -> buildJsonObject {
          put("kind", "sudo")
          put("deviceId", value.deviceId)
        }
        is SecretUse.Unknown -> value.raw
      }
    jsonEncoder.encodeJsonElement(obj)
  }

  override fun deserialize(decoder: Decoder): SecretUse {
    val jsonDecoder = decoder as? JsonDecoder
      ?: error("SecretUseSerializer only supports JSON")
    val obj = jsonDecoder.decodeJsonElement().jsonObject
    val kind = obj["kind"]?.jsonPrimitive?.contentOrNull ?: "unknown"
    return when (kind) {
      "provider" -> SecretUse.Provider(
        preset = obj["preset"]?.jsonPrimitive?.contentOrNull,
        host = obj["host"]?.jsonPrimitive?.contentOrNull,
        name = obj["name"]?.jsonPrimitive?.contentOrNull,
      )
      "http" -> SecretUse.Http(host = obj["host"]?.jsonPrimitive?.contentOrNull.orEmpty())
      "store" -> SecretUse.Store(
        backend = obj["backend"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        name = obj["name"]?.jsonPrimitive?.contentOrNull.orEmpty(),
      )
      "vault" -> SecretUse.Vault
      "file" -> SecretUse.File(
        deviceId = obj["deviceId"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        path = obj["path"]?.jsonPrimitive?.contentOrNull.orEmpty(),
      )
      "terminal" -> SecretUse.Terminal(
        sessionId = obj["sessionId"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        deviceId = obj["deviceId"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        command = obj["command"]?.jsonPrimitive?.contentOrNull,
      )
      "sudo" -> SecretUse.Sudo(
        deviceId = obj["deviceId"]?.jsonPrimitive?.contentOrNull.orEmpty(),
      )
      else -> SecretUse.Unknown(kind = kind, raw = obj)
    }
  }
}

@Serializable
data class VaultRequestSite(
  val host: String,
  val match: String? = null,
)

@Serializable
data class VaultRequestForm(
  val type: String,
  val name: String? = null,
  val service: String? = null,
  val hosts: List<String> = emptyList(),
  val envName: String? = null,
  val sites: List<VaultRequestSite> = emptyList(),
)

@Serializable
data class SecretRequest(
  val id: String,
  val userId: String = "",
  val botId: String,
  val runId: String,
  val conversationId: String,
  val callId: String,
  val label: String,
  val purpose: String = "",
  val use: SecretUse,
  val item: VaultRequestForm? = null,
  val tainted: Boolean = false,
  val taintSources: List<String> = emptyList(),
  val status: String,
  val delivery: String? = null,
  val createdAt: Long = 0L,
  val expiresAt: Long = 0L,
  val resolvedAt: Long? = null,
)

@Serializable
data class BrowserHelp(
  val id: String,
  val userId: String = "",
  val runId: String,
  val conversationId: String,
  val botId: String,
  val deviceId: String,
  val host: String,
  val reason: String,
  val status: String,
  val createdAt: Long = 0L,
  val expiresAt: Long = 0L,
)

@Serializable
data class DesktopHelp(
  val id: String,
  val userId: String = "",
  val runId: String,
  val conversationId: String,
  val botId: String,
  val deviceId: String,
  val boxId: String,
  val reason: String,
  val status: String,
  val createdAt: Long = 0L,
  val expiresAt: Long = 0L,
)

@Serializable
data class Device(
  val id: String,
  val userId: String = "",
  val name: String,
  val platform: String = "linux",
  val status: String = "offline",
  val lastSeenAt: Long? = null,
)

@Serializable
data class TaskProgressStep(
  val label: String,
  val status: String,
)

@Serializable
data class TaskProgress(
  val mode: String,
  val percent: Int? = null,
  val completedSteps: Int = 0,
  val totalSteps: Int = 0,
  val currentStepLabel: String? = null,
  val activeDetail: String? = null,
  val activityCount: Int? = null,
  val liveState: String = "idle",
  val startedAt: Long = 0L,
  val updatedAt: Long = 0L,
  val nextCheckinAt: Long? = null,
  val stalled: Boolean? = null,
  val steps: List<TaskProgressStep>? = null,
)

@Serializable
data class Task(
  val id: String,
  val userId: String = "",
  val botId: String,
  val conversationId: String,
  val sourceConversationId: String? = null,
  val title: String,
  val prompt: String = "",
  val state: String,
  val outcome: String? = null,
  val scheduledAt: Long? = null,
  val checkinAt: Long? = null,
  val checkinPrompt: String? = null,
  val checkinCount: Int = 0,
  val stallRecoveries: Int = 0,
  val lastRunId: String? = null,
  val lastRunStatus: String? = null,
  val progress: TaskProgress? = null,
  val handedOffFromBotId: String? = null,
  val tainted: Boolean? = null,
  val taintSources: List<String>? = null,
  val createdAt: Long = 0L,
  val updatedAt: Long = 0L,
  val settledAt: Long? = null,
)

@Serializable
data class Routine(
  val id: String,
  val userId: String = "",
  val botId: String,
  val conversationId: String,
  val title: String,
  val prompt: String = "",
  val cron: String,
  val timezone: String = "UTC",
  val enabled: Boolean = true,
  val nextRunAt: Long? = null,
  val lastRunAt: Long? = null,
  val lastRunId: String? = null,
  val lastStatus: String? = null,
  val createdInRunId: String? = null,
  val tools: List<String>? = null,
  val createdAt: Long = 0L,
  val updatedAt: Long = 0L,
)

// ── RPC Response Models ─────────────────────────────────────────────────────────

@Serializable
data class HelloResult(
  val protocolVersion: Int,
  val hubVersion: String = "",
  val nonce: String = "",
  val heartbeatMs: Long = 30_000L,
  val maxFrameBytes: Int = ProtocolLimits.FRAME_BYTES,
  val hubKeyId: String? = null,
)

@Serializable
data class AuthResult(
  val user: User,
)

@Serializable
data class SubscribeResult(
  val headSeq: Long,
  val deviceIds: List<String>? = null,
)

@Serializable
data class BotListResult(
  val bots: List<Bot> = emptyList(),
  val primaryBotId: String? = null,
)

@Serializable
data class ChatSendResult(
  val conversationId: String,
  val messageId: String,
  val runId: String,
  val delivery: String? = null,
)

@Serializable
data class RunCancelResult(
  val cancelled: Boolean,
)

@Serializable
data class ConversationResult(
  val conversation: Conversation,
)

@Serializable
data class ConversationDeleteResult(
  val deleted: Boolean,
)

@Serializable
data class ConversationRestartResult(
  val stopped: Int = 0,
  val cleared: Int = 0,
)

@Serializable
data class ApprovalRespondResult(
  val status: String,
)

@Serializable
data class SecretAnswerResult(
  val status: String,
  val delivery: String? = null,
)

@Serializable
data class OkResult(
  val ok: Boolean = true,
)

@Serializable
data class TaskListResult(
  val tasks: List<Task> = emptyList(),
)

@Serializable
data class TaskResult(
  val task: Task,
)

@Serializable
data class TaskDeleteResult(
  val ok: Boolean = true,
  val taskId: String = "",
)

@Serializable
data class RoutineListResult(
  val routines: List<Routine> = emptyList(),
)

@Serializable
data class RoutineResult(
  val routine: Routine,
)

@Serializable
data class RoutineDeleteResult(
  val deleted: Boolean = false,
)

@Serializable
data class RoutineRunNowResult(
  val runId: String,
  val conversationId: String,
)

@Serializable
data class RoutineRunsResult(
  val runs: List<Run> = emptyList(),
)

@Serializable
data class PushConfigResult(
  val publicKey: String,
)

@Serializable
data class PushSubscribeResult(
  val subscriptionId: String,
)

@Serializable
data class PushUnsubscribeResult(
  val removed: Boolean,
)

@Serializable
data class DeviceApproveResult(
  val deviceId: String,
)

@Serializable
data class ConversationMessagesResult(
  val messages: List<Message> = emptyList(),
  val hasMore: Boolean = false,
)

@Serializable
data class RunTraceStepsResult(
  val steps: List<TraceStep> = emptyList(),
)

@Serializable
data class ClientBootstrapResponse(
  val headSeq: Long = 0L,
  val user: User? = null,
  val bots: List<Bot> = emptyList(),
  val primaryBotId: String? = null,
  val devices: List<Device> = emptyList(),
  val tasks: List<Task> = emptyList(),
  val activeRuns: List<Run> = emptyList(),
  val recentRuns: List<Run> = emptyList(),
  val pendingApprovals: List<Approval> = emptyList(),
  val pendingSecrets: List<SecretRequest> = emptyList(),
  val conversations: List<Conversation> = emptyList(),
  val recentMessages: Map<String, List<Message>> = emptyMap(),
  val hasMoreMessages: Map<String, Boolean> = emptyMap(),
)

// ── Event Stream Models ─────────────────────────────────────────────────────────

sealed interface HubEvent {
  val seq: Long
  val ts: Long
  val type: String

  data class ConversationCreated(
    override val seq: Long,
    override val ts: Long,
    val conversation: Conversation,
  ) : HubEvent {
    override val type: String = "conversation.created"
  }

  data class ConversationUpdated(
    override val seq: Long,
    override val ts: Long,
    val conversation: Conversation,
  ) : HubEvent {
    override val type: String = "conversation.updated"
  }

  data class ConversationDeleted(
    override val seq: Long,
    override val ts: Long,
    val conversationId: String,
  ) : HubEvent {
    override val type: String = "conversation.deleted"
  }

  data class MessageCreated(
    override val seq: Long,
    override val ts: Long,
    val message: Message,
  ) : HubEvent {
    override val type: String = "message.created"
  }

  data class MessageUpdated(
    override val seq: Long,
    override val ts: Long,
    val message: Message,
  ) : HubEvent {
    override val type: String = "message.updated"
  }

  data class RunStarted(
    override val seq: Long,
    override val ts: Long,
    val run: Run,
  ) : HubEvent {
    override val type: String = "run.started"
  }

  data class RunUpdated(
    override val seq: Long,
    override val ts: Long,
    val run: Run,
  ) : HubEvent {
    override val type: String = "run.updated"
  }

  data class RunFinished(
    override val seq: Long,
    override val ts: Long,
    val run: Run,
  ) : HubEvent {
    override val type: String = "run.finished"
  }

  data class TraceStepUpdated(
    override val seq: Long,
    override val ts: Long,
    val step: TraceStep,
  ) : HubEvent {
    override val type: String = "trace.step"
  }

  data class ApprovalRequested(
    override val seq: Long,
    override val ts: Long,
    val approval: Approval,
  ) : HubEvent {
    override val type: String = "approval.requested"
  }

  data class ApprovalResolved(
    override val seq: Long,
    override val ts: Long,
    val approval: Approval,
  ) : HubEvent {
    override val type: String = "approval.resolved"
  }

  data class SecretRequested(
    override val seq: Long,
    override val ts: Long,
    val request: SecretRequest,
  ) : HubEvent {
    override val type: String = "secret.requested"
  }

  data class SecretResolved(
    override val seq: Long,
    override val ts: Long,
    val request: SecretRequest,
  ) : HubEvent {
    override val type: String = "secret.resolved"
  }

  data class BrowserHelpChanged(
    override val seq: Long,
    override val ts: Long,
    val help: BrowserHelp,
  ) : HubEvent {
    override val type: String = "browser.help"
  }

  data class DesktopHelpChanged(
    override val seq: Long,
    override val ts: Long,
    val help: DesktopHelp,
  ) : HubEvent {
    override val type: String = "desktop.help"
  }

  data class DeviceUpdated(
    override val seq: Long,
    override val ts: Long,
    val device: Device,
  ) : HubEvent {
    override val type: String = "device.updated"
  }

  data class DeviceStatusChanged(
    override val seq: Long,
    override val ts: Long,
    val deviceId: String,
    val status: String,
    val lastSeenAt: Long? = null,
  ) : HubEvent {
    override val type: String = "device.status"
  }

  data class DeviceDeleted(
    override val seq: Long,
    override val ts: Long,
    val deviceId: String,
  ) : HubEvent {
    override val type: String = "device.deleted"
  }

  data class TaskUpdated(
    override val seq: Long,
    override val ts: Long,
    val task: Task,
  ) : HubEvent {
    override val type: String = "task.updated"
  }

  data class TaskDeleted(
    override val seq: Long,
    override val ts: Long,
    val taskId: String,
  ) : HubEvent {
    override val type: String = "task.deleted"
  }

  data class BotChanged(
    override val seq: Long,
    override val ts: Long,
    val bot: Bot,
  ) : HubEvent {
    override val type: String = "bot.changed"
  }

  data class BotDeleted(
    override val seq: Long,
    override val ts: Long,
    val botId: String,
  ) : HubEvent {
    override val type: String = "bot.deleted"
  }

  data class ApprovalModeChanged(
    override val seq: Long,
    override val ts: Long,
    val mode: String,
  ) : HubEvent {
    override val type: String = "user.approvalMode.changed"
  }

  /** The user's notification categories changed on the Hub (any device). Wakes nobody. */
  data class PushPreferencesChanged(
    override val seq: Long,
    override val ts: Long,
    val preferences: NotificationPreferences,
  ) : HubEvent {
    override val type: String = "push.preferences.changed"
  }

  /** One or more notifications were cleared on any device (read conversation, replied, resolved approval). */
  data class NotificationsCleared(
    override val seq: Long,
    override val ts: Long,
    val conversationId: String? = null,
    val taskId: String? = null,
    val approvalId: String? = null,
    val secretRequestId: String? = null,
    val browserHelpId: String? = null,
    val desktopHelpId: String? = null,
    val scope: String? = null,
  ) : HubEvent {
    override val type: String = "notifications.cleared"
  }

  data class Unknown(
    override val seq: Long,
    override val ts: Long,
    override val type: String,
  ) : HubEvent
}

object HubEventParser {
  private val json = RpcFrameCodec.JsonFormat

  fun parse(params: JsonObject): HubEvent? {
    val seq = (params["seq"] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull ?: return null
    if (seq <= 0L) return null
    val ts = (params["ts"] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull ?: return null
    if (ts < 0L) return null
    val type = (params["type"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
      ?: return null
    val data = params["data"] as? JsonObject ?: return null

    return try {
      when (type) {
        "conversation.created" -> HubEvent.ConversationCreated(
          seq,
          ts,
          json.decodeFromJsonElement(Conversation.serializer(), data.getValue("conversation")),
        )
        "conversation.updated" -> HubEvent.ConversationUpdated(
          seq,
          ts,
          json.decodeFromJsonElement(Conversation.serializer(), data.getValue("conversation")),
        )
        "conversation.deleted" -> HubEvent.ConversationDeleted(
          seq,
          ts,
          data.getValue("conversationId").jsonPrimitive.content,
        )
        "message.created" -> HubEvent.MessageCreated(
          seq,
          ts,
          json.decodeFromJsonElement(Message.serializer(), data.getValue("message")),
        )
        "message.updated" -> HubEvent.MessageUpdated(
          seq,
          ts,
          json.decodeFromJsonElement(Message.serializer(), data.getValue("message")),
        )
        "run.started" -> HubEvent.RunStarted(
          seq,
          ts,
          json.decodeFromJsonElement(Run.serializer(), data.getValue("run")),
        )
        "run.updated" -> HubEvent.RunUpdated(
          seq,
          ts,
          json.decodeFromJsonElement(Run.serializer(), data.getValue("run")),
        )
        "run.finished" -> HubEvent.RunFinished(
          seq,
          ts,
          json.decodeFromJsonElement(Run.serializer(), data.getValue("run")),
        )
        "trace.step" -> HubEvent.TraceStepUpdated(
          seq,
          ts,
          json.decodeFromJsonElement(TraceStep.serializer(), data.getValue("step")),
        )
        "approval.requested" -> HubEvent.ApprovalRequested(
          seq,
          ts,
          json.decodeFromJsonElement(Approval.serializer(), data.getValue("approval")),
        )
        "approval.resolved" -> HubEvent.ApprovalResolved(
          seq,
          ts,
          json.decodeFromJsonElement(Approval.serializer(), data.getValue("approval")),
        )
        "secret.requested" -> HubEvent.SecretRequested(
          seq,
          ts,
          json.decodeFromJsonElement(SecretRequest.serializer(), data.getValue("request")),
        )
        "secret.resolved" -> HubEvent.SecretResolved(
          seq,
          ts,
          json.decodeFromJsonElement(SecretRequest.serializer(), data.getValue("request")),
        )
        "browser.help" -> HubEvent.BrowserHelpChanged(
          seq,
          ts,
          json.decodeFromJsonElement(BrowserHelp.serializer(), data.getValue("help")),
        )
        "desktop.help" -> HubEvent.DesktopHelpChanged(
          seq,
          ts,
          json.decodeFromJsonElement(DesktopHelp.serializer(), data.getValue("help")),
        )
        "device.updated" -> HubEvent.DeviceUpdated(
          seq,
          ts,
          json.decodeFromJsonElement(Device.serializer(), data.getValue("device")),
        )
        "device.status" -> HubEvent.DeviceStatusChanged(
          seq,
          ts,
          deviceId = data.getValue("deviceId").jsonPrimitive.content,
          status = data.getValue("status").jsonPrimitive.content,
          lastSeenAt = data["lastSeenAt"]?.jsonPrimitive?.longOrNull,
        )
        "device.deleted" -> HubEvent.DeviceDeleted(
          seq,
          ts,
          data.getValue("deviceId").jsonPrimitive.content,
        )
        "task.updated" -> HubEvent.TaskUpdated(
          seq,
          ts,
          json.decodeFromJsonElement(Task.serializer(), data.getValue("task")),
        )
        "task.deleted" -> HubEvent.TaskDeleted(
          seq,
          ts,
          data.getValue("taskId").jsonPrimitive.content,
        )
        "bot.changed" -> HubEvent.BotChanged(
          seq,
          ts,
          json.decodeFromJsonElement(Bot.serializer(), data.getValue("bot")),
        )
        "bot.deleted" -> HubEvent.BotDeleted(
          seq,
          ts,
          data.getValue("botId").jsonPrimitive.content,
        )
        "user.approvalMode.changed" -> HubEvent.ApprovalModeChanged(
          seq,
          ts,
          ApprovalModeValues.normalize(data.getValue("mode").jsonPrimitive.content) ?: return null,
        )
        "push.preferences.changed" -> HubEvent.PushPreferencesChanged(
          seq,
          ts,
          json.decodeFromJsonElement(NotificationPreferences.serializer(), data.getValue("preferences")),
        )
        "notifications.cleared" -> HubEvent.NotificationsCleared(
          seq = seq,
          ts = ts,
          conversationId = data["conversationId"]?.jsonPrimitive?.contentOrNull?.takeIf { Ids.valid(it) },
          taskId = data["taskId"]?.jsonPrimitive?.contentOrNull?.takeIf { Ids.valid(it) },
          approvalId = data["approvalId"]?.jsonPrimitive?.contentOrNull?.takeIf { Ids.valid(it) },
          secretRequestId = data["secretRequestId"]?.jsonPrimitive?.contentOrNull?.takeIf { Ids.valid(it) },
          browserHelpId = data["browserHelpId"]?.jsonPrimitive?.contentOrNull?.takeIf { Ids.valid(it) },
          desktopHelpId = data["desktopHelpId"]?.jsonPrimitive?.contentOrNull?.takeIf { Ids.valid(it) },
          scope = data["scope"]?.jsonPrimitive?.contentOrNull?.takeIf { it == "conversation" || it == "approval" },
        )
        else -> HubEvent.Unknown(seq, ts, type)
      }
    } catch (_: Exception) {
      null
    }
  }
}
