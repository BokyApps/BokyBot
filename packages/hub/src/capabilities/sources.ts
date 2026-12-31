// OB-69: Non-provider capability sources (signed-in brains and vault API keys).
import {
  type AttachmentMediaType,
  type BrainView,
  type CapabilityHint,
  type CapabilityOffer,
  type CapabilitySlot,
  type CapabilitySource,
  type CapabilityVaultKey,
  LIMITS,
  newId,
  type Provider,
  CapabilitySlot as Slots,
  type UserId,
  type VaultItem,
  vaultService,
} from "@bokybot/protocol";
import { cleanUntrusted } from "../agent/untrusted.ts";
import type { PinnedFetch } from "../net/egress.ts";
import type { Lookup } from "../providers/hosts.ts";
import type { FetchLike } from "../providers/types.ts";
import { clipOutput, stripInvisible, toolError } from "../tools/types.ts";
import {
  DUCKDUCKGO_LITE_ORIGIN,
  EXA_PUBLIC_MCP_ORIGIN,
  freeWebSearch,
} from "../tools/web/free-search.ts";
import {
  type SearchBackend,
  SearchError,
  vaultSearchBackend,
} from "../tools/web/search.ts";
import {
  CapabilitySourceError,
  checkMediaKind,
  formatSearchHits,
  pinnedOriginFetch,
} from "./http.ts";
import type {
  CapabilityAdapter,
  CapabilityContext,
  CapabilityResult,
} from "./registry.ts";

export { CapabilitySourceError };

export type CapabilitySourceContext = Omit<CapabilityContext, "provider"> & {
  provider?: Provider;
  source: CapabilitySource;
  label: string;
};

export interface CapabilitySourceAdapter {
  slot: CapabilitySlot;
  models(): readonly string[] | Promise<readonly string[]>;
  run(
    input: Record<string, unknown>,
    ctx: CapabilitySourceContext,
  ): Promise<CapabilityResult>;
}

const RUNTIME_NAMES: Readonly<Record<string, string>> = {
  codex: "Codex",
  grok: "Grok",
  antigravity: "Antigravity",
  "claude-code": "Claude Code",
  opencode: "OpenCode",
  commandcode: "Command Code",
};

export const GROK_DEFAULT_MODEL = "default";
export const GROK_MEDIA_MODEL = "default";
export const CLAUDE_DEFAULT_MODEL = "default";
export const ANTIGRAVITY_MEDIA_MODEL = "default";
export const CODEX_MEDIA_MODEL = "default";
export const FREE_WEB_SEARCH_BUILTIN_ID = "free_web_search" as const;
export const FREE_WEB_SEARCH_MODEL = "default";
export const FREE_WEB_SEARCH_LABEL = "Free web search (no API key)";
export const XAI_MODELS = {
  stt: ["grok-voice-transcribe-2.0"],
  tts: ["grok-tts"],
  image: ["grok-imagine-image-2.0"],
  video: ["grok-imagine-video-1.5", "grok-imagine-video-1.5-lite"],
  x_search: ["grok-4.7"],
  web_search: ["grok-4.7"],
} as const;

const SEARCH_MODEL = "default";
const BRAIN_ID_RE =
  /^harness:([a-z][a-z0-9-]{0,31}(?::[a-z0-9][a-z0-9._-]{0,63})?):([a-z0-9][a-z0-9-]{0,31})$/;

const VAULT_MODELS: Readonly<
  Record<string, Readonly<Partial<Record<CapabilitySlot, readonly string[]>>>>
> = {
  xai: XAI_MODELS,
  openai: {
    stt: ["gpt-4o-transcribe", "gpt-transcribe", "whisper-1"],
    tts: ["gpt-4o-mini-tts", "tts-1"],
    image: ["gpt-image-1.5"],
  },
  tavily: { web_search: [SEARCH_MODEL] },
  brave: { web_search: [SEARCH_MODEL] },
  exa: { web_search: [SEARCH_MODEL] },
};

export function vaultServiceSlots(service: string): readonly CapabilitySlot[] {
  const table = VAULT_MODELS[service];
  return table ? Slots.options.filter((s) => (table[s]?.length ?? 0) > 0) : [];
}

export function vaultModels(
  service: string,
  slot: CapabilitySlot,
): readonly string[] | undefined {
  const models = VAULT_MODELS[service]?.[slot];
  return models && models.length > 0 ? models : undefined;
}

export function parseBrainId(
  brainId: string,
): { runtimeId: string; accountId: string } | null {
  const match = BRAIN_ID_RE.exec(brainId);
  return match?.[1] && match[2]
    ? { runtimeId: match[1], accountId: match[2] }
    : null;
}

export const runtimeName = (runtimeId: string) =>
  RUNTIME_NAMES[runtimeId] ?? "Brain";

export function vaultKeyLabel(item: VaultItem): string {
  const service = vaultService(item.service ?? "")?.name ?? "Vault";
  return cleanUntrusted(`${service} key "${item.name}"`).slice(0, LIMITS.name);
}

export function builtinOffers(): CapabilityOffer[] {
  return [
    {
      slot: "web_search",
      source: { kind: "builtin", builtinId: FREE_WEB_SEARCH_BUILTIN_ID },
      label: FREE_WEB_SEARCH_LABEL,
      providerName: FREE_WEB_SEARCH_LABEL,
      models: [FREE_WEB_SEARCH_MODEL],
      note: "Works out of the box with no API key for brains without native web search.",
    },
  ];
}

export function brainOffers(brains: readonly BrainView[]): CapabilityOffer[] {
  const offers: CapabilityOffer[] = [];
  for (const brain of brains) {
    if (brain.ref.kind !== "harness" || !brain.ready) continue;
    let suffix: string;
    let slots: readonly CapabilitySlot[];
    let model: string;
    switch (brain.ref.runtimeId) {
      case "claude-code":
        suffix = "Claude sub";
        slots = ["web_search"];
        model = CLAUDE_DEFAULT_MODEL;
        break;
      case "grok":
        suffix = "SuperGrok sub";
        slots = ["x_search", "web_search", "image"];
        model = GROK_DEFAULT_MODEL;
        break;
      case "antigravity":
        suffix = "Google sub";
        slots = ["image"];
        model = ANTIGRAVITY_MEDIA_MODEL;
        break;
      case "codex":
        suffix = brain.authMode === "api-key" ? "API key" : "ChatGPT sub";
        slots = ["image"];
        model = CODEX_MEDIA_MODEL;
        break;
      default:
        continue;
    }
    const label = cleanUntrusted(`${brain.label} · ${suffix}`).slice(
      0,
      LIMITS.name,
    );
    for (const slot of slots)
      offers.push({
        slot,
        source: { kind: "brain", brainId: brain.id },
        label,
        providerName: label,
        models: [model],
      });
  }
  return offers;
}

export function vaultOffers(items: readonly VaultItem[]): CapabilityOffer[] {
  const offers: CapabilityOffer[] = [];
  for (const item of items) {
    if (item.type !== "api_key" || item.status !== "active" || !item.service)
      continue;
    for (const slot of vaultServiceSlots(item.service)) {
      const models = vaultModels(item.service, slot);
      if (!models) continue;
      const label = vaultKeyLabel(item);
      offers.push({
        slot,
        source: { kind: "vault", itemId: item.id },
        label,
        providerName: label,
        models: [...models],
        ...(item.bots !== "all" && {
          note: "Only the bots allowed on this key can use it.",
        }),
      });
    }
  }
  return offers;
}

export function capabilityVaultKeys(
  items: readonly VaultItem[],
): CapabilityVaultKey[] {
  return items
    .filter((i) => i.type === "api_key" && i.status === "active" && i.service)
    .slice(0, 64)
    .map((item) => ({
      itemId: item.id,
      label: vaultKeyLabel(item),
      serviceName:
        item.service === "custom"
          ? cleanUntrusted(item.name).slice(0, LIMITS.name)
          : (vaultService(item.service ?? "")?.name ?? "Other"),
      ...(item.service !== undefined && { service: item.service }),
    }));
}

const HINTS: Readonly<Record<CapabilitySlot, string>> = {
  stt: "Speech needs an xAI API key in the vault (your Grok subscription doesn't include speech in the CLI). An OpenAI key also works.",
  tts: "Speech needs an xAI API key in the vault (your Grok subscription doesn't include speech in the CLI). An OpenAI key also works.",
  image:
    "Sign in to Antigravity, Codex, or Grok, or add an OpenAI or xAI key to the vault, to generate images.",
  video:
    "Add an xAI key to the vault to generate video. Grok's CLI has no text-to-video tool.",
  x_search: "Sign in to Grok or add an xAI key to the vault to search X.",
  web_search:
    "Free web search works out of the box for API brains. Add a Tavily, Exa or Brave key to the vault for higher limits.",
};

export function capabilityHints(
  offers: readonly CapabilityOffer[],
): CapabilityHint[] {
  const covered = new Set(offers.map((o) => o.slot));
  return Slots.options.flatMap((slot) =>
    covered.has(slot) ? [] : [{ slot, hint: HINTS[slot] }],
  );
}

export function vaultProvider(options: {
  userId: UserId;
  service: string;
  baseUrl: string;
  models: readonly string[];
  now?: () => number;
}): Provider {
  return {
    id: newId("provider"),
    userId: options.userId,
    scope: "user",
    kind: "openai-compatible",
    name: vaultService(options.service)?.name ?? "Vault key",
    baseUrl: options.baseUrl,
    auth: "api_key",
    models: [...options.models],
    enabled: true,
    createdAt: (options.now ?? Date.now)(),
  };
}

export const vaultProviderFetch = (options: {
  origin: string;
  service: string;
  key: string;
  fetch?: PinnedFetch;
  lookup?: Lookup;
}): FetchLike =>
  pinnedOriginFetch({
    origin: options.origin,
    header: {
      name: options.service === "elevenlabs" ? "xi-api-key" : "authorization",
      value:
        options.service === "elevenlabs"
          ? options.key
          : `Bearer ${options.key}`,
    },
    ...(options.fetch && { fetch: options.fetch }),
    ...(options.lookup && { lookup: options.lookup }),
  });

export const vaultSearchFetch = (options: {
  origin: string;
  fetch?: PinnedFetch;
  lookup?: Lookup;
}): FetchLike =>
  pinnedOriginFetch({
    origin: options.origin,
    ...(options.fetch && { fetch: options.fetch }),
    ...(options.lookup && { lookup: options.lookup }),
  });

export interface GrokRunInput {
  accountId: string;
  query: string;
  slot: "x_search" | "web_search";
  signal: AbortSignal;
}
export interface ClaudeRunInput {
  accountId: string;
  query: string;
  signal: AbortSignal;
}
export interface GrokMediaRunInput {
  accountId: string;
  prompt: string;
  slot: "image";
  signal: AbortSignal;
}
export interface GrokMedia {
  bytes: Uint8Array;
  mediaType: AttachmentMediaType;
}
export type AntigravityMediaRunInput = GrokMediaRunInput;
export type AntigravityMedia = GrokMedia;
export type CodexMediaRunInput = GrokMediaRunInput;
export type CodexMedia = GrokMedia;

export function brainSourceAdapter(options: {
  slot: CapabilitySlot;
  model: string;
  timeoutMs: number;
  runtimeId?: string;
  skipOnAbort?: boolean;
  cancelMsg: string;
  timeoutMsg: string;
  failMsg: string;
  execute: (
    text: string,
    accountId: string,
    signal: AbortSignal,
  ) => Promise<CapabilityResult>;
}): CapabilitySourceAdapter {
  return {
    slot: options.slot,
    models: () => [options.model],
    async run(input, ctx) {
      const text = typeof input.text === "string" ? input.text.trim() : "";
      if (!text) return toolError("invalid_input", "text is required");
      if (ctx.source.kind !== "brain")
        return toolError(
          "capability_unavailable",
          "the selected source is not a brain",
        );
      const brain = parseBrainId(ctx.source.brainId);
      if (
        !brain ||
        (options.runtimeId !== undefined &&
          brain.runtimeId !== options.runtimeId)
      )
        return toolError(
          "capability_unavailable",
          "the selected brain could not be read",
        );
      if (options.skipOnAbort && ctx.signal.aborted)
        return toolError("cancelled", options.cancelMsg);
      const signal = AbortSignal.any([
        ctx.signal,
        AbortSignal.timeout(options.timeoutMs),
      ]);
      try {
        return await options.execute(text, brain.accountId, signal);
      } catch (e) {
        if (e instanceof CapabilitySourceError)
          return toolError(e.code, e.message);
        if (ctx.signal.aborted)
          return toolError("cancelled", options.cancelMsg);
        if (signal.aborted) return toolError("timeout", options.timeoutMsg);
        return toolError("capability_failed", options.failMsg);
      }
    },
  };
}

export function grokSearchAdapter(options: {
  slot: "x_search" | "web_search";
  run: (input: GrokRunInput) => Promise<string>;
  timeoutMs?: number;
}): CapabilitySourceAdapter {
  return brainSourceAdapter({
    slot: options.slot,
    model: GROK_DEFAULT_MODEL,
    timeoutMs: options.timeoutMs ?? 60_000,
    cancelMsg: "The Grok search was cancelled.",
    timeoutMsg: "The Grok search timed out.",
    failMsg: "the Grok search failed",
    async execute(query, accountId, signal) {
      const answer = await options.run({
        accountId,
        query,
        slot: options.slot,
        signal,
      });
      if (answer.trim() === "")
        throw new CapabilitySourceError(
          "capability_failed",
          "Grok returned no answer",
        );
      return {
        status: "ok",
        ...clipOutput(stripInvisible(answer), LIMITS.toolOutput),
      };
    },
  });
}

export function grokMediaAdapter(options: {
  slot: "image";
  run: (input: GrokMediaRunInput) => Promise<GrokMedia>;
  timeoutMs?: number;
}): CapabilitySourceAdapter {
  return brainSourceAdapter({
    slot: options.slot,
    model: GROK_MEDIA_MODEL,
    timeoutMs: options.timeoutMs ?? 200_000,
    cancelMsg: "The Grok image was cancelled.",
    timeoutMsg: "The Grok image timed out.",
    failMsg: "the Grok image request failed",
    async execute(prompt, accountId, signal) {
      const media = await options.run({
        accountId,
        prompt,
        slot: options.slot,
        signal,
      });
      if (
        media.bytes.byteLength === 0 ||
        media.bytes.byteLength > LIMITS.attachmentBytes
      )
        throw new CapabilitySourceError(
          "capability_failed",
          "Grok's image could not be stored",
        );
      if (
        !checkMediaKind(media.bytes, "image") ||
        !media.mediaType.startsWith("image/")
      )
        throw new CapabilitySourceError(
          "capability_failed",
          "Grok's answer was not an image",
        );
      return {
        status: "ok",
        output: "Image generated.",
        truncated: false,
        media: { bytes: media.bytes, mediaType: media.mediaType },
      };
    },
  });
}

export function vaultProviderAdapter(options: {
  slot: CapabilitySlot;
  service: string;
  key: string;
  baseUrl: string;
  models: readonly string[];
  adapter: CapabilityAdapter;
  fetch?: PinnedFetch;
  lookup?: Lookup;
  now?: () => number;
}): CapabilitySourceAdapter {
  const origin = new URL(options.baseUrl).origin;
  return {
    slot: options.slot,
    models: () => options.models,
    run: (input, ctx) =>
      options.adapter.run(input, {
        ...ctx,
        provider: vaultProvider({
          userId: ctx.userId,
          service: options.service,
          baseUrl: options.baseUrl,
          models: options.models,
          ...(options.now && { now: options.now }),
        }),
        fetch: vaultProviderFetch({
          origin,
          service: options.service,
          key: options.key,
          ...(options.fetch && { fetch: options.fetch }),
          ...(options.lookup && { lookup: options.lookup }),
        }),
      }),
  };
}

export function createFreeWebSearchBackend(
  options: { fetch?: PinnedFetch; lookup?: Lookup } = {},
) {
  return freeWebSearch({
    exaFetch: pinnedOriginFetch({
      origin: EXA_PUBLIC_MCP_ORIGIN,
      ...(options.fetch && { fetch: options.fetch }),
      ...(options.lookup && { lookup: options.lookup }),
    }),
    ddgFetch: pinnedOriginFetch({
      origin: DUCKDUCKGO_LITE_ORIGIN,
      ...(options.fetch && { fetch: options.fetch }),
      ...(options.lookup && { lookup: options.lookup }),
    }),
  });
}

export function freeWebSearchAdapter(
  options: {
    backend?: SearchBackend;
    fetch?: PinnedFetch;
    lookup?: Lookup;
    timeoutMs?: number;
  } = {},
): CapabilitySourceAdapter {
  const backend = options.backend ?? createFreeWebSearchBackend(options);
  return {
    slot: "web_search",
    models: () => [FREE_WEB_SEARCH_MODEL],
    async run(input, ctx) {
      const query = typeof input.text === "string" ? input.text.trim() : "";
      if (!query) return toolError("invalid_input", "text is required");
      const signal = AbortSignal.any([
        ctx.signal,
        AbortSignal.timeout(options.timeoutMs ?? 15_000),
      ]);
      try {
        const hits = await backend.search(query, 5, signal);
        if (hits.length === 0)
          return { status: "ok", output: "No results.", truncated: false };
        return { status: "ok", ...clipOutput(formatSearchHits(hits), 20_000) };
      } catch (e) {
        if (ctx.signal.aborted)
          return toolError("cancelled", "The search was cancelled.");
        if (signal.aborted)
          return toolError("timeout", "The search timed out.");
        if (e instanceof SearchError && e.code === "rate_limited") {
          return toolError(
            "rate_limited",
            "The free web search service is temporarily rate-limited. Try again shortly or add a Tavily or Exa key in Settings → Vault.",
          );
        }
        return toolError("capability_failed", "the search failed");
      }
    },
  };
}

export function vaultSearchAdapter(options: {
  service: string;
  key: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}): CapabilitySourceAdapter | null {
  const backend = vaultSearchBackend(
    options.service,
    options.key,
    options.fetch,
  );
  if (!backend) return null;
  return {
    slot: "web_search",
    models: () => [SEARCH_MODEL],
    async run(input, ctx) {
      const query = typeof input.text === "string" ? input.text.trim() : "";
      if (!query) return toolError("invalid_input", "text is required");
      const signal = AbortSignal.any([
        ctx.signal,
        AbortSignal.timeout(options.timeoutMs ?? 15_000),
      ]);
      try {
        const hits = await backend.search(query, 5, signal);
        if (hits.length === 0)
          return { status: "ok", output: "No results.", truncated: false };
        return { status: "ok", ...clipOutput(formatSearchHits(hits), 20_000) };
      } catch {
        if (ctx.signal.aborted)
          return toolError("cancelled", "The search was cancelled.");
        if (signal.aborted)
          return toolError("timeout", "The search timed out.");
        return toolError("capability_failed", "the search failed");
      }
    },
  };
}
