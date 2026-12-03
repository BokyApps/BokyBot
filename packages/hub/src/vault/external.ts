/**
 * Secrets kept outside the Hub (H-19), behind the vault's ref interface so nothing else
 * changes: a provider's `secretRef` may be `env:NAME` or `bao:path#field` instead of a `vlt_`
 * ref, and the vault's master key may come from either.
 *
 * - **`env:NAME`** reads `NAME` from the operator's env file (`BOKY_SECRETS_FILE`), or from
 *   the Hub's own environment when the name starts with `BOKY_SECRET_`. That second form is
 *   how Bitwarden Secrets Manager plugs in: `bws run -- bokybot-hub` puts each secret in the
 *   environment under its name (name them `BOKY_SECRET_…`). Nothing else in the environment
 *   is reachable: `BOKY_TOKEN`, `BOKY_VAULT_KEY` and the rest can't be named.
 * - **`bao:path#field`** reads one field of a KV v2 secret from OpenBao (or Vault):
 *   `GET <addr>/v1/<mount>/data/<path>` with the token from `BOKY_OPENBAO_TOKEN_FILE`; the
 *   fields are under `data.data`. Values are cached and refreshed, so `vault.get` stays
 *   synchronous; a ref is fetched once when it is first used (`load`).
 *
 * Only the owner may point a provider at an external secret (the provider service checks),
 * and only the owner's id resolves one here: a member can't fish an operator's secret out.
 */
import { readFileSync } from "node:fs";
import type { ExternalSecretsConfig } from "../config.ts";
import type { Logger } from "../log.ts";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const BAO_REF = /^bao:([A-Za-z0-9_.\-/]{1,256})#([A-Za-z0-9_.-]{1,128})$/;
/** The most of an OpenBao answer read (one KV secret is a few hundred bytes). */
const MAX_BAO_BODY = 64 * 1024;
/** Longest value an external secret may hold, as for a typed API key. */
const MAX_VALUE = 4096;
/** How long a fetched OpenBao value is trusted before it is fetched again. */
export const EXTERNAL_REFRESH_MS = 5 * 60_000;

export type ExternalRef = `env:${string}` | `bao:${string}`;

/** True for a ref this module answers (not a `vlt_` one). */
export function isExternalRef(ref: string): ref is ExternalRef {
  return parseRef(ref) !== null;
}

type Parsed =
  | { kind: "env"; name: string }
  | { kind: "bao"; path: string; field: string };

function parseRef(ref: string): Parsed | null {
  if (ref.startsWith("env:")) {
    const name = ref.slice(4);
    return ENV_NAME.test(name) ? { kind: "env", name } : null;
  }
  const m = BAO_REF.exec(ref);
  if (!m) return null;
  const path = m[1] ?? "";
  // No climbing out of the mount, no empty segments.
  if (
    path.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
  ) {
    return null;
  }
  return { kind: "bao", path, field: m[2] ?? "" };
}

/** `KEY=value` lines; `#` comments and blank lines skipped; optional matching quotes removed. */
export function parseEnvFile(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line
      .slice(0, eq)
      .replace(/^export\s+/, "")
      .trim();
    let value = line.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      (value[0] === '"' || value[0] === "'") &&
      value.at(-1) === value[0]
    ) {
      value = value.slice(1, -1);
    }
    if (ENV_NAME.test(key)) out.set(key, value);
  }
  return out;
}

export interface ExternalSecrets {
  /** The cached value, or null (unknown ref, never loaded, or not found). */
  get(ref: string): string | null;
  /** Fetches the value now (OpenBao) and caches it. Null if it doesn't exist. */
  load(ref: string): Promise<string | null>;
  /** Re-fetches every OpenBao ref used so far; a failure keeps the last good value. */
  refresh(): Promise<void>;
  /**
   * The vault's master key, from `BOKY_VAULT_KEY_REF`. The only way to read that ref: `get`
   * and `load` answer null for it, so a provider pointed at it can't send the master key to
   * its own server (H-19 review M1).
   */
  loadVaultKey(): Promise<string | null>;
  /** Whether OpenBao is configured (for messages). */
  readonly hasOpenbao: boolean;
}

export interface ExternalSecretsOptions {
  config: ExternalSecretsConfig;
  logger: Logger;
  fetch?: typeof fetch;
  readFile?: (path: string) => string;
}

export function createExternalSecrets(
  options: ExternalSecretsOptions,
): ExternalSecrets {
  const { config, logger } = options;
  const read = options.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const doFetch = options.fetch ?? fetch;
  let fileVars = new Map<string, string>();
  if (config.envFile) {
    try {
      fileVars = parseEnvFile(read(config.envFile));
    } catch {
      // Named in the config but unreadable: say so loudly, but don't print the path's contents.
      throw new Error(`can't read the secrets file ${config.envFile}`);
    }
  }
  const baoCache = new Map<string, string | null>();

  const fromEnv = (name: string): string | null => {
    // The Hub's own settings stay out of reach even when the operator reuses the Compose
    // `.env` as the secrets file: `env:BOKY_TOKEN` must not resolve (H-19 review M1).
    if (name.startsWith("BOKY_") && !name.startsWith("BOKY_SECRET_")) {
      return null;
    }
    const inFile = fileVars.get(name);
    if (inFile !== undefined) return inFile;
    if (!name.startsWith("BOKY_SECRET_")) return null;
    return config.envVars?.[name] ?? null;
  };
  const reserved = config.vaultKeyRef;
  const reservedParsed = reserved ? parseRef(reserved) : null;
  /**
   * The master key's secret, and anything stored beside it: the same variable, or any field
   * of the same OpenBao secret (review of 055fa06: `bao:hub#other` sat next to
   * `bao:hub#vault_key` and still resolved, and an operator who keeps both there exposes it).
   */
  const isReserved = (ref: string): boolean => {
    if (!reservedParsed) return false;
    const p = parseRef(ref);
    if (!p || p.kind !== reservedParsed.kind) return false;
    return p.kind === "env"
      ? p.name === (reservedParsed as { name: string }).name
      : p.path === (reservedParsed as { path: string }).path;
  };
  // The OpenBao token never reaches a log line, whichever error carries it.
  let tokenRelease: (() => void) | undefined;
  let tokenSeen: string | undefined;

  async function loadRef(ref: string): Promise<string | null> {
    const p = parseRef(ref);
    if (!p) return null;
    if (p.kind === "env") return fromEnv(p.name);
    // Known before the first fetch, so `refresh` retries a ref whose first fetch failed
    // (an OpenBao outage at startup must not leave providers keyless; review M2).
    if (!baoCache.has(ref)) baoCache.set(ref, null);
    const value = await fetchBao(p.path, p.field);
    baoCache.set(ref, value);
    return value;
  }

  async function fetchBao(path: string, field: string): Promise<string | null> {
    const bao = config.openbao;
    if (!bao) return null;
    const token = read(bao.tokenFile).trim();
    if (token !== tokenSeen) {
      tokenRelease?.();
      tokenRelease = token ? logger.addSecret(token) : undefined;
      tokenSeen = token;
    }
    // A header can't carry it anyway, and the runtime's error would quote it.
    if (!/^[\x21-\x7e]{1,4096}$/.test(token)) {
      throw new Error("the OpenBao token file doesn't hold a usable token");
    }
    const url = `${bao.addr}/v1/${encodeURIComponent(bao.mount)}/data/${path
      .split("/")
      .map(encodeURIComponent)
      .join("/")}`;
    let res: Response;
    try {
      res = await doFetch(url, {
        headers: { "X-Vault-Token": token },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new Error("OpenBao could not be reached");
    }
    if (res.status === 404) {
      void res.body?.cancel().catch(() => {});
      return null;
    }
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw new Error(`OpenBao answered ${res.status}`);
    }
    let body: { data?: { data?: Record<string, unknown> } };
    try {
      body = JSON.parse(await readCapped(res, MAX_BAO_BODY));
    } catch {
      throw new Error("OpenBao sent an unreadable answer");
    }
    const value = body?.data?.data?.[field];
    return typeof value === "string" && value.length <= MAX_VALUE
      ? value
      : null;
  }

  return {
    hasOpenbao: config.openbao !== undefined,

    get(ref) {
      if (isReserved(ref)) return null;
      const p = parseRef(ref);
      if (!p) return null;
      if (p.kind === "env") return fromEnv(p.name);
      return baoCache.get(ref) ?? null;
    },

    load: (ref) => (isReserved(ref) ? Promise.resolve(null) : loadRef(ref)),

    async loadVaultKey() {
      if (!reserved) return null;
      const p = parseRef(reserved);
      if (!p) return null;
      // Read straight through, never cached where `get` could hand it out.
      return p.kind === "env" ? fromEnv(p.name) : fetchBao(p.path, p.field);
    },

    async refresh() {
      for (const ref of [...baoCache.keys()]) {
        const p = parseRef(ref);
        if (p?.kind !== "bao") continue;
        try {
          baoCache.set(ref, await fetchBao(p.path, p.field));
        } catch (err) {
          // Keep serving the last good value; an outage must not drop every provider.
          logger.warn("refreshing an OpenBao secret failed", {
            error: err instanceof Error ? err.message : "error",
          });
        }
      }
    },
  };
}

async function readCapped(response: Response, max: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) throw new Error("too large");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * The vault, answering external refs too. An external ref resolves only for `ownerId`: the
 * operator's secrets are the owner's to use, never a member's (H-19). Deleting one is a no-op
 * (the secret lives elsewhere, and the operator manages it there).
 */
export function withExternalSecrets<
  V extends {
    get(userId: string, ref: string): string | null;
    has(userId: string, ref: string): boolean;
    delete(userId: string, ref: string): boolean;
  },
>(vault: V, external: ExternalSecrets, ownerId: string): V {
  // Own properties over a frozen vault: plain assignment would hit its read-only methods.
  return Object.defineProperties(Object.create(vault), {
    get: {
      value: (userId: string, ref: string) =>
        isExternalRef(ref)
          ? userId === ownerId
            ? external.get(ref)
            : null
          : vault.get(userId, ref),
    },
    has: {
      value: (userId: string, ref: string) =>
        isExternalRef(ref)
          ? userId === ownerId && external.get(ref) !== null
          : vault.has(userId, ref),
    },
    delete: {
      value: (userId: string, ref: string) =>
        isExternalRef(ref) ? userId === ownerId : vault.delete(userId, ref),
    },
  }) as V;
}
