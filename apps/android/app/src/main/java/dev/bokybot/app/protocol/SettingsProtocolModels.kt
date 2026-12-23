package dev.bokybot.app.protocol

import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonEncoder
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/*
 * Settings-surface wire models, 1-for-1 with `packages/protocol/src/{methods,domain,bridge,vault,
 * connectors,mcp,git,hub-settings,hub-config,notifications,capabilities,recipe,runtimes,folders,
 * desktop,proactive,reasoning,secrets}.ts`.
 *
 * Conventions (match `RpcFrameCodec.JsonFormat`: `ignoreUnknownKeys`, `explicitNulls = false`):
 * - Every field the Hub may omit has a safe default, so a newer Hub never breaks decoding.
 * - Enum-like wire values stay `String` (constants live in the `*Values` objects) so an unknown
 *   future value renders as text instead of throwing.
 * - Types that can carry secret material override `toString()` so a stray log or crash report
 *   never prints the value. They are never persisted by this layer.
 */

// ── Shared building blocks ─────────────────────────────────────────────────────────

/** `ErrorInfo` (common.ts). */
@Serializable
data class ErrorInfo(
  val code: String = "",
  val message: String = "",
)

/** A `{ id, name }` pair (runtime bots, `recall` bots, `runtime.account.remove` bots). */
@Serializable
data class BotRef(
  val id: String,
  val name: String = "",
)

/**
 * `"all" | string[]` (Bot.allowedDevices, VaultBots). [All] encodes as the literal `"all"`,
 * [Only] as the id array.
 */
@Serializable(with = AllOrListSerializer::class)
sealed interface AllOrList {
  data object All : AllOrList

  data class Only(val ids: List<String>) : AllOrList

  companion object {
    const val ALL = "all"
  }
}

object AllOrListSerializer : KSerializer<AllOrList> {
  override val descriptor: SerialDescriptor = JsonElement.serializer().descriptor

  override fun serialize(encoder: Encoder, value: AllOrList) {
    val json = encoder as? JsonEncoder ?: error("AllOrListSerializer only supports JSON")
    val element: JsonElement =
      when (value) {
        AllOrList.All -> JsonPrimitive(AllOrList.ALL)
        is AllOrList.Only -> JsonArray(value.ids.map { JsonPrimitive(it) })
      }
    json.encodeJsonElement(element)
  }

  override fun deserialize(decoder: Decoder): AllOrList {
    val json = decoder as? JsonDecoder ?: error("AllOrListSerializer only supports JSON")
    return when (val element = json.decodeJsonElement()) {
      is JsonArray -> AllOrList.Only(element.mapNotNull { (it as? JsonPrimitive)?.contentOrNull })
      is JsonPrimitive -> if (element.contentOrNull == AllOrList.ALL) AllOrList.All else AllOrList.Only(emptyList())
      else -> AllOrList.Only(emptyList())
    }
  }
}

/**
 * A three-state field for `update` calls whose wire field is `.nullable().optional()`:
 * [Keep] omits the key, [Clear] sends JSON `null`, [Set] sends the value.
 */
sealed interface Patch<out T> {
  data object Keep : Patch<Nothing>

  data object Clear : Patch<Nothing>

  data class Set<out T>(val value: T) : Patch<T>
}

object RiskValues {
  const val READ = "read"
  const val WRITE = "write"
  const val EXEC = "exec"
  const val DESTRUCTIVE = "destructive"
}

object PolicyModeValues {
  const val AUTO = "auto"
  const val ASK = "ask"
  const val DENY = "deny"
}

/**
 * `ApprovalMode` (domain.ts): the three approval modes, in picker order.
 *
 * - Paranoid: ask the person before any change, command or destructive action.
 * - Auto (the default): Boss reviews and approves automatically, destructive actions included;
 *   the person is asked only when Boss thinks the action should be denied, with Boss's reason.
 * - Yolo: no approvals at all.
 *
 * Older Hubs (and stored values) used other names; [normalize] maps them like the Hub's
 * `normalizeApprovalMode` so a cached profile still shows the right choice.
 */
object ApprovalModeValues {
  const val PARANOID = "paranoid"
  const val AUTO = "auto"
  const val YOLO = "yolo"
  const val DEFAULT = AUTO
  val ALL = listOf(PARANOID, AUTO, YOLO)

  private val LEGACY = mapOf(
    "manual" to PARANOID,
    "cautious" to PARANOID,
    "ask" to PARANOID,
    "smart" to AUTO,
    "off" to YOLO,
    "bypass" to YOLO,
  )

  /** The current mode name for [raw], or null when it names no mode. */
  fun normalize(raw: String?): String? {
    val key = raw?.trim()?.lowercase() ?: return null
    return if (key in ALL) key else LEGACY[key]
  }

  fun label(mode: String): String = when (normalize(mode)) {
    PARANOID -> "Paranoid"
    YOLO -> "Yolo"
    else -> "Auto"
  }

  fun description(mode: String): String = when (normalize(mode)) {
    PARANOID -> "Ask me before running actions (strict checks)."
    YOLO -> "No approvals at all."
    else -> "Boss approves automatically, including destructive actions; only asks you in plain " +
      "English if Boss thinks it should be denied."
  }

  /** The bot `safetyPreset` wire name that caps a bot at [mode] (`PRESET_MODE` in domain.ts). */
  fun safetyPreset(mode: String): String = when (normalize(mode)) {
    PARANOID -> "cautious"
    YOLO -> "full_access"
    else -> "balanced"
  }

  /** `approvalPolicy(mode)` (domain.ts): the device policy a mode applies. */
  fun policy(mode: String): DevicePolicy = when (normalize(mode)) {
    PARANOID -> DevicePolicy()
    YOLO -> DevicePolicy(
      read = PolicyModeValues.AUTO,
      write = PolicyModeValues.AUTO,
      exec = PolicyModeValues.AUTO,
      destructive = PolicyModeValues.AUTO,
      autoWhenTainted = listOf(RiskValues.WRITE, RiskValues.EXEC, RiskValues.DESTRUCTIVE),
    )
    else -> DevicePolicy(
      read = PolicyModeValues.AUTO,
      write = PolicyModeValues.AUTO,
      exec = PolicyModeValues.AUTO,
      destructive = PolicyModeValues.ASK,
      judge = true,
    )
  }

  /** `policyMode` (domain.ts): the mode [policy] matches, or null once it was changed risk by risk. */
  fun modeOf(current: DevicePolicy): String? = ALL.firstOrNull { mode ->
    val p = policy(mode)
    p.read == current.read && p.write == current.write && p.exec == current.exec &&
      p.destructive == current.destructive &&
      p.autoWhenTainted.sorted() == current.autoWhenTainted.sorted() &&
      (p.judge ?: false) == (current.judge ?: false)
  }

  /** The mode a bot `safetyPreset` wire name stands for, or null for an unknown preset. */
  fun fromSafetyPreset(preset: String?): String? = when (preset) {
    "cautious" -> PARANOID
    "balanced" -> AUTO
    "full_access" -> YOLO
    else -> null
  }
}

/** `REASONING_EFFORTS` (reasoning.ts). `"off"` is accepted by the Hub as an alias of `"none"`. */
object ReasoningEffortValues {
  const val NONE = "none"
  const val MINIMAL = "minimal"
  const val LOW = "low"
  const val MEDIUM = "medium"
  const val HIGH = "high"
  const val XHIGH = "xhigh"
  const val MAX = "max"
  val ALL = listOf(NONE, MINIMAL, LOW, MEDIUM, HIGH, XHIGH, MAX)
}

/** `ModelFilter` (model-filter.ts). `mode`: `all_except` | `only`. */
@Serializable
data class ModelFilter(
  val mode: String = "all_except",
  val ids: List<String> = emptyList(),
) {
  fun enabled(model: String): Boolean = if (mode == "only") model in ids else model !in ids
}

/** `ModelReasoning` (reasoning.ts). */
@Serializable
data class ModelReasoning(
  val levels: List<String> = emptyList(),
  val default: String? = null,
)

// ── Bots (domain.ts, git.ts, proactive.ts, capabilities.ts) ────────────────────────

/**
 * `BotBrain` (discriminated on `kind`: `api` | `harness` | `runtime`). Flattened: unused
 * fields stay null and are omitted on the wire. `runtime` is the legacy spelling of `harness`.
 */
@Serializable
data class BotBrain(
  val kind: String,
  val providerId: String? = null,
  val runtimeId: String? = null,
  val accountId: String? = null,
  val model: String? = null,
  val reasoning: String? = null,
) {
  /** `brainId()` in domain.ts. */
  val brainId: String?
    get() =
      when (kind) {
        KIND_HARNESS, KIND_RUNTIME ->
          if (runtimeId != null && accountId != null) "harness:$runtimeId:$accountId" else null
        KIND_API -> providerId?.let { "api:$it" }
        else -> null
      }

  companion object {
    const val KIND_API = "api"
    const val KIND_HARNESS = "harness"
    const val KIND_RUNTIME = "runtime"

    fun api(providerId: String?, model: String? = null, reasoning: String? = null) =
      BotBrain(KIND_API, providerId = providerId, model = model, reasoning = reasoning)

    fun harness(runtimeId: String, accountId: String, model: String? = null, reasoning: String? = null) =
      BotBrain(KIND_HARNESS, runtimeId = runtimeId, accountId = accountId, model = model, reasoning = reasoning)
  }
}

/** `BrainRef` (`harness` with runtimeId+accountId, or `api` with providerId). */
@Serializable
data class BrainRef(
  val kind: String,
  val runtimeId: String? = null,
  val accountId: String? = null,
  val providerId: String? = null,
) {
  companion object {
    fun harness(runtimeId: String, accountId: String) = BrainRef("harness", runtimeId = runtimeId, accountId = accountId)

    fun api(providerId: String) = BrainRef("api", providerId = providerId)
  }
}

/** `BotRepoAccess` (git.ts). `permission`: `read` | `branch_pr` | `write`. */
@Serializable
data class BotRepoAccess(
  val accountId: String,
  val provider: String,
  val baseUrl: String,
  val owner: String,
  val name: String,
  val defaultBranch: String? = null,
  val permission: String = "read",
)

/** `SandboxPath` (domain.ts). */
@Serializable
data class SandboxPath(
  val device: String,
  val path: String,
  val ro: Boolean = true,
)

/** `BotSandbox` (discriminated on `mode`: `sandboxed` | `scoped` | `host`). */
@Serializable
data class BotSandbox(
  val mode: String = MODE_SANDBOXED,
  val paths: List<SandboxPath> = emptyList(),
) {
  companion object {
    const val MODE_SANDBOXED = "sandboxed"
    const val MODE_SCOPED = "scoped"
    const val MODE_HOST = "host"
  }
}

/** `BotProactive` (proactive.ts, `.strict()`): every key here is one the Hub accepts. */
@Serializable
data class BotProactive(
  val mode: String = "off",
  val checkInIntervalMinutes: Int? = null,
  val maxPerDay: Int? = null,
  val quietHoursStart: String? = null,
  val quietHoursEnd: String? = null,
  val timezone: String? = null,
  val guidance: String? = null,
) {
  companion object {
    const val MODE_OFF = "off"
    const val MODE_FOLLOW_UPS = "follow_ups"
    const val MODE_PROACTIVE = "proactive"
  }
}

/** `CapabilitySource` (discriminated on `kind`: `provider` | `brain` | `vault` | `recipe`). */
@Serializable
data class CapabilitySource(
  val kind: String,
  val providerId: String? = null,
  val brainId: String? = null,
  val itemId: String? = null,
  val recipeId: String? = null,
  val vaultItemId: String? = null,
)

/** `CapabilitySelection`. Either [source] or the legacy [providerId] is set. */
@Serializable
data class CapabilitySelection(
  val source: CapabilitySource? = null,
  val providerId: String? = null,
  val model: String,
  val options: Map<String, String>? = null,
)

/** `CapabilitySlot` values. */
object CapabilitySlots {
  const val STT = "stt"
  const val TTS = "tts"
  const val IMAGE = "image"
  const val VIDEO = "video"
  const val X_SEARCH = "x_search"
  const val WEB_SEARCH = "web_search"
  val ALL = listOf(STT, TTS, IMAGE, VIDEO, X_SEARCH, WEB_SEARCH)
}

/** `CapabilitySelections`: one optional selection per slot. */
@Serializable
data class CapabilitySelections(
  val stt: CapabilitySelection? = null,
  val tts: CapabilitySelection? = null,
  val image: CapabilitySelection? = null,
  val video: CapabilitySelection? = null,
  @SerialName("x_search") val xSearch: CapabilitySelection? = null,
  @SerialName("web_search") val webSearch: CapabilitySelection? = null,
) {
  operator fun get(slot: String): CapabilitySelection? =
    when (slot) {
      CapabilitySlots.STT -> stt
      CapabilitySlots.TTS -> tts
      CapabilitySlots.IMAGE -> image
      CapabilitySlots.VIDEO -> video
      CapabilitySlots.X_SEARCH -> xSearch
      CapabilitySlots.WEB_SEARCH -> webSearch
      else -> null
    }
}

/** `SavedBot`: `bot.create` / `bot.update` / `bot.setModel`. */
@Serializable
data class SavedBotResult(
  val bot: Bot,
  val warnings: List<String> = emptyList(),
)

@Serializable
data class BotDeleteResult(val deleted: Boolean = false)

@Serializable
data class BotReorderResult(val botIds: List<String> = emptyList())

@Serializable
data class BotStartersResult(
  val bots: List<Bot> = emptyList(),
  val primaryBotId: String? = null,
)

/** One `bot.starters.create` entry. */
@Serializable
data class BotStarterSpec(
  val preset: String,
  val model: ModelRef? = null,
  val brain: BotBrain? = null,
  val avatar: String? = null,
)

@Serializable
data class ToolCatalogEntry(
  val name: String,
  val summary: String = "",
)

@Serializable
data class ToolCatalogResult(val tools: List<ToolCatalogEntry> = emptyList())

/**
 * `BotFields` for `bot.create`, and (with [Patch] semantics) `bot.update`. Null means "not
 * sent". Use [BotUpdate] to clear a nullable field on update.
 */
data class BotFieldsInput(
  val name: String? = null,
  val avatar: String? = null,
  val instructions: String? = null,
  val personality: String? = null,
  val model: ModelRef? = null,
  val modelPresetId: String? = null,
  val capabilities: CapabilitySelections? = null,
  val tools: List<String>? = null,
  val skills: List<String>? = null,
  val allowedDevices: AllOrList? = null,
  val repos: List<BotRepoAccess>? = null,
  val visibility: String? = null,
  val sharedWith: List<String>? = null,
  val ownerCanRead: Boolean? = null,
  val sharedMemory: Boolean? = null,
  val sandbox: BotSandbox? = null,
)

/** The nullable-on-update parts of `bot.update` (null on the wire restores the Hub default). */
data class BotUpdate(
  val fields: BotFieldsInput = BotFieldsInput(),
  val reasoningEffort: Patch<String> = Patch.Keep,
  val brain: Patch<BotBrain> = Patch.Keep,
  val backupBrain: Patch<BotBrain> = Patch.Keep,
  val safetyPreset: Patch<String> = Patch.Keep,
  val proactive: Patch<BotProactive> = Patch.Keep,
)

// ── Git (git.ts) ───────────────────────────────────────────────────────────────────

@Serializable
data class GitAccountView(
  val id: String,
  val provider: String,
  val label: String,
  val baseUrl: String = "",
  val username: String? = null,
  val email: String? = null,
  val status: String = "unverified",
  val lastError: String? = null,
  val createdAt: Long = 0L,
  val updatedAt: Long = 0L,
  val lastUsedAt: Long? = null,
)

@Serializable
data class GitRepoSummary(
  val accountId: String,
  val provider: String,
  val owner: String,
  val name: String,
  val fullName: String = "",
  val description: String? = null,
  val defaultBranch: String = "main",
  @SerialName("private") val isPrivate: Boolean = false,
  val htmlUrl: String = "",
  val cloneUrl: String = "",
  val updatedAt: String? = null,
)

@Serializable
data class GitRepoSyncEntry(
  val accountId: String,
  val owner: String,
  val name: String,
  val ok: Boolean = false,
  val status: String? = null,
  val branch: String? = null,
  val headSha: String? = null,
  val defaultBranch: String? = null,
  val localPath: String? = null,
  val error: String? = null,
)

@Serializable
data class GitAccountListResult(val accounts: List<GitAccountView> = emptyList())

@Serializable
data class GitAccountResult(val account: GitAccountView)

@Serializable
data class GitReposResult(
  val repos: List<GitRepoSummary> = emptyList(),
  val hasMore: Boolean = false,
)

@Serializable
data class GitBotSyncResult(val results: List<GitRepoSyncEntry> = emptyList())

/** `GitAccountAddParams`. [token] is a raw credential: inbound only, never echoed. */
data class GitAccountAddInput(
  val provider: String,
  val label: String,
  val token: String,
  val baseUrl: String? = null,
  val username: String? = null,
  val email: String? = null,
  val verify: Boolean? = null,
) {
  override fun toString(): String = "GitAccountAddInput(provider=$provider, label=$label, token=<redacted>)"
}

/** `GitAccountUpdateParams`. `username`/`email` are nullable on update (null clears). */
data class GitAccountUpdateInput(
  val id: String,
  val label: String? = null,
  val token: String? = null,
  val username: Patch<String> = Patch.Keep,
  val email: Patch<String> = Patch.Keep,
  val verify: Boolean? = null,
) {
  override fun toString(): String = "GitAccountUpdateInput(id=$id, label=$label, token=${if (token != null) "<redacted>" else "null"})"
}

// ── Bot email: AgentMail / Purelymail (connectors.ts) ──────────────────────────────

@Serializable
data class BotEmailView(
  val botId: String,
  val provider: String? = null,
  val address: String,
  val status: String = "connected",
  val lastError: String? = null,
  val lastSeenAt: Long? = null,
  val attached: Boolean? = null,
  val protocol: String? = null,
  val deleteAfterFetch: Boolean? = null,
  val imapFolder: String? = null,
  val pollIntervalSec: Int? = null,
  val smtpHost: String? = null,
  val smtpPort: Int? = null,
  val inboundHost: String? = null,
  val inboundPort: Int? = null,
  val username: String? = null,
  val lastCheckedAt: Long? = null,
  val createdAt: Long = 0L,
  val updatedAt: Long = 0L,
)

@Serializable
data class OwnerEmailAddressView(
  val id: String,
  val address: String,
  val verified: Boolean = false,
  val createdAt: Long = 0L,
  val verifiedAt: Long? = null,
)

@Serializable
data class AgentMailKeyScopeView(
  val type: String,
  val address: String? = null,
)

@Serializable
data class AgentMailStatusView(
  val connected: Boolean = false,
  val status: String? = null,
  val lastError: String? = null,
  val keyScope: AgentMailKeyScopeView? = null,
  val inboxes: List<BotEmailView> = emptyList(),
  val addresses: List<OwnerEmailAddressView> = emptyList(),
  val updatedAt: Long? = null,
)

@Serializable
data class AgentMailStatusResult(val status: AgentMailStatusView)

@Serializable
data class BotEmailInboxResult(val inbox: BotEmailView)

@Serializable
data class BotEmailInboxNullableResult(val inbox: BotEmailView? = null)

@Serializable
data class AgentMailAvailableResult(val addresses: List<String> = emptyList())

@Serializable
data class OwnerEmailAddressResult(val address: OwnerEmailAddressView)

@Serializable
data class PurelymailTestResult(
  val ok: Boolean = false,
  val messageCount: Int? = null,
)

@Serializable
data class PurelymailSyncResult(
  val inbox: BotEmailView,
  val fetched: Int = 0,
  val ingested: Int = 0,
  val deleted: Int = 0,
)

/**
 * `BotEmailPurelymail{Test,Connect,Update}Params` in one shape; the client sends only the keys
 * the chosen method accepts. [password] is a raw credential: inbound only.
 */
data class PurelymailInput(
  val botId: String? = null,
  val address: String? = null,
  val password: String? = null,
  val apiKeyVaultItemId: String? = null,
  val username: Patch<String> = Patch.Keep,
  val displayName: String? = null,
  val protocol: String? = null,
  val deleteAfterFetch: Boolean? = null,
  val imapFolder: String? = null,
  val pollIntervalSec: Int? = null,
  val smtpHost: String? = null,
  val smtpPort: Int? = null,
  val inboundHost: String? = null,
  val inboundPort: Int? = null,
) {
  override fun toString(): String =
    "PurelymailInput(botId=$botId, address=$address, password=${if (password != null) "<redacted>" else "null"})"
}

// ── Brains: providers, runtimes, presets, usage (methods.ts, runtimes.ts) ──────────

/** `ProviderView`. The key itself never leaves the Hub; [hasKey] says one is stored. */
@Serializable
data class ProviderView(
  val id: String,
  val scope: String = "user",
  val kind: String = "openai-compatible",
  val name: String,
  val baseUrl: String? = null,
  val auth: String = "api_key",
  val models: List<String> = emptyList(),
  val enabled: Boolean = true,
  val createdAt: Long = 0L,
  val privateHost: Boolean? = null,
  val subscription: String? = null,
  val modelFilter: ModelFilter? = null,
  val mine: Boolean = false,
  val hasKey: Boolean = false,
  val reasoning: Map<String, ModelReasoning>? = null,
  val allowSwarm: Boolean? = null,
)

@Serializable
data class ProviderListResult(val providers: List<ProviderView> = emptyList())

@Serializable
data class ProviderResult(val provider: ProviderView)

@Serializable
data class RemovedResult(val removed: Boolean = false)

@Serializable
data class ProviderChatTest(
  val ok: Boolean = false,
  val latencyMs: Long = 0L,
  val error: ErrorInfo? = null,
)

@Serializable
data class ProviderTestResult(
  val ok: Boolean = false,
  val models: List<String> = emptyList(),
  val modelFilter: ModelFilter? = null,
  val reasoning: Map<String, ModelReasoning>? = null,
  val error: ErrorInfo? = null,
  val chat: ProviderChatTest? = null,
)

@Serializable
data class ProviderSubscriptionOption(
  val subscription: String,
  val label: String = "",
  /** `available` | `disabled` | `not_configured`. */
  val availability: String = "not_configured",
)

@Serializable
data class ProviderSubscriptionsResult(val subscriptions: List<ProviderSubscriptionOption> = emptyList())

/** `SignInStarted` (RFC 8628 device grant). */
@Serializable
data class SignInStarted(
  val signInId: String,
  val userCode: String,
  val verificationUri: String,
  val verificationUriComplete: String? = null,
  val expiresAt: Long = 0L,
  val intervalMs: Long = 5_000L,
)

/** `SignInPollResult` (discriminated on `status`: pending|denied|expired|failed|ok). */
@Serializable
data class SignInPollResult(
  val status: String,
  val error: ErrorInfo? = null,
  val provider: ProviderView? = null,
) {
  companion object {
    const val PENDING = "pending"
    const val DENIED = "denied"
    const val EXPIRED = "expired"
    const val FAILED = "failed"
    const val OK = "ok"
  }
}

/** `ProviderAddParams`. Exactly one of [apiKey]/[apiKeyRef] (or neither for keyless). */
data class ProviderAddInput(
  val name: String,
  val kind: String,
  val baseUrl: String? = null,
  val apiKey: String? = null,
  val apiKeyRef: String? = null,
  val allowPrivateHost: Boolean = false,
) {
  override fun toString(): String =
    "ProviderAddInput(name=$name, kind=$kind, baseUrl=$baseUrl, apiKey=${if (apiKey != null) "<redacted>" else "null"}, apiKeyRef=$apiKeyRef)"
}

/** `UsageWindow` (runtimes.ts): "5-hour", "Weekly"…; [resetsAt] in epoch millis when known. */
@Serializable
data class UsageWindow(
  val name: String = "",
  val usedPercent: Double = 0.0,
  val resetsAt: Long? = null,
)

@Serializable
data class RuntimeUsage(
  val windows: List<UsageWindow> = emptyList(),
  val checkedAt: Long = 0L,
)

/** `RuntimeView`. `status`: managed|system|missing. */
@Serializable
data class RuntimeView(
  val id: String,
  val status: String = "missing",
  val path: String? = null,
  val version: String? = null,
  val latest: String? = null,
  val progress: String? = null,
  val error: String? = null,
  val bots: List<BotRef> = emptyList(),
  val enabled: Boolean? = null,
  val usage: RuntimeUsage? = null,
)

@Serializable
data class RuntimeListResult(val runtimes: List<RuntimeView> = emptyList())

/** One signed-in account's limits (`SubscriptionUsage.accounts[]` in runtimes.ts). */
@Serializable
data class SubscriptionAccountUsage(
  /** Its email, or a name. Provider text: render as plain text only. */
  val label: String = "",
  val windows: List<UsageWindow> = emptyList(),
  /** The account is in use, but its usage couldn't be read just now. */
  val unavailable: Boolean? = null,
)

/**
 * `SubscriptionUsage` (runtimes.ts). [id] is a `SubscriptionId` (claude-code|codex|grok|
 * antigravity|opencode-go|commandcode), kept as a String so a future one still decodes.
 */
@Serializable
data class SubscriptionUsage(
  val id: String = "",
  val accounts: List<SubscriptionAccountUsage> = emptyList(),
  val checkedAt: Long = 0L,
)

/** `usage.subscriptions` result, in the Hub's canonical order. Owner only. */
@Serializable
data class SubscriptionUsageResult(val subscriptions: List<SubscriptionUsage> = emptyList())

/** `RuntimeAccountView`. `signIn`: signed-in|signed-out|unknown|refused. */
@Serializable
data class RuntimeAccountView(
  val id: String,
  val label: String = "",
  val email: String? = null,
  val createdAt: Long = 0L,
  val signIn: String = "unknown",
  val refused: Boolean = false,
  val ready: Boolean = false,
  val reason: String? = null,
  val allowSwarm: Boolean? = null,
)

/** `HarnessView`. `adapter`: ready|coming-soon|unsupported. */
@Serializable
data class HarnessView(
  val id: String,
  val accounts: List<RuntimeAccountView>? = null,
  val found: String = "none",
  val path: String? = null,
  val version: String? = null,
  val tooOld: Boolean = false,
  val signIn: String = "unknown",
  val account: String? = null,
  val mode: String? = null,
  val adapter: String = "unsupported",
)

@Serializable
data class RuntimeScanResult(val harnesses: List<HarnessView> = emptyList())

@Serializable
data class RuntimeAccountListResult(val accounts: List<RuntimeAccountView> = emptyList())

@Serializable
data class RuntimeAccountAddResult(val accountId: String)

@Serializable
data class RuntimeAccountRemoveResult(
  val bots: List<BotRef> = emptyList(),
  val removed: Boolean = false,
)

/** `{ ok: boolean }` replies (runtime.*, runtime.login.*). */
@Serializable
data class OkFlagResult(val ok: Boolean = false)

@Serializable
data class BrainModel(
  val id: String,
  val label: String? = null,
  val reasoning: List<String> = emptyList(),
)

@Serializable
data class BrainView(
  val id: String,
  val ref: BrainRef,
  val label: String = "",
  val account: String? = null,
  val ready: Boolean = false,
  val reason: String? = null,
  val models: List<BrainModel> = emptyList(),
  val allowSwarm: Boolean? = null,
)

@Serializable
data class BrainListResult(val brains: List<BrainView> = emptyList())

@Serializable
data class BrainApprovalResult(val brain: BotBrain? = null)

@Serializable
data class BrainSwarmResult(
  val brain: BrainRef,
  val allowSwarm: Boolean = false,
)

@Serializable
data class ReasoningDefaultResult(val effort: String? = null)

/** `ModelPresetView`. */
@Serializable
data class ModelPresetView(
  val id: String,
  val scope: String = "user",
  val name: String,
  val providerId: String,
  val model: String,
  val temperature: Double? = null,
  val thinkingBudget: Int? = null,
  val createdAt: Long = 0L,
  val mine: Boolean = false,
)

@Serializable
data class ModelPresetListResult(val modelPresets: List<ModelPresetView> = emptyList())

@Serializable
data class ModelPresetResult(val modelPreset: ModelPresetView)

/** `ModelPresetFields` / `modelPreset.update` params (all but [name], [providerId], [model] optional). */
data class ModelPresetInput(
  val name: String? = null,
  val providerId: String? = null,
  val model: String? = null,
  val temperature: Double? = null,
  val thinkingBudget: Int? = null,
  val shared: Boolean? = null,
)

@Serializable
data class ModelTrustResult(val trusted: List<String> = emptyList())

@Serializable
data class UsageDay(
  val day: String,
  val requests: Long = 0L,
  val inputTokens: Long = 0L,
  val outputTokens: Long = 0L,
)

@Serializable
data class UsageResult(
  val days: List<UsageDay> = emptyList(),
  val dailyTokens: Long? = null,
)

@Serializable
data class UsageBudgetResult(val dailyTokens: Long? = null)

// ── Capabilities & recipes (capabilities.ts, recipe.ts) ────────────────────────────

@Serializable
data class CapabilityOffer(
  val slot: String,
  val providerId: String? = null,
  val providerName: String? = null,
  val models: List<String> = emptyList(),
  val modelFilter: ModelFilter? = null,
  val source: CapabilitySource? = null,
  val label: String? = null,
  val note: String? = null,
  val available: Boolean? = null,
  val needsApproval: Boolean? = null,
)

@Serializable
data class CapabilityVaultKey(
  val itemId: String,
  val label: String = "",
  val serviceName: String = "",
  val service: String? = null,
)

@Serializable
data class CapabilityHint(
  val slot: String,
  val hint: String = "",
)

@Serializable
data class CapabilityListResult(
  val selections: CapabilitySelections = CapabilitySelections(),
  val offers: List<CapabilityOffer> = emptyList(),
  val allSelections: CapabilitySelections? = null,
  val sourceOffers: List<CapabilityOffer>? = null,
  val vaultKeys: List<CapabilityVaultKey>? = null,
  val hints: List<CapabilityHint>? = null,
)

@Serializable
data class CapabilitySetResult(
  val selections: CapabilitySelections = CapabilitySelections(),
  val allSelections: CapabilitySelections? = null,
)

@Serializable
data class CapabilityTestResult(
  val ok: Boolean = false,
  val output: String = "",
  val attachments: List<Attachment>? = null,
)

@Serializable
data class RecipeLastTest(
  val at: Long = 0L,
  val ok: Boolean = false,
  val error: String? = null,
)

/** `RecipeView`. `status`: draft|active|broken. */
@Serializable
data class RecipeView(
  val id: String,
  val userId: String = "",
  val name: String,
  val service: String = "",
  val slot: String = "",
  val hosts: List<String> = emptyList(),
  val version: Int = 0,
  val status: String = "draft",
  val draft: Boolean = false,
  val pending: Boolean? = null,
  val lastTest: RecipeLastTest? = null,
  val createdAt: Long = 0L,
  val updatedAt: Long = 0L,
)

@Serializable
data class RecipeListResult(val recipes: List<RecipeView> = emptyList())

/** `recipe.get`. The full `Recipe` documents are large and versioned: kept as raw JSON. */
@Serializable
data class RecipeGetResult(
  val recipe: RecipeView,
  val published: JsonObject? = null,
  val draft: JsonObject? = null,
)

@Serializable
data class RecipeResult(val recipe: RecipeView)

@Serializable
data class DeletedResult(val deleted: Boolean = false)

// ── External Bot Bridge (bridge.ts) ────────────────────────────────────────────────

/** `ExternalAppSummary`. Never carries the token or the webhook secret. */
@Serializable
data class ExternalAppSummary(
  val id: String,
  val userId: String = "",
  val name: String,
  val slug: String = "",
  val enabled: Boolean = true,
  val botIds: List<String> = emptyList(),
  val tokenPrefix: String = "",
  val webhookUrl: String? = null,
  val hasWebhookSecret: Boolean = false,
  val allowPrivateWebhook: Boolean = false,
  val pendingOutboxCount: Int = 0,
  val createdAt: Long = 0L,
  val updatedAt: Long = 0L,
  val lastSeenAt: Long? = null,
)

@Serializable
data class BridgeListResult(val apps: List<ExternalAppSummary> = emptyList())

/** `bridge.create`: the [token] (and [webhookSecret]) are shown once and never again. */
@Serializable
data class BridgeCreateResult(
  val app: ExternalAppSummary,
  val token: String,
  val webhookSecret: String? = null,
) {
  override fun toString(): String =
    "BridgeCreateResult(app=$app, token=<redacted>, webhookSecret=${if (webhookSecret != null) "<redacted>" else "null"})"
}

@Serializable
data class BridgeAppResult(val app: ExternalAppSummary)

@Serializable
data class BridgeRotateTokenResult(
  val app: ExternalAppSummary,
  val token: String,
) {
  override fun toString(): String = "BridgeRotateTokenResult(app=$app, token=<redacted>)"
}

@Serializable
data class BridgeRotateWebhookSecretResult(
  val app: ExternalAppSummary,
  val webhookSecret: String,
) {
  override fun toString(): String = "BridgeRotateWebhookSecretResult(app=$app, webhookSecret=<redacted>)"
}

@Serializable
data class BridgeTestWebhookResult(
  val ok: Boolean = false,
  val status: Int? = null,
  val latencyMs: Long = 0L,
  val error: String? = null,
)

/** `BridgeCreateParams`. */
data class BridgeCreateInput(
  val name: String,
  val botIds: List<String>,
  val slug: String? = null,
  val webhookUrl: String? = null,
  val generateWebhookSecret: Boolean? = null,
  val allowPrivateWebhook: Boolean? = null,
)

/** `BridgeUpdateParams`. [webhookUrl] `Clear` removes the webhook. */
data class BridgeUpdateInput(
  val id: String,
  val name: String? = null,
  val botIds: List<String>? = null,
  val webhookUrl: Patch<String> = Patch.Keep,
  val allowPrivateWebhook: Boolean? = null,
  val enabled: Boolean? = null,
)

object BridgeLimits {
  const val MAX_APPS = 32
  const val MAX_BOTS = 32
  const val TOKEN_PREFIX = "boky_ext_"
}

// ── Standard connectors, MCP servers, Composio (connectors.ts) ─────────────────────

@Serializable
data class ConnectorProviderView(
  val id: String,
  val name: String = "",
  val domains: List<String> = emptyList(),
  val help: String? = null,
  val helpUrl: String? = null,
  val unavailable: String? = null,
)

@Serializable
data class ConnectorCatalogueEntry(
  val kind: String,
  val name: String = "",
  val icon: String = "",
  val blurb: String = "",
  val help: String? = null,
  val helpUrl: String? = null,
  val providers: List<ConnectorProviderView>? = null,
)

/** `ConnectorView`. Never names the app password or a feed's secret path. */
@Serializable
data class ConnectorView(
  val id: String,
  val kind: String,
  val account: String = "",
  val label: String = "",
  val status: String = "connected",
  val detail: String? = null,
  val lastError: String? = null,
  val createdAt: Long = 0L,
  val updatedAt: Long = 0L,
  val lastUsedAt: Long? = null,
)

@Serializable
data class ConnectorListResult(
  val connectors: List<ConnectorView> = emptyList(),
  val catalogue: List<ConnectorCatalogueEntry> = emptyList(),
)

@Serializable
data class ConnectorResult(val connector: ConnectorView)

@Serializable
data class EmailServerSettings(
  val imapHost: String,
  val imapPort: Int,
  val smtpHost: String,
  val smtpPort: Int,
)

/** `ConnectorConnectParams` (discriminated on `kind`). Raw credentials: inbound only. */
sealed interface ConnectorConnectInput {
  data class Email(
    val email: String,
    val appPassword: String,
    val advanced: EmailServerSettings? = null,
  ) : ConnectorConnectInput {
    override fun toString(): String = "Email(email=$email, appPassword=<redacted>, advanced=$advanced)"
  }

  data class Calendar(
    val url: String,
    val name: String? = null,
  ) : ConnectorConnectInput {
    override fun toString(): String = "Calendar(url=<redacted>, name=$name)"
  }
}

@Serializable
data class McpConnectorToolView(
  val name: String,
  val title: String = "",
  val risk: String = "write",
  val locked: Boolean? = null,
)

/** `McpConnectorView`. `status`: connected|error|needs_sign_in. */
@Serializable
data class McpConnectorView(
  val id: String,
  val catalogueId: String = "custom",
  val name: String = "",
  val address: String = "",
  val toolCount: Int = 0,
  val status: String = "connected",
  val lastError: String? = null,
  val tools: List<McpConnectorToolView>? = null,
  val createdAt: Long = 0L,
  val updatedAt: Long = 0L,
  val lastUsedAt: Long? = null,
)

@Serializable
data class McpCatalogueEntry(
  val id: String,
  val name: String = "",
  val icon: String = "",
  val blurb: String = "",
  val addressLabel: String = "",
  val addressHint: String? = null,
  val tokenLabel: String = "",
  val tokenHint: String? = null,
  val tokenRequired: Boolean = false,
  val signIn: Boolean? = null,
  val clientId: String? = null,
)

@Serializable
data class McpServerListResult(
  val servers: List<McpConnectorView> = emptyList(),
  val catalogue: List<McpCatalogueEntry> = emptyList(),
)

@Serializable
data class McpServerAddResult(
  val server: McpConnectorView? = null,
  val authorizeUrl: String? = null,
)

@Serializable
data class McpSignInResult(val authorizeUrl: String)

@Serializable
data class McpServerResult(val server: McpConnectorView)

@Serializable
data class McpToolRiskResult(val tool: McpConnectorToolView)

/** `McpConnectorAddParams`. [token] is a raw credential: inbound only. */
data class McpServerAddInput(
  val catalogue: String,
  val address: String,
  val token: String? = null,
  val clientId: String? = null,
) {
  override fun toString(): String =
    "McpServerAddInput(catalogue=$catalogue, address=$address, token=${if (token != null) "<redacted>" else "null"}, clientId=$clientId)"
}

/** `McpSignInParams`. */
data class McpSignInInput(
  val id: String? = null,
  val catalogue: String? = null,
  val address: String? = null,
  val clientId: String? = null,
)

@Serializable
data class ComposioToolkitView(
  val slug: String,
  val name: String = "",
  val description: String? = null,
)

@Serializable
data class ComposioToolView(
  val slug: String,
  val name: String = "",
  val description: String? = null,
  val risk: String = "write",
  val recommended: Boolean? = null,
)

@Serializable
data class ComposioAccountView(
  val accountId: String,
  val email: String? = null,
  val label: String? = null,
  val alias: String? = null,
  val isDefault: Boolean? = null,
  val status: String = "connected",
  val connectedAt: Long? = null,
)

@Serializable
data class ComposioLinkView(
  val toolkit: String,
  val name: String = "",
  val status: String = "pending",
  val connectedAt: Long? = null,
  val lastError: String? = null,
  val accounts: List<ComposioAccountView>? = null,
  val tools: List<ComposioToolView>? = null,
)

/** `ComposioStatusView`. `approvalPreset`: reads_auto|ask_all. */
@Serializable
data class ComposioStatusView(
  val connected: Boolean = false,
  val mode: String? = null,
  val approvalPreset: String? = null,
  val status: String? = null,
  val lastError: String? = null,
  val links: List<ComposioLinkView> = emptyList(),
  val updatedAt: Long? = null,
)

@Serializable
data class ComposioStatusResult(val status: ComposioStatusView)

@Serializable
data class ComposioToolkitsResult(val toolkits: List<ComposioToolkitView> = emptyList())

@Serializable
data class ComposioLinkResult(
  val url: String,
  val link: ComposioLinkView,
  val accountId: String? = null,
)

@Serializable
data class ComposioRenameResult(val link: ComposioLinkView)

@Serializable
data class ComposioToolRiskResult(val tool: ComposioToolView)

// ── Memory & Wiki (domain.ts) ──────────────────────────────────────────────────────

@Serializable
data class WikiPageMetaView(
  val slug: String,
  val title: String = "",
  val summary: String = "",
  val updated: String = "",
  val platform: Boolean? = null,
  val folder: String? = null,
  val links: List<String>? = null,
)

@Serializable
data class WikiPageView(
  val slug: String,
  val title: String = "",
  val summary: String = "",
  val updated: String = "",
  val platform: Boolean? = null,
  val folder: String? = null,
  val links: List<String>? = null,
  val body: String = "",
  val sources: List<String> = emptyList(),
)

@Serializable
data class WikiListResult(val pages: List<WikiPageMetaView> = emptyList())

@Serializable
data class WikiReadResult(
  val page: WikiPageView,
  val revision: String,
)

@Serializable
data class WikiWriteResult(
  val slug: String,
  val revision: String,
  val created: Boolean = false,
)

@Serializable
data class WikiFolderRenameResult(val moved: Int = 0)

@Serializable
data class WikiPendingWrite(
  val id: String,
  val botId: String,
  val runId: String? = null,
  val kind: String = "write",
  val reason: String = "tainted",
  val taintSources: List<String> = emptyList(),
  val slug: String? = null,
  val title: String = "",
  val summary: String? = null,
  val folder: String? = null,
  val sources: List<String>? = null,
  val base: String? = null,
  val url: String? = null,
  val preview: String = "",
  val length: Int = 0,
  val createdAt: Long = 0L,
)

@Serializable
data class WikiPendingResult(val writes: List<WikiPendingWrite> = emptyList())

@Serializable
data class WikiPendingTextResult(val text: String = "")

@Serializable
data class ApprovedResult(val approved: Boolean = false)

@Serializable
data class DiscardedResult(val discarded: Boolean = false)

@Serializable
data class RejectedResult(val rejected: Boolean = false)

/** `wiki.write` params (`.strict()`). */
data class WikiWriteInput(
  val slug: String,
  val title: String,
  val summary: String,
  val body: String,
  val base: String? = null,
  val folder: String? = null,
)

@Serializable
data class RecallMemoryView(
  val id: String,
  val content: String = "",
  val source: String? = null,
  val createdAt: String? = null,
  /** `working` | `episodic`. */
  val kind: String = "working",
  val botId: String? = null,
  val importance: Double? = null,
)

@Serializable
data class RecallListResult(
  val provider: String? = null,
  val editable: Boolean = false,
  val memories: List<RecallMemoryView> = emptyList(),
  val nextCursor: String? = null,
  val total: Int? = null,
  val bots: List<BotRef>? = null,
)

@Serializable
data class MemoryDoc(
  val content: String = "",
  val base: String,
)

@Serializable
data class MemoryBotDoc(
  val botId: String,
  val name: String = "",
  val shared: Boolean = false,
  val content: String = "",
  val base: String,
)

@Serializable
data class MemoryExtraction(
  val provider: String,
  val model: String,
  val recommended: Boolean = false,
)

@Serializable
data class MemoryListResult(
  val user: MemoryDoc,
  val bots: List<MemoryBotDoc> = emptyList(),
  val extraction: MemoryExtraction? = null,
)

@Serializable
data class PendingMemoryWrite(
  val id: String,
  val botId: String,
  val runId: String? = null,
  /** `user` | `bot`. */
  val target: String = "user",
  /** `add` | `replace` | `remove`. */
  val action: String = "add",
  val text: String? = null,
  val current: String? = null,
  /** `tainted` | `unattended` | `approval`. */
  val reason: String = "tainted",
  val taintSources: List<String> = emptyList(),
  val createdAt: Long = 0L,
)

@Serializable
data class MemoryPendingResult(val writes: List<PendingMemoryWrite> = emptyList())

// ── Devices (domain.ts, desktop.ts, folders.ts) ───────────────────────────────────

@Serializable
data class DetectedTool(
  val name: String,
  val version: String? = null,
  val path: String? = null,
)

@Serializable
data class DeviceDesktopInfo(
  val session: String = "none",
  val name: String? = null,
)

/** `DeviceInfo` — node-reported, untrusted text: render as plain text only. */
@Serializable
data class DeviceInfoView(
  val os: String = "linux",
  val osVersion: String? = null,
  val arch: String = "",
  val hostname: String = "",
  val username: String = "",
  val homeDir: String = "",
  val shells: List<String> = emptyList(),
  val tools: List<DetectedTool> = emptyList(),
  val nodeVersion: String = "",
  val desktop: DeviceDesktopInfo? = null,
)

/** `DevicePolicy`. Each mode is `auto` | `ask` | `deny`. */
@Serializable
data class DevicePolicy(
  val read: String = PolicyModeValues.AUTO,
  val write: String = PolicyModeValues.ASK,
  val exec: String = PolicyModeValues.ASK,
  val destructive: String = PolicyModeValues.ASK,
  val autoWhenTainted: List<String> = emptyList(),
  val judge: Boolean? = null,
)

/**
 * The full `Device` (domain.ts) as Settings needs it. The lighter [Device] in
 * `ProtocolModels.kt` stays for the chat/state layer.
 */
@Serializable
data class HubDevice(
  val id: String,
  val userId: String = "",
  val name: String = "",
  /** `desktop` | `server` | `mobile`. */
  val kind: String = "desktop",
  val info: DeviceInfoView? = null,
  /** `online` | `offline`. */
  val status: String = "offline",
  val lastSeenAt: Long? = null,
  val sharedWith: List<String> = emptyList(),
  val policy: DevicePolicy = DevicePolicy(),
  val botOnly: Boolean? = null,
  val createdAt: Long = 0L,
  val revokedAt: Long? = null,
  val publicKey: String? = null,
  val certSerial: String? = null,
)

@Serializable
data class DeviceResult(val device: HubDevice)

@Serializable
data class DeviceLookupRequest(
  val name: String = "",
  val keyFingerprint: String = "",
  val requestedAt: Long = 0L,
  val expiresAt: Long = 0L,
)

@Serializable
data class DeviceLookupResult(val request: DeviceLookupRequest)

@Serializable
data class DeviceDenyResult(val denied: Boolean = false)

@Serializable
data class RevokedResult(val revoked: Boolean = false)

@Serializable
data class DeviceFact(
  val key: String,
  /** `auto` | `learned`. */
  val kind: String = "auto",
  val text: String = "",
  val source: String = "",
  val updatedAt: Long = 0L,
)

@Serializable
data class DeviceFactsResult(val facts: List<DeviceFact> = emptyList())

@Serializable
data class DeviceFactResult(val fact: DeviceFact)

@Serializable
data class DesktopBoxView(
  val id: String,
  val deviceId: String,
  val name: String = "",
  /** `pulling` | `starting` | `running` | `stopped` | `error`. */
  val state: String = "stopped",
  val progress: Int? = null,
  val detail: String? = null,
  val createdAt: Long = 0L,
  val lastUsedAt: Long? = null,
)

@Serializable
data class DesktopDeviceView(
  val deviceId: String,
  val online: Boolean = false,
  /** `podman` | `docker` | null. */
  val runtime: String? = null,
  val boxes: List<DesktopBoxView> = emptyList(),
  val supported: Boolean? = null,
)

@Serializable
data class DesktopResult(val desktop: DesktopDeviceView)

@Serializable
data class FolderRootsSettings(
  val roots: List<String> = emptyList(),
  val home: String = "",
  val user: String = "",
  val deviceId: String? = null,
  val unreadable: List<String> = emptyList(),
)

// ── Registry (methods.ts) ──────────────────────────────────────────────────────────

@Serializable
data class RegistryEntrySource(
  /** `bundled` | `git`. */
  val kind: String = "bundled",
  val url: String? = null,
)

@Serializable
data class RegistryEntryView(
  val name: String,
  val description: String = "",
  /** `skill` | `plugin`. */
  val kind: String = "skill",
  val version: String? = null,
  val source: RegistryEntrySource = RegistryEntrySource(),
  val hash: String? = null,
  val installed: Boolean = false,
  val updateAvailable: Boolean = false,
)

@Serializable
data class RegistryListResult(val entries: List<RegistryEntryView> = emptyList())

@Serializable
data class SkillNameResult(val name: String)

// ── Secret Vault & quarantine (vault.ts, secrets.ts) ───────────────────────────────

object VaultItemTypes {
  const val API_KEY = "api_key"
  const val LOGIN = "login"
  const val PASSKEY = "passkey"
  const val CARD = "card"
  const val SUDO = "sudo"
  const val SSH_KEY = "ssh_key"
}

/** `VaultSite`. `match`: `domain` | `host`. */
@Serializable
data class VaultSite(
  val host: String,
  val match: String = "domain",
)

/** `VaultItem`: metadata only, never a value. */
@Serializable
data class VaultItem(
  val id: String,
  val type: String,
  val name: String = "",
  val service: String? = null,
  val hosts: List<String>? = null,
  val envName: String? = null,
  val sites: List<VaultSite>? = null,
  val bots: AllOrList = AllOrList.All,
  val useFor: List<String>? = null,
  val device: String? = null,
  val sshItem: String? = null,
  val sshUsername: String? = null,
  val sudoUsesSshPassword: Boolean? = null,
  /** `active` | `revoked`. */
  val status: String = "active",
  /** `settings` | `chat` | `quarantine` | `import` | `legacy`. */
  val source: String = "settings",
  val botId: String? = null,
  val hasUsername: Boolean? = null,
  val hasPassword: Boolean? = null,
  val hasTotp: Boolean? = null,
  val hasNote: Boolean? = null,
  val rpId: String? = null,
  val brand: String? = null,
  val last4: String? = null,
  val sshAuth: String? = null,
  val publicKey: String? = null,
  val fingerprint: String? = null,
  val keyType: String? = null,
  val hasPassphrase: Boolean? = null,
  val hasSudoPassword: Boolean? = null,
  val expiresAt: Long? = null,
  val createdAt: Long = 0L,
  val updatedAt: Long = 0L,
  val lastUsedAt: Long? = null,
)

/**
 * `VaultValues` (discriminated on `type`), flattened. SECURITY: holds raw secret material.
 * Keep it in UI memory only — never log, persist, cache or put it in a saved state bundle.
 */
@Serializable
class VaultValues(
  val type: String,
  // api_key
  val key: String? = null,
  // login
  val username: String? = null,
  val password: String? = null,
  val totp: String? = null,
  // card
  val cardholderName: String? = null,
  val number: String? = null,
  val expMonth: String? = null,
  val expYear: String? = null,
  val code: String? = null,
  // ssh_key (password/sudoPassword shared with login/sudo)
  val privateKey: String? = null,
  val passphrase: String? = null,
  val publicKey: String? = null,
  val sudoPassword: String? = null,
  // passkey
  val credentialId: String? = null,
  val keyValue: String? = null,
  val rpId: String? = null,
  val userHandle: String? = null,
  val userName: String? = null,
  val counter: Long? = null,
  val discoverable: Boolean? = null,
  // all
  val note: String? = null,
) {
  override fun toString(): String = "VaultValues(type=$type, <redacted>)"

  override fun equals(other: Any?): Boolean =
    other is VaultValues && other.type == type && other.key == key && other.username == username &&
      other.password == password && other.totp == totp && other.cardholderName == cardholderName &&
      other.number == number && other.expMonth == expMonth && other.expYear == expYear &&
      other.code == code && other.privateKey == privateKey && other.passphrase == passphrase &&
      other.publicKey == publicKey && other.sudoPassword == sudoPassword &&
      other.credentialId == credentialId && other.keyValue == keyValue && other.rpId == rpId &&
      other.userHandle == userHandle && other.userName == userName && other.counter == counter &&
      other.discoverable == discoverable && other.note == note

  override fun hashCode(): Int = type.hashCode()

  companion object {
    fun apiKey(key: String, note: String? = null) = VaultValues(VaultItemTypes.API_KEY, key = key, note = note)

    fun login(username: String?, password: String?, totp: String? = null, note: String? = null) =
      VaultValues(VaultItemTypes.LOGIN, username = username, password = password, totp = totp, note = note)

    fun sudo(password: String, note: String? = null) = VaultValues(VaultItemTypes.SUDO, password = password, note = note)
  }
}

/** `VaultItemFields` for `vault.add`. */
@Serializable
data class VaultItemFields(
  val name: String,
  val service: String? = null,
  val hosts: List<String>? = null,
  val envName: String? = null,
  val sites: List<VaultSite>? = null,
  val bots: AllOrList? = null,
  val useFor: List<String>? = null,
  val device: String? = null,
  val sshItem: String? = null,
  val sshUsername: String? = null,
  val sudoUsesSshPassword: Boolean? = null,
)

/** `VaultItemUpdateFields`: [Patch] for the keys the Hub lets an update clear with `null`. */
data class VaultItemUpdateFields(
  val name: String? = null,
  val service: String? = null,
  val envName: String? = null,
  val sites: List<VaultSite>? = null,
  val bots: AllOrList? = null,
  val useFor: List<String>? = null,
  val hosts: Patch<List<String>> = Patch.Keep,
  val device: Patch<String> = Patch.Keep,
  val sshItem: Patch<String> = Patch.Keep,
  val sshUsername: Patch<String> = Patch.Keep,
  val sudoUsesSshPassword: Patch<Boolean> = Patch.Keep,
)

@Serializable
data class VaultListResult(val items: List<VaultItem> = emptyList())

@Serializable
data class VaultItemResult(val item: VaultItem)

@Serializable
data class VaultTotpCode(
  val code: String,
  val period: Int = 30,
  val validUntil: Long = 0L,
) {
  override fun toString(): String = "VaultTotpCode(code=<redacted>, period=$period, validUntil=$validUntil)"
}

/** `vault.reveal`. SECURITY: ephemeral, UI memory only. */
@Serializable
data class VaultRevealResult(
  val values: VaultValues,
  val totp: VaultTotpCode? = null,
) {
  override fun toString(): String = "VaultRevealResult(type=${values.type}, <redacted>)"
}

@Serializable
data class VaultDeleteResult(val deleted: Int = 0)

@Serializable
data class VaultRevokeResult(val changed: Int = 0)

/** `vault.ssh.generate` params. [sudoPassword] is a raw credential: inbound only. */
data class VaultSshGenerateInput(
  val name: String,
  val sshUsername: String? = null,
  val hosts: List<String>? = null,
  val bots: AllOrList? = null,
  val expiresIn: Long? = null,
  val sudoPassword: String? = null,
  val note: String? = null,
) {
  override fun toString(): String =
    "VaultSshGenerateInput(name=$name, sshUsername=$sshUsername, hosts=$hosts, sudoPassword=${if (sudoPassword != null) "<redacted>" else "null"})"
}

/** `UserSecret` (H-61 legacy secrets). */
@Serializable
data class UserSecret(
  val handle: String,
  val label: String = "",
  val use: SecretUse,
  val botId: String = "",
  val createdAt: Long = 0L,
)

@Serializable
data class SecretListResult(val secrets: List<UserSecret> = emptyList())

@Serializable
data class SecretDeleteResult(val deleted: Boolean = false)

/** `secret.keep` / `secret.discard`. `status`: pending|kept|discarded|expired. */
@Serializable
data class QuarantineStatusResult(val status: String)

/** `SecretSource` (discriminated on `kind`: file|url|tool|message). */
@Serializable
data class SecretSourceView(
  val kind: String,
  val deviceId: String? = null,
  val path: String? = null,
  val url: String? = null,
  val tool: String? = null,
)

@Serializable
data class SecretSourceRecord(
  val id: String,
  val source: SecretSourceView,
  val foundAt: Long = 0L,
)

@Serializable
data class SecretSourcesResult(val sources: List<SecretSourceRecord> = emptyList())

@Serializable
data class SecretForgetSourceResult(val forgotten: Boolean = false)

@Serializable
data class SecretScanStore(
  /** `messages` | `trace_steps` | `memories` | `memory_pending` | `audit` | `events`. */
  val store: String,
  val scanned: Long = 0L,
  val redacted: Long = 0L,
  val failed: Long = 0L,
  val done: Boolean = false,
)

@Serializable
data class SecretScanResult(
  val stores: List<SecretScanStore> = emptyList(),
  val done: Boolean = false,
)

// ── You / notifications (domain.ts, notifications.ts) ──────────────────────────────

@Serializable
data class UserResult(val user: User)

@Serializable
data class UserApprovalModeResult(
  val user: User,
  val devices: List<HubDevice> = emptyList(),
)

/** `NotificationPreferences` (strict on the Hub; all five keys always present). */
@Serializable
data class NotificationPreferences(
  val messages: Boolean = true,
  val approvals: Boolean = true,
  val errors: Boolean = true,
  val routines: Boolean = true,
  val tasks: Boolean = false,
)

/** `NotificationPreferencesPatch`: only the non-null keys are sent. */
data class NotificationPreferencesPatch(
  val messages: Boolean? = null,
  val approvals: Boolean? = null,
  val errors: Boolean? = null,
  val routines: Boolean? = null,
  val tasks: Boolean? = null,
)

@Serializable
data class NotificationPreferencesResult(val preferences: NotificationPreferences = NotificationPreferences())

// ── Advanced: Hub settings, config, status, updates, skills, audit ─────────────────

@Serializable
data class HubFeatures(
  val sharing: Boolean = false,
  val routines: Boolean = false,
  val projects: Boolean = false,
  val devices: Boolean = false,
)

/** `HubSettings`. Keys for `hub.settings.set`: [HubSettingKeys]. */
@Serializable
data class HubSettings(
  val features: HubFeatures = HubFeatures(),
  val runtimeSandbox: Boolean = false,
)

object HubSettingKeys {
  const val SHARING = "sharing"
  const val ROUTINES = "routines"
  const val PROJECTS = "projects"
  const val DEVICES = "devices"
  const val RUNTIME_SANDBOX = "runtimeSandbox"
}

@Serializable
data class HubDowntime(
  val from: Long = 0L,
  val to: Long = 0L,
  val ms: Long = 0L,
)

@Serializable
data class HubStatusResult(
  val startedAt: Long = 0L,
  val lastBeatAt: Long = 0L,
  val intervalMs: Long = 0L,
  val downtime: HubDowntime? = null,
)

/**
 * `ConfigProvenanceEntry`. [value] / [pendingValue] are `ConfigSettingValue` (null, boolean,
 * number, string, string[] or a model-price map), kept as raw JSON. `redacted` entries never
 * carry the secret.
 */
@Serializable
data class ConfigProvenanceEntry(
  val key: String,
  val env: String = "",
  /** `bootstrap` | `runtime`. */
  val layer: String = "runtime",
  /** `env` | `settings` | `default`. */
  val source: String = "default",
  val redacted: Boolean = false,
  val value: JsonElement? = null,
  val restartRequired: Boolean = false,
  val pendingSource: String? = null,
  val pendingValue: JsonElement? = null,
)

@Serializable
data class HubConfigDiagnostics(
  val restartRequired: Boolean = false,
  val entries: List<ConfigProvenanceEntry> = emptyList(),
)

/** `HubUpdateProgress` (events.ts). */
@Serializable
data class HubUpdateProgress(
  val percent: Int = 0,
  val phase: String = "check",
  val detail: String? = null,
  val startedAt: Long? = null,
  val updatedAt: Long? = null,
  val etaSeconds: Int? = null,
  val stalled: Boolean? = null,
  val recentLines: List<String>? = null,
)

/** `HubUpdateStatus` (events.ts). */
@Serializable
data class HubUpdateStatus(
  val state: String = "idle",
  val mode: String = "",
  val channel: String = "release",
  val canApply: Boolean = false,
  val currentVersion: String? = null,
  val currentCommit: String? = null,
  val latestVersion: String? = null,
  val latestCommit: String? = null,
  val releaseNotes: String? = null,
  val releaseUrl: String? = null,
  val publishedAt: Long? = null,
  val checkedAt: Long? = null,
  val dismissedVersion: String? = null,
  val error: String? = null,
  val progressMessage: String? = null,
  val progress: HubUpdateProgress? = null,
  val requestId: String? = null,
)

@Serializable
data class SkillProposal(
  val id: String,
  val userId: String = "",
  val botId: String = "",
  val runId: String = "",
  /** `new` | `refine`. */
  val kind: String = "new",
  val name: String,
  val description: String = "",
  val content: String = "",
  val hash: String,
  val diff: String? = null,
  val tainted: Boolean = false,
  val taintSources: List<String> = emptyList(),
  val reviewFindings: List<String>? = null,
  val createdAt: Long = 0L,
)

@Serializable
data class SkillProposalsResult(val proposals: List<SkillProposal> = emptyList())

@Serializable
data class SkillCuratorProposal(
  val id: String,
  val userId: String = "",
  /** `merge` | `remove`. */
  val kind: String = "merge",
  val name: String,
  val sources: List<String> = emptyList(),
  val description: String = "",
  val content: String = "",
  val hash: String,
  val diff: String? = null,
  val tainted: Boolean = false,
  val taintSources: List<String> = emptyList(),
  val reviewFindings: List<String>? = null,
  val createdAt: Long = 0L,
)

@Serializable
data class SkillCuratorProposalsResult(val proposals: List<SkillCuratorProposal> = emptyList())

@Serializable
data class SkillCuratorEntry(
  val name: String,
  val description: String? = null,
  /** `learned` | `git` | `directory` | `bundled`. */
  val source: String = "learned",
  val useCount: Int = 0,
  val lastUsedAt: Long? = null,
  val pinned: Boolean = false,
  val disabled: Boolean = false,
  val wouldDisable: Boolean = false,
  val reviewable: Boolean = false,
)

@Serializable
data class SkillCuratorConfig(
  val enabled: Boolean = false,
  val unusedDays: Int = 30,
  val reviewEnabled: Boolean = false,
  val includeInstalled: Boolean = false,
  val includeBundled: Boolean = false,
)

@Serializable
data class SkillCuratorStatusResult(
  val skills: List<SkillCuratorEntry> = emptyList(),
  val config: SkillCuratorConfig = SkillCuratorConfig(),
)

@Serializable
data class SkillCuratorEntryResult(val entry: SkillCuratorEntry)

@Serializable
data class SkillCuratorConfigResult(val config: SkillCuratorConfig)

@Serializable
data class SkillCuratorApplyResult(val applied: List<String> = emptyList())

@Serializable
data class AuditEntry(
  val id: Long,
  val ts: Long = 0L,
  val kind: String = "",
  val botId: String? = null,
  val runId: String? = null,
  val callId: String? = null,
  val deviceId: String? = null,
  val tool: String? = null,
  val argsHash: String? = null,
  val approvalId: String? = null,
  val decision: String? = null,
  val status: String? = null,
  val closedAt: Long? = null,
  val summary: String? = null,
)

@Serializable
data class AuditListResult(val entries: List<AuditEntry> = emptyList())

/** `audit.list` filters. */
data class AuditQuery(
  val botId: String? = null,
  val kind: String? = null,
  val runId: String? = null,
  val deviceId: String? = null,
  val tool: String? = null,
  val since: Long? = null,
  val until: Long? = null,
  val beforeId: Long? = null,
  val limit: Int? = null,
)
