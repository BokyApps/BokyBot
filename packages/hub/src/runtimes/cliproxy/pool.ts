/**
 * OB-26: moving an account's subscription login from its CLI home into the proxy's pool
 * (`docs/design/subscription-proxy.md` § Migration). Sarel 2026-11-05: "Put the current
 * brains behind the proxy already."
 *
 * - **Moved, never copied.** The CLI and the proxy would each refresh the same token, and
 *   a refresh rotates it, so the other copy dies. Each move is a small transaction
 *   recorded in the account home's marker (Sol's review of #406):
 *   1. `moving`, with the sha256 of the CLI file being moved; while it says so the
 *      account is refused (never run directly on a login that may already be the proxy's);
 *   2. upload, then confirm the proxy lists it;
 *   3. re-read the CLI file: if it changed (a sign-in landed meanwhile) the upload is
 *      undone and the newer login stays where it is, to be moved on its own;
 *   4. `pooled`, then delete the CLI file.
 *   A crash anywhere is settled on the next pass from the marker and the hash: the same
 *   file under a `pooled` (or a `moving` the proxy already lists) marker is an
 *   interrupted delete and is only deleted, never uploaded again over tokens the proxy
 *   may have refreshed since; a different file is a fresh sign-in and is moved.
 * - **One credential per account slot**: `claude-<accountId>.json`. Two slots signed in to
 *   the same email are two logins, and removing one never takes the other's.
 * - **Serialised.** Every move, sign-out and removal runs one at a time per data dir, so a
 *   start-up pass, a sign-in and a removal never interleave.
 * - **Same OAuth clients.** CLIProxyAPI refreshes Claude with Claude Code's client
 *   (`9d1c250a-…`) and Codex with Codex's (`app_EMoamEEZ73f0CkXaXp7hrann`), so the CLI's
 *   refresh token keeps working in the proxy (checked in its v8.0.55 source).
 * - **The refused account is never pooled** (acct2), judged by the login being moved
 *   (a fresh CLI report, or Codex's own id token), never by an older marker; and a
 *   credential that becomes refused is taken out of the pool at the next start.
 * - Nothing here logs or returns a token. Errors name the step, never a value.
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { HarnessView, PooledAccountView } from "@bokybot/protocol";
import { z } from "zod";
import { accountDirs } from "../account-home.ts";
import type { CliProxyCredential, CliProxyManagement } from "./management.ts";

export type PoolableRuntime = "claude-code" | "codex" | "grok";
export const POOLABLE: readonly PoolableRuntime[] = [
  "claude-code",
  "codex",
  "grok",
];
/**
 * OB-69d: which logins the Hub moves on its own. Grok is never moved unattended
 * (Sarel's live Grok must keep working); its owner clicks "Move to the pool".
 */
export const AUTO_POOL: readonly PoolableRuntime[] = ["claude-code", "codex"];

/**
 * How a harness child reaches its account: through the pool, or (null) on its own login.
 * `prefix` pins a pooled request to one credential (OB-69d): a model named
 * `<prefix>/<model>` is served only by the credential that carries that prefix.
 */
export type PoolRoute =
  | { url: string; accessKey: string; prefix: string | null }
  | "unavailable"
  | null;
const MARKER = ".boky-pool.json";
/** The CLI's own login file, relative to the account home. */
const CLI_FILE: Record<PoolableRuntime, readonly string[]> = {
  "claude-code": [".credentials.json"],
  codex: ["auth.json"],
  // OB-69d: Grok keeps its sign-in under `$GROK_HOME`, which is `<home>/.grok`.
  grok: [".grok", "auth.json"],
};
const PREFIX: Record<PoolableRuntime, string> = {
  "claude-code": "claude",
  codex: "codex",
  grok: "grok",
};
const NAME = /^[A-Za-z0-9@._+-]{1,255}\.json$/;
/** A model-name prefix: one path segment, derived from the slot, never from an email. */
const POOL_PREFIX = /^[a-z0-9][a-z0-9-]{3,31}$/;

export interface PoolMarker {
  credential: string;
  email: string | null;
  at: number;
  /** `moving` while a transfer is unsettled (see the header). */
  state: "moving" | "pooled";
  /** sha256 of the CLI file that was moved. */
  source: string;
  /**
   * OB-69d: this account's credential is pinned by this model prefix. Absent on markers
   * written before pinning; `poolPrefix` derives the same value for them.
   */
  prefix?: string | undefined;
}
const Marker = z.object({
  credential: z.string().regex(NAME),
  email: z.string().max(320).nullable(),
  at: z.number(),
  // Markers written before the fix round (live on homelab) have neither: they were pooled.
  state: z.enum(["moving", "pooled"]).default("pooled"),
  source: z.string().max(64).default(""),
  prefix: z.string().regex(POOL_PREFIX).optional(),
});

const paths = (
  dataDir: string,
  runtimeId: PoolableRuntime,
  accountId: string,
) => {
  const { home } = accountDirs(dataDir, runtimeId, accountId);
  return {
    marker: join(home, MARKER),
    cli: join(home, ...CLI_FILE[runtimeId]),
  };
};

/**
 * OB-69d: the model prefix that pins one account's credential. Derived from the slot, so
 * it is stable across Hub runs and survives a marker written before pinning existed; it
 * names no email, no credential file and no token.
 */
export function poolPrefix(
  runtimeId: PoolableRuntime,
  accountId: string,
): string {
  const tag =
    runtimeId === "claude-code" ? "c" : runtimeId === "codex" ? "x" : "g";
  return `${tag}-${createHash("sha256")
    .update(`${runtimeId}:${accountId}`)
    .digest("hex")
    .slice(0, 12)}`;
}

/** One pool operation at a time per data dir. */
const queues = new Map<string, Promise<unknown>>();
export function withPoolLock<T>(dataDir: string, fn: () => Promise<T>) {
  const before = queues.get(dataDir) ?? Promise.resolve();
  const run = before.then(fn, fn);
  queues.set(
    dataDir,
    run.catch(() => {}),
  );
  return run;
}

/** The account's pool marker, or null when it still signs in on its own. */
export async function pooledAccount(
  dataDir: string,
  runtimeId: PoolableRuntime,
  accountId: string,
): Promise<PoolMarker | null> {
  try {
    const raw = await readFile(
      paths(dataDir, runtimeId, accountId).marker,
      "utf8",
    );
    const parsed = Marker.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Whether the CLI home holds a login of its own (a fresh sign-in not yet moved). */
export async function hasCliLogin(
  dataDir: string,
  runtimeId: PoolableRuntime,
  accountId: string,
) {
  return Bun.file(paths(dataDir, runtimeId, accountId).cli).exists();
}

/**
 * Where a pooled account's harness child goes (OB-26). A marker counts whether or not the
 * proxy is on: its login is no longer in the CLI home, so with the proxy off or down, or
 * its move unsettled, or a login back in the CLI home beside the proxy's copy, the account
 * is refused ("unavailable"), never run directly (Sol's review of #406).
 *
 * OB-69d: `accountId` `"pool"` is the Hub's own "let the pool choose" brain (no marker, no
 * pin); any other id carries its slot's prefix so the proxy picks that credential.
 */
export async function poolRouteFor(
  dataDir: string,
  runtimeId: PoolableRuntime,
  accountId: string,
  endpoint: { url: string; accessKey: string } | null,
): Promise<PoolRoute> {
  if (accountId === "pool")
    return endpoint ? { ...endpoint, prefix: null } : "unavailable";
  const marker = await pooledAccount(dataDir, runtimeId, accountId);
  if (!marker) return null;
  if (
    marker.state !== "pooled" ||
    (await hasCliLogin(dataDir, runtimeId, accountId))
  )
    return "unavailable";
  return endpoint
    ? {
        ...endpoint,
        prefix: marker.prefix ?? poolPrefix(runtimeId, accountId),
      }
    : "unavailable";
}

/**
 * The sign-in the scan reports for a pooled account, or null to ask the CLI. A login in
 * the CLI home is always the CLI's to report, so a fresh sign-in is judged (and refused)
 * by who actually signed in, never by an older marker (Sol's review of #406).
 */
export async function poolScanStatus(
  dataDir: string,
  runtimeId: PoolableRuntime,
  accountId: string,
): Promise<{ email: string | null } | null> {
  if (await hasCliLogin(dataDir, runtimeId, accountId)) return null;
  const marker = await pooledAccount(dataDir, runtimeId, accountId);
  return marker ? { email: marker.email } : null;
}

/** The proxy's credential file name for an account slot: never a path, never shared. */
export function credentialName(
  runtimeId: PoolableRuntime,
  accountId: string,
): string {
  const slot = accountId.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  return `${PREFIX[runtimeId]}-${slot.slice(0, 64) || "account"}.json`;
}

const iso = (ms: number) => new Date(ms).toISOString();
const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

const ClaudeFile = z.object({
  claudeAiOauth: z.object({
    accessToken: z.string().min(1).max(16_384),
    refreshToken: z.string().min(1).max(16_384),
    expiresAt: z.number(),
  }),
});

/** Claude Code's `.credentials.json` as CLIProxyAPI's `claude` credential, or null. */
export function claudeCredential(
  raw: unknown,
  email: string | null,
  now: number,
) {
  const parsed = ClaudeFile.safeParse(raw);
  if (!parsed.success) return null;
  const o = parsed.data.claudeAiOauth;
  return {
    type: "claude",
    access_token: o.accessToken,
    refresh_token: o.refreshToken,
    email: email ?? "",
    expired: iso(o.expiresAt),
    last_refresh: iso(now),
  };
}

const CodexFile = z.object({
  tokens: z.object({
    id_token: z.string().min(1).max(16_384),
    access_token: z.string().min(1).max(16_384),
    refresh_token: z.string().min(1).max(16_384),
    account_id: z.string().max(256).optional(),
  }),
  last_refresh: z.string().max(64).optional(),
});

/** The claims of a JWT, unverified: only to read an email and an expiry we already hold. */
function claims(jwt: string): Record<string, unknown> {
  const part = jwt.split(".")[1];
  if (!part) return {};
  try {
    const json = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return json && typeof json === "object"
      ? (json as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Codex's `auth.json` (a ChatGPT login) as CLIProxyAPI's `codex` credential, or null. */
export function codexCredential(
  raw: unknown,
  email: string | null,
  now: number,
) {
  const parsed = CodexFile.safeParse(raw);
  if (!parsed.success) return null;
  const t = parsed.data.tokens;
  const claimed = claims(t.id_token).email;
  const exp = claims(t.access_token).exp;
  return {
    type: "codex",
    id_token: t.id_token,
    access_token: t.access_token,
    refresh_token: t.refresh_token,
    account_id: t.account_id ?? "",
    // The token's own identity wins: it is what is being moved.
    email: typeof claimed === "string" ? claimed : (email ?? ""),
    expired: iso(typeof exp === "number" ? exp * 1000 : now),
    last_refresh: parsed.data.last_refresh ?? iso(now),
  };
}

/**
 * OB-69d: xAI's OAuth client, the one both the Grok CLI and CLIProxyAPI use. The CLI's
 * `auth.json` is keyed by issuer and client id, so a login made by another client is not
 * moved (the proxy could not refresh it with its own client).
 */
const XAI_CLIENT = "b1a00492-073a-47ea-816f-4c329264a828";
const GrokEntry = z.object({
  key: z.string().min(1).max(16_384),
  refresh_token: z.string().min(1).max(16_384),
  email: z.string().max(320).optional(),
  user_id: z.string().max(128).optional(),
  expires_at: z.string().max(64).optional(),
  oidc_issuer: z.string().max(200).optional(),
  oidc_client_id: z.string().max(128).optional(),
  auth_mode: z.string().max(32).optional(),
});

/**
 * OB-69d: the Grok CLI's `auth.json` as CLIProxyAPI's `xai` credential, or null. The file
 * holds one entry per issuer; only an `auth.x.ai` OIDC login made with the pinned client is
 * a subscription login the proxy can refresh.
 */
export function grokCredential(
  raw: unknown,
  email: string | null,
  now: number,
) {
  const parsed = z.record(z.string().max(300), GrokEntry).safeParse(raw);
  if (!parsed.success) return null;
  const entry = Object.entries(parsed.data).find(([key, value]) => {
    const issuer =
      value.oidc_issuer === "https://auth.x.ai" ||
      key.startsWith("https://auth.x.ai::");
    if (!issuer) return false;
    return (
      value.oidc_client_id === undefined || value.oidc_client_id === XAI_CLIENT
    );
  })?.[1];
  if (!entry) return null;
  if (entry.auth_mode !== undefined && entry.auth_mode !== "oidc") return null;
  return {
    type: "xai",
    access_token: entry.key,
    refresh_token: entry.refresh_token,
    auth_kind: "oauth",
    email: (entry.email ?? email ?? "").toLowerCase(),
    expired: entry.expires_at ?? iso(now),
    last_refresh: iso(now),
    ...(entry.user_id ? { sub: entry.user_id } : {}),
  };
}

/** The CLI's login as the proxy's credential for its runtime, or null. */
export function poolCredential(
  runtimeId: PoolableRuntime,
  raw: unknown,
  email: string | null,
  now: number,
) {
  if (runtimeId === "claude-code") return claudeCredential(raw, email, now);
  if (runtimeId === "codex") return codexCredential(raw, email, now);
  return grokCredential(raw, email, now);
}

const refused = (deny: readonly string[] | undefined, email: string | null) =>
  !!email && !!deny?.some((d) => d.toLowerCase() === email.toLowerCase());

export type PoolOutcome =
  | { ok: true; credential: string; moved: boolean }
  | { ok: false; reason: string };

/**
 * OB-69d: records a login that was made *through the proxy* (Grok's device sign-in), so
 * the account's slot reads as signed in from the marker and its child gets the pool route.
 * There is no CLI file: `source` is empty, and a CLI login landing here later is treated as
 * a fresh sign-in by `poolAccount`.
 */
export async function recordPooledSignIn(options: {
  dataDir: string;
  runtimeId: PoolableRuntime;
  accountId: string;
  credential: string;
  email: string | null;
  now?: () => number;
}): Promise<PoolMarker> {
  const now = (options.now ?? Date.now)();
  const marker: PoolMarker = {
    credential: options.credential,
    email: options.email?.toLowerCase() || null,
    at: now,
    state: "pooled",
    source: "",
    prefix: poolPrefix(options.runtimeId, options.accountId),
  };
  await withPoolLock(options.dataDir, async () => {
    const markerPath = paths(
      options.dataDir,
      options.runtimeId,
      options.accountId,
    ).marker;
    await mkdir(dirname(markerPath), { recursive: true, mode: 0o700 });
    await writeFile(markerPath, JSON.stringify(marker), { mode: 0o600 });
  });
  return marker;
}

/**
 * OB-69d: the runtime's pooled accounts as Settings and the Account select name them.
 * Only slots with a settled marker are listed; a credential the marker doesn't name is
 * not this Hub's slot and stays out.
 */
export async function pooledAccountsFor(options: {
  dataDir: string;
  runtimeId: PoolableRuntime;
  accounts(): string[];
  credentials(): Promise<CliProxyCredential[]>;
}): Promise<PooledAccountView[]> {
  let listed: CliProxyCredential[];
  try {
    listed = await options.credentials();
  } catch {
    return [];
  }
  const byName = new Map(listed.map((c) => [c.name, c]));
  const out: PooledAccountView[] = [];
  for (const accountId of options.accounts().slice(0, 16)) {
    const marker = await pooledAccount(
      options.dataDir,
      options.runtimeId,
      accountId,
    );
    if (marker?.state !== "pooled") continue;
    const credential = byName.get(marker.credential);
    if (!credential) continue;
    const email = (marker.email ?? credential.email)?.toLowerCase() ?? null;
    out.push({
      runtimeId: options.runtimeId,
      accountId,
      email,
      status: credential.status?.slice(0, 64) ?? null,
      disabled: credential.disabled,
      ...(credential.statusMessage
        ? { lastError: credential.statusMessage.slice(0, 200) }
        : {}),
    });
  }
  return out;
}

type Management = Pick<CliProxyManagement, "upload" | "credentials"> & {
  /** OB-69d: required for a pool sign-in; absent in older fakes, so best-effort. */
  setPrefix?(name: string, prefix: string): Promise<void>;
};

export interface PoolAccountOptions {
  dataDir: string;
  runtimeId: PoolableRuntime;
  accountId: string;
  /** Who the CLI says is signed in now: a fresh report, never a marker's. */
  email: string | null;
  management: Management;
  /** The proxy's `auth-dir`, to undo an upload that must not stand. */
  authDir: string;
  denyAccounts?: readonly string[];
  /**
   * OB-69d: runs after the proxy lists the upload and before the CLI's copy is deleted.
   * "Move to the pool" passes one real pooled call, so a login the proxy cannot serve
   * leaves the direct login exactly as it was. A failure undoes the upload.
   */
  verify?(
    credential: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }>;
  now?: () => number;
}

/** Moves one account's login into the pool (see the header). Idempotent. */
export function poolAccount(options: PoolAccountOptions): Promise<PoolOutcome> {
  return withPoolLock(options.dataDir, () => move(options));
}

async function move(options: PoolAccountOptions): Promise<PoolOutcome> {
  const { dataDir, runtimeId, accountId } = options;
  const now = (options.now ?? Date.now)();
  const where = paths(dataDir, runtimeId, accountId);
  const previous = await pooledAccount(dataDir, runtimeId, accountId);
  const listed = async (name: string) =>
    (await options.management.credentials()).some(
      (c: CliProxyCredential) => c.name === name,
    );
  const settle = async (marker: PoolMarker) =>
    writeFile(
      where.marker,
      JSON.stringify({ ...marker, state: "pooled" } satisfies PoolMarker),
      { mode: 0o600 },
    );

  const text = await readFile(where.cli, "utf8").catch(() => null);
  if (text === null) {
    if (!previous) return { ok: false, reason: "not signed in" };
    if (previous.state === "pooled")
      return { ok: true, credential: previous.credential, moved: false };
    // An unsettled move whose CLI file is gone: the proxy has it, or nobody does.
    if (await listed(previous.credential)) {
      await settle(previous);
      return { ok: true, credential: previous.credential, moved: false };
    }
    await rm(where.marker, { force: true });
    return { ok: false, reason: "not signed in" };
  }
  const source = sha256(text);
  if (
    previous &&
    previous.source === source &&
    (previous.state === "pooled" || (await listed(previous.credential)))
  ) {
    // Interrupted after the upload: delete only, never upload over newer tokens. A move
    // that must be verified (Grok's "Move to the pool") and never settled is verified now,
    // on the credential the proxy already holds, before the CLI's copy goes (Sol's review
    // of #506): a crash between upload and check must not skip the check on retry.
    if (previous.state !== "pooled" && options.verify) {
      const checked = await options.verify(previous.credential).catch(() => ({
        ok: false as const,
        reason: "the pooled account did not answer",
      }));
      if (!checked.ok) {
        await rm(join(options.authDir, previous.credential), { force: true });
        await rm(where.marker, { force: true });
        return { ok: false, reason: checked.reason };
      }
    }
    await settle(previous);
    await rm(where.cli, { force: true });
    return { ok: true, credential: previous.credential, moved: true };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, reason: "the CLI's login file is unreadable" };
  }
  const reported = options.email?.trim().toLowerCase() || null;
  const credential = poolCredential(runtimeId, raw, reported, now);
  if (!credential)
    return { ok: false, reason: "the CLI's login is not a subscription login" };
  const email = credential.email.toLowerCase() || reported;
  if (
    refused(options.denyAccounts, reported) ||
    refused(options.denyAccounts, email)
  )
    return { ok: false, reason: "this account is refused on this Hub" };
  const name = previous?.credential ?? credentialName(runtimeId, accountId);
  // OB-69d: the credential carries the slot's model prefix, so a pinned request reaches
  // only this account. `poolPrefix` is the same value `poolRouteFor` derives for old
  // markers, so an already-pooled account can be pinned without re-uploading its token.
  const prefix = previous?.prefix ?? poolPrefix(runtimeId, accountId);
  const marker: PoolMarker = {
    credential: name,
    email,
    at: now,
    state: "moving",
    source,
    prefix,
  };
  await writeFile(where.marker, JSON.stringify(marker), { mode: 0o600 });
  const undo = async (reason: string): Promise<PoolOutcome> => {
    // The proxy may now hold this upload under the slot's name: drop it, and leave the
    // CLI's login (still on disk) as the slot's only one.
    await rm(join(options.authDir, name), { force: true });
    await rm(where.marker, { force: true });
    return { ok: false, reason };
  };
  try {
    await options.management.upload(
      name,
      JSON.stringify({ ...credential, prefix }),
    );
    if (!(await listed(name)))
      return await undo("the proxy did not keep the login");
  } catch {
    return await undo("the proxy refused the login");
  }
  if (options.verify) {
    const checked = await options.verify(name).catch(() => ({
      ok: false as const,
      reason: "the pooled account did not answer",
    }));
    if (!checked.ok) return await undo(checked.reason);
  }
  const after = await readFile(where.cli, "utf8").catch(() => null);
  if (after === null || sha256(after) !== source)
    return await undo("the login changed during the move");
  await settle(marker);
  // Only now: the proxy holds the login, so the CLI's copy must never refresh it again.
  await rm(where.cli, { force: true });
  return { ok: true, credential: name, moved: true };
}

/**
 * Takes an account out of the pool: its proxy credential and its marker. The credential
 * file is deleted from the proxy's `auth-dir` directly (the proxy watches that folder), so
 * an account leaves the pool whether or not the proxy is running or even turned on.
 */
export function unpoolAccount(options: {
  dataDir: string;
  runtimeId: PoolableRuntime;
  accountId: string;
  authDir: string;
}): Promise<void> {
  return withPoolLock(options.dataDir, async () => {
    const marker = await pooledAccount(
      options.dataDir,
      options.runtimeId,
      options.accountId,
    );
    if (!marker) return;
    // The marker's name passed the same pattern as any credential name: never a path.
    await rm(join(options.authDir, marker.credential), { force: true });
    await rm(
      paths(options.dataDir, options.runtimeId, options.accountId).marker,
      { force: true },
    );
  });
}

/**
 * At start, before the pool serves anything: every slot whose pooled login is now refused
 * leaves the pool, and a credential the Hub put in `auth-dir` for a slot that no longer
 * points at it (a removal that raced a move) is deleted. Credentials the Hub didn't write
 * (another naming scheme) are left to the proxy.
 *
 * OB-69d: every credential the Hub owns gets its slot's model prefix. A marker written
 * before pinning has no `prefix`, and the proxy's credential file may have none either;
 * setting it here is what makes pinning work for accounts pooled before this change.
 */
export function reconcilePool(options: {
  dataDir: string;
  authDir: string;
  accounts(runtimeId: PoolableRuntime): string[];
  denyAccounts?: readonly string[];
  /** The proxy's management client, to set a prefix on a credential already pooled. */
  management?: Pick<CliProxyManagement, "setPrefix">;
  now?: () => number;
}): Promise<{ removed: number }> {
  return withPoolLock(options.dataDir, async () => {
    let removed = 0;
    const owned = new Set<string>();
    for (const runtimeId of POOLABLE)
      for (const accountId of options.accounts(runtimeId)) {
        const marker = await pooledAccount(
          options.dataDir,
          runtimeId,
          accountId,
        );
        if (!marker) continue;
        if (refused(options.denyAccounts, marker.email)) {
          await rm(join(options.authDir, marker.credential), { force: true });
          await rm(paths(options.dataDir, runtimeId, accountId).marker, {
            force: true,
          });
          removed++;
          continue;
        }
        owned.add(marker.credential);
        // Best effort: a prefix that cannot be set only costs the pin, never the login.
        const prefix = marker.prefix ?? poolPrefix(runtimeId, accountId);
        if (marker.prefix !== prefix) {
          try {
            await writeFile(
              paths(options.dataDir, runtimeId, accountId).marker,
              JSON.stringify({ ...marker, prefix } satisfies PoolMarker),
              { mode: 0o600 },
            );
          } catch {
            // Leave the old marker: it is still a valid pooled marker.
          }
        }
        await options.management
          ?.setPrefix(marker.credential, prefix)
          .catch(() => {});
      }
    const ours = /^(claude|codex|grok)-(default|a-[0-9a-f]{24})\.json$/;
    for (const file of await readdir(options.authDir).catch(
      () => [] as string[],
    ))
      if (ours.test(file) && !owned.has(file)) {
        await rm(join(options.authDir, file), { force: true });
        removed++;
      }
    return { removed };
  });
}

/**
 * Moves every signed-in subscription account of Claude Code and Codex into the pool. A
 * refused account, one in API-key mode, and one that fails are left on their own login,
 * and the failure is reported (by step, never by value). OB-69d: Grok is never moved here;
 * its owner clicks "Move to the pool", so Sarel's live Grok is never taken unattended.
 */
export async function poolSignedInAccounts(options: {
  dataDir: string;
  authDir: string;
  scan(): Promise<HarnessView[]>;
  /** OB-58: a pooled account is signed in as its marker says from the next scan on. */
  invalidate?(): void;
  subscription(runtimeId: PoolableRuntime): boolean;
  management: Management;
  denyAccounts?: readonly string[];
  now?: () => number;
}): Promise<{
  moved: { runtimeId: PoolableRuntime; accountId: string }[];
  failed: { runtimeId: PoolableRuntime; accountId: string; reason: string }[];
}> {
  const moved: { runtimeId: PoolableRuntime; accountId: string }[] = [];
  const failed: {
    runtimeId: PoolableRuntime;
    accountId: string;
    reason: string;
  }[] = [];
  for (const harness of await options.scan()) {
    const runtimeId = AUTO_POOL.find((r) => r === harness.id);
    if (!runtimeId || !options.subscription(runtimeId)) continue;
    for (const account of harness.accounts ?? []) {
      if (account.signIn !== "signed-in") continue;
      try {
        const out = await poolAccount({
          dataDir: options.dataDir,
          authDir: options.authDir,
          runtimeId,
          accountId: account.id,
          email: account.email,
          management: options.management,
          ...(options.denyAccounts
            ? { denyAccounts: options.denyAccounts }
            : {}),
          ...(options.now ? { now: options.now } : {}),
        });
        if (!out.ok)
          failed.push({ runtimeId, accountId: account.id, reason: out.reason });
        else if (out.moved) moved.push({ runtimeId, accountId: account.id });
      } catch (e) {
        failed.push({
          runtimeId,
          accountId: account.id,
          reason: e instanceof Error ? e.message : "failed",
        });
      }
    }
  }
  // OB-58: markers moved or failed; the scan rows the caller just read are stale.
  options.invalidate?.();
  return { moved, failed };
}
