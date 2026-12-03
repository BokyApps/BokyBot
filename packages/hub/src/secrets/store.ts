/**
 * The `store` use of a secret (H-63): a value the user typed into a secure card is written
 * into an external secret store with the Hub's machine credentials — OpenBao's KV v2 write
 * API, or Bitwarden Secrets Manager through the `bws` CLI.
 *
 * - **Owner only.** The machine's credentials are the operator's (H-19), so only the Hub
 *   owner's handles may reach them; the tool that calls this checks `ownerId`, and this
 *   module never knows a member's secret exists.
 * - **The value never appears in an error, a log line or an audit row.** It is registered
 *   with the logger for the length of the write, and every failure is reported by what
 *   failed, never by what was sent.
 * - **`bws` takes the value in `argv`** (`bws secret create <key> <value> <project_id>`), so
 *   it is briefly visible in the Hub container's process list. Accepted, with a
 *   `decisions.md` row (2026-10-13); Bitwarden's SDK would be a native dependency, which the
 *   Hub image does not carry.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { hubChildEnv } from "../child-env.ts";
import type { Logger } from "../log.ts";

/** Longest value written to an external store, as for a typed API key. */
export const MAX_STORED_VALUE = 16 * 1024;
/** Longest a store name may be; the protocol caps the model's choice at 256. */
export const MAX_STORE_NAME = 256;
/** How long an external store may take to answer. */
const WRITE_TIMEOUT_MS = 15_000;

export type StoreBackend = "bitwarden" | "openbao";

/** The Hub tool that uses a handle bound to a `store` use (H-63). */
export const SECRET_STORE_TOOL = "secret_save";

/** The OpenBao KV v2 fields, beside the read config in H-19's `externalSecrets`. */
export interface StoreOpenBaoConfig {
  addr: string;
  tokenFile: string;
  mount: string;
}

/** Bitwarden Secrets Manager, written through the `bws` CLI. */
export interface StoreBitwardenConfig {
  /** A file holding the machine account access token (`BWS_ACCESS_TOKEN`). */
  accessTokenFile: string;
  /** The project the secret is created in. */
  projectId: string;
}

export interface SecretStoreOptions {
  openbao?: StoreOpenBaoConfig | undefined;
  bitwarden?: StoreBitwardenConfig | undefined;
  logger: Logger;
  fetch?: typeof fetch | undefined;
  /** Runs `bws`; injected so tests never spawn a process. */
  run?: RunCommand | undefined;
  readFile?: ((path: string) => string) | undefined;
}

export type RunCommand = (
  command: string,
  args: string[],
  options: { env: Record<string, string>; timeoutMs: number },
) => Promise<{ code: number; timedOut?: boolean }>;

export type StoreResult = { ok: true } | { ok: false; error: string };

export interface SecretStore {
  /** Whether the Hub is configured to write to this backend. */
  available(backend: StoreBackend): boolean;
  /** Writes `value` under `name`. The value is never in the result or a log line. */
  save(
    backend: StoreBackend,
    name: string,
    value: string,
  ): Promise<StoreResult>;
}

/** A store name the model wrote, or null: non-empty, bounded, and no NUL. */
function cleanName(name: string): string | null {
  const trimmed = name.trim();
  if (trimmed === "" || trimmed.length > MAX_STORE_NAME) return null;
  if (trimmed.includes("\0")) return null;
  return trimmed;
}

/**
 * The KV v2 path segments for an OpenBao name, or null. No empty segment, no `.` or `..`,
 * so a name can't climb out of the mount or hit another secret's path. The length is
 * already bounded by `cleanName`.
 */
function openBaoPath(name: string): string[] | null {
  const segments = name.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") return null;
  }
  return segments;
}

export function createSecretStore(options: SecretStoreOptions): SecretStore {
  const { logger } = options;
  const read = options.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const doFetch = options.fetch ?? fetch;
  const run = options.run ?? defaultRun;

  /** Reads a token file, registers it for redaction, and returns its non-empty content. */
  const readToken = (path: string): string | null => {
    let token: string;
    try {
      token = read(path).trim();
    } catch {
      return null;
    }
    // A header or an argv entry can't carry it anyway; the runtime's error would quote it.
    if (!/^[\x21-\x7e]{1,4096}$/.test(token)) return null;
    logger.addSecret(token);
    return token;
  };

  async function saveOpenBao(
    name: string,
    value: string,
  ): Promise<StoreResult> {
    const bao = options.openbao;
    if (!bao) return { ok: false, error: "OpenBao is not configured" };
    const segments = openBaoPath(name);
    if (!segments) return { ok: false, error: "that name isn't a usable path" };
    const token = readToken(bao.tokenFile);
    if (!token) return { ok: false, error: "no usable OpenBao token" };
    const url = `${bao.addr}/v1/${encodeURIComponent(bao.mount)}/data/${segments
      .map(encodeURIComponent)
      .join("/")}`;
    let res: Response;
    try {
      res = await doFetch(url, {
        method: "POST",
        headers: { "X-Vault-Token": token, "content-type": "application/json" },
        // H-63 review 1: `cas: 0` makes this a create-only write. Without it a store card
        // targeting an existing path — a provider's `apiKeyRef` or `BOKY_VAULT_KEY_REF` —
        // would replace that secret's fields with just `value`, deleting them.
        body: JSON.stringify({ data: { value }, options: { cas: 0 } }),
        redirect: "error",
        signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
      });
    } catch {
      return { ok: false, error: "OpenBao could not be reached" };
    }
    void res.body?.cancel().catch(() => {});
    // H-63 review 4: OpenBao answers 400 both for a `cas: 0` mismatch (the name already
    // exists) and for other refusals such as a malformed body, so never claim which. The
    // write still fails either way; the wording stays safe and doesn't over-promise.
    if (res.status === 400) {
      return {
        ok: false,
        error: "OpenBao refused the write (it may already exist)",
      };
    }
    if (!res.ok) return { ok: false, error: `OpenBao answered ${res.status}` };
    return { ok: true };
  }

  async function saveBitwarden(
    name: string,
    value: string,
  ): Promise<StoreResult> {
    const bw = options.bitwarden;
    if (!bw) return { ok: false, error: "Bitwarden is not configured" };
    const token = readToken(bw.accessTokenFile);
    if (!token) return { ok: false, error: "no usable Bitwarden access token" };
    let result: { code: number; timedOut?: boolean };
    try {
      // `--` ends bws's options, so a name or value starting with `-` stays a positional
      // argument instead of becoming a flag such as `--server-url`.
      result = await run(
        "bws",
        ["secret", "create", "--", name, value, bw.projectId],
        {
          env: { ...hubChildEnv(process.env), BWS_ACCESS_TOKEN: token },
          timeoutMs: WRITE_TIMEOUT_MS,
        },
      );
    } catch {
      return { ok: false, error: "bws could not be run" };
    }
    // `bws` may have created the secret before the kill; never claim it was refused, or the
    // operator retries and creates a duplicate (H-63 review 6).
    if (result.timedOut) {
      return { ok: false, error: "the write may or may not have completed" };
    }
    if (result.code !== 0) {
      return { ok: false, error: "Bitwarden refused the write" };
    }
    return { ok: true };
  }

  return {
    available(backend) {
      return backend === "openbao"
        ? options.openbao !== undefined
        : options.bitwarden !== undefined;
    },

    async save(backend, name, value) {
      if (value.length === 0 || value.length > MAX_STORED_VALUE) {
        return { ok: false, error: "the value isn't a size a store takes" };
      }
      const cleaned = cleanName(name);
      if (!cleaned) return { ok: false, error: "that name isn't usable" };
      // The value is scrubbed from anything that goes through the logger meanwhile.
      const release = logger.addSecret(value);
      try {
        return backend === "openbao"
          ? await saveOpenBao(cleaned, value)
          : await saveBitwarden(cleaned, value);
      } finally {
        release();
      }
    },
  };
}

/**
 * Runs a child with a small, explicit environment and no pipe: `bws secret create` echoes the
 * created secret (value included) to stdout, and Hub memory has no reason to hold it
 * (H-63 review 6). `stdio: "ignore"` also removes the `maxBuffer` failure, where a large echo
 * was reported as "could not be run" after a write that had in fact succeeded.
 */
const defaultRun: RunCommand = (command, args, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: options.env, stdio: "ignore" });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs);
    // A spawn error (ENOENT, EACCES) means bws never ran: not a refusal by Bitwarden.
    child.on("error", () => {
      clearTimeout(timer);
      reject(new Error("spawn failed"));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, ...(timedOut ? { timedOut: true } : {}) });
    });
  });
