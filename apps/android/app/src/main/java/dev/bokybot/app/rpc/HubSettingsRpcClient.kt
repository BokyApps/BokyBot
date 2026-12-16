package dev.bokybot.app.rpc

import dev.bokybot.app.protocol.AgentMailAvailableResult
import dev.bokybot.app.protocol.AgentMailStatusResult
import dev.bokybot.app.protocol.AllOrListSerializer
import dev.bokybot.app.protocol.ApprovedResult
import dev.bokybot.app.protocol.AuditListResult
import dev.bokybot.app.protocol.AuditQuery
import dev.bokybot.app.protocol.BotBrain
import dev.bokybot.app.protocol.BotDeleteResult
import dev.bokybot.app.protocol.BotEmailInboxNullableResult
import dev.bokybot.app.protocol.BotEmailInboxResult
import dev.bokybot.app.protocol.BotListResult
import dev.bokybot.app.protocol.BotProactive
import dev.bokybot.app.protocol.BotRepoAccess
import dev.bokybot.app.protocol.BotReorderResult
import dev.bokybot.app.protocol.BotSandbox
import dev.bokybot.app.protocol.BotStarterSpec
import dev.bokybot.app.protocol.BotStartersResult
import dev.bokybot.app.protocol.BotUpdate
import dev.bokybot.app.protocol.BrainApprovalResult
import dev.bokybot.app.protocol.BrainListResult
import dev.bokybot.app.protocol.BrainRef
import dev.bokybot.app.protocol.BrainSwarmResult
import dev.bokybot.app.protocol.BridgeAppResult
import dev.bokybot.app.protocol.BridgeCreateInput
import dev.bokybot.app.protocol.BridgeCreateResult
import dev.bokybot.app.protocol.BridgeListResult
import dev.bokybot.app.protocol.BridgeRotateTokenResult
import dev.bokybot.app.protocol.BridgeRotateWebhookSecretResult
import dev.bokybot.app.protocol.BridgeTestWebhookResult
import dev.bokybot.app.protocol.BridgeUpdateInput
import dev.bokybot.app.protocol.CapabilityListResult
import dev.bokybot.app.protocol.CapabilitySelection
import dev.bokybot.app.protocol.CapabilitySelections
import dev.bokybot.app.protocol.CapabilitySetResult
import dev.bokybot.app.protocol.CapabilityTestResult
import dev.bokybot.app.protocol.ComposioLinkResult
import dev.bokybot.app.protocol.ComposioRenameResult
import dev.bokybot.app.protocol.ComposioStatusResult
import dev.bokybot.app.protocol.ComposioToolRiskResult
import dev.bokybot.app.protocol.ComposioToolkitsResult
import dev.bokybot.app.protocol.ConnectorConnectInput
import dev.bokybot.app.protocol.ConnectorListResult
import dev.bokybot.app.protocol.ConnectorResult
import dev.bokybot.app.protocol.DeletedResult
import dev.bokybot.app.protocol.DesktopResult
import dev.bokybot.app.protocol.DeviceApproveResult
import dev.bokybot.app.protocol.DeviceDenyResult
import dev.bokybot.app.protocol.DeviceFactResult
import dev.bokybot.app.protocol.DeviceFactsResult
import dev.bokybot.app.protocol.DeviceLookupResult
import dev.bokybot.app.protocol.DevicePolicy
import dev.bokybot.app.protocol.DeviceResult
import dev.bokybot.app.protocol.DiscardedResult
import dev.bokybot.app.protocol.EmailServerSettings
import dev.bokybot.app.protocol.FolderRootsSettings
import dev.bokybot.app.protocol.GitAccountAddInput
import dev.bokybot.app.protocol.GitAccountListResult
import dev.bokybot.app.protocol.GitAccountResult
import dev.bokybot.app.protocol.GitAccountUpdateInput
import dev.bokybot.app.protocol.GitBotSyncResult
import dev.bokybot.app.protocol.GitReposResult
import dev.bokybot.app.protocol.HubConfigDiagnostics
import dev.bokybot.app.protocol.HubSettings
import dev.bokybot.app.protocol.HubStatusResult
import dev.bokybot.app.protocol.HubUpdateStatus
import dev.bokybot.app.protocol.McpServerAddInput
import dev.bokybot.app.protocol.McpServerAddResult
import dev.bokybot.app.protocol.McpServerListResult
import dev.bokybot.app.protocol.McpServerResult
import dev.bokybot.app.protocol.McpSignInInput
import dev.bokybot.app.protocol.McpSignInResult
import dev.bokybot.app.protocol.McpToolRiskResult
import dev.bokybot.app.protocol.MemoryDoc
import dev.bokybot.app.protocol.MemoryListResult
import dev.bokybot.app.protocol.MemoryPendingResult
import dev.bokybot.app.protocol.ModelPresetInput
import dev.bokybot.app.protocol.ModelPresetListResult
import dev.bokybot.app.protocol.ModelPresetResult
import dev.bokybot.app.protocol.ModelRef
import dev.bokybot.app.protocol.ModelTrustResult
import dev.bokybot.app.protocol.NotificationPreferencesPatch
import dev.bokybot.app.protocol.NotificationPreferencesResult
import dev.bokybot.app.protocol.OkFlagResult
import dev.bokybot.app.protocol.OkResult
import dev.bokybot.app.protocol.OwnerEmailAddressResult
import dev.bokybot.app.protocol.Patch
import dev.bokybot.app.protocol.ProviderAddInput
import dev.bokybot.app.protocol.ProviderListResult
import dev.bokybot.app.protocol.ProviderResult
import dev.bokybot.app.protocol.ProviderSubscriptionsResult
import dev.bokybot.app.protocol.ProviderTestResult
import dev.bokybot.app.protocol.ModelFilter
import dev.bokybot.app.protocol.PurelymailInput
import dev.bokybot.app.protocol.PurelymailSyncResult
import dev.bokybot.app.protocol.PurelymailTestResult
import dev.bokybot.app.protocol.QuarantineStatusResult
import dev.bokybot.app.protocol.ReasoningDefaultResult
import dev.bokybot.app.protocol.RecallListResult
import dev.bokybot.app.protocol.RecipeGetResult
import dev.bokybot.app.protocol.RecipeListResult
import dev.bokybot.app.protocol.RecipeResult
import dev.bokybot.app.protocol.RegistryListResult
import dev.bokybot.app.protocol.RejectedResult
import dev.bokybot.app.protocol.RemovedResult
import dev.bokybot.app.protocol.RevokedResult
import dev.bokybot.app.protocol.RpcFrameCodec
import dev.bokybot.app.protocol.RuntimeAccountAddResult
import dev.bokybot.app.protocol.RuntimeAccountListResult
import dev.bokybot.app.protocol.RuntimeAccountRemoveResult
import dev.bokybot.app.protocol.RuntimeListResult
import dev.bokybot.app.protocol.RuntimeScanResult
import dev.bokybot.app.protocol.SandboxPath
import dev.bokybot.app.protocol.SavedBotResult
import dev.bokybot.app.protocol.SecretDeleteResult
import dev.bokybot.app.protocol.SecretForgetSourceResult
import dev.bokybot.app.protocol.SecretListResult
import dev.bokybot.app.protocol.SecretScanResult
import dev.bokybot.app.protocol.SecretSourcesResult
import dev.bokybot.app.protocol.SecretUse
import dev.bokybot.app.protocol.SecretUseSerializer
import dev.bokybot.app.protocol.SignInPollResult
import dev.bokybot.app.protocol.SignInStarted
import dev.bokybot.app.protocol.SkillCuratorApplyResult
import dev.bokybot.app.protocol.SkillCuratorConfig
import dev.bokybot.app.protocol.SkillCuratorConfigResult
import dev.bokybot.app.protocol.SkillCuratorEntryResult
import dev.bokybot.app.protocol.SkillCuratorProposalsResult
import dev.bokybot.app.protocol.SkillCuratorStatusResult
import dev.bokybot.app.protocol.SkillNameResult
import dev.bokybot.app.protocol.SkillProposalsResult
import dev.bokybot.app.protocol.SubscriptionUsageResult
import dev.bokybot.app.protocol.ToolCatalogResult
import dev.bokybot.app.protocol.UsageBudgetResult
import dev.bokybot.app.protocol.UsageResult
import dev.bokybot.app.protocol.UserApprovalModeResult
import dev.bokybot.app.protocol.UserResult
import dev.bokybot.app.protocol.VaultDeleteResult
import dev.bokybot.app.protocol.VaultItemFields
import dev.bokybot.app.protocol.VaultItemResult
import dev.bokybot.app.protocol.VaultItemUpdateFields
import dev.bokybot.app.protocol.VaultListResult
import dev.bokybot.app.protocol.VaultRevealResult
import dev.bokybot.app.protocol.VaultRevokeResult
import dev.bokybot.app.protocol.VaultSite
import dev.bokybot.app.protocol.VaultSshGenerateInput
import dev.bokybot.app.protocol.VaultValues
import dev.bokybot.app.protocol.WikiFolderRenameResult
import dev.bokybot.app.protocol.WikiListResult
import dev.bokybot.app.protocol.WikiPendingResult
import dev.bokybot.app.protocol.WikiPendingTextResult
import dev.bokybot.app.protocol.WikiReadResult
import dev.bokybot.app.protocol.WikiWriteInput
import dev.bokybot.app.protocol.WikiWriteResult
import java.io.IOException
import kotlinx.serialization.KSerializer
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** The one call the settings client needs from a live Hub session. */
fun interface SettingsRpcTransport {
  /** Sends [method] with [params]; returns the raw `result` object or throws like [HubRpcClient]. */
  suspend fun call(method: String, params: JsonObject): JsonObject
}

/**
 * The Hub answered with a shape this build does not understand. The message names only the
 * method — never the payload, which may hold a revealed secret.
 */
class SettingsDecodeException(val method: String) : IOException("unexpected reply to $method")

/**
 * Typed client for every Settings RPC (`ClientToHub` in `packages/protocol/src/methods.ts`).
 *
 * Params are built key by key so only fields the Hub's schema accepts are sent (several are
 * `.strict()`), optional fields are omitted rather than sent as `null`, and `null` is sent
 * only for an explicit [Patch.Clear]. Errors propagate unchanged: [RpcCallException] (check
 * `code == ErrorCode.REAUTH_REQUIRED` for step-up) and [HubTransportException].
 *
 * SECURITY: methods that take or return secret material ([vaultReveal], [vaultAdd],
 * [addProvider], [createBridgeApp] …) never log, cache or persist it; results are returned
 * to the caller only.
 */
class HubSettingsRpcClient(private val transport: SettingsRpcTransport) {
  companion object {
    /** Binds to the live session of [client]. */
    fun forClient(client: HubRpcClient): HubSettingsRpcClient =
      HubSettingsRpcClient { method, params -> client.callRaw(method, params) }

    const val VAULT_PURGE_CONFIRM = "PURGE"
  }

  private val json = RpcFrameCodec.JsonFormat
  private val empty = JsonObject(emptyMap())

  private suspend fun <T> call(method: String, params: JsonObject, serializer: KSerializer<T>): T {
    val raw = transport.call(method, params)
    return try {
      json.decodeFromJsonElement(serializer, raw)
    } catch (_: IllegalArgumentException) {
      // SerializationException is an IllegalArgumentException; its text can quote the payload.
      throw SettingsDecodeException(method)
    }
  }

  private fun <T> enc(serializer: KSerializer<T>, value: T): JsonElement = json.encodeToJsonElement(serializer, value)

  private fun strings(values: List<String>): JsonArray = JsonArray(values.map { JsonPrimitive(it) })

  private fun JsonObjectBuilder.opt(key: String, value: String?) {
    if (value != null) put(key, value)
  }

  private fun JsonObjectBuilder.opt(key: String, value: Boolean?) {
    if (value != null) put(key, value)
  }

  private fun JsonObjectBuilder.opt(key: String, value: Number?) {
    if (value != null) put(key, value)
  }

  private fun JsonObjectBuilder.optStrings(key: String, value: List<String>?) {
    if (value != null) put(key, strings(value))
  }

  private fun JsonObjectBuilder.optElement(key: String, value: JsonElement?) {
    if (value != null) put(key, value)
  }

  private fun <T> JsonObjectBuilder.patch(key: String, value: Patch<T>, encode: (T) -> JsonElement) {
    when (value) {
      Patch.Keep -> Unit
      Patch.Clear -> put(key, JsonNull)
      is Patch.Set -> put(key, encode(value.value))
    }
  }

  private fun obj(block: JsonObjectBuilder.() -> Unit): JsonObject = buildJsonObject(block)

  // ── Bots ─────────────────────────────────────────────────────────────────────────

  /** `bot.list`. Prefer [HubRpcClient.listBots] when the shared chat state must update too. */
  suspend fun listBots(): BotListResult = call("bot.list", empty, BotListResult.serializer())

  /** `bot.create`. `fields.name` is required. */
  suspend fun createBot(spec: BotUpdate): SavedBotResult {
    require(!spec.fields.name.isNullOrBlank()) { "a bot needs a name" }
    return call("bot.create", botParams(null, spec), SavedBotResult.serializer())
  }

  /** `bot.update` (`BotFields.partial()` + `botId`). */
  suspend fun updateBot(botId: String, update: BotUpdate): SavedBotResult =
    call("bot.update", botParams(botId, update), SavedBotResult.serializer())

  internal fun botParams(botId: String?, spec: BotUpdate): JsonObject =
    obj {
      botId?.let { put("botId", it) }
      val f = spec.fields
      opt("name", f.name)
      opt("avatar", f.avatar)
      opt("instructions", f.instructions)
      opt("personality", f.personality)
      f.model?.let { put("model", enc(ModelRef.serializer(), it)) }
      opt("modelPresetId", f.modelPresetId)
      patch("reasoningEffort", spec.reasoningEffort) { JsonPrimitive(it) }
      patch("brain", spec.brain) { enc(BotBrain.serializer(), it) }
      patch("backupBrain", spec.backupBrain) { enc(BotBrain.serializer(), it) }
      f.capabilities?.let { put("capabilities", enc(CapabilitySelections.serializer(), it)) }
      optStrings("tools", f.tools)
      optStrings("skills", f.skills)
      f.allowedDevices?.let { put("allowedDevices", enc(AllOrListSerializer, it)) }
      f.repos?.let { put("repos", enc(ListSerializer(BotRepoAccess.serializer()), it)) }
      opt("visibility", f.visibility)
      optStrings("sharedWith", f.sharedWith)
      opt("ownerCanRead", f.ownerCanRead)
      opt("sharedMemory", f.sharedMemory)
      patch("safetyPreset", spec.safetyPreset) { JsonPrimitive(it) }
      f.sandbox?.let { put("sandbox", sandboxJson(it)) }
      patch("proactive", spec.proactive) { enc(BotProactive.serializer(), it) }
    }

  /** `BotSandbox` with `paths` only on the `scoped` variant. */
  private fun sandboxJson(sandbox: BotSandbox): JsonObject =
    obj {
      put("mode", sandbox.mode)
      if (sandbox.mode == BotSandbox.MODE_SCOPED) {
        put("paths", enc(ListSerializer(SandboxPath.serializer()), sandbox.paths))
      }
    }

  suspend fun deleteBot(botId: String): BotDeleteResult =
    call("bot.delete", obj { put("botId", botId) }, BotDeleteResult.serializer())

  suspend fun reorderBots(botIds: List<String>): BotReorderResult =
    call("bot.reorder", obj { put("botIds", strings(botIds)) }, BotReorderResult.serializer())

  suspend fun createStarterBots(bots: List<BotStarterSpec>): BotStartersResult =
    call(
      "bot.starters.create",
      obj { put("bots", enc(ListSerializer(BotStarterSpec.serializer()), bots)) },
      BotStartersResult.serializer(),
    )

  suspend fun setBotModel(botId: String, model: ModelRef): SavedBotResult =
    call(
      "bot.setModel",
      obj {
        put("botId", botId)
        put("model", enc(ModelRef.serializer(), model))
      },
      SavedBotResult.serializer(),
    )

  suspend fun toolCatalog(): ToolCatalogResult = call("tool.catalog", empty, ToolCatalogResult.serializer())

  suspend fun syncBotRepos(
    botId: String,
    accountId: String? = null,
    owner: String? = null,
    name: String? = null,
  ): GitBotSyncResult =
    call(
      "git.bot.sync",
      obj {
        put("botId", botId)
        opt("accountId", accountId)
        opt("owner", owner)
        opt("name", name)
      },
      GitBotSyncResult.serializer(),
    )

  // Bot email: Purelymail

  /** Which `botEmail.purelymail.*` schema the params are built for. */
  enum class PurelymailMode { TEST, CONNECT, UPDATE }

  internal fun purelymailParams(input: PurelymailInput, mode: PurelymailMode): JsonObject =
    obj {
      opt("botId", input.botId)
      opt("address", input.address)
      opt("password", input.password)
      if (mode != PurelymailMode.TEST) opt("apiKeyVaultItemId", input.apiKeyVaultItemId)
      val username = input.username
      if (mode == PurelymailMode.UPDATE) {
        patch("username", username) { JsonPrimitive(it) }
      } else if (username is Patch.Set) {
        put("username", username.value)
      }
      if (mode != PurelymailMode.TEST) {
        opt("displayName", input.displayName)
        opt("deleteAfterFetch", input.deleteAfterFetch)
        opt("pollIntervalSec", input.pollIntervalSec)
      }
      opt("protocol", input.protocol)
      opt("imapFolder", input.imapFolder)
      opt("smtpHost", input.smtpHost)
      opt("smtpPort", input.smtpPort)
      opt("inboundHost", input.inboundHost)
      opt("inboundPort", input.inboundPort)
    }

  suspend fun purelymailTest(input: PurelymailInput): PurelymailTestResult =
    call("botEmail.purelymail.test", purelymailParams(input, PurelymailMode.TEST), PurelymailTestResult.serializer())

  suspend fun purelymailConnect(input: PurelymailInput): BotEmailInboxResult {
    requireNotNull(input.botId) { "botId is required" }
    return call("botEmail.purelymail.connect", purelymailParams(input, PurelymailMode.CONNECT), BotEmailInboxResult.serializer())
  }

  suspend fun purelymailUpdate(input: PurelymailInput): BotEmailInboxResult {
    requireNotNull(input.botId) { "botId is required" }
    return call("botEmail.purelymail.update", purelymailParams(input, PurelymailMode.UPDATE), BotEmailInboxResult.serializer())
  }

  suspend fun purelymailRemove(botId: String): RemovedResult =
    call("botEmail.purelymail.remove", obj { put("botId", botId) }, RemovedResult.serializer())

  suspend fun purelymailSync(botId: String): PurelymailSyncResult =
    call("botEmail.purelymail.sync", obj { put("botId", botId) }, PurelymailSyncResult.serializer())

  // Bot email: AgentMail inboxes

  suspend fun agentMailInboxCreate(botId: String, name: String? = null): BotEmailInboxResult =
    call(
      "agentmail.inbox.create",
      obj {
        put("botId", botId)
        opt("name", name)
      },
      BotEmailInboxResult.serializer(),
    )

  suspend fun agentMailInboxRemove(botId: String): RemovedResult =
    call("agentmail.inbox.remove", obj { put("botId", botId) }, RemovedResult.serializer())

  suspend fun agentMailInboxGet(botId: String): BotEmailInboxNullableResult =
    call("agentmail.inbox.get", obj { put("botId", botId) }, BotEmailInboxNullableResult.serializer())

  suspend fun agentMailInboxAttach(botId: String, address: String? = null): BotEmailInboxResult =
    call(
      "agentmail.inbox.attach",
      obj {
        put("botId", botId)
        opt("address", address)
      },
      BotEmailInboxResult.serializer(),
    )

  suspend fun agentMailInboxAvailable(): AgentMailAvailableResult =
    call("agentmail.inbox.available", empty, AgentMailAvailableResult.serializer())

  // ── Brains & capabilities (owner-only) ───────────────────────────────────────────

  suspend fun listProviders(): ProviderListResult = call("provider.list", empty, ProviderListResult.serializer())

  suspend fun addProvider(input: ProviderAddInput): ProviderResult =
    call(
      "provider.add",
      obj {
        put("name", input.name)
        put("kind", input.kind)
        opt("baseUrl", input.baseUrl)
        opt("apiKey", input.apiKey)
        opt("apiKeyRef", input.apiKeyRef)
        put("allowPrivateHost", input.allowPrivateHost)
      },
      ProviderResult.serializer(),
    )

  suspend fun updateProvider(
    providerId: String,
    name: String? = null,
    enabled: Boolean? = null,
    apiKey: String? = null,
    modelFilter: ModelFilter? = null,
  ): ProviderResult =
    call(
      "provider.update",
      obj {
        put("providerId", providerId)
        modelFilter?.let { put("modelFilter", enc(ModelFilter.serializer(), it)) }
        opt("name", name)
        opt("enabled", enabled)
        opt("apiKey", apiKey)
      },
      ProviderResult.serializer(),
    )

  suspend fun removeProvider(providerId: String): RemovedResult =
    call("provider.remove", obj { put("providerId", providerId) }, RemovedResult.serializer())

  suspend fun testProvider(providerId: String, chatModel: String? = null): ProviderTestResult =
    call(
      "provider.test",
      obj {
        put("providerId", providerId)
        opt("chatModel", chatModel)
      },
      ProviderTestResult.serializer(),
    )

  suspend fun providerSubscriptions(): ProviderSubscriptionsResult =
    call("provider.subscriptions", empty, ProviderSubscriptionsResult.serializer())

  suspend fun providerSignIn(subscription: String, name: String): SignInStarted =
    call(
      "provider.signIn",
      obj {
        put("subscription", subscription)
        put("name", name)
      },
      SignInStarted.serializer(),
    )

  suspend fun providerSignInPoll(signInId: String): SignInPollResult =
    call("provider.signInPoll", obj { put("signInId", signInId) }, SignInPollResult.serializer())

  // Harness runtimes

  suspend fun listRuntimes(refreshUsage: Boolean? = null): RuntimeListResult =
    call("runtime.list", obj { opt("refreshUsage", refreshUsage) }, RuntimeListResult.serializer())

  suspend fun scanRuntimes(fresh: Boolean? = null): RuntimeScanResult =
    call("runtime.scan", obj { opt("fresh", fresh) }, RuntimeScanResult.serializer())

  suspend fun installRuntime(runtimeId: String): OkFlagResult =
    call("runtime.install", obj { put("runtimeId", runtimeId) }, OkFlagResult.serializer())

  suspend fun cancelRuntime(runtimeId: String): OkFlagResult =
    call("runtime.cancel", obj { put("runtimeId", runtimeId) }, OkFlagResult.serializer())

  suspend fun enableRuntime(runtimeId: String, enabled: Boolean): OkFlagResult =
    call(
      "runtime.enable",
      obj {
        put("runtimeId", runtimeId)
        put("enabled", enabled)
      },
      OkFlagResult.serializer(),
    )

  suspend fun listRuntimeAccounts(runtimeId: String): RuntimeAccountListResult =
    call("runtime.account.list", obj { put("runtimeId", runtimeId) }, RuntimeAccountListResult.serializer())

  suspend fun addRuntimeAccount(runtimeId: String): RuntimeAccountAddResult =
    call("runtime.account.add", obj { put("runtimeId", runtimeId) }, RuntimeAccountAddResult.serializer())

  suspend fun renameRuntimeAccount(runtimeId: String, accountId: String, label: String): OkFlagResult =
    call(
      "runtime.account.rename",
      obj {
        put("runtimeId", runtimeId)
        put("accountId", accountId)
        put("label", label)
      },
      OkFlagResult.serializer(),
    )

  /** Without [confirm] the Hub only lists the bots that would lose their brain (`removed: false`). */
  suspend fun removeRuntimeAccount(runtimeId: String, accountId: String, confirm: Boolean? = null): RuntimeAccountRemoveResult =
    call(
      "runtime.account.remove",
      obj {
        put("runtimeId", runtimeId)
        put("accountId", accountId)
        opt("confirm", confirm)
      },
      RuntimeAccountRemoveResult.serializer(),
    )

  private fun loginParams(runtimeId: String, accountId: String?): JsonObject =
    obj {
      put("runtimeId", runtimeId)
      opt("accountId", accountId)
    }

  /** Progress arrives as `runtime.login` events on the stream. */
  suspend fun runtimeLoginStart(runtimeId: String, accountId: String? = null): OkFlagResult =
    call("runtime.login.start", loginParams(runtimeId, accountId), OkFlagResult.serializer())

  suspend fun runtimeLoginSubmit(runtimeId: String, code: String, accountId: String? = null): OkFlagResult =
    call(
      "runtime.login.submit",
      obj {
        put("runtimeId", runtimeId)
        opt("accountId", accountId)
        put("code", code)
      },
      OkFlagResult.serializer(),
    )

  suspend fun runtimeLoginCancel(runtimeId: String, accountId: String? = null): OkFlagResult =
    call("runtime.login.cancel", loginParams(runtimeId, accountId), OkFlagResult.serializer())

  suspend fun runtimeLoginSignOut(runtimeId: String, accountId: String? = null): OkFlagResult =
    call("runtime.login.signOut", loginParams(runtimeId, accountId), OkFlagResult.serializer())

  /**
   * `usage.subscriptions` (owner only; strict params). `null` sends `{}` and takes the Hub's
   * 5-minute cache; `true` asks it to read the providers again now (at most every 30 s).
   */
  suspend fun usageSubscriptions(refresh: Boolean? = null): SubscriptionUsageResult =
    call("usage.subscriptions", obj { opt("refresh", refresh) }, SubscriptionUsageResult.serializer())

  // Defaults, presets, trust, usage

  suspend fun listBrains(): BrainListResult = call("brain.list", empty, BrainListResult.serializer())

  suspend fun getApprovalBrain(): BrainApprovalResult = call("brain.approval.get", empty, BrainApprovalResult.serializer())

  /** `null` resets to Automatic. Needs a recent sign-in. */
  suspend fun setApprovalBrain(brain: BotBrain?): BrainApprovalResult =
    call(
      "brain.approval.set",
      obj { put("brain", brain?.let { enc(BotBrain.serializer(), it) } ?: JsonNull) },
      BrainApprovalResult.serializer(),
    )

  suspend fun setBrainSwarm(brain: BrainRef, allowSwarm: Boolean): BrainSwarmResult =
    call(
      "brain.swarm.set",
      obj {
        put("brain", enc(BrainRef.serializer(), brain))
        put("allowSwarm", allowSwarm)
      },
      BrainSwarmResult.serializer(),
    )

  suspend fun getDefaultReasoning(): ReasoningDefaultResult =
    call("reasoning.default.get", empty, ReasoningDefaultResult.serializer())

  suspend fun setDefaultReasoning(effort: String?): ReasoningDefaultResult =
    call(
      "reasoning.default.set",
      obj { put("effort", effort?.let { JsonPrimitive(it) } ?: JsonNull) },
      ReasoningDefaultResult.serializer(),
    )

  suspend fun listModelPresets(): ModelPresetListResult = call("modelPreset.list", empty, ModelPresetListResult.serializer())

  /** `modelPreset.add`: [ModelPresetInput.name], `providerId` and `model` are required. */
  suspend fun addModelPreset(input: ModelPresetInput): ModelPresetResult {
    require(input.name != null && input.providerId != null && input.model != null) {
      "a named model needs a name, provider and model"
    }
    return call("modelPreset.add", presetParams(null, input), ModelPresetResult.serializer())
  }

  suspend fun updateModelPreset(modelPresetId: String, input: ModelPresetInput): ModelPresetResult =
    call("modelPreset.update", presetParams(modelPresetId, input), ModelPresetResult.serializer())

  private fun presetParams(id: String?, input: ModelPresetInput): JsonObject =
    obj {
      id?.let { put("modelPresetId", it) }
      opt("name", input.name)
      opt("providerId", input.providerId)
      opt("model", input.model)
      opt("temperature", input.temperature)
      opt("thinkingBudget", input.thinkingBudget)
      opt("shared", input.shared)
    }

  suspend fun removeModelPreset(modelPresetId: String): RemovedResult =
    call("modelPreset.remove", obj { put("modelPresetId", modelPresetId) }, RemovedResult.serializer())

  /** Deprecated on the Hub (OB-96): kept for parity with older Settings screens. */
  suspend fun listTrustedModels(): ModelTrustResult = call("model.trust.list", empty, ModelTrustResult.serializer())

  suspend fun setTrustedModels(trusted: List<String>): ModelTrustResult =
    call("model.trust.set", obj { put("trusted", strings(trusted)) }, ModelTrustResult.serializer())

  suspend fun getUsage(targetUserId: String? = null, days: Int? = null): UsageResult =
    call(
      "usage.get",
      obj {
        opt("targetUserId", targetUserId)
        opt("days", days)
      },
      UsageResult.serializer(),
    )

  /** `null` removes the budget. */
  suspend fun setUsageBudget(targetUserId: String, dailyTokens: Long?): UsageBudgetResult =
    call(
      "usage.setBudget",
      obj {
        put("targetUserId", targetUserId)
        put("dailyTokens", dailyTokens?.let { JsonPrimitive(it) } ?: JsonNull)
      },
      UsageBudgetResult.serializer(),
    )

  // Capabilities & recipes

  suspend fun listCapabilities(): CapabilityListResult = call("capability.list", empty, CapabilityListResult.serializer())

  /** `null` [selection] clears the slot. */
  suspend fun setCapability(slot: String, selection: CapabilitySelection?): CapabilitySetResult =
    call(
      "capability.set",
      obj {
        put("slot", slot)
        put("selection", selection?.let { enc(CapabilitySelection.serializer(), it) } ?: JsonNull)
      },
      CapabilitySetResult.serializer(),
    )

  /** Exactly one of [text] / [attachmentId] is needed. */
  suspend fun testCapability(
    slot: String,
    selection: CapabilitySelection,
    text: String? = null,
    attachmentId: String? = null,
  ): CapabilityTestResult {
    require(text != null || attachmentId != null) { "text or an attachment is required" }
    return call(
      "capability.test",
      obj {
        put("slot", slot)
        put("selection", enc(CapabilitySelection.serializer(), selection))
        put(
          "input",
          obj {
            opt("text", text)
            opt("attachmentId", attachmentId)
          },
        )
      },
      CapabilityTestResult.serializer(),
    )
  }

  suspend fun listRecipes(): RecipeListResult = call("recipe.list", empty, RecipeListResult.serializer())

  suspend fun getRecipe(id: String): RecipeGetResult = call("recipe.get", obj { put("id", id) }, RecipeGetResult.serializer())

  suspend fun approveRecipe(id: String): RecipeResult = call("recipe.approve", obj { put("id", id) }, RecipeResult.serializer())

  suspend fun deleteRecipe(id: String): DeletedResult = call("recipe.delete", obj { put("id", id) }, DeletedResult.serializer())

  // ── Connectors: External Bot Bridge ─────────────────────────────────────────────

  suspend fun listBridgeApps(): BridgeListResult = call("bridge.list", empty, BridgeListResult.serializer())

  /** The returned token (and webhook secret) are shown once: keep them in UI memory only. */
  suspend fun createBridgeApp(input: BridgeCreateInput): BridgeCreateResult =
    call(
      "bridge.create",
      obj {
        put("name", input.name)
        opt("slug", input.slug)
        put("botIds", strings(input.botIds))
        opt("webhookUrl", input.webhookUrl)
        opt("generateWebhookSecret", input.generateWebhookSecret)
        opt("allowPrivateWebhook", input.allowPrivateWebhook)
      },
      BridgeCreateResult.serializer(),
    )

  suspend fun updateBridgeApp(input: BridgeUpdateInput): BridgeAppResult =
    call(
      "bridge.update",
      obj {
        put("id", input.id)
        opt("name", input.name)
        optStrings("botIds", input.botIds)
        patch("webhookUrl", input.webhookUrl) { JsonPrimitive(it) }
        opt("allowPrivateWebhook", input.allowPrivateWebhook)
        opt("enabled", input.enabled)
      },
      BridgeAppResult.serializer(),
    )

  suspend fun rotateBridgeToken(id: String): BridgeRotateTokenResult =
    call("bridge.rotateToken", obj { put("id", id) }, BridgeRotateTokenResult.serializer())

  suspend fun rotateBridgeWebhookSecret(id: String): BridgeRotateWebhookSecretResult =
    call("bridge.rotateWebhookSecret", obj { put("id", id) }, BridgeRotateWebhookSecretResult.serializer())

  suspend fun deleteBridgeApp(id: String): OkResult = call("bridge.delete", obj { put("id", id) }, OkResult.serializer())

  suspend fun testBridgeWebhook(id: String): BridgeTestWebhookResult =
    call("bridge.testWebhook", obj { put("id", id) }, BridgeTestWebhookResult.serializer())

  // ── Connectors: email / calendar ────────────────────────────────────────────────

  suspend fun listConnectors(): ConnectorListResult = call("connector.list", empty, ConnectorListResult.serializer())

  suspend fun connectConnector(input: ConnectorConnectInput): ConnectorResult =
    call(
      "connector.connect",
      when (input) {
        is ConnectorConnectInput.Email ->
          obj {
            put("kind", "email")
            put("email", input.email)
            put("appPassword", input.appPassword)
            input.advanced?.let { put("advanced", enc(EmailServerSettings.serializer(), it)) }
          }
        is ConnectorConnectInput.Calendar ->
          obj {
            put("kind", "calendar")
            put("url", input.url)
            opt("name", input.name)
          }
      },
      ConnectorResult.serializer(),
    )

  suspend fun disconnectConnector(id: String): RemovedResult =
    call("connector.disconnect", obj { put("id", id) }, RemovedResult.serializer())

  suspend fun testConnector(id: String): ConnectorResult = call("connector.test", obj { put("id", id) }, ConnectorResult.serializer())

  // ── Connectors: MCP servers ─────────────────────────────────────────────────────

  suspend fun listMcpServers(): McpServerListResult = call("mcpServer.list", empty, McpServerListResult.serializer())

  /** An OAuth server answers with `authorizeUrl` to open in a Custom Tab. */
  suspend fun addMcpServer(input: McpServerAddInput): McpServerAddResult =
    call(
      "mcpServer.add",
      obj {
        put("catalogue", input.catalogue)
        put("address", input.address)
        opt("token", input.token)
        opt("clientId", input.clientId)
      },
      McpServerAddResult.serializer(),
    )

  suspend fun signInMcpServer(input: McpSignInInput): McpSignInResult =
    call(
      "mcpServer.signIn",
      obj {
        opt("id", input.id)
        opt("catalogue", input.catalogue)
        opt("address", input.address)
        opt("clientId", input.clientId)
      },
      McpSignInResult.serializer(),
    )

  suspend fun refreshMcpServer(id: String): McpServerResult = call("mcpServer.refresh", obj { put("id", id) }, McpServerResult.serializer())

  suspend fun removeMcpServer(id: String): RemovedResult = call("mcpServer.remove", obj { put("id", id) }, RemovedResult.serializer())

  /** [risk]: `read` | `write`. */
  suspend fun setMcpToolRisk(id: String, tool: String, risk: String): McpToolRiskResult =
    call(
      "mcpServer.risk",
      obj {
        put("id", id)
        put("tool", tool)
        put("risk", risk)
      },
      McpToolRiskResult.serializer(),
    )

  // ── Connectors: Git accounts ───────────────────────────────────────────────────

  suspend fun listGitAccounts(): GitAccountListResult = call("git.account.list", empty, GitAccountListResult.serializer())

  suspend fun addGitAccount(input: GitAccountAddInput): GitAccountResult =
    call(
      "git.account.add",
      obj {
        put("provider", input.provider)
        put("label", input.label)
        opt("baseUrl", input.baseUrl)
        put("token", input.token)
        opt("username", input.username)
        opt("email", input.email)
        opt("verify", input.verify)
      },
      GitAccountResult.serializer(),
    )

  suspend fun updateGitAccount(input: GitAccountUpdateInput): GitAccountResult =
    call(
      "git.account.update",
      obj {
        put("id", input.id)
        opt("label", input.label)
        opt("token", input.token)
        patch("username", input.username) { JsonPrimitive(it) }
        patch("email", input.email) { JsonPrimitive(it) }
        opt("verify", input.verify)
      },
      GitAccountResult.serializer(),
    )

  suspend fun removeGitAccount(id: String): RemovedResult = call("git.account.remove", obj { put("id", id) }, RemovedResult.serializer())

  suspend fun testGitAccount(id: String): GitAccountResult = call("git.account.test", obj { put("id", id) }, GitAccountResult.serializer())

  suspend fun listGitRepos(accountId: String, query: String? = null, page: Int? = null): GitReposResult =
    call(
      "git.repos",
      obj {
        put("accountId", accountId)
        opt("query", query)
        opt("page", page)
      },
      GitReposResult.serializer(),
    )

  // ── Connectors: Composio ────────────────────────────────────────────────────────

  suspend fun composioStatus(refresh: Boolean? = null): ComposioStatusResult =
    call("composio.status", obj { opt("refresh", refresh) }, ComposioStatusResult.serializer())

  suspend fun composioConnect(apiKey: String): ComposioStatusResult =
    call("composio.connect", obj { put("apiKey", apiKey) }, ComposioStatusResult.serializer())

  suspend fun composioDisconnect(): RemovedResult = call("composio.disconnect", empty, RemovedResult.serializer())

  suspend fun composioToolkits(query: String): ComposioToolkitsResult =
    call("composio.toolkits", obj { put("query", query) }, ComposioToolkitsResult.serializer())

  suspend fun composioLink(toolkit: String, alias: String? = null): ComposioLinkResult =
    call(
      "composio.link",
      obj {
        put("toolkit", toolkit)
        opt("alias", alias)
      },
      ComposioLinkResult.serializer(),
    )

  suspend fun composioUnlink(toolkit: String, accountId: String? = null): RemovedResult =
    call(
      "composio.unlink",
      obj {
        put("toolkit", toolkit)
        opt("accountId", accountId)
      },
      RemovedResult.serializer(),
    )

  suspend fun composioRenameAccount(toolkit: String, accountId: String, alias: String): ComposioRenameResult =
    call(
      "composio.renameAccount",
      obj {
        put("toolkit", toolkit)
        put("accountId", accountId)
        put("alias", alias)
      },
      ComposioRenameResult.serializer(),
    )

  /** [risk]: `read` | `write`. */
  suspend fun composioSetToolRisk(tool: String, risk: String): ComposioToolRiskResult =
    call(
      "composio.risk",
      obj {
        put("tool", tool)
        put("risk", risk)
      },
      ComposioToolRiskResult.serializer(),
    )

  /** [preset]: `reads_auto` | `ask_all`. */
  suspend fun composioSetPreset(preset: String): ComposioStatusResult =
    call("composio.preset", obj { put("preset", preset) }, ComposioStatusResult.serializer())

  // ── Connectors: AgentMail ───────────────────────────────────────────────────────

  suspend fun agentMailStatus(): AgentMailStatusResult = call("agentmail.status", empty, AgentMailStatusResult.serializer())

  suspend fun agentMailConnect(apiKey: String): AgentMailStatusResult =
    call("agentmail.connect", obj { put("apiKey", apiKey) }, AgentMailStatusResult.serializer())

  suspend fun agentMailDisconnect(): RemovedResult = call("agentmail.disconnect", empty, RemovedResult.serializer())

  suspend fun agentMailAddressAdd(address: String): OwnerEmailAddressResult =
    call("agentmail.address.add", obj { put("address", address) }, OwnerEmailAddressResult.serializer())

  suspend fun agentMailAddressVerify(id: String, code: String): OwnerEmailAddressResult =
    call(
      "agentmail.address.verify",
      obj {
        put("id", id)
        put("code", code)
      },
      OwnerEmailAddressResult.serializer(),
    )

  suspend fun agentMailAddressRemove(id: String): RemovedResult =
    call("agentmail.address.remove", obj { put("id", id) }, RemovedResult.serializer())

  // ── Memory & wiki ───────────────────────────────────────────────────────────────

  suspend fun wikiList(): WikiListResult = call("wiki.list", empty, WikiListResult.serializer())

  suspend fun wikiRead(slug: String): WikiReadResult = call("wiki.read", obj { put("slug", slug) }, WikiReadResult.serializer())

  /** Pass the page's `revision` as `base` when editing; omit it to create. */
  suspend fun wikiWrite(input: WikiWriteInput): WikiWriteResult =
    call(
      "wiki.write",
      obj {
        put("slug", input.slug)
        put("title", input.title)
        put("summary", input.summary)
        put("body", input.body)
        opt("base", input.base)
        opt("folder", input.folder)
      },
      WikiWriteResult.serializer(),
    )

  suspend fun wikiDelete(slug: String, base: String): OkResult =
    call(
      "wiki.delete",
      obj {
        put("slug", slug)
        put("base", base)
      },
      OkResult.serializer(),
    )

  suspend fun wikiRenameFolder(from: String, to: String): WikiFolderRenameResult =
    call(
      "wiki.folder.rename",
      obj {
        put("from", from)
        put("to", to)
      },
      WikiFolderRenameResult.serializer(),
    )

  suspend fun wikiPending(): WikiPendingResult = call("wiki.pending", empty, WikiPendingResult.serializer())

  suspend fun wikiPendingText(id: String): WikiPendingTextResult =
    call("wiki.pendingText", obj { put("id", id) }, WikiPendingTextResult.serializer())

  suspend fun wikiApprove(id: String): ApprovedResult = call("wiki.approve", obj { put("id", id) }, ApprovedResult.serializer())

  suspend fun wikiDiscard(id: String): DiscardedResult = call("wiki.discard", obj { put("id", id) }, DiscardedResult.serializer())

  suspend fun recallList(
    query: String? = null,
    botId: String? = null,
    cursor: String? = null,
    limit: Int? = null,
  ): RecallListResult =
    call(
      "recall.list",
      obj {
        opt("query", query)
        opt("botId", botId)
        opt("cursor", cursor)
        opt("limit", limit)
      },
      RecallListResult.serializer(),
    )

  suspend fun recallUpdate(id: String, content: String): OkResult =
    call(
      "recall.update",
      obj {
        put("id", id)
        put("content", content)
      },
      OkResult.serializer(),
    )

  suspend fun recallForget(id: String): OkResult = call("recall.forget", obj { put("id", id) }, OkResult.serializer())

  suspend fun memoryList(): MemoryListResult = call("memory.list", empty, MemoryListResult.serializer())

  /** Replaces the user's memory doc; [base] is the revision it was read at (Conflict otherwise). */
  suspend fun memorySetUser(base: String, content: String): MemoryDoc =
    call(
      "memory.set",
      obj {
        put("target", "user")
        put("base", base)
        put("content", content)
      },
      MemoryDoc.serializer(),
    )

  suspend fun memorySetBot(botId: String, base: String, content: String): MemoryDoc =
    call(
      "memory.set",
      obj {
        put("target", "bot")
        put("botId", botId)
        put("base", base)
        put("content", content)
      },
      MemoryDoc.serializer(),
    )

  suspend fun memoryPending(): MemoryPendingResult = call("memory.pending", empty, MemoryPendingResult.serializer())

  suspend fun memoryApprove(id: String): ApprovedResult = call("memory.approve", obj { put("id", id) }, ApprovedResult.serializer())

  suspend fun memoryReject(id: String): RejectedResult = call("memory.reject", obj { put("id", id) }, RejectedResult.serializer())

  // ── Devices ─────────────────────────────────────────────────────────────────────

  suspend fun deviceLookup(userCode: String): DeviceLookupResult =
    call("device.lookup", obj { put("userCode", userCode) }, DeviceLookupResult.serializer())

  suspend fun deviceApprove(userCode: String, checkCode: String, name: String? = null): DeviceApproveResult =
    call(
      "device.approve",
      obj {
        put("userCode", userCode)
        put("checkCode", checkCode)
        opt("name", name?.trim()?.takeIf { it.isNotEmpty() })
      },
      DeviceApproveResult.serializer(),
    )

  suspend fun deviceDeny(userCode: String): DeviceDenyResult =
    call("device.deny", obj { put("userCode", userCode) }, DeviceDenyResult.serializer())

  suspend fun deviceRevoke(deviceId: String): RevokedResult =
    call("device.revoke", obj { put("deviceId", deviceId) }, RevokedResult.serializer())

  suspend fun deviceDelete(deviceId: String): DeletedResult =
    call("device.delete", obj { put("deviceId", deviceId) }, DeletedResult.serializer())

  /** `device.setPolicy` with a named mode (`paranoid` | `auto` | `yolo`). */
  suspend fun deviceSetApprovalMode(deviceId: String, mode: String): DeviceResult =
    call(
      "device.setPolicy",
      obj {
        put("deviceId", deviceId)
        put("mode", mode)
      },
      DeviceResult.serializer(),
    )

  /** `device.setPolicy` with a custom policy. */
  suspend fun deviceSetPolicy(deviceId: String, policy: DevicePolicy): DeviceResult =
    call(
      "device.setPolicy",
      obj {
        put("deviceId", deviceId)
        put("policy", enc(DevicePolicy.serializer(), policy))
      },
      DeviceResult.serializer(),
    )

  suspend fun deviceSetBotOnly(deviceId: String, botOnly: Boolean): DeviceResult =
    call(
      "device.setBotOnly",
      obj {
        put("deviceId", deviceId)
        put("botOnly", botOnly)
      },
      DeviceResult.serializer(),
    )

  suspend fun deviceShare(deviceId: String, targetUserId: String, shared: Boolean): DeviceResult =
    call(
      "device.share",
      obj {
        put("deviceId", deviceId)
        put("targetUserId", targetUserId)
        put("shared", shared)
      },
      DeviceResult.serializer(),
    )

  suspend fun deviceRevokeProxyTokens(deviceId: String): RevokedResult =
    call("device.revokeProxyTokens", obj { put("deviceId", deviceId) }, RevokedResult.serializer())

  suspend fun deviceFacts(deviceId: String): DeviceFactsResult =
    call("device.facts", obj { put("deviceId", deviceId) }, DeviceFactsResult.serializer())

  suspend fun deviceAddFact(deviceId: String, text: String): DeviceFactResult =
    call(
      "device.addFact",
      obj {
        put("deviceId", deviceId)
        put("text", text)
      },
      DeviceFactResult.serializer(),
    )

  suspend fun deviceRemoveFact(deviceId: String, key: String): RemovedResult =
    call(
      "device.removeFact",
      obj {
        put("deviceId", deviceId)
        put("key", key)
      },
      RemovedResult.serializer(),
    )

  suspend fun desktopList(deviceId: String): DesktopResult =
    call("desktop.list", obj { put("deviceId", deviceId) }, DesktopResult.serializer())

  suspend fun desktopStart(deviceId: String): DesktopResult =
    call("desktop.start", obj { put("deviceId", deviceId) }, DesktopResult.serializer())

  suspend fun desktopStop(deviceId: String, boxId: String): DesktopResult =
    call(
      "desktop.stop",
      obj {
        put("deviceId", deviceId)
        put("boxId", boxId)
      },
      DesktopResult.serializer(),
    )

  /** Deletes the box and its disk; the Hub requires `confirm: true`. */
  suspend fun desktopDelete(deviceId: String, boxId: String): DesktopResult =
    call(
      "desktop.delete",
      obj {
        put("deviceId", deviceId)
        put("boxId", boxId)
        put("confirm", true)
      },
      DesktopResult.serializer(),
    )

  suspend fun folderRootsGet(): FolderRootsSettings = call("folder.roots.get", empty, FolderRootsSettings.serializer())

  suspend fun folderRootsSet(roots: List<String>): FolderRootsSettings =
    call("folder.roots.set", obj { put("roots", strings(roots)) }, FolderRootsSettings.serializer())

  // ── Registry ────────────────────────────────────────────────────────────────────

  suspend fun registryList(): RegistryListResult = call("registry.list", empty, RegistryListResult.serializer())

  suspend fun registryInstall(name: String): SkillNameResult =
    call("registry.install", obj { put("name", name) }, SkillNameResult.serializer())

  // ── Secret Vault ────────────────────────────────────────────────────────────────

  suspend fun vaultList(): VaultListResult = call("vault.list", empty, VaultListResult.serializer())

  /** `values.type` must equal [type]. Values go straight to the vault and are never echoed. */
  suspend fun vaultAdd(
    type: String,
    fields: VaultItemFields,
    values: VaultValues,
    expiresInSeconds: Long? = null,
  ): VaultItemResult {
    require(values.type == type) { "values.type must match the item type" }
    return call(
      "vault.add",
      obj {
        put("type", type)
        put("fields", enc(VaultItemFields.serializer(), fields))
        put("values", enc(VaultValues.serializer(), values))
        opt("expiresIn", expiresInSeconds)
      },
      VaultItemResult.serializer(),
    )
  }

  internal fun vaultUpdateFieldsJson(fields: VaultItemUpdateFields): JsonObject =
    obj {
      opt("name", fields.name)
      opt("service", fields.service)
      opt("envName", fields.envName)
      fields.sites?.let { put("sites", enc(ListSerializer(VaultSite.serializer()), it)) }
      fields.bots?.let { put("bots", enc(AllOrListSerializer, it)) }
      optStrings("useFor", fields.useFor)
      patch("hosts", fields.hosts) { strings(it) }
      patch("device", fields.device) { JsonPrimitive(it) }
      patch("sshItem", fields.sshItem) { JsonPrimitive(it) }
      patch("sshUsername", fields.sshUsername) { JsonPrimitive(it) }
      patch("sudoUsesSshPassword", fields.sudoUsesSshPassword) { JsonPrimitive(it) }
    }

  /** Needs step-up (ReauthRequired). [expiresInSeconds] `Clear` keeps the item until deleted. */
  suspend fun vaultUpdate(
    id: String,
    fields: VaultItemUpdateFields? = null,
    values: VaultValues? = null,
    expiresInSeconds: Patch<Long> = Patch.Keep,
  ): VaultItemResult =
    call(
      "vault.update",
      obj {
        put("id", id)
        fields?.let { put("fields", vaultUpdateFieldsJson(it)) }
        values?.let { put("values", enc(VaultValues.serializer(), it)) }
        patch("expiresIn", expiresInSeconds) { JsonPrimitive(it) }
      },
      VaultItemResult.serializer(),
    )

  /** Needs step-up. SECURITY: the result is ephemeral — UI memory only, never logged or stored. */
  suspend fun vaultReveal(id: String): VaultRevealResult = call("vault.reveal", obj { put("id", id) }, VaultRevealResult.serializer())

  suspend fun vaultDelete(ids: List<String>): VaultDeleteResult =
    call("vault.delete", obj { put("ids", strings(ids)) }, VaultDeleteResult.serializer())

  suspend fun vaultRevoke(ids: List<String>, revoked: Boolean): VaultRevokeResult =
    call(
      "vault.revoke",
      obj {
        put("ids", strings(ids))
        put("revoked", revoked)
      },
      VaultRevokeResult.serializer(),
    )

  /** Emergency purge. [typedConfirmation] is what the person typed; the Hub accepts only `PURGE`. */
  suspend fun vaultPurge(typedConfirmation: String): VaultDeleteResult =
    call("vault.purge", obj { put("confirm", typedConfirmation) }, VaultDeleteResult.serializer())

  suspend fun vaultSshGenerate(input: VaultSshGenerateInput): VaultItemResult =
    call(
      "vault.ssh.generate",
      obj {
        put("name", input.name)
        opt("sshUsername", input.sshUsername)
        optStrings("hosts", input.hosts)
        input.bots?.let { put("bots", enc(AllOrListSerializer, it)) }
        opt("expiresIn", input.expiresIn)
        opt("sudoPassword", input.sudoPassword)
        opt("note", input.note)
      },
      VaultItemResult.serializer(),
    )

  // ── Quarantine ("Found in chats") & legacy secrets ─────────────────────────────

  suspend fun secretList(): SecretListResult = call("secret.list", empty, SecretListResult.serializer())

  suspend fun secretKeep(quarantineId: String, use: SecretUse, label: String? = null): QuarantineStatusResult =
    call(
      "secret.keep",
      obj {
        put("quarantineId", quarantineId)
        put("use", enc(SecretUseSerializer, use))
        opt("label", label)
      },
      QuarantineStatusResult.serializer(),
    )

  suspend fun secretDiscard(quarantineId: String): QuarantineStatusResult =
    call("secret.discard", obj { put("quarantineId", quarantineId) }, QuarantineStatusResult.serializer())

  suspend fun secretDelete(handle: String): SecretDeleteResult =
    call("secret.delete", obj { put("handle", handle) }, SecretDeleteResult.serializer())

  suspend fun secretSources(): SecretSourcesResult = call("secret.sources", empty, SecretSourcesResult.serializer())

  suspend fun secretForgetSource(sourceId: String): SecretForgetSourceResult =
    call("secret.forgetSource", obj { put("sourceId", sourceId) }, SecretForgetSourceResult.serializer())

  suspend fun secretScan(restart: Boolean = false): SecretScanResult =
    call("secret.scan", obj { put("restart", restart) }, SecretScanResult.serializer())

  // ── You / notifications ─────────────────────────────────────────────────────────

  suspend fun setAvatar(avatar: String): UserResult = call("user.setAvatar", obj { put("avatar", avatar) }, UserResult.serializer())

  /** [mode]: `paranoid` | `auto` | `yolo`. Returns the user and every device it re-applied to. */
  suspend fun setApprovalMode(mode: String): UserApprovalModeResult =
    call("user.setApprovalMode", obj { put("mode", mode) }, UserApprovalModeResult.serializer())

  suspend fun pushPreferencesGet(): NotificationPreferencesResult =
    call("push.preferences.get", empty, NotificationPreferencesResult.serializer())

  suspend fun pushPreferencesSet(patch: NotificationPreferencesPatch): NotificationPreferencesResult =
    call(
      "push.preferences.set",
      obj {
        opt("messages", patch.messages)
        opt("approvals", patch.approvals)
        opt("errors", patch.errors)
        opt("routines", patch.routines)
        opt("tasks", patch.tasks)
      },
      NotificationPreferencesResult.serializer(),
    )

  // ── Advanced (owner-only) ───────────────────────────────────────────────────────

  suspend fun hubSettingsGet(): HubSettings = call("hub.settings.get", empty, HubSettings.serializer())

  /** [key]: see `HubSettingKeys`. */
  suspend fun hubSettingsSet(key: String, value: Boolean): HubSettings =
    call(
      "hub.settings.set",
      obj {
        put("key", key)
        put("value", value)
      },
      HubSettings.serializer(),
    )

  suspend fun hubStatus(): HubStatusResult = call("hub.status", empty, HubStatusResult.serializer())

  suspend fun hubConfigGet(): HubConfigDiagnostics = call("hub.config.get", empty, HubConfigDiagnostics.serializer())

  /**
   * [value] is a `ConfigSettingValue`: [JsonNull] resets to the default; otherwise a boolean,
   * number, string, string array or model-price map.
   */
  suspend fun hubConfigSet(key: String, value: JsonElement): HubConfigDiagnostics =
    call(
      "hub.config.set",
      obj {
        put("key", key)
        put("value", value)
      },
      HubConfigDiagnostics.serializer(),
    )

  suspend fun hubUpdateStatus(): HubUpdateStatus = call("hub.update.status", empty, HubUpdateStatus.serializer())

  suspend fun hubUpdateCheck(): HubUpdateStatus = call("hub.update.check", empty, HubUpdateStatus.serializer())

  suspend fun hubUpdateApply(version: String? = null): HubUpdateStatus =
    call("hub.update.apply", obj { opt("version", version) }, HubUpdateStatus.serializer())

  suspend fun hubUpdateDismiss(version: String? = null): HubUpdateStatus =
    call("hub.update.dismiss", obj { opt("version", version) }, HubUpdateStatus.serializer())

  suspend fun skillProposals(): SkillProposalsResult = call("skill.proposals", empty, SkillProposalsResult.serializer())

  /** [hash] echoes the proposal's hash: approval only applies to the content that was shown. */
  suspend fun skillApproveProposal(proposalId: String, hash: String): SkillNameResult =
    call(
      "skill.approveProposal",
      obj {
        put("proposalId", proposalId)
        put("hash", hash)
      },
      SkillNameResult.serializer(),
    )

  suspend fun skillRejectProposal(proposalId: String): RejectedResult =
    call("skill.rejectProposal", obj { put("proposalId", proposalId) }, RejectedResult.serializer())

  suspend fun skillCuratorStatus(): SkillCuratorStatusResult =
    call("skill.curatorStatus", empty, SkillCuratorStatusResult.serializer())

  suspend fun skillCuratorProposals(): SkillCuratorProposalsResult =
    call("skill.curatorProposals", empty, SkillCuratorProposalsResult.serializer())

  suspend fun skillApproveCuratorProposal(proposalId: String, hash: String): SkillCuratorApplyResult =
    call(
      "skill.approveCuratorProposal",
      obj {
        put("proposalId", proposalId)
        put("hash", hash)
      },
      SkillCuratorApplyResult.serializer(),
    )

  suspend fun skillRejectCuratorProposal(proposalId: String): RejectedResult =
    call("skill.rejectCuratorProposal", obj { put("proposalId", proposalId) }, RejectedResult.serializer())

  suspend fun skillSetPinned(name: String, pinned: Boolean): SkillCuratorEntryResult =
    call(
      "skill.setSkillPinned",
      obj {
        put("name", name)
        put("pinned", pinned)
      },
      SkillCuratorEntryResult.serializer(),
    )

  suspend fun skillRestore(name: String): SkillCuratorEntryResult =
    call("skill.restoreSkill", obj { put("name", name) }, SkillCuratorEntryResult.serializer())

  suspend fun skillSetCuratorConfig(config: SkillCuratorConfig): SkillCuratorConfigResult =
    call(
      "skill.setCuratorConfig",
      obj { put("config", enc(SkillCuratorConfig.serializer(), config)) },
      SkillCuratorConfigResult.serializer(),
    )

  suspend fun auditList(query: AuditQuery = AuditQuery()): AuditListResult =
    call(
      "audit.list",
      obj {
        opt("botId", query.botId)
        opt("kind", query.kind)
        opt("runId", query.runId)
        opt("deviceId", query.deviceId)
        opt("tool", query.tool)
        opt("since", query.since)
        opt("until", query.until)
        opt("beforeId", query.beforeId)
        opt("limit", query.limit)
      },
      AuditListResult.serializer(),
    )
}
