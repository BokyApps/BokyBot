import {
  type Attachment,
  AttachmentId,
  type Bot,
  type BrainView,
  CapabilityInput,
  type CapabilityOffer,
  type CapabilitySelection,
  CapabilitySelections,
  CapabilitySlot,
  ClientToHub,
  capabilitySelectionSource,
  defineTool,
  ErrorCode,
  LIMITS,
  newId,
  type Provider,
  RpcError,
  type UserId,
  type VaultItem,
} from "@bokybot/protocol";
import { cleanUntrusted } from "../agent/untrusted.ts";
import type { AttachmentStore } from "../attachments/store.ts";
import type { ClientConnection } from "../connection.ts";
import type { ConnectionHandler } from "../handler.ts";
import type { Logger } from "../log.ts";
import type { PinnedFetch } from "../net/egress.ts";
import type { Lookup } from "../providers/hosts.ts";
import { GROK_NO_CREDITS } from "../runtimes/grok.ts";
import type { Storage } from "../storage/index.ts";
import { clipOutput, type HubTool, toolError } from "../tools/types.ts";
import type { VaultItems } from "../vault-items/index.ts";
import { claudeSearchAdapter } from "./claude.ts";
import { openAiCapabilityAdapters } from "./openai-compatible.ts";
import {
  recipeNeedsApprovalSentence,
  recipeOfferModels,
  runRecipe,
  untiedRecipeHosts,
} from "./recipes/engine.ts";
import {
  type RecipeEntry,
  recipeFitsItem,
  recipeLabel,
  recipeOffers,
} from "./recipes/offers.ts";
import {
  type CapabilityAdapter,
  type CapabilityContext,
  type CapabilityResult,
  createCapabilityRegistry,
  effectiveCapability,
} from "./registry.ts";
import {
  brainOffers,
  type CapabilitySourceAdapter,
  CLAUDE_DEFAULT_MODEL,
  type ClaudeRunInput,
  CODEX_IMAGE_MODELS,
  capabilityHints,
  capabilityVaultKeys,
  codexImageAdapter,
  GROK_DEFAULT_MODEL,
  type GrokMedia,
  type GrokMediaRunInput,
  type GrokRunInput,
  grokMediaAdapter,
  grokSearchAdapter,
  parseBrainId,
  pinnedAccount,
  runtimeName,
  vaultKeyLabel,
  vaultModels,
  vaultOffers,
  vaultProvider,
  vaultProviderAdapter,
  vaultSearchAdapter,
  vaultSearchFetch,
  vaultServiceSlots,
} from "./sources.ts";
import { XAI_API_KEY_REQUIRED, XAI_BASE_URL, xaiAdapters } from "./xai.ts";

export const CAPABILITY_TOOLS = {
  stt: "transcribe",
  tts: "speak",
  image: "generate_image",
  video: "generate_video",
  x_search: "x_search",
  web_search: "web_search",
} as const;

/** OB-69: the sources a capability may name besides an API provider. */
export interface CapabilitySourcesOptions {
  /** The owner's ready brains (`brain.list`), for offers and selection checks. */
  brains?: () => Promise<readonly BrainView[]>;
  /** The running subscription proxy's loopback endpoint, or null when it is off. */
  pool?: () => { url: string; accessKey: string } | null;
  /** Whether a Codex account is pooled. Absent: the endpoint alone decides. */
  poolCodexReady?: () => Promise<boolean>;
  /**
   * OB-69d: the model prefix of a pooled account, or null when it is not pooled. This is
   * how a pinned selection names one credential; it is a prefix, never a token.
   */
  pin?(runtimeId: string, accountId: string): Promise<string | null>;
  /** Runs a Grok search headlessly in one account's home. Tests inject a fake. */
  grokRun?: (input: GrokRunInput) => Promise<string>;
  /** OB-69c: runs Grok's image or video tool headlessly in one account's home. */
  grokMediaRun?: (input: GrokMediaRunInput) => Promise<GrokMedia>;
  /** OB-69b: runs a Claude Code search headlessly in one account's home. */
  claudeRun?: (input: ClaudeRunInput) => Promise<string>;
  /** The Secret Vault's items, for offers and key use. */
  vaultItems?: Pick<VaultItems, "list" | "resolveForBot" | "resolveForOwner">;
  /**
   * OB-78a: the recipes that can be offered: the built-in files, or a function that adds
   * the owner's saved ones (OB-78c). A function is read per call so a recipe Boss saves is
   * offered without a restart.
   */
  recipes?: readonly RecipeEntry[] | (() => readonly RecipeEntry[]);
  /**
   * OB-78c: real use of a saved recipe, after a capability call. The Hub marks a recipe
   * broken after three `shape`/`not_found` failures in a row and tells its owner once.
   * Only a bot's call reports; a Settings Test is not real use.
   */
  reportRecipeUse?: (recipeId: string, result: CapabilityResult) => void;
  /** Pins a vault key's request to its catalogue host. */
  fetch?: PinnedFetch;
  lookup?: Lookup;
  logger?: Pick<Logger, "addSecret">;
  now?: () => number;
}

interface ResolvedProvider {
  kind: "provider";
  provider: Provider;
  adapter: CapabilityAdapter;
  selection: CapabilitySelection;
  label: string;
}
interface ResolvedBrain {
  kind: "brain";
  brainId: string;
  runtimeId: string;
  accountId: string;
  adapter: CapabilitySourceAdapter;
  selection: CapabilitySelection;
  label: string;
}
interface ResolvedVault {
  kind: "vault";
  item: VaultItem;
  service: string;
  slot: CapabilitySlot;
  selection: CapabilitySelection;
  label: string;
}
interface ResolvedRecipe {
  kind: "recipe";
  entry: RecipeEntry;
  item: VaultItem;
  service: string;
  slot: CapabilitySlot;
  selection: CapabilitySelection;
  label: string;
}
type Resolved =
  | ResolvedProvider
  | ResolvedBrain
  | ResolvedVault
  | ResolvedRecipe;
type Validated =
  | ResolvedProvider
  | ResolvedBrain
  | (ResolvedVault & { adapter: CapabilitySourceAdapter; key: string })
  | (ResolvedRecipe & { adapter: CapabilitySourceAdapter; key: string });

/** `error` is a Hub-written sentence; it never names a credential. */
type Failure = { error: string };

const isFailure = (value: Resolved | Failure): value is Failure =>
  "error" in value;

const SEARCH_ORIGINS: Readonly<Record<string, string>> = {
  tavily: "https://api.tavily.com",
  brave: "https://api.search.brave.com",
  exa: "https://api.exa.ai",
};

const OPENAI_BASE_URL = "https://api.openai.com/v1";

/**
 * OB-75/OB-78a: what a Test shows for a slot whose text is not the result. A media
 * adapter's `output` is a file name, so the Test says what it made instead.
 */
const TEST_MEDIA_OUTPUT: Partial<Record<CapabilitySlot, string>> = {
  image: "Image generated.",
  video: "Video generated.",
  tts: "Speech generated.",
};

/** OB-75/OB-78a: slots whose own text is what a Test shows (hits, or a transcript). */
const TEST_TEXT_SLOTS: ReadonlySet<CapabilitySlot> = new Set([
  "stt",
  "x_search",
  "web_search",
]);

export function createCapabilities(options: {
  storage: Pick<Storage, "db" | "providers">;
  ownerId: UserId;
  adapters: readonly CapabilityAdapter[];
  attachments: AttachmentStore;
  sources?: CapabilitySourcesOptions;
}) {
  const { storage, ownerId, sources } = options;
  const registry = createCapabilityRegistry(options.adapters);
  // OB-69: the vault's synthetic providers reuse the same adapters, but their transport
  // injects the key for one catalogue host; no adapter instance ever sees a real provider
  // row for a vault key.
  const vaultRegistry = createCapabilityRegistry([
    ...xaiAdapters({}),
    ...openAiCapabilityAdapters({}),
  ]);
  /** Brain labels from the last list, so a context line names the brain it shows. */
  const brainLabels = new Map<string, string>();
  const now = sources?.now ?? Date.now;
  const selections = (): CapabilitySelections => {
    const row = storage.db
      .query<{ selections: string }, [string]>(
        "SELECT selections FROM capability_settings WHERE user_id = ?",
      )
      .get(ownerId);
    return CapabilitySelections.parse(row ? JSON.parse(row.selections) : {});
  };
  /** OB-78c: the built-ins plus the owner's saved recipes, read per call. */
  const recipeEntries = (): readonly RecipeEntry[] => {
    const recipes = sources?.recipes;
    if (recipes === undefined) return [];
    return typeof recipes === "function" ? recipes() : recipes;
  };
  /** The pre-OB-69 view of a selection set: provider slots only. */
  const providerSelections = (
    all: CapabilitySelections,
  ): CapabilitySelections =>
    Object.fromEntries(
      CapabilitySlot.options.flatMap((slot) => {
        const selection = all[slot];
        if (!selection) return [];
        return capabilitySelectionSource(selection)?.kind === "provider"
          ? [[slot, selection]]
          : [];
      }),
    ) as CapabilitySelections;
  const ownerOnly = (conn: ClientConnection) => {
    if (conn.identity.userId !== ownerId)
      throw new RpcError(
        ErrorCode.Forbidden,
        "only the Hub owner configures capabilities",
      );
  };

  function resolve(
    slot: CapabilitySlot,
    bot?: Bot,
    selection = effectiveCapability(slot, selections(), bot),
  ): Resolved | Failure {
    if (!selection) return { error: "capability is not configured" };
    const source = capabilitySelectionSource(selection);
    if (!source) return { error: "the selected capability has no source" };
    if (source.kind === "provider") {
      const provider = storage.providers.getUsable(ownerId, source.providerId);
      if (!provider)
        return { error: "the selected provider was removed or disabled" };
      const adapter = registry.match(slot, provider);
      if (!adapter)
        return {
          error: "the selected provider does not offer this capability",
        };
      return {
        kind: "provider",
        provider,
        adapter,
        selection,
        label: provider.name,
      };
    }
    if (source.kind === "brain") {
      const brain = parseBrainId(source.brainId);
      if (!brain) return { error: "the selected brain could not be read" };
      // A subscription login serves only the owner's own, unshared bots (DF-35/36).
      if (
        bot &&
        (bot.userId !== ownerId ||
          bot.visibility === "shared" ||
          (bot.sharedWith?.length ?? 0) > 0)
      )
        return {
          error:
            "a subscription brain serves only the Hub owner's own, unshared bots",
        };
      const label =
        brainLabels.get(source.brainId) ?? runtimeName(brain.runtimeId);
      if (slot === "image" && brain.runtimeId === "codex") {
        if (!sources?.pool)
          return { error: "the subscription proxy is not available" };
        return {
          kind: "brain",
          brainId: source.brainId,
          runtimeId: brain.runtimeId,
          accountId: brain.accountId,
          adapter: codexImageAdapter({
            pool: sources.pool,
            pin: (accountId) =>
              sources?.pin?.("codex", accountId) ?? Promise.resolve(null),
          }),
          selection,
          label,
        };
      }
      if (
        (slot === "x_search" || slot === "web_search") &&
        brain.runtimeId === "grok"
      ) {
        if (!sources?.grokRun)
          return { error: "Grok search is not available on this Hub" };
        return {
          kind: "brain",
          brainId: source.brainId,
          runtimeId: brain.runtimeId,
          accountId: brain.accountId,
          adapter: grokSearchAdapter({
            slot,
            run: sources.grokRun,
          }),
          selection,
          label,
        };
      }
      // OB-69c: Grok's own Imagine image tool, through the same CLI and account home.
      // 1.0.77 has no text-to-video tool, so a video selection never resolves here.
      if (slot === "image" && brain.runtimeId === "grok") {
        if (!sources?.grokMediaRun)
          return {
            error: "Grok image generation is not available on this Hub",
          };
        return {
          kind: "brain",
          brainId: source.brainId,
          runtimeId: brain.runtimeId,
          accountId: brain.accountId,
          adapter: grokMediaAdapter({
            slot,
            run: sources.grokMediaRun,
          }),
          selection,
          label,
        };
      }
      // OB-69b: Claude Code's own WebSearch, through `claude -p`.
      if (slot === "web_search" && brain.runtimeId === "claude-code") {
        if (!sources?.claudeRun)
          return { error: "Claude Code search is not available on this Hub" };
        return {
          kind: "brain",
          brainId: source.brainId,
          runtimeId: brain.runtimeId,
          accountId: brain.accountId,
          adapter: claudeSearchAdapter({ run: sources.claudeRun }),
          selection,
          label,
        };
      }
      return {
        error: "the selected brain does not offer this capability",
      };
    }
    if (source.kind === "recipe") {
      const entry = recipeEntries().find((r) => r.id === source.recipeId);
      if (!entry) return { error: "the selected recipe is not available" };
      // OB-78c: a broken recipe is still listed so it can be fixed, never run.
      if (entry.status === "broken")
        return { error: "that recipe stopped working; ask Boss to fix it" };
      if (entry.recipe.slot !== slot)
        return { error: "the selected recipe does not offer this capability" };
      const items = sources?.vaultItems;
      if (!items) return { error: "the Secret Vault is not available" };
      const item = items.list(ownerId).find((i) => i.id === source.vaultItemId);
      // Unknown, expired and revoked read the same: a handle probes for nothing (PR-29).
      if (item?.status !== "active" || item.type !== "api_key")
        return { error: "the selected vault key is not available" };
      if (!recipeFitsItem(entry.recipe, item))
        return { error: "that vault key can't run this recipe" };
      if (bot) {
        if (bot.userId !== ownerId)
          return {
            error:
              "this bot belongs to another user, so it can't use your vault items",
          };
        if (item.bots !== "all" && !item.bots.includes(bot.id))
          return { error: "this bot is not on that vault item's list" };
      }
      return {
        kind: "recipe",
        entry,
        item,
        service: item.service ?? "",
        slot,
        selection,
        label: recipeLabel(item, entry.recipe),
      };
    }
    const items = sources?.vaultItems;
    if (!items) return { error: "the Secret Vault is not available" };
    const item = items.list(ownerId).find((i) => i.id === source.itemId);
    // Unknown, expired and revoked read the same: a handle probes for nothing (PR-29).
    if (item?.status !== "active" || item.type !== "api_key")
      return { error: "the selected vault key is not available" };
    if (!item.service || !vaultServiceSlots(item.service).includes(slot))
      return { error: "that vault key's service can't do this" };
    if (bot) {
      if (bot.userId !== ownerId)
        return {
          error:
            "this bot belongs to another user, so it can't use your vault items",
        };
      if (item.bots !== "all" && !item.bots.includes(bot.id))
        return { error: "this bot is not on that vault item's list" };
    }
    return {
      kind: "vault",
      item,
      service: item.service,
      slot,
      selection,
      label: vaultKeyLabel(item),
    };
  }

  /** Checks a resolved source without reading a vault key; `capability.set` uses this. */
  async function validate(
    slot: CapabilitySlot,
    resolved: Resolved,
  ): Promise<Resolved> {
    if (resolved.kind === "recipe") {
      const models = recipeOfferModels(resolved.entry.recipe);
      // A recipe that discovers its models (`models.list`) accepts the label a Test read.
      if (models.length > 0 && !models.includes(resolved.selection.model))
        throw new RpcError(
          ErrorCode.InvalidParams,
          "the selected model is unavailable for this capability",
        );
      return resolved;
    }
    if (resolved.kind === "vault") {
      if (!sources?.vaultItems)
        throw new RpcError(
          ErrorCode.InvalidParams,
          "the Secret Vault is not available",
        );
      const models = vaultModels(resolved.service, slot);
      if (!models?.includes(resolved.selection.model))
        throw new RpcError(
          ErrorCode.InvalidParams,
          "the selected model is unavailable for this capability",
        );
      return resolved;
    }
    if (resolved.kind === "brain") {
      let brains: readonly BrainView[];
      try {
        brains = (await sources?.brains?.()) ?? [];
      } catch {
        throw new RpcError(
          ErrorCode.Internal,
          "the brain list could not be read",
        );
      }
      const brain = brains.find((b) => b.id === resolved.brainId);
      if (!brain?.ready)
        throw new RpcError(
          ErrorCode.InvalidParams,
          "the selected brain is not signed in; sign in again",
        );
      // OB-69d: a pin names one of the runtime's pooled accounts. Only a runtime the Hub
      // pools per account can be pinned; a Claude Code search has no model to carry it.
      const pin = pinnedAccount(resolved.selection);
      if (pin) {
        if (resolved.runtimeId !== "grok" && resolved.runtimeId !== "codex")
          throw new RpcError(
            ErrorCode.InvalidParams,
            "this brain can't be pinned to one account",
          );
        const prefix = await sources?.pin?.(resolved.runtimeId, pin);
        if (!prefix)
          throw new RpcError(
            ErrorCode.InvalidParams,
            "that pooled account is not available",
          );
      }
    }
    let models: readonly string[];
    try {
      models =
        resolved.kind === "provider"
          ? await resolved.adapter.models(resolved.provider)
          : await resolved.adapter.models();
    } catch {
      throw new RpcError(
        ErrorCode.Internal,
        "the capability model list could not be read",
      );
    }
    if (!models.includes(resolved.selection.model))
      throw new RpcError(
        ErrorCode.InvalidParams,
        "the selected model is unavailable for this capability",
      );
    return resolved;
  }

  /** Reads a vault key and builds its one-call adapter; only a real use calls this. */
  async function prepare(
    slot: CapabilitySlot,
    resolved: Resolved,
    ctx: { userId: UserId; bot?: Bot },
  ): Promise<Validated> {
    if (resolved.kind === "recipe") {
      const items = sources?.vaultItems;
      if (!items)
        throw new RpcError(
          ErrorCode.InvalidParams,
          "the Secret Vault is not available",
        );
      // OB-78a's core rule: the key may go only to hosts it is already tied to. Refuse
      // before the vault is opened, so a run the owner has not approved sends nothing.
      const untied = untiedRecipeHosts(
        resolved.entry.recipe,
        resolved.item.hosts ?? [],
      );
      if (untied.length > 0)
        throw new RpcError(
          ErrorCode.InvalidParams,
          recipeNeedsApprovalSentence(untied),
        );
      const use = ctx.bot
        ? items.resolveForBot(
            {
              userId: ctx.userId,
              bot: { id: ctx.bot.id, userId: ctx.bot.userId },
            },
            resolved.item.id,
            { type: "api_key", tool: `capability:${slot}` },
          )
        : items.resolveForOwner(ctx.userId, resolved.item.id, {
            type: "api_key",
            tool: `capability:${slot}`,
          });
      if ("error" in use)
        throw new RpcError(ErrorCode.InvalidParams, use.error);
      sources?.logger?.addSecret(use.values.key);
      const recipe = resolved.entry.recipe;
      const options = resolved.selection.options ?? {};
      const adapter: CapabilitySourceAdapter = {
        slot,
        models: () => recipeOfferModels(recipe),
        async run(input, runCtx) {
          const result = await runRecipe(recipe, input, {
            key: use.values.key,
            tiedHosts: resolved.item.hosts ?? [],
            model: runCtx.selection.model,
            ...(options.voice === undefined ? {} : { voice: options.voice }),
            ...(options.size === undefined ? {} : { size: options.size }),
            ...(options.duration === undefined
              ? {}
              : { duration: options.duration }),
            ...(runCtx.attachment ? { attachment: runCtx.attachment } : {}),
            slot,
            signal: runCtx.signal,
            ...(sources?.fetch ? { fetch: sources.fetch } : {}),
            ...(sources?.lookup ? { lookup: sources.lookup } : {}),
            now,
          });
          // OB-78c: a bot's real call is what decides a recipe is broken; a Settings Test
          // has no bot and never counts. A reporting failure must not fail the call.
          if (runCtx.bot !== undefined) {
            try {
              sources?.reportRecipeUse?.(resolved.entry.id, result);
            } catch {
              // The result already exists; the streak is the only thing lost.
            }
          }
          return result;
        },
      };
      return { ...resolved, adapter, key: use.values.key };
    }
    if (resolved.kind !== "vault") return resolved;
    const items = sources?.vaultItems;
    if (!items)
      throw new RpcError(
        ErrorCode.InvalidParams,
        "the Secret Vault is not available",
      );
    const use = ctx.bot
      ? items.resolveForBot(
          {
            userId: ctx.userId,
            bot: { id: ctx.bot.id, userId: ctx.bot.userId },
          },
          resolved.item.id,
          { type: "api_key", tool: `capability:${slot}` },
        )
      : items.resolveForOwner(ctx.userId, resolved.item.id, {
          type: "api_key",
          tool: `capability:${slot}`,
        });
    if ("error" in use) throw new RpcError(ErrorCode.InvalidParams, use.error);
    sources?.logger?.addSecret(use.values.key);
    const models = vaultModels(resolved.service, slot);
    if (!models)
      throw new RpcError(
        ErrorCode.InvalidParams,
        "that vault key's service can't do this",
      );
    const search = Object.hasOwn(SEARCH_ORIGINS, resolved.service);
    if (search) {
      const origin = SEARCH_ORIGINS[resolved.service];
      if (!origin)
        throw new RpcError(
          ErrorCode.InvalidParams,
          "that vault key's service can't do this",
        );
      const adapter = vaultSearchAdapter({
        service: resolved.service,
        key: use.values.key,
        fetch: vaultSearchFetch({
          origin,
          ...(sources?.fetch ? { fetch: sources.fetch } : {}),
          ...(sources?.lookup ? { lookup: sources.lookup } : {}),
        }),
      });
      if (!adapter)
        throw new RpcError(
          ErrorCode.InvalidParams,
          "that vault key's service can't do this",
        );
      return { ...resolved, adapter, key: use.values.key };
    }
    const baseUrl =
      resolved.service === "xai"
        ? XAI_BASE_URL
        : resolved.service === "openai"
          ? OPENAI_BASE_URL
          : undefined;
    if (!baseUrl)
      throw new RpcError(
        ErrorCode.InvalidParams,
        "that vault key's service can't do this",
      );
    const provider = vaultProvider({
      userId: ctx.userId,
      service: resolved.service,
      baseUrl,
      models,
      now,
    });
    const adapter = vaultRegistry.match(slot, provider);
    if (!adapter)
      throw new RpcError(
        ErrorCode.InvalidParams,
        "that vault key's service can't do this",
      );
    return {
      ...resolved,
      adapter: vaultProviderAdapter({
        slot,
        service: resolved.service,
        key: use.values.key,
        baseUrl,
        models,
        adapter,
        ...(sources?.fetch ? { fetch: sources.fetch } : {}),
        ...(sources?.lookup ? { lookup: sources.lookup } : {}),
        now,
      }),
      key: use.values.key,
    };
  }

  async function runResolved(
    resolved: Validated,
    input: Record<string, unknown>,
    ctx: Omit<CapabilityContext, "provider" | "selection">,
  ): Promise<Awaited<ReturnType<CapabilityAdapter["run"]>>> {
    if (resolved.kind === "provider")
      return resolved.adapter.run(input, {
        ...ctx,
        provider: resolved.provider,
        selection: resolved.selection,
      });
    const source = resolved.selection.source;
    if (!source)
      throw new RpcError(
        ErrorCode.InvalidParams,
        "the capability has no source",
      );
    return resolved.adapter.run(input, {
      ...ctx,
      source,
      label: resolved.label,
      selection: resolved.selection,
      ...(resolved.kind === "vault" || resolved.kind === "recipe"
        ? { key: resolved.key }
        : {}),
    });
  }

  /**
   * One capability call for a bot, a voice action or a Settings test. Resolution and
   * validation throw `RpcError` with a Hub-written sentence; a far-end failure is the
   * adapter's `CapabilityResult` and never becomes an exception here.
   */
  async function runCapability(
    slot: CapabilitySlot,
    input: Record<string, unknown>,
    ctx: Omit<CapabilityContext, "provider" | "selection">,
  ) {
    return runSelection(
      slot,
      effectiveCapability(slot, selections(), ctx.bot),
      input,
      ctx,
    );
  }

  async function runSelection(
    slot: CapabilitySlot,
    selection: CapabilitySelection | undefined,
    input: Record<string, unknown>,
    ctx: Omit<CapabilityContext, "provider" | "selection">,
  ) {
    const resolved = resolve(slot, ctx.bot, selection);
    if (isFailure(resolved))
      throw new RpcError(ErrorCode.InvalidParams, resolved.error);
    const checked = await validate(slot, resolved);
    const ready = await prepare(slot, checked, {
      userId: ctx.userId,
      ...(ctx.bot ? { bot: ctx.bot } : {}),
    });
    const parsed = CapabilityInput.parse(input);
    const attachment = attachmentFor(parsed, ctx.userId);
    return runResolved(ready, parsed, {
      ...ctx,
      ...(attachment ? { attachment } : {}),
    });
  }

  function attachmentFor(
    input: Record<string, unknown>,
    userId: UserId,
  ): Blob | undefined {
    if (input.attachmentId === undefined) return undefined;
    const id = AttachmentId.safeParse(input.attachmentId);
    const row = id.success ? options.attachments.get(userId, id.data) : null;
    if (!row?.mediaType.startsWith("audio/"))
      throw new RpcError(ErrorCode.NotFound, "no such audio attachment");
    return Bun.file(options.attachments.fileFor(row.id), {
      type: row.mediaType,
    });
  }
  const tools: HubTool[] = CapabilitySlot.options.map((slot) => ({
    def: defineTool({
      name: CAPABILITY_TOOLS[slot],
      description: `Use the configured ${slot} capability. Provide text (a prompt, query or speech) or an attachment id for transcription.`,
      params: CapabilityInput,
      targetable: false,
      risk: "read",
      egress: true,
    }),
    source: "web",
    offeredTo: (_userId: UserId, bot?: Bot) =>
      bot !== undefined && !isFailure(resolve(slot, bot)),
    async run(input, ctx) {
      try {
        const result = await runCapability(slot, input, ctx);
        const { media, url, ...out } = result;
        let link: string | undefined;
        if (url) {
          const parsed = new URL(url);
          if (
            !["https:", "http:"].includes(parsed.protocol) ||
            parsed.username ||
            parsed.password ||
            url.length > 4000
          ) {
            return toolError(
              "capability_failed",
              "the capability returned an invalid result URL",
            );
          }
          link = parsed.href;
          const clipped = clipOutput(
            `${out.output}\n${link}`,
            LIMITS.toolOutput,
          );
          out.output = clipped.output;
          out.truncated ||= clipped.truncated;
        }
        if (out.status !== "ok" || !media) return out;
        if (!ctx.callId)
          return toolError(
            "capability_failed",
            "the capability has no call context",
          );
        try {
          const stored = await options.attachments.save(
            ctx.userId,
            ctx.callId,
            media,
          );
          return { ...out, attachments: [stored] };
        } catch {
          if (link) return out;
          return toolError(
            "capability_failed",
            "the capability output could not be stored",
          );
        }
      } catch (e) {
        return e instanceof RpcError
          ? toolError("capability_unavailable", e.message)
          : toolError(
              "capability_failed",
              "the selected capability failed; check its source and model",
            );
      }
    },
  }));
  const methods: NonNullable<ConnectionHandler["client"]>["methods"] = {
    "capability.list": async (conn) => {
      ownerOnly(conn);
      const providerOffers = await registry.list(
        storage.providers.list(ownerId),
      );
      let brains: readonly BrainView[] = [];
      try {
        brains = (await sources?.brains?.()) ?? [];
      } catch {
        brains = [];
      }
      for (const brain of brains) brainLabels.set(brain.id, brain.label);
      const pool = sources?.pool?.() ?? null;
      const poolReady =
        pool !== null &&
        (sources?.poolCodexReady
          ? await sources.poolCodexReady().catch(() => false)
          : true);
      const providers = providerOffers.flatMap((offer): CapabilityOffer[] => {
        if (!offer.providerId) return [];
        const source = {
          kind: "provider" as const,
          providerId: offer.providerId,
        };
        return [
          {
            ...offer,
            source,
            label: offer.providerName ?? offer.label,
          },
        ];
      });
      // OB-69: old clients read `offers` and require a providerId, so the new source
      // kinds travel in their own array. The UI merges the two.
      const vaultItems = sources?.vaultItems?.list(ownerId) ?? [];
      const sourceOffers = [
        ...brainOffers(brains, {
          poolReady,
          grokReady: pool !== null,
        }),
        ...vaultOffers(vaultItems),
        // OB-78a: one offer per (key × recipe) that fits the key's service; OB-78c adds
        // the owner's own saved recipes, and a broken one is shown but not runnable.
        ...recipeOffers(recipeEntries(), vaultItems),
      ].slice(0, 1536);
      const all = selections();
      const vaultKeys = capabilityVaultKeys(vaultItems);
      return {
        selections: providerSelections(all),
        allSelections: all,
        offers: providers.slice(0, 1536),
        sourceOffers,
        ...(vaultKeys.length > 0 ? { vaultKeys } : {}),
        hints: capabilityHints([...sourceOffers, ...providers]),
      };
    },
    "capability.set": async (conn, input) => {
      ownerOnly(conn);
      const p = ClientToHub["capability.set"].params.parse(input);
      if (p.selection) {
        const resolved = resolve(p.slot, undefined, p.selection);
        if (isFailure(resolved))
          throw new RpcError(ErrorCode.InvalidParams, resolved.error);
        await validate(p.slot, resolved);
      }
      const next = selections();
      if (p.selection) {
        const source = capabilitySelectionSource(p.selection);
        if (source?.kind === "provider")
          // Keep a provider selection in the pre-OB-69 shape: old clients still read it.
          next[p.slot] = {
            providerId: source.providerId,
            model: p.selection.model,
            ...(p.selection.options ? { options: p.selection.options } : {}),
          };
        else if (source) {
          const { providerId: _drop, ...rest } = p.selection;
          next[p.slot] = { ...rest, source };
        } else next[p.slot] = p.selection;
      } else delete next[p.slot];
      storage.db
        .query(
          "INSERT INTO capability_settings (user_id, selections) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET selections = excluded.selections",
        )
        .run(ownerId, JSON.stringify(next));
      return { selections: providerSelections(next), allSelections: next };
    },
    "capability.test": async (conn, input) => {
      ownerOnly(conn);
      const p = ClientToHub["capability.test"].params.parse(input);
      // OB-78a: a recipe's async job (a video) can take longer than the 30 s a single
      // call gets; a Test waits up to two minutes for one, and still no longer than the
      // recipe's own ceiling.
      const source = p.selection.source;
      const recipe =
        source?.kind === "recipe"
          ? recipeEntries().find((entry) => entry.id === source.recipeId)
              ?.recipe
          : undefined;
      // OB-69c: a Grok image run generates the file inside the CLI turn, so the usual
      // 30 s Test ceiling would cut it off; it gets its runner's own room.
      const grokMedia =
        source?.kind === "brain" &&
        p.slot === "image" &&
        parseBrainId(source.brainId)?.runtimeId === "grok";
      const testTimeoutMs = recipe?.async
        ? Math.min(120_000, recipe.async.max_seconds * 1000)
        : grokMedia
          ? 180_000
          : 30_000;
      try {
        const result = await runSelection(p.slot, p.selection, p.input, {
          userId: ownerId,
          signal: AbortSignal.timeout(testTimeoutMs),
          tainted: false,
        });
        if (result.status !== "ok")
          return {
            ok: false,
            output:
              result.error?.code === "xai_api_key_required"
                ? XAI_API_KEY_REQUIRED
                : result.error?.code === "grok_no_credits"
                  ? GROK_NO_CREDITS
                  : // OB-69c: a rate limit is one fixed sentence the source wrote.
                    result.error?.code === "rate_limited"
                    ? result.output
                    : // OB-78a: a recipe failure is already one fixed sentence per class.
                      (result.error?.code?.startsWith("recipe_") ?? false)
                      ? result.output
                      : "The capability test failed.",
          };
        // OB-75: a Test shows what it made. Media goes into the same attachment store a
        // capability tool writes to (U-23/INV-06); the UI fetches the bytes by id.
        let attachments: Attachment[] | undefined;
        if (result.media) {
          try {
            attachments = [
              await options.attachments.save(
                ownerId,
                newId("toolCall"),
                result.media,
              ),
            ];
          } catch {
            if (!result.url)
              return {
                ok: false,
                output: "The capability result could not be stored.",
              };
          }
        }
        let output: string;
        if (attachments) {
          output = TEST_MEDIA_OUTPUT[p.slot] ?? "Capability test completed.";
        } else if (TEST_TEXT_SLOTS.has(p.slot) || result.url) {
          // OB-75/INV-21: a hit list, a transcript or a result link is plain text the
          // client renders as text. Controls go, because a provider wrote it.
          const text = result.url
            ? `${result.output}\n${result.url}`
            : result.output;
          output = clipOutput(cleanUntrusted(text), LIMITS.toolOutput).output;
        } else {
          output = "Capability test completed.";
        }
        return { ok: true, output, ...(attachments ? { attachments } : {}) };
      } catch (e) {
        // A source that does not belong to the caller, or an unknown model, is an RPC
        // refusal (SEC-20), never a friendly 200 that hides what was probed.
        if (e instanceof RpcError) throw e;
        return {
          ok: false,
          output: "The capability test failed; check its source and model.",
        };
      }
    },
  };
  async function autoWireForBrain(
    runtimeId: string,
    accountId = "default",
  ): Promise<CapabilitySlot[]> {
    const current = selections();
    const brainId = `harness:${runtimeId}:${accountId}`;
    const updates: Partial<Record<CapabilitySlot, CapabilitySelection>> = {};
    if (runtimeId === "claude-code" && !current.web_search) {
      updates.web_search = {
        source: { kind: "brain", brainId },
        model: CLAUDE_DEFAULT_MODEL,
      };
    } else if (runtimeId === "grok") {
      for (const slot of ["x_search", "web_search", "image"] as const) {
        if (!current[slot]) {
          updates[slot] = {
            source: { kind: "brain", brainId },
            model: GROK_DEFAULT_MODEL,
          };
        }
      }
    } else if (
      runtimeId === "codex" &&
      !current.image &&
      sources?.poolCodexReady &&
      (await sources.poolCodexReady().catch(() => false))
    ) {
      updates.image = {
        source: { kind: "brain", brainId },
        model: CODEX_IMAGE_MODELS[0],
      };
    }
    const slots = Object.keys(updates) as CapabilitySlot[];
    if (slots.length === 0) return [];
    const next = { ...current, ...updates };
    storage.db
      .query(
        "INSERT INTO capability_settings (user_id, selections) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET selections = excluded.selections",
      )
      .run(ownerId, JSON.stringify(next));
    return slots;
  }

  return {
    handler: { client: { methods } } satisfies ConnectionHandler,
    registry,
    selections,
    autoWireForBrain,
    resolve,
    tools,
    /** OB-69: one call through the resolved source (chat voice uses this too). */
    run: runCapability,
    context(bot: Bot): string {
      const rows = CapabilitySlot.options.flatMap((slot) => {
        const selection = effectiveCapability(slot, selections(), bot);
        if (!selection) return [];
        const resolved = resolve(slot, bot, selection);
        const label = isFailure(resolved) ? resolved.error : resolved.label;
        return [
          `${slot}: ${cleanUntrusted(label)}; model ${JSON.stringify(cleanUntrusted(selection.model))}`,
        ];
      });
      return `## Configured capabilities\n${rows.length ? rows.join("\n") : "None configured."}`;
    },
  };
}
