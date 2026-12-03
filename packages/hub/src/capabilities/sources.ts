/**
 * OB-69 (`docs/design/capability-sources.md`): what can serve a capability slot besides a
 * stored API provider. Three source kinds are offered and resolved here:
 *
 * - **Provider** — today's `CapabilityAdapter` over a `Provider` row (in `registry.ts`).
 * - **Brain** — a signed-in harness. Codex image generation goes through the bundled
 *   subscription proxy (the same pool its turns use); Grok search runs the Grok CLI in the
 *   brain account's own home. A brain never becomes a `Provider` row.
 * - **Vault** — an API key the Secret Vault holds. The service catalogue decides the host,
 *   header and models; the key is read only for the call and goes nowhere else.
 *
 * Everything here is internal: no credential, endpoint or header is part of an offer, a
 * selection, an error or a log line. Offers carry labels and, at most, a plain note.
 */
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
import { attachmentMediaType } from "../attachments/store.ts";
import { egressPolicy, type PinnedFetch, pinnedFetch } from "../net/egress.ts";
import { defaultLookup, type Lookup, resolveHost } from "../providers/hosts.ts";
import type { FetchLike } from "../providers/types.ts";
import { clipOutput, stripInvisible, toolError } from "../tools/types.ts";
import { readUpTo, withAbort } from "../tools/web/fetch.ts";
import { vaultSearchBackend } from "../tools/web/search.ts";
import type {
  CapabilityAdapter,
  CapabilityContext,
  CapabilityResult,
} from "./registry.ts";
import { MODELS } from "./xai.ts";

/** A source's failure with a Hub-written code and sentence (never raw far-end text). */
export class CapabilitySourceError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CapabilitySourceError";
  }
}

/** What a source adapter gets: the tool context plus what the source resolved to. */
export type CapabilitySourceContext = Omit<CapabilityContext, "provider"> & {
  provider?: Provider;
  source: CapabilitySource;
  label: string;
};

/** A source adapter owns one slot and one source kind; the service owns selection. */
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

/** The model label a Grok CLI search stores when the CLI picks its own model. */
export const GROK_DEFAULT_MODEL = "default";

/** The grouped Grok offer's name when accounts are pooled; the Account select names them. */
const GROK_LABEL = "Grok";

/**
 * OB-69d: the pooled account a selection pins, or undefined when it lets the pool choose
 * (`accountId` absent or `"pool"`). The id is a Hub slot, never a credential or an email.
 */
export function pinnedAccount(selection: {
  accountId?: string | undefined;
}): string | undefined {
  const id = selection.accountId;
  return id && id !== "pool" ? id : undefined;
}

/** OB-69c: the label a Grok media run stores; the CLI picks its Imagine model. */
export const GROK_MEDIA_MODEL = "default";

/** The model label a Claude Code search stores: the CLI and its subscription pick it. */
export const CLAUDE_DEFAULT_MODEL = "default";

/** Codex image models the pinned CLIProxyAPI (8.0.55) accepts on its images route. */
export const CODEX_IMAGE_MODELS = [
  "gpt-image-2.5",
  "gpt-image-2",
  "gpt-image-1.5",
] as const;

const OPENAI_MODELS: Readonly<
  Partial<Record<CapabilitySlot, readonly string[]>>
> = {
  stt: ["gpt-4o-transcribe", "whisper-1"],
  tts: ["gpt-4o-mini-tts", "tts-1"],
  image: ["gpt-image-1.5"],
};

const SEARCH_MODEL = "default";
const SEARCH_SERVICES: Readonly<Record<string, readonly CapabilitySlot[]>> = {
  tavily: ["web_search"],
  brave: ["web_search"],
  exa: ["web_search"],
};

/**
 * The vault services an adapter exists for today. The catalogue in `vault.ts` is wider; a
 * service with no row here is not offered, rather than offered and failing.
 */
const VAULT_SLOTS: Readonly<Record<string, readonly CapabilitySlot[]>> = {
  xai: Slots.options,
  openai: ["stt", "tts", "image"],
  ...SEARCH_SERVICES,
};

const VAULT_MODELS: Readonly<
  Record<string, Readonly<Partial<Record<CapabilitySlot, readonly string[]>>>>
> = {
  xai: MODELS,
  openai: OPENAI_MODELS,
  tavily: { web_search: [SEARCH_MODEL] },
  brave: { web_search: [SEARCH_MODEL] },
  exa: { web_search: [SEARCH_MODEL] },
};

/** The implemented slots for a vault service, in slot order. */
export function vaultServiceSlots(service: string): readonly CapabilitySlot[] {
  return VAULT_SLOTS[service] ?? [];
}

/** The models an implemented vault service offers for a slot, or undefined. */
export function vaultModels(
  service: string,
  slot: CapabilitySlot,
): readonly string[] | undefined {
  const models = VAULT_MODELS[service]?.[slot];
  return models && models.length > 0 ? models : undefined;
}

/** `harness:<runtime>:<account>` back to its parts, or null for anything else. */
export function parseBrainId(
  brainId: string,
): { runtimeId: string; accountId: string } | null {
  const match =
    /^harness:([a-z][a-z0-9-]{0,31}(?::[a-z0-9][a-z0-9._-]{0,63})?):([a-z0-9][a-z0-9-]{0,31})$/.exec(
      brainId,
    );
  const runtimeId = match?.[1];
  const accountId = match?.[2];
  return runtimeId && accountId ? { runtimeId, accountId } : null;
}

/** The runtime's name, for a note or a context line. */
export function runtimeName(runtimeId: string): string {
  return RUNTIME_NAMES[runtimeId] ?? "Brain";
}

/** A vault item's select label: `OpenAI key "Work"`. */
export function vaultKeyLabel(item: VaultItem): string {
  const service = vaultService(item.service ?? "")?.name ?? "Vault";
  return cleanUntrusted(`${service} key "${item.name}"`).slice(0, LIMITS.name);
}

/**
 * The brain offers. A Codex brain is offered once per Hub (the pool chooses an account);
 * Grok and Claude Code are offered per account because the CLI home pins one. Only a
 * ready (signed-in) brain is offered. A Codex brain is offered with `available: false`
 * when the proxy is off, so the select can say why instead of hiding it.
 */
export function brainOffers(
  brains: readonly BrainView[],
  options: { poolReady: boolean; grokReady?: boolean },
): CapabilityOffer[] {
  const offers: CapabilityOffer[] = [];
  const codex = brains.find(
    (b) => b.ref.kind === "harness" && b.ref.runtimeId === "codex" && b.ready,
  );
  if (codex) {
    const label = cleanUntrusted(`${codex.label} · ChatGPT sub`).slice(
      0,
      LIMITS.name,
    );
    offers.push({
      slot: "image",
      source: { kind: "brain", brainId: codex.id },
      label,
      providerName: label,
      models: [...CODEX_IMAGE_MODELS],
      available: options.poolReady,
      ...(options.poolReady
        ? {}
        : { note: "Turn on the subscription proxy to use Codex." }),
    });
  }
  for (const brain of brains) {
    if (brain.ref.kind !== "harness" || !brain.ready) continue;
    if (brain.ref.runtimeId === "claude-code") {
      // OB-69b: Claude's own WebSearch, through the `claude -p` runner. It answers in
      // prose, so the structured hit list is the adapter's best effort, not a guarantee.
      const label = cleanUntrusted(`${brain.label} · Claude sub`).slice(
        0,
        LIMITS.name,
      );
      offers.push({
        slot: "web_search",
        source: { kind: "brain", brainId: brain.id },
        label,
        providerName: label,
        models: [CLAUDE_DEFAULT_MODEL],
      });
      continue;
    }
    if (brain.ref.runtimeId !== "grok") continue;
    // OB-69d: a pooled runtime is offered once; its Account select chooses "Pool (any
    // account)" or one pooled account, so there is no per-account offer to duplicate it.
    if (brain.pooled) {
      if (offers.some((o) => o.label?.startsWith(`${GROK_LABEL} · `))) continue;
      const label = cleanUntrusted(`${GROK_LABEL} · SuperGrok sub`).slice(
        0,
        LIMITS.name,
      );
      const ready = options.grokReady ?? options.poolReady;
      for (const slot of ["x_search", "web_search", "image"] as const) {
        offers.push({
          slot,
          source: { kind: "brain", brainId: brain.id },
          label,
          providerName: label,
          models: [GROK_DEFAULT_MODEL],
          available: ready,
          ...(ready
            ? {}
            : { note: "Turn on the subscription proxy to use the pool." }),
        });
      }
      continue;
    }
    const label = cleanUntrusted(`${brain.label} · SuperGrok sub`).slice(
      0,
      LIMITS.name,
    );
    for (const slot of [
      "x_search",
      "web_search",
      // OB-69c: the CLI's own Imagine image tool. No video: 1.0.77 has no
      // text-to-video tool, only an image-to-video one that is plan-gated.
      "image",
    ] as const) {
      offers.push({
        slot,
        source: { kind: "brain", brainId: brain.id },
        label,
        providerName: label,
        models: [GROK_DEFAULT_MODEL],
      });
    }
  }
  return offers;
}

/** The vault offers, one per item and slot an implemented adapter covers. */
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
        ...(item.bots === "all"
          ? {}
          : { note: "Only the bots allowed on this key can use it." }),
      });
    }
  }
  return offers;
}

/**
 * OB-78d: the owner's active API keys as the Capabilities screen names them. A known
 * service says its own name (`NanoGPT`); a custom key is what the person called it, so a
 * sentence like "Set up my Work key" still reads as something they chose.
 */
export function capabilityVaultKeys(
  items: readonly VaultItem[],
): CapabilityVaultKey[] {
  return items
    .filter(
      (item) =>
        item.type === "api_key" && item.status === "active" && item.service,
    )
    .slice(0, 64)
    .map((item) => {
      const serviceName =
        item.service === "custom"
          ? cleanUntrusted(item.name).slice(0, LIMITS.name)
          : (vaultService(item.service ?? "")?.name ?? "Other");
      return {
        itemId: item.id,
        label: vaultKeyLabel(item),
        serviceName,
        ...(item.service === undefined ? {} : { service: item.service }),
      };
    });
}

/** A plain sentence for a slot with no offer. */
const HINTS: Readonly<Record<CapabilitySlot, string>> = {
  stt: "Speech needs an xAI API key in the vault (your Grok subscription doesn't include speech in the CLI). An OpenAI key also works.",
  tts: "Speech needs an xAI API key in the vault (your Grok subscription doesn't include speech in the CLI). An OpenAI key also works.",
  image:
    "Sign in to Codex or Grok, or add an OpenAI or xAI key to the vault, to generate images.",
  video:
    "Add an xAI key to the vault to generate video. Grok's CLI has no text-to-video tool.",
  x_search: "Sign in to Grok or add an xAI key to the vault to search X.",
  web_search:
    "Sign in to Claude Code or Grok, or add a Tavily, Brave, Exa or xAI key to the vault, to search the web.",
};

/** OB-69: hints only for slots that have no source at all. */
export function capabilityHints(
  offers: readonly CapabilityOffer[],
): CapabilityHint[] {
  const covered = new Set(offers.map((o) => o.slot));
  return Slots.options.flatMap((slot) =>
    covered.has(slot) ? [] : [{ slot, hint: HINTS[slot] }],
  );
}

/** A synthetic, never-stored provider so the existing adapters can run a vault key. */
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

/** The one host a vault key may reach, pinned and checked like every other egress. */
function pinnedHostFetch(options: {
  origin: string;
  header?: { name: string; value: string };
  fetch?: PinnedFetch;
  lookup?: Lookup;
  timeoutMs?: number;
}): FetchLike {
  const fetchFn = options.fetch ?? pinnedFetch;
  const lookup = options.lookup ?? defaultLookup;
  const policy = egressPolicy();
  return async (url, init) => {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      throw new CapabilitySourceError(
        "vault_destination_refused",
        "the vault key's destination was refused",
      );
    }
    if (
      target.origin !== options.origin ||
      target.username ||
      target.password ||
      target.href.length > 4000
    )
      throw new CapabilitySourceError(
        "vault_destination_refused",
        "the vault key's destination was refused",
      );
    const addresses = await resolveHost(target.hostname, lookup);
    if (!addresses || policy.check(addresses) !== "ok")
      throw new CapabilitySourceError(
        "vault_destination_refused",
        "the vault key's destination was refused",
      );
    const headers = new Headers(init.headers);
    let body: string | Uint8Array<ArrayBuffer> | undefined;
    if (init.body instanceof FormData) {
      const encoded = new Response(init.body);
      const type = encoded.headers.get("content-type");
      if (type) headers.set("content-type", type);
      body = new Uint8Array(await encoded.arrayBuffer());
    } else if (typeof init.body === "string") {
      body = init.body;
    } else if (init.body instanceof Uint8Array) {
      body = Uint8Array.from(init.body);
    } else if (init.body instanceof ArrayBuffer) {
      body = new Uint8Array(init.body);
    }
    if (options.header) headers.set(options.header.name, options.header.value);
    return fetchFn(
      target.href,
      {
        method: init.method === "GET" ? "GET" : "POST",
        headers: Object.fromEntries(headers),
        ...(body === undefined ? {} : { body }),
        redirect: "manual",
        signal:
          init.signal ?? AbortSignal.timeout(options.timeoutMs ?? 120_000),
      },
      addresses,
    );
  };
}

/** A vault key for an OpenAI-compatible endpoint: the key goes only to that origin. */
export function vaultProviderFetch(options: {
  origin: string;
  service: string;
  key: string;
  fetch?: PinnedFetch;
  lookup?: Lookup;
}): FetchLike {
  return pinnedHostFetch({
    origin: options.origin,
    header: {
      name: options.service === "elevenlabs" ? "xi-api-key" : "authorization",
      value:
        options.service === "elevenlabs"
          ? options.key
          : `Bearer ${options.key}`,
    },
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.lookup ? { lookup: options.lookup } : {}),
  });
}

/** A vault key for a search backend: the backend sets its own header; this pins the host. */
export function vaultSearchFetch(options: {
  origin: string;
  fetch?: PinnedFetch;
  lookup?: Lookup;
}): FetchLike {
  return pinnedHostFetch({
    origin: options.origin,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.lookup ? { lookup: options.lookup } : {}),
  });
}

/**
 * The Codex image adapter: the pool's `/v1/images/generations` route, authenticated with
 * the supervisor's in-memory access key. The key only ever goes to the pool's loopback
 * origin, never to a provider or a public host.
 *
 * OB-69d: when the brain's account is pooled, the request names it by model prefix, so the
 * proxy serves that account rather than whichever round-robin picks.
 */
export function codexImageAdapter(options: {
  pool: () => { url: string; accessKey: string } | null;
  /** OB-69d: the pooled account's model prefix, or null when it is not pooled. */
  pin?(accountId: string): Promise<string | null>;
  fetch?: FetchLike;
  timeoutMs?: number;
}): CapabilitySourceAdapter {
  const fetchFn: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  return {
    slot: "image",
    models: () => CODEX_IMAGE_MODELS,
    async run(input, ctx) {
      const prompt = typeof input.text === "string" ? input.text.trim() : "";
      if (!prompt) return toolError("invalid_input", "text is required");
      if (ctx.source.kind !== "brain")
        return toolError(
          "capability_unavailable",
          "the selected source is not a brain",
        );
      const brain = parseBrainId(ctx.source.brainId);
      if (brain?.runtimeId !== "codex")
        return toolError(
          "capability_unavailable",
          "the selected brain could not be read",
        );
      const pool = options.pool();
      if (!pool)
        return toolError(
          "capability_unavailable",
          "the subscription proxy is off; turn it on in Settings",
        );
      const base = ctx.selection.model;
      if (!(CODEX_IMAGE_MODELS as readonly string[]).includes(base))
        return toolError(
          "capability_unavailable",
          "the selected Codex image model is unavailable",
        );
      // OB-69d: a pinned selection names the account; otherwise the pool chooses.
      const pinned = pinnedAccount(ctx.selection);
      const prefix = pinned ? ((await options.pin?.(pinned)) ?? null) : null;
      const model = prefix ? `${prefix}/${base}` : base;
      const signal = AbortSignal.any([
        ctx.signal,
        AbortSignal.timeout(options.timeoutMs ?? 180_000),
      ]);
      try {
        const origin = new URL(pool.url).origin;
        const target = new URL("/v1/images/generations", origin);
        const response = await withAbort(
          fetchFn(target.href, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${pool.accessKey}`,
            },
            body: JSON.stringify({
              model,
              prompt,
              n: 1,
              response_format: "b64_json",
            }),
            redirect: "error",
            signal,
          }),
          signal,
        );
        if (!response.ok) {
          await response.body?.cancel();
          if (response.status === 401 || response.status === 403)
            return toolError(
              "capability_unavailable",
              "the subscription proxy refused the Codex sign-in; sign in to Codex again",
            );
          if (response.status === 429)
            return toolError(
              "rate_limited",
              "the Codex subscription is busy; try again later",
            );
          return toolError(
            "capability_failed",
            "the Codex image request failed",
          );
        }
        const body = await withAbort(
          readUpTo(
            response,
            Math.ceil((LIMITS.attachmentBytes * 4) / 3) + 65536,
            signal,
          ),
          signal,
        );
        if (body.cut) throw new Error("oversized image answer");
        const json: { data?: { b64_json?: unknown }[] } = JSON.parse(
          new TextDecoder().decode(body.bytes),
        );
        const b64 = json.data?.[0]?.b64_json;
        if (typeof b64 !== "string" || b64 === "")
          throw new Error("missing image");
        const bytes = Buffer.from(b64, "base64");
        if (
          bytes.length === 0 ||
          bytes.length > LIMITS.attachmentBytes ||
          bytes.toString("base64") !== b64
        )
          throw new Error("invalid image encoding");
        const mediaType = attachmentMediaType(bytes);
        if (!mediaType?.startsWith("image/"))
          throw new Error("invalid image bytes");
        return {
          status: "ok",
          output: "Image generated.",
          truncated: false,
          media: { bytes, mediaType },
        };
      } catch (e) {
        if (e instanceof CapabilitySourceError)
          return toolError(e.code, e.message);
        if (ctx.signal.aborted)
          return toolError("cancelled", "The image request was cancelled.");
        if (signal.aborted)
          return toolError("timeout", "The image request timed out.");
        return toolError("capability_failed", "the Codex image request failed");
      }
    },
  };
}

export interface GrokRunInput {
  accountId: string;
  query: string;
  slot: "x_search" | "web_search";
  signal: AbortSignal;
  /** OB-69d: a pooled account the selection pins, or absent for the pool's own choice. */
  pinAccountId?: string | undefined;
}

/** OB-69b: one headless `claude -p` search in a Claude Code account's own home. */
export interface ClaudeRunInput {
  accountId: string;
  query: string;
  signal: AbortSignal;
  /** OB-69d: as `GrokRunInput.pinAccountId`. */
  pinAccountId?: string | undefined;
}

/** OB-69c: one headless image generation through the Grok account's own CLI. */
export interface GrokMediaRunInput {
  accountId: string;
  prompt: string;
  slot: "image";
  signal: AbortSignal;
  /** OB-69d: as `GrokRunInput.pinAccountId`. */
  pinAccountId?: string | undefined;
}

/** OB-69c: the bytes a Grok media run saved, and the type its magic numbers prove. */
export interface GrokMedia {
  bytes: Uint8Array;
  mediaType: AttachmentMediaType;
}

/**
 * Grok's live search through its own CLI. The runner is injected by the assembly so this
 * module never knows the binary path or the account home; tests use a fake.
 */
export function grokSearchAdapter(options: {
  slot: "x_search" | "web_search";
  run: (input: GrokRunInput) => Promise<string>;
  timeoutMs?: number;
}): CapabilitySourceAdapter {
  return {
    slot: options.slot,
    models: () => [GROK_DEFAULT_MODEL],
    async run(input, ctx) {
      const query = typeof input.text === "string" ? input.text.trim() : "";
      if (!query) return toolError("invalid_input", "text is required");
      if (ctx.source.kind !== "brain")
        return toolError(
          "capability_unavailable",
          "the selected source is not a brain",
        );
      const brain = parseBrainId(ctx.source.brainId);
      if (!brain)
        return toolError(
          "capability_unavailable",
          "the selected brain could not be read",
        );
      const signal = AbortSignal.any([
        ctx.signal,
        AbortSignal.timeout(options.timeoutMs ?? 60_000),
      ]);
      try {
        const answer = await options.run({
          accountId: brain.accountId,
          query,
          slot: options.slot,
          signal,
          ...(pinnedAccount(ctx.selection)
            ? { pinAccountId: pinnedAccount(ctx.selection) }
            : {}),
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
      } catch (e) {
        if (e instanceof CapabilitySourceError)
          return toolError(e.code, e.message);
        if (ctx.signal.aborted)
          return toolError("cancelled", "The Grok search was cancelled.");
        if (signal.aborted)
          return toolError("timeout", "The Grok search timed out.");
        return toolError("capability_failed", "the Grok search failed");
      }
    },
  };
}

/**
 * OB-69c: Grok's own image tool through its CLI. The runner is injected by the assembly
 * so this module never knows the binary path or the account home.
 */
export function grokMediaAdapter(options: {
  slot: "image";
  run: (input: GrokMediaRunInput) => Promise<GrokMedia>;
  timeoutMs?: number;
}): CapabilitySourceAdapter {
  return {
    slot: options.slot,
    models: () => [GROK_MEDIA_MODEL],
    async run(input, ctx) {
      const prompt = typeof input.text === "string" ? input.text.trim() : "";
      if (!prompt) return toolError("invalid_input", "text is required");
      if (ctx.source.kind !== "brain")
        return toolError(
          "capability_unavailable",
          "the selected source is not a brain",
        );
      const brain = parseBrainId(ctx.source.brainId);
      if (!brain)
        return toolError(
          "capability_unavailable",
          "the selected brain could not be read",
        );
      const signal = AbortSignal.any([
        ctx.signal,
        AbortSignal.timeout(options.timeoutMs ?? 200_000),
      ]);
      try {
        const media = await options.run({
          accountId: brain.accountId,
          prompt,
          slot: options.slot,
          signal,
          ...(pinnedAccount(ctx.selection)
            ? { pinAccountId: pinnedAccount(ctx.selection) }
            : {}),
        });
        if (
          media.bytes.byteLength === 0 ||
          media.bytes.byteLength > LIMITS.attachmentBytes
        )
          throw new CapabilitySourceError(
            "capability_failed",
            "Grok's image could not be stored",
          );
        if (!media.mediaType.startsWith("image/"))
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
      } catch (e) {
        if (e instanceof CapabilitySourceError)
          return toolError(e.code, e.message);
        if (ctx.signal.aborted)
          return toolError("cancelled", "The Grok image was cancelled.");
        if (signal.aborted)
          return toolError("timeout", "The Grok image timed out.");
        return toolError("capability_failed", "the Grok image request failed");
      }
    },
  };
}

/** A vault key through one of the existing OpenAI-compatible adapters. */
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
    async run(input, ctx) {
      const provider = vaultProvider({
        userId: ctx.userId,
        service: options.service,
        baseUrl: options.baseUrl,
        models: options.models,
        ...(options.now ? { now: options.now } : {}),
      });
      return options.adapter.run(input, {
        ...ctx,
        provider,
        fetch: vaultProviderFetch({
          origin,
          service: options.service,
          key: options.key,
          ...(options.fetch ? { fetch: options.fetch } : {}),
          ...(options.lookup ? { lookup: options.lookup } : {}),
        }),
      });
    },
  };
}

/** A vault Tavily/Brave/Exa key through the existing search backends. */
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
        const text = hits
          .map(
            (h, i) =>
              `${i + 1}. [${h.title.replace(/[[\]]/g, "")}](${h.url})${h.snippet ? `\n   ${h.snippet}` : ""}`,
          )
          .join("\n");
        return { status: "ok", ...clipOutput(text, 20_000) };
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
