// Capability service: offer discovery, selection validation, vault/brain/provider execution, and RPC/tools.
import {
  type Attachment,
  type Bot,
  type BrainView,
  type BuiltinCapabilityId,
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
  type ToolCallId,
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
import { shouldUseHubWebSearch } from "../providers/web-search.ts";
import { GROK_NO_CREDITS } from "../runtimes/grok.ts";
import type { Storage } from "../storage/index.ts";
import { clipOutput, type HubTool, toolError } from "../tools/types.ts";
import type { SearchBackend } from "../tools/web/search.ts";
import type { VaultItems } from "../vault-items/index.ts";
import { antigravityMediaAdapter } from "./antigravity.ts";
import { claudeSearchAdapter } from "./claude.ts";
import { codexMediaAdapter } from "./codex.ts";
import { audioAttachment, isPublicHttpUrl } from "./http.ts";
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
  type AntigravityMedia,
  type AntigravityMediaRunInput,
  brainOffers,
  builtinOffers,
  type CapabilitySourceAdapter,
  type ClaudeRunInput,
  type CodexMedia,
  type CodexMediaRunInput,
  capabilityHints,
  capabilityVaultKeys,
  FREE_WEB_SEARCH_BUILTIN_ID,
  FREE_WEB_SEARCH_LABEL,
  freeWebSearchAdapter,
  GROK_DEFAULT_MODEL,
  type GrokMedia,
  type GrokMediaRunInput,
  type GrokRunInput,
  grokMediaAdapter,
  grokSearchAdapter,
  parseBrainId,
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

export interface CapabilitySourcesOptions {
  brains?: () => Promise<readonly BrainView[]>;
  grokRun?: (input: GrokRunInput) => Promise<string>;
  grokMediaRun?: (input: GrokMediaRunInput) => Promise<GrokMedia>;
  claudeRun?: (input: ClaudeRunInput) => Promise<string>;
  antigravityMediaRun?: (
    input: AntigravityMediaRunInput,
  ) => Promise<AntigravityMedia>;
  codexMediaRun?: (input: CodexMediaRunInput) => Promise<CodexMedia>;
  vaultItems?: Pick<VaultItems, "list" | "resolveForBot" | "resolveForOwner">;
  recipes?: readonly RecipeEntry[] | (() => readonly RecipeEntry[]);
  reportRecipeUse?: (recipeId: string, result: CapabilityResult) => void;
  fetch?: PinnedFetch;
  lookup?: Lookup;
  logger?: Pick<Logger, "addSecret">;
  now?: () => number;
  /** Returns true when the bot's active brain natively supports web search. */
  nativeWebSearch?: (bot: Bot) => boolean;
  /** Label shown in capability context when no explicit web_search selection is set. */
  defaultWebSearchLabel?: string | ((bot: Bot) => string);
  /** Optional override for the built-in free keyless web search backend (for offline tests). */
  freeWebSearchBackend?: SearchBackend;
}

type Resolved =
  | {
      kind: "provider";
      provider: Provider;
      adapter: CapabilityAdapter;
      selection: CapabilitySelection;
      label: string;
    }
  | {
      kind: "brain";
      brainId: string;
      runtimeId: string;
      accountId: string;
      adapter: CapabilitySourceAdapter;
      selection: CapabilitySelection;
      label: string;
    }
  | {
      kind: "builtin";
      builtinId: BuiltinCapabilityId;
      adapter: CapabilitySourceAdapter;
      selection: CapabilitySelection;
      label: string;
    }
  | {
      kind: "vault";
      item: VaultItem;
      service: string;
      slot: CapabilitySlot;
      selection: CapabilitySelection;
      label: string;
    }
  | {
      kind: "recipe";
      entry: RecipeEntry;
      item: VaultItem;
      service: string;
      slot: CapabilitySlot;
      selection: CapabilitySelection;
      label: string;
    };

type Validated =
  | Extract<Resolved, { kind: "provider" | "brain" | "builtin" }>
  | (Extract<Resolved, { kind: "vault" | "recipe" }> & {
      adapter: CapabilitySourceAdapter;
      key: string;
    });

type Failure = { error: string };
const isFailure = (value: Resolved | Failure): value is Failure =>
  "error" in value;
const invalidParams = (msg: string) =>
  new RpcError(ErrorCode.InvalidParams, msg);
const SEARCH_ORIGINS: Readonly<Record<string, string>> = {
  tavily: "https://api.tavily.com",
  brave: "https://api.search.brave.com",
  exa: "https://api.exa.ai",
};
const OPENAI_BASE_URL = "https://api.openai.com/v1";
const TEST_MEDIA_OUTPUT: Partial<Record<CapabilitySlot, string>> = {
  image: "Image generated.",
  video: "Video generated.",
  tts: "Speech generated.",
};
const TEST_TEXT_SLOTS = new Set<CapabilitySlot>([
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
  const vaultRegistry = createCapabilityRegistry([
    ...xaiAdapters({}),
    ...openAiCapabilityAdapters({}),
  ]);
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

  const saveSelections = (next: CapabilitySelections) => {
    storage.db
      .query(
        "INSERT INTO capability_settings (user_id, selections) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET selections = excluded.selections",
      )
      .run(ownerId, JSON.stringify(next));
  };

  const webSearchOverrideNative = (): boolean => {
    const row = storage.db
      .query<{ web_search_override_native: number }, [string]>(
        "SELECT web_search_override_native FROM capability_settings WHERE user_id = ?",
      )
      .get(ownerId);
    return row?.web_search_override_native === 1;
  };

  const setWebSearchOverrideNative = (enabled: boolean): boolean => {
    storage.db
      .query(
        "INSERT INTO capability_settings (user_id, selections, web_search_override_native) VALUES (?, '{}', ?) ON CONFLICT(user_id) DO UPDATE SET web_search_override_native = excluded.web_search_override_native",
      )
      .run(ownerId, enabled ? 1 : 0);
    return enabled;
  };

  const recipeEntries = (): readonly RecipeEntry[] => {
    const r = sources?.recipes;
    return r === undefined ? [] : typeof r === "function" ? r() : r;
  };

  const providerSelections = (
    all: CapabilitySelections,
  ): CapabilitySelections =>
    Object.fromEntries(
      CapabilitySlot.options.flatMap((slot) => {
        const sel = all[slot];
        return sel && capabilitySelectionSource(sel)?.kind === "provider"
          ? [[slot, sel]]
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

  function resolveVaultItem(itemId: string, bot?: Bot): VaultItem | Failure {
    const items = sources?.vaultItems;
    if (!items) return { error: "the Secret Vault is not available" };
    const item = items.list(ownerId).find((i) => i.id === itemId);
    if (item?.status !== "active" || item.type !== "api_key")
      return { error: "the selected vault key is not available" };
    if (bot) {
      if (bot.userId !== ownerId)
        return {
          error:
            "this bot belongs to another user, so it can't use your vault items",
        };
      if (item.bots !== "all" && !item.bots.includes(bot.id))
        return { error: "this bot is not on that vault item's list" };
    }
    return item;
  }

  function resolveBrain(
    slot: CapabilitySlot,
    brainId: string,
    selection: CapabilitySelection,
    bot?: Bot,
  ): Resolved | Failure {
    const brain = parseBrainId(brainId);
    if (!brain) return { error: "the selected brain could not be read" };
    // Subscription brains belong strictly to owner's unshared bots (DF-35/36).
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
    let adapter: CapabilitySourceAdapter | undefined;
    if (
      brain.runtimeId === "grok" &&
      (slot === "x_search" || slot === "web_search")
    ) {
      if (!sources?.grokRun)
        return { error: "Grok search is not available on this Hub" };
      adapter = grokSearchAdapter({ slot, run: sources.grokRun });
    } else if (brain.runtimeId === "grok" && slot === "image") {
      if (!sources?.grokMediaRun)
        return { error: "Grok image generation is not available on this Hub" };
      adapter = grokMediaAdapter({ slot, run: sources.grokMediaRun });
    } else if (brain.runtimeId === "antigravity" && slot === "image") {
      if (!sources?.antigravityMediaRun)
        return {
          error: "Antigravity image generation is not available on this Hub",
        };
      adapter = antigravityMediaAdapter({
        slot,
        run: sources.antigravityMediaRun,
      });
    } else if (brain.runtimeId === "codex" && slot === "image") {
      if (!sources?.codexMediaRun)
        return { error: "Codex image generation is not available on this Hub" };
      adapter = codexMediaAdapter({ slot, run: sources.codexMediaRun });
    } else if (brain.runtimeId === "claude-code" && slot === "web_search") {
      if (!sources?.claudeRun)
        return { error: "Claude Code search is not available on this Hub" };
      adapter = claudeSearchAdapter({ run: sources.claudeRun });
    }
    if (!adapter)
      return { error: "the selected brain does not offer this capability" };
    return {
      kind: "brain",
      brainId,
      runtimeId: brain.runtimeId,
      accountId: brain.accountId,
      adapter,
      selection,
      label: brainLabels.get(brainId) ?? runtimeName(brain.runtimeId),
    };
  }

  function resolve(
    slot: CapabilitySlot,
    bot?: Bot,
    selection = effectiveCapability(slot, selections(), bot),
  ): Resolved | Failure {
    if (!selection) return { error: "capability is not configured" };
    const source = capabilitySelectionSource(selection);
    if (!source) return { error: "the selected capability has no source" };
    if (source.kind === "provider") {
      // A member's own bot reaches only what that member can: never the Hub owner's private provider.
      const provider = storage.providers.getUsable(
        bot?.userId ?? ownerId,
        source.providerId,
      );
      if (!provider)
        return { error: "the selected provider was removed or disabled" };
      const adapter = registry.match(slot, provider);
      return adapter
        ? {
            kind: "provider",
            provider,
            adapter,
            selection,
            label: provider.name,
          }
        : { error: "the selected provider does not offer this capability" };
    }
    if (source.kind === "brain")
      return resolveBrain(slot, source.brainId, selection, bot);
    if (source.kind === "builtin") {
      if (
        source.builtinId === FREE_WEB_SEARCH_BUILTIN_ID &&
        slot === "web_search"
      ) {
        return {
          kind: "builtin",
          builtinId: source.builtinId,
          adapter: freeWebSearchAdapter({
            ...(sources?.freeWebSearchBackend && {
              backend: sources.freeWebSearchBackend,
            }),
            ...(sources?.fetch && { fetch: sources.fetch }),
            ...(sources?.lookup && { lookup: sources.lookup }),
          }),
          selection,
          label: FREE_WEB_SEARCH_LABEL,
        };
      }
      return {
        error: "the selected built-in source does not offer this capability",
      };
    }
    if (source.kind === "recipe") {
      const entry = recipeEntries().find((r) => r.id === source.recipeId);
      if (!entry) return { error: "the selected recipe is not available" };
      if (entry.status === "broken")
        return { error: "that recipe stopped working; ask Boss to fix it" };
      if (entry.recipe.slot !== slot)
        return { error: "the selected recipe does not offer this capability" };
      const item = resolveVaultItem(source.vaultItemId, bot);
      if ("error" in item) return item;
      if (!recipeFitsItem(entry.recipe, item))
        return { error: "that vault key can't run this recipe" };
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
    const item = resolveVaultItem(source.itemId, bot);
    if ("error" in item) return item;
    if (!item.service || !vaultServiceSlots(item.service).includes(slot))
      return { error: "that vault key's service can't do this" };
    return {
      kind: "vault",
      item,
      service: item.service,
      slot,
      selection,
      label: vaultKeyLabel(item),
    };
  }

  async function validate(
    slot: CapabilitySlot,
    resolved: Resolved,
  ): Promise<Resolved> {
    const badModel = () =>
      invalidParams("the selected model is unavailable for this capability");
    if (resolved.kind === "recipe") {
      const models = recipeOfferModels(resolved.entry.recipe);
      if (models.length > 0 && !models.includes(resolved.selection.model))
        throw badModel();
      return resolved;
    }
    if (resolved.kind === "vault") {
      if (!sources?.vaultItems)
        throw invalidParams("the Secret Vault is not available");
      if (
        !vaultModels(resolved.service, slot)?.includes(resolved.selection.model)
      )
        throw badModel();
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
      if (!brains.find((b) => b.id === resolved.brainId)?.ready)
        throw invalidParams(
          "the selected brain is not signed in; sign in again",
        );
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
    if (!models.includes(resolved.selection.model)) throw badModel();
    return resolved;
  }

  function vaultKey(
    ctx: { userId: UserId; bot?: Bot },
    itemId: VaultItem["id"],
    slot: CapabilitySlot,
  ) {
    const items = sources?.vaultItems;
    if (!items) throw invalidParams("the Secret Vault is not available");
    const use = ctx.bot
      ? items.resolveForBot(
          {
            userId: ctx.userId,
            bot: { id: ctx.bot.id, userId: ctx.bot.userId },
          },
          itemId,
          { type: "api_key", tool: `capability:${slot}` },
        )
      : items.resolveForOwner(ctx.userId, itemId, {
          type: "api_key",
          tool: `capability:${slot}`,
        });
    if ("error" in use) throw invalidParams(use.error);
    sources?.logger?.addSecret(use.values.key);
    return use.values.key;
  }

  function prepare(
    slot: CapabilitySlot,
    resolved: Resolved,
    ctx: { userId: UserId; bot?: Bot },
  ): Validated {
    if (resolved.kind === "recipe") {
      const untied = untiedRecipeHosts(
        resolved.entry.recipe,
        resolved.item.hosts ?? [],
      );
      if (untied.length > 0)
        throw invalidParams(recipeNeedsApprovalSentence(untied));
      const key = vaultKey(ctx, resolved.item.id, slot);
      const recipe = resolved.entry.recipe;
      const opts = resolved.selection.options ?? {};
      const adapter: CapabilitySourceAdapter = {
        slot,
        models: () => recipeOfferModels(recipe),
        async run(input, runCtx) {
          const result = await runRecipe(recipe, input, {
            key,
            tiedHosts: resolved.item.hosts ?? [],
            model: runCtx.selection.model,
            ...(opts.voice !== undefined && { voice: opts.voice }),
            ...(opts.size !== undefined && { size: opts.size }),
            ...(opts.duration !== undefined && { duration: opts.duration }),
            ...(runCtx.attachment && { attachment: runCtx.attachment }),
            slot,
            signal: runCtx.signal,
            ...(sources?.fetch && { fetch: sources.fetch }),
            ...(sources?.lookup && { lookup: sources.lookup }),
            now,
          });
          if (runCtx.bot !== undefined && result.error?.code !== "no_speech") {
            try {
              sources?.reportRecipeUse?.(resolved.entry.id, result);
            } catch {
              /* Result already exists. */
            }
          }
          return result;
        },
      };
      return { ...resolved, adapter, key };
    }
    if (resolved.kind !== "vault") return resolved;
    const key = vaultKey(ctx, resolved.item.id, slot);
    const models = vaultModels(resolved.service, slot);
    if (!models) throw invalidParams("that vault key's service can't do this");
    const searchOrigin = SEARCH_ORIGINS[resolved.service];
    if (searchOrigin) {
      const adapter = vaultSearchAdapter({
        service: resolved.service,
        key,
        fetch: vaultSearchFetch({
          origin: searchOrigin,
          ...(sources?.fetch && { fetch: sources.fetch }),
          ...(sources?.lookup && { lookup: sources.lookup }),
        }),
      });
      if (!adapter)
        throw invalidParams("that vault key's service can't do this");
      return { ...resolved, adapter, key };
    }
    const baseUrl =
      resolved.service === "xai"
        ? XAI_BASE_URL
        : resolved.service === "openai"
          ? OPENAI_BASE_URL
          : undefined;
    const provider = baseUrl
      ? vaultProvider({
          userId: ctx.userId,
          service: resolved.service,
          baseUrl,
          models,
          now,
        })
      : undefined;
    const adapter = provider ? vaultRegistry.match(slot, provider) : undefined;
    if (!baseUrl || !adapter)
      throw invalidParams("that vault key's service can't do this");
    return {
      ...resolved,
      adapter: vaultProviderAdapter({
        slot,
        service: resolved.service,
        key,
        baseUrl,
        models,
        adapter,
        ...(sources?.fetch && { fetch: sources.fetch }),
        ...(sources?.lookup && { lookup: sources.lookup }),
        now,
      }),
      key,
    };
  }

  async function runSelection(
    slot: CapabilitySlot,
    selection: CapabilitySelection | undefined,
    input: Record<string, unknown>,
    ctx: Omit<CapabilityContext, "provider" | "selection">,
  ) {
    const resolved = resolve(slot, ctx.bot, selection);
    if (isFailure(resolved)) throw invalidParams(resolved.error);
    const ready = prepare(slot, await validate(slot, resolved), {
      userId: ctx.userId,
      ...(ctx.bot && { bot: ctx.bot }),
    });
    const parsed = CapabilityInput.parse(input);
    let attachment: Blob | undefined;
    if (parsed.attachmentId !== undefined) {
      const found = audioAttachment(
        options.attachments,
        ctx.userId,
        parsed.attachmentId,
      );
      if (!found)
        throw new RpcError(ErrorCode.NotFound, "no such audio attachment");
      attachment = found;
    }
    const runCtx = { ...ctx, ...(attachment && { attachment }) };
    if (ready.kind === "provider")
      return ready.adapter.run(parsed, {
        ...runCtx,
        provider: ready.provider,
        selection: ready.selection,
      });
    const source = ready.selection.source;
    if (!source) throw invalidParams("the capability has no source");
    return ready.adapter.run(parsed, {
      ...runCtx,
      source,
      label: ready.label,
      selection: ready.selection,
      ...((ready.kind === "vault" || ready.kind === "recipe") && {
        key: ready.key,
      }),
    });
  }

  const runCapability = (
    slot: CapabilitySlot,
    input: Record<string, unknown>,
    ctx: Omit<CapabilityContext, "provider" | "selection">,
  ) =>
    runSelection(
      slot,
      effectiveCapability(slot, selections(), ctx.bot),
      input,
      ctx,
    );

  async function saveResultMedia(
    userId: UserId,
    callId: ToolCallId,
    media: NonNullable<CapabilityResult["media"]>,
  ): Promise<Attachment | null> {
    try {
      return await options.attachments.save(userId, callId, media);
    } catch {
      return null;
    }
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
        const { media, url, ...out } = await runCapability(slot, input, ctx);
        let link: string | undefined;
        if (url) {
          const valid = isPublicHttpUrl(url);
          if (!valid)
            return toolError(
              "capability_failed",
              "the capability returned an invalid result URL",
            );
          link = valid;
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
        const stored = await saveResultMedia(ctx.userId, ctx.callId, media);
        if (stored) return { ...out, attachments: [stored] };
        return link
          ? out
          : toolError(
              "capability_failed",
              "the capability output could not be stored",
            );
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
      const [providerOffers, brains] = await Promise.all([
        registry.list(storage.providers.list(ownerId)),
        Promise.resolve()
          .then(() => sources?.brains?.() ?? [])
          .catch(() => [] as BrainView[]),
      ]);
      for (const b of brains) brainLabels.set(b.id, b.label);
      const providers = providerOffers.flatMap((o): CapabilityOffer[] =>
        o.providerId
          ? [
              {
                ...o,
                source: { kind: "provider", providerId: o.providerId },
                label: o.providerName ?? o.label,
              },
            ]
          : [],
      );
      const vaultItems = sources?.vaultItems?.list(ownerId) ?? [];
      const sourceOffers = [
        ...builtinOffers(),
        ...brainOffers(brains),
        ...vaultOffers(vaultItems),
        ...recipeOffers(recipeEntries(), vaultItems),
      ].slice(0, 1536);
      const all = selections();
      const vaultKeys = capabilityVaultKeys(vaultItems);
      return {
        selections: providerSelections(all),
        allSelections: all,
        offers: providers.slice(0, 1536),
        sourceOffers,
        ...(vaultKeys.length > 0 && { vaultKeys }),
        hints: capabilityHints([...sourceOffers, ...providers]),
        webSearchOverrideNative: webSearchOverrideNative(),
      };
    },
    "capability.webSearchOverride.set": async (conn, input) => {
      ownerOnly(conn);
      const p =
        ClientToHub["capability.webSearchOverride.set"].params.parse(input);
      return {
        webSearchOverrideNative: setWebSearchOverrideNative(p.overrideNative),
      };
    },
    "capability.set": async (conn, input) => {
      ownerOnly(conn);
      const p = ClientToHub["capability.set"].params.parse(input);
      if (p.selection) {
        const resolved = resolve(p.slot, undefined, p.selection);
        if (isFailure(resolved)) throw invalidParams(resolved.error);
        await validate(p.slot, resolved);
      }
      const next = selections();
      if (p.selection) {
        const source = capabilitySelectionSource(p.selection);
        if (source?.kind === "provider") {
          next[p.slot] = {
            providerId: source.providerId,
            model: p.selection.model,
            ...(p.selection.options && { options: p.selection.options }),
          };
        } else if (source) {
          const { providerId: _drop, ...rest } = p.selection;
          next[p.slot] = { ...rest, source };
        } else {
          next[p.slot] = p.selection;
        }
      } else {
        delete next[p.slot];
      }
      saveSelections(next);
      return { selections: providerSelections(next), allSelections: next };
    },
    "capability.test": async (conn, input) => {
      ownerOnly(conn);
      const p = ClientToHub["capability.test"].params.parse(input);
      const source = p.selection.source;
      const recipe =
        source?.kind === "recipe"
          ? recipeEntries().find((e) => e.id === source.recipeId)?.recipe
          : undefined;
      const grokMedia =
        source?.kind === "brain" &&
        p.slot === "image" &&
        parseBrainId(source.brainId)?.runtimeId === "grok";
      const timeoutMs = recipe?.async
        ? Math.min(120_000, recipe.async.max_seconds * 1000)
        : grokMedia
          ? 180_000
          : 30_000;
      try {
        const result = await runSelection(p.slot, p.selection, p.input, {
          userId: ownerId,
          signal: AbortSignal.timeout(timeoutMs),
          tainted: false,
        });
        if (result.status !== "ok") {
          const code = result.error?.code;
          return {
            ok: false,
            output:
              code === "xai_api_key_required"
                ? XAI_API_KEY_REQUIRED
                : code === "grok_no_credits"
                  ? GROK_NO_CREDITS
                  : code === "rate_limited" || code?.startsWith("recipe_")
                    ? result.output
                    : "The capability test failed.",
          };
        }
        let attachments: Attachment[] | undefined;
        if (result.media) {
          const saved = await saveResultMedia(
            ownerId,
            newId("toolCall"),
            result.media,
          );
          if (saved) attachments = [saved];
          else if (!result.url)
            return {
              ok: false,
              output: "The capability result could not be stored.",
            };
        }
        const output = attachments
          ? (TEST_MEDIA_OUTPUT[p.slot] ?? "Capability test completed.")
          : TEST_TEXT_SLOTS.has(p.slot) || result.url
            ? clipOutput(
                cleanUntrusted(
                  result.url
                    ? `${result.output}\n${result.url}`
                    : result.output,
                ),
                LIMITS.toolOutput,
              ).output
            : "Capability test completed.";
        return { ok: true, output, ...(attachments && { attachments }) };
      } catch (e) {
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
    // Never auto-wire general web_search onto Grok or Claude subscriptions: native-capable
    // harnesses use their own built-in web search, and non-search API brains default to free
    // keyless web search unless the owner explicitly chooses a paid/subscription source.
    const slotsToWire: readonly CapabilitySlot[] =
      runtimeId === "grok" ? ["x_search", "image"] : [];
    const model = GROK_DEFAULT_MODEL;
    for (const slot of slotsToWire)
      if (!current[slot])
        updates[slot] = { source: { kind: "brain", brainId }, model };
    const wired = Object.keys(updates) as CapabilitySlot[];
    if (wired.length > 0) saveSelections({ ...current, ...updates });
    return wired;
  }

  return {
    handler: { client: { methods } } satisfies ConnectionHandler,
    registry,
    selections,
    webSearchOverrideNative,
    setWebSearchOverrideNative,
    autoWireForBrain,
    resolve,
    tools,
    run: runCapability,
    context(bot: Bot): string {
      const rows = CapabilitySlot.options.flatMap((slot) => {
        if (
          slot === "web_search" &&
          !shouldUseHubWebSearch({
            bot,
            hubOverrideNative: webSearchOverrideNative(),
            ...(sources?.nativeWebSearch
              ? {
                  runtimes: {
                    get: () => ({
                      nativeWebSearch: sources.nativeWebSearch?.(bot) === true,
                    }),
                  },
                }
              : {}),
          })
        ) {
          return [
            "web_search: built-in native web search (use your native web search tool directly)",
          ];
        }
        const fallbackLabel = () => {
          const raw = sources?.defaultWebSearchLabel;
          return typeof raw === "function" ? raw(bot) : raw;
        };
        const selection = effectiveCapability(slot, selections(), bot);
        if (!selection) {
          const fallback = slot === "web_search" ? fallbackLabel() : undefined;
          if (fallback) {
            return [`web_search: ${cleanUntrusted(fallback)}`];
          }
          return [];
        }
        const resolved = resolve(slot, bot, selection);
        if (
          isFailure(resolved) &&
          slot === "web_search" &&
          bot.capabilities?.web_search === undefined
        ) {
          const fallback = fallbackLabel();
          if (fallback) {
            return [`web_search: ${cleanUntrusted(fallback)}`];
          }
        }
        return [
          `${slot}: ${cleanUntrusted(isFailure(resolved) ? resolved.error : resolved.label)}; model ${JSON.stringify(cleanUntrusted(selection.model))}`,
        ];
      });
      return `## Configured capabilities\n${rows.length ? rows.join("\n") : "None configured."}`;
    },
  };
}
