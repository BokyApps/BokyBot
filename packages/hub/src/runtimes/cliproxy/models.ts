/**
 * OB-85: what one pooled account can serve, as the proxy lists it, so a Claude Code or Codex
 * brain pinned to that account can name its own models instead of the pool's plain names.
 *
 * CLIProxyAPI registers `<prefix>/<model>` for each credential (OB-69d), and `GET /v1/models`
 * lists those names beside the plain ones. A pinned brain needs the prefixed form for every
 * request it makes, including the ones its CLI decides on its own (Claude Code's default and
 * background model, Codex's default), so this module reads the list once per account and picks
 * the newest id of each family. Nothing here returns, logs or errors with the access key: a
 * failure is simply `null`, and the caller decides whether it may fall back to the pool.
 */
import { z } from "zod";

/** A model name after a pool prefix: no path, no whitespace, no shell syntax. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,127}$/;
/** A model-name prefix: one path segment, never a path. */
const PREFIX = /^[a-z0-9][a-z0-9-]{3,31}$/;
/** The prefix the proxy puts in front of a credential's models, `prefix/model`. */
const PREFIXED = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\//;

/** At most this much of the proxy's answer; it is the Hub's own process, but bounded anyway. */
const MAX_BYTES = 256 * 1024;
const TIMEOUT_MS = 10_000;

export interface PoolModelOptions {
  /** The proxy's loopback address, as `poolRouteFor` returns it. */
  url: string;
  /** The proxy's per-run access key; it only ever goes to the loopback origin. */
  accessKey: string;
  /** The account's model prefix. */
  prefix: string;
  /** Tests inject a fake; the Hub uses the global `fetch`. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}

async function readCapped(response: Response, max: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let read = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      read += value.byteLength;
      text += decoder.decode(value, { stream: true });
      if (read >= max) break;
    }
  } catch {
    // A cut stream is still what arrived: the parse below decides.
  } finally {
    await reader.cancel().catch(() => {});
  }
  return text.slice(0, max);
}

/**
 * The plain model ids the proxy lists for one account: the ids that start with `<prefix>/`,
 * with the prefix removed. `null` when the list could not be read (proxy off or wedged, a
 * non-loopback address, a malformed answer), which the caller treats as "cannot pin".
 */
export async function poolModelIds(
  options: PoolModelOptions,
): Promise<string[] | null> {
  if (!PREFIX.test(options.prefix)) return null;
  let origin: string;
  try {
    const parsed = new URL(options.url);
    // OB-85 (INV-07): the access key may only go to the Hub's own loopback proxy.
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "[::1]")
      return null;
    origin = parsed.origin;
  } catch {
    return null;
  }
  const http = options.fetch ?? fetch;
  const signal = AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS);
  try {
    const response = await http(new URL("/v1/models", origin).href, {
      headers: { authorization: `Bearer ${options.accessKey}` },
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const List = z.object({
      data: z.array(z.object({ id: z.string().min(1).max(200) })).max(2000),
    });
    const parsed = List.safeParse(
      JSON.parse(await readCapped(response, MAX_BYTES)),
    );
    if (!parsed.success) return null;
    const out: string[] = [];
    for (const { id } of parsed.data.data) {
      if (!id.startsWith(`${options.prefix}/`)) continue;
      const plain = id.slice(options.prefix.length + 1);
      if (plain) out.push(plain);
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * OB-85: a model a bot or a person named, with any `<something>/` it carries removed. A prefix
 * is the Hub's to add from the brain's own account; a supplied one could name another
 * account's credential, so it never reaches the CLI (INV-03/04's rule for identity, here for
 * an account). `null` when what is left is not a model name.
 */
export function plainModel(model: string): string | null {
  const base = model.trim().replace(PREFIXED, "");
  return MODEL_ID.test(base) ? base : null;
}

/** The name a pinned brain sends: the account's own prefix, whatever the caller named. */
export function pinnedBrainModel(prefix: string | null, model: string): string {
  const base = plainModel(model);
  if (!base) throw new Error("model name");
  return prefix ? `${prefix}/${base}` : base;
}

const CLAUDE_ALIAS =
  /^(default|opus|sonnet|haiku|fable|best|opusplan)(\[[0-9]+[kKmM]\])?$/i;

/**
 * Resolves a Claude Code model or alias for a pinned pooled account so CLIProxyAPI
 * receives a concrete `<prefix>/<model-id>` rather than an unroutable `<prefix>/opus`.
 */
export function pinnedClaudeModel(
  prefix: string | null,
  model: string,
  defaults?: ClaudeDefaults | null,
): string {
  const base = plainModel(model);
  if (!base) throw new Error("model name");
  if (!prefix) return base;
  const match = CLAUDE_ALIAS.exec(base);
  if (!match) return `${prefix}/${base}`;
  const alias = (match[1] ?? "").toLowerCase();
  const suffix = match[2] ?? "";
  // `opusplan` switches between ANTHROPIC_DEFAULT_OPUS_MODEL and
  // ANTHROPIC_DEFAULT_SONNET_MODEL, both already pinned to `prefix`.
  if (alias === "opusplan") return `${alias}${suffix}`;
  if (!defaults) throw new Error("model name");
  const target =
    alias === "default"
      ? defaults.model
      : alias === "opus"
        ? defaults.opus
        : alias === "sonnet"
          ? defaults.sonnet
          : alias === "haiku"
            ? defaults.haiku
            : alias === "fable"
              ? defaults.fable
              : (defaults.fable ?? defaults.opus);
  if (!target) throw new Error("model name");
  return `${prefix}/${target}${suffix}`;
}

/** A listed model as the picker shows it: this account's prefix, or any other, removed. */
export function listedModel(model: string): string | null {
  const base = model.trim().replace(PREFIXED, "");
  return MODEL_ID.test(base) ? base : null;
}

/**
 * The sentence a pinned brain gets when its own account's models can't be read from the pool
 * (or it lists none), so a plain name could reach another login. It names no value: the key
 * and the account never leave the Hub.
 */
export const PIN_UNCHECKED =
  "This brain's account couldn't be checked with the account pool, so it is refused rather than risk another account answering; try again in a moment";

/**
 * OB-85: one cache per adapter, keyed by the account's own route, so a Hub reset or a new
 * sign-in is read again. Only a successful list is kept: a failure is retried next session.
 */
export function poolModelCache(listOptions: {
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}): (route: {
  url: string;
  accessKey: string;
  prefix: string;
}) => Promise<string[] | null> {
  const listed = new Map<string, string[]>();
  return async (route) => {
    const key = `${route.url}\n${route.prefix}`;
    const cached = listed.get(key);
    if (cached) return cached;
    const ids = await poolModelIds({
      ...listOptions,
      url: route.url,
      accessKey: route.accessKey,
      prefix: route.prefix,
    });
    if (ids) listed.set(key, ids);
    return ids;
  };
}

const numbers = (id: string) => (id.match(/\d+/g) ?? []).map(Number);

/** Newest by the version numbers in its name; ties keep the longer (dated) id. */
function newest(ids: readonly string[]): string | null {
  let best: string | null = null;
  for (const id of ids) {
    if (best === null) {
      best = id;
      continue;
    }
    const a = numbers(id);
    const b = numbers(best);
    let newer = false;
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const delta = (a[i] ?? 0) - (b[i] ?? 0);
      if (delta) {
        newer = delta > 0;
        break;
      }
      if (i === Math.max(a.length, b.length) - 1)
        newer = id.length > best.length;
    }
    if (newer) best = id;
  }
  return best;
}

const family = (ids: readonly string[], name: string) =>
  newest(ids.filter((id) => new RegExp(`(^|-)${name}(-|$)`).test(id)));

/** The four models Claude Code reaches for on its own, all under one prefix. */
export interface ClaudeDefaults {
  /** What the CLI uses with no model named (`ANTHROPIC_DEFAULT_MODEL`). */
  model: string;
  opus: string;
  sonnet: string;
  haiku: string;
  /** `ANTHROPIC_DEFAULT_FABLE_MODEL`, when the account can serve one. */
  fable?: string;
}

/**
 * OB-85: the newest of each Claude family the account serves. `null` when the list lacks one
 * Claude Code would use on its own, which the caller treats as "cannot pin".
 */
export function claudeDefaults(ids: readonly string[]): ClaudeDefaults | null {
  const opus = family(ids, "opus");
  const sonnet = family(ids, "sonnet");
  const haiku = family(ids, "haiku");
  if (!opus || !sonnet || !haiku) return null;
  const fable = family(ids, "fable");
  return {
    model: sonnet,
    opus,
    sonnet,
    haiku,
    ...(fable ? { fable } : {}),
  };
}

/** Tier order when two ids share a version: the flagship first, as Codex itself picks it. */
const TIER: Record<string, number> = { sol: 0, terra: 1, luna: 2, astra: 3 };

/**
 * OB-85: a default for a pinned Codex brain when Codex does not say which model it would use.
 * Anything but a chat model is left out; the newest version wins, then the flagship tier.
 */
export function codexDefault(ids: readonly string[]): string | null {
  const chat = ids.filter(
    (id) => /^gpt-/.test(id) && !/image/i.test(id) && !/auto-review/i.test(id),
  );
  if (chat.length === 0) return null;
  const rank = (id: string) => {
    const tier = id.split("-").findLast((part) => part in TIER);
    return tier === undefined ? 9 : (TIER[tier] ?? 9);
  };
  const best = newest(chat);
  if (!best) return null;
  const version = numbers(best).join(".");
  return (
    chat
      .filter((id) => numbers(id).join(".") === version)
      .sort((a, b) => rank(a) - rank(b))[0] ?? best
  );
}
