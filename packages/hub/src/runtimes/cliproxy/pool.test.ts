import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessView } from "@bokybot/protocol";
import { accountDirs } from "../account-home.ts";
import type { CliProxyCredential } from "./management.ts";
import {
  claudeCredential,
  codexCredential,
  credentialName,
  grokCredential,
  poolAccount,
  pooledAccount,
  poolPrefix,
  poolRouteFor,
  poolScanStatus,
  poolSignedInAccounts,
  reconcilePool,
  unpoolAccount,
} from "./pool.ts";

const NOW = Date.UTC(2026, 10, 5, 6, 0, 0);
const jwt = (claims: object) =>
  `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
const claudeFile = (refresh = "sk-ant-ort01-refresh-secret") => ({
  claudeAiOauth: {
    accessToken: "sk-ant-oat01-access-secret",
    refreshToken: refresh,
    expiresAt: NOW + 3_600_000,
    refreshTokenExpiresAt: NOW + 30 * 86_400_000,
    scopes: ["user:inference"],
    subscriptionType: "max",
    rateLimitTier: "default_claude_max_20x",
  },
});
const codexFile = (email = "Sarel@Example.com") => ({
  auth_mode: "chatgpt",
  OPENAI_API_KEY: null,
  tokens: {
    id_token: jwt({ email }),
    access_token: jwt({ exp: NOW / 1000 + 864_000 }),
    refresh_token: "codex-refresh-secret",
    account_id: "acct-123",
  },
  last_refresh: "2026-11-04T10:00:00Z",
});

let dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
  dirs = [];
});

async function setup() {
  const dataDir = await mkdtemp(join(tmpdir(), "boky-pool-"));
  dirs.push(dataDir);
  const authDir = join(dataDir, "runtimes", "cliproxy", "auths");
  await mkdir(authDir, { recursive: true });
  return { dataDir, authDir };
}

async function signIn(
  dataDir: string,
  runtimeId: "claude-code" | "codex",
  accountId = "default",
  body: unknown = runtimeId === "claude-code" ? claudeFile() : codexFile(),
) {
  const { home } = accountDirs(dataDir, runtimeId, accountId);
  await mkdir(home, { recursive: true });
  const file = join(
    home,
    runtimeId === "claude-code" ? ".credentials.json" : "auth.json",
  );
  await writeFile(file, JSON.stringify(body));
  return file;
}

/**
 * The proxy's credential store, as the real one keeps it: files in `auth-dir`.
 * `keep: false` models a proxy that drops an upload; `onUpload` runs mid-move.
 */
function fakeProxy(
  authDir: string,
  options: {
    keep?: boolean;
    failUpload?: boolean;
    onUpload?: () => Promise<void>;
  } = {},
) {
  const uploads: string[] = [];
  return {
    uploads,
    upload: async (name: string, json: string) => {
      if (options.failUpload)
        throw new Error("POST credentials: refused (400)");
      uploads.push(name);
      if (options.keep !== false) await writeFile(join(authDir, name), json);
      await options.onUpload?.();
    },
    credentials: async (): Promise<CliProxyCredential[]> =>
      (await readdir(authDir)).map((name) => ({
        name,
        provider: "claude",
        email: null,
        disabled: false,
        status: "active",
        statusMessage: null,
        unavailable: false,
        authIndex: null,
        accountId: null,
      })),
  };
}

const pool = (
  dataDir: string,
  authDir: string,
  proxy: ReturnType<typeof fakeProxy>,
  over: Partial<Parameters<typeof poolAccount>[0]> = {},
) =>
  poolAccount({
    dataDir,
    authDir,
    runtimeId: "claude-code",
    accountId: "default",
    email: "sarel@example.com",
    management: proxy,
    now: () => NOW,
    ...over,
  });

describe("OB-26 converting a CLI login", () => {
  test("Claude Code's login becomes the proxy's claude credential, with nothing extra", () => {
    expect(claudeCredential(claudeFile(), "sarel@example.com", NOW)).toEqual({
      type: "claude",
      access_token: "sk-ant-oat01-access-secret",
      refresh_token: "sk-ant-ort01-refresh-secret",
      email: "sarel@example.com",
      expired: new Date(NOW + 3_600_000).toISOString(),
      last_refresh: new Date(NOW).toISOString(),
    });
    expect(claudeCredential({ apiKey: "x" }, null, NOW)).toBeNull();
  });

  test("Codex's ChatGPT login keeps its id token and account; its own email wins over a reported one", () => {
    expect(codexCredential(codexFile(), "someone@else.com", NOW)).toMatchObject(
      {
        type: "codex",
        refresh_token: "codex-refresh-secret",
        account_id: "acct-123",
        email: "Sarel@Example.com",
        expired: new Date(NOW + 864_000_000).toISOString(),
        last_refresh: "2026-11-04T10:00:00Z",
      },
    );
    expect(
      codexCredential(
        { auth_mode: "apikey", OPENAI_API_KEY: "sk-x" },
        null,
        NOW,
      ),
    ).toBeNull();
  });

  test("a credential is named for its account slot, never a path or an email", () => {
    expect(credentialName("claude-code", "default")).toBe(
      "claude-default.json",
    );
    expect(credentialName("codex", "a-0123456789abcdef01234567")).toBe(
      "codex-a-0123456789abcdef01234567.json",
    );
    expect(credentialName("codex", "../../vault")).toBe(
      "codex-______vault.json",
    );
  });
});

describe("OB-26 moving a login into the pool", () => {
  test("a login is uploaded, confirmed, marked, and only then deleted from the CLI home", async () => {
    const { dataDir, authDir } = await setup();
    const cli = await signIn(dataDir, "claude-code");
    const proxy = fakeProxy(authDir);
    expect(await pool(dataDir, authDir, proxy)).toEqual({
      ok: true,
      credential: "claude-default.json",
      moved: true,
    });
    expect(await Bun.file(cli).exists()).toBe(false);
    expect(
      JSON.parse(await Bun.file(join(authDir, "claude-default.json")).text())
        .refresh_token,
    ).toBe("sk-ant-ort01-refresh-secret");
    const marker = await pooledAccount(dataDir, "claude-code", "default");
    expect(marker).toMatchObject({
      credential: "claude-default.json",
      email: "sarel@example.com",
      state: "pooled",
    });
    const { home } = accountDirs(dataDir, "claude-code", "default");
    const markerFile = join(home, ".boky-pool.json");
    expect((await stat(markerFile)).mode & 0o777).toBe(0o600);
    expect(await Bun.file(markerFile).text()).not.toContain("secret");
  });

  test("a proxy that doesn't keep the login, or refuses it, leaves the CLI's login and no marker", async () => {
    for (const options of [{ keep: false }, { failUpload: true }]) {
      const { dataDir, authDir } = await setup();
      const cli = await signIn(dataDir, "codex");
      const out = await pool(dataDir, authDir, fakeProxy(authDir, options), {
        runtimeId: "codex",
        email: null,
      });
      expect(out.ok).toBe(false);
      expect(await Bun.file(cli).exists()).toBe(true);
      expect(await pooledAccount(dataDir, "codex", "default")).toBeNull();
      expect(await readdir(authDir)).toEqual([]);
    }
  });

  test("a sign-in that lands mid-move keeps the newer login, and the upload is undone (Sol, #406)", async () => {
    const { dataDir, authDir } = await setup();
    const cli = await signIn(dataDir, "claude-code");
    const proxy = fakeProxy(authDir, {
      onUpload: async () => {
        await signIn(dataDir, "claude-code", "default", claudeFile("newer"));
      },
    });
    expect(await pool(dataDir, authDir, proxy)).toEqual({
      ok: false,
      reason: "the login changed during the move",
    });
    expect(await Bun.file(cli).text()).toContain("newer");
    expect(await readdir(authDir)).toEqual([]);
    expect(await pooledAccount(dataDir, "claude-code", "default")).toBeNull();
  });

  test("a move cut short after the upload is only finished, never uploaded again over the proxy's tokens (Sol, #406)", async () => {
    const { dataDir, authDir } = await setup();
    const cli = await signIn(dataDir, "claude-code");
    const text = await Bun.file(cli).text();
    const { home } = accountDirs(dataDir, "claude-code", "default");
    // The state a crash leaves: the proxy has it (and has since refreshed it), the
    // marker says moving, the CLI file is still there.
    await writeFile(
      join(authDir, "claude-default.json"),
      JSON.stringify({ refresh_token: "refreshed-by-the-proxy" }),
    );
    await writeFile(
      join(home, ".boky-pool.json"),
      JSON.stringify({
        credential: "claude-default.json",
        email: "sarel@example.com",
        at: 1,
        state: "moving",
        source: createHash("sha256").update(text).digest("hex"),
      }),
    );
    const proxy = fakeProxy(authDir);
    expect(await pool(dataDir, authDir, proxy)).toMatchObject({
      ok: true,
      moved: true,
    });
    expect(proxy.uploads).toEqual([]);
    expect(
      await Bun.file(join(authDir, "claude-default.json")).text(),
    ).toContain("refreshed-by-the-proxy");
    expect(await Bun.file(cli).exists()).toBe(false);
    expect(
      (await pooledAccount(dataDir, "claude-code", "default"))?.state,
    ).toBe("pooled");
  });

  test("the refused account is never uploaded, judged by the login itself", async () => {
    const { dataDir, authDir } = await setup();
    // Codex: the reported email says allowed, the token says the work account.
    const cli = await signIn(
      dataDir,
      "codex",
      "default",
      codexFile("Work@Example.com"),
    );
    const proxy = fakeProxy(authDir);
    const out = await pool(dataDir, authDir, proxy, {
      runtimeId: "codex",
      email: "sarel@example.com",
      denyAccounts: ["work@example.com"],
    });
    expect(out).toEqual({
      ok: false,
      reason: "this account is refused on this Hub",
    });
    expect(proxy.uploads).toEqual([]);
    expect(await Bun.file(cli).exists()).toBe(true);
  });

  test("pooling again is a no-op, and a fresh sign-in on a pooled slot replaces its credential", async () => {
    const { dataDir, authDir } = await setup();
    const proxy = fakeProxy(authDir);
    await signIn(dataDir, "claude-code");
    expect((await pool(dataDir, authDir, proxy)).ok).toBe(true);
    expect(await pool(dataDir, authDir, proxy)).toEqual({
      ok: true,
      credential: "claude-default.json",
      moved: false,
    });
    const cli = await signIn(
      dataDir,
      "claude-code",
      "default",
      claudeFile("second-login"),
    );
    expect(await pool(dataDir, authDir, proxy)).toMatchObject({ moved: true });
    expect(await Bun.file(cli).exists()).toBe(false);
    expect(
      await Bun.file(join(authDir, "claude-default.json")).text(),
    ).toContain("second-login");
  });

  test("two slots signed in to the same email get two credentials; removing one leaves the other (Sol, #406)", async () => {
    const { dataDir, authDir } = await setup();
    const proxy = fakeProxy(authDir);
    const second = "a-0123456789abcdef01234567";
    await signIn(dataDir, "claude-code");
    await signIn(dataDir, "claude-code", second);
    await pool(dataDir, authDir, proxy);
    await pool(dataDir, authDir, proxy, { accountId: second });
    expect((await readdir(authDir)).sort()).toEqual([
      `claude-${second}.json`,
      "claude-default.json",
    ]);
    await unpoolAccount({
      dataDir,
      authDir,
      runtimeId: "claude-code",
      accountId: second,
    });
    expect(await readdir(authDir)).toEqual(["claude-default.json"]);
    expect(
      await pooledAccount(dataDir, "claude-code", "default"),
    ).not.toBeNull();
  });

  test("moves and removals run one at a time, so a removal never leaves an untracked credential (Sol, #406)", async () => {
    const { dataDir, authDir } = await setup();
    await signIn(dataDir, "codex");
    const proxy = fakeProxy(authDir);
    const moving = pool(dataDir, authDir, proxy, {
      runtimeId: "codex",
      email: null,
    });
    const removing = unpoolAccount({
      dataDir,
      authDir,
      runtimeId: "codex",
      accountId: "default",
    });
    await Promise.all([moving, removing]);
    expect(await readdir(authDir)).toEqual([]);
    expect(await pooledAccount(dataDir, "codex", "default")).toBeNull();
  });

  test("a tampered marker naming a path is ignored, so unpooling deletes nothing outside the proxy's folder", async () => {
    const { dataDir, authDir } = await setup();
    const { home } = accountDirs(dataDir, "codex", "default");
    await mkdir(home, { recursive: true });
    const victim = join(dataDir, "vault.key");
    await writeFile(victim, "key");
    await writeFile(
      join(home, ".boky-pool.json"),
      JSON.stringify({ credential: "../../vault.key", email: null, at: 1 }),
    );
    expect(await pooledAccount(dataDir, "codex", "default")).toBeNull();
    await unpoolAccount({
      dataDir,
      authDir,
      runtimeId: "codex",
      accountId: "default",
    });
    expect(await Bun.file(victim).exists()).toBe(true);
  });

  test("a marker written before the fix round still reads as pooled", async () => {
    const { dataDir } = await setup();
    const { home } = accountDirs(dataDir, "claude-code", "default");
    await mkdir(home, { recursive: true });
    await writeFile(
      join(home, ".boky-pool.json"),
      JSON.stringify({
        credential: "claude-owner@example.com.json",
        email: "owner@example.com",
        at: 1,
      }),
    );
    expect(
      await pooledAccount(dataDir, "claude-code", "default"),
    ).toMatchObject({
      state: "pooled",
      credential: "claude-owner@example.com.json",
    });
  });
});

describe("OB-26 reconciling the pool at start", () => {
  test("a pooled login that became refused leaves the pool, and a stray Hub-made credential is deleted (Sol, #406)", async () => {
    const { dataDir, authDir } = await setup();
    const proxy = fakeProxy(authDir);
    await signIn(dataDir, "claude-code");
    await pool(dataDir, authDir, proxy, { email: "later-refused@example.com" });
    await writeFile(
      join(authDir, "codex-a-0123456789abcdef01234567.json"),
      "{}",
    );
    await writeFile(join(authDir, "claude-1a2b3c4d-other@x.io.json"), "{}");
    const out = await reconcilePool({
      dataDir,
      authDir,
      accounts: () => ["default"],
      denyAccounts: ["Later-Refused@example.com"],
    });
    expect(out).toEqual({ removed: 2 });
    // Only a credential named in another scheme (the proxy's own sign-in) is left.
    expect(await readdir(authDir)).toEqual(["claude-1a2b3c4d-other@x.io.json"]);
    expect(await pooledAccount(dataDir, "claude-code", "default")).toBeNull();
  });

  test("at start, signed-in subscription accounts move in; API-key mode, refused and signed-out ones don't", async () => {
    const { dataDir, authDir } = await setup();
    await signIn(dataDir, "claude-code");
    await signIn(dataDir, "claude-code", "a-2");
    const codexCli = await signIn(dataDir, "codex");
    const proxy = fakeProxy(authDir);
    const harness = (
      id: "claude-code" | "codex",
      accounts: { id: string; email: string | null; signIn: string }[],
    ) =>
      ({
        id,
        found: "managed",
        tooOld: false,
        signIn: "signed-in",
        adapter: "ready",
        accounts: accounts.map((a) => ({
          ...a,
          label: a.id,
          createdAt: 0,
          refused: a.signIn === "refused",
          ready: a.signIn === "signed-in",
        })),
      }) as unknown as HarnessView;
    const out = await poolSignedInAccounts({
      dataDir,
      authDir,
      scan: async () => [
        harness("claude-code", [
          { id: "default", email: "sarel@example.com", signIn: "signed-in" },
          { id: "a-2", email: "work@example.com", signIn: "refused" },
        ]),
        harness("codex", [
          { id: "default", email: "sarel@example.com", signIn: "signed-in" },
        ]),
      ],
      subscription: (id) => id === "claude-code",
      management: proxy,
      denyAccounts: ["work@example.com"],
    });
    expect(out).toEqual({
      moved: [{ runtimeId: "claude-code", accountId: "default" }],
      failed: [],
    });
    expect(await readdir(authDir)).toEqual(["claude-default.json"]);
    expect(await Bun.file(codexCli).exists()).toBe(true);
  });
});

describe("OB-26 routing and reporting a pooled account", () => {
  const EP = {
    url: "http://127.0.0.1:40123",
    accessKey: "a".repeat(64),
    prefix: null,
  };

  test("a pooled account goes to the pool; with the proxy off or down it is refused, never run directly (Sol, #406)", async () => {
    const { dataDir, authDir } = await setup();
    await signIn(dataDir, "claude-code");
    expect(
      await poolRouteFor(dataDir, "claude-code", "default", EP),
    ).toBeNull();
    await pool(dataDir, authDir, fakeProxy(authDir));
    // OB-69d: the route carries the slot's pin prefix, so a pinned request reaches it.
    expect(await poolRouteFor(dataDir, "claude-code", "default", EP)).toEqual({
      ...EP,
      prefix: poolPrefix("claude-code", "default"),
    });
    expect(await poolRouteFor(dataDir, "claude-code", "default", null)).toBe(
      "unavailable",
    );
  });

  test("an unsettled move, or a login back in the CLI home beside the pool's, is refused until the move settles", async () => {
    const { dataDir, authDir } = await setup();
    await signIn(dataDir, "claude-code");
    await pool(dataDir, authDir, fakeProxy(authDir));
    await signIn(dataDir, "claude-code", "default", claudeFile("fresh"));
    expect(await poolRouteFor(dataDir, "claude-code", "default", EP)).toBe(
      "unavailable",
    );
    const { home } = accountDirs(dataDir, "codex", "default");
    await mkdir(home, { recursive: true });
    await writeFile(
      join(home, ".boky-pool.json"),
      JSON.stringify({
        credential: "codex-default.json",
        email: null,
        at: 1,
        state: "moving",
        source: "x",
      }),
    );
    expect(await poolRouteFor(dataDir, "codex", "default", EP)).toBe(
      "unavailable",
    );
  });

  test("a fresh sign-in on a pooled slot is reported by the CLI, not the old marker, so the work account can't hide behind it (Sol, #406)", async () => {
    const { dataDir, authDir } = await setup();
    await signIn(dataDir, "claude-code");
    await pool(dataDir, authDir, fakeProxy(authDir));
    expect(await poolScanStatus(dataDir, "claude-code", "default")).toEqual({
      email: "sarel@example.com",
    });
    // The slot is signed in again (to whoever): the CLI must be asked.
    await signIn(dataDir, "claude-code", "default", claudeFile("work"));
    expect(await poolScanStatus(dataDir, "claude-code", "default")).toBeNull();
  });
});

test("OB-58: moving an account into the pool drops the cached scan", async () => {
  const { dataDir, authDir } = await setup();
  await signIn(dataDir, "claude-code");
  const proxy = fakeProxy(authDir);
  let invalidated = 0;
  const out = await poolSignedInAccounts({
    dataDir,
    authDir,
    scan: async () => [
      {
        id: "claude-code",
        found: "managed",
        tooOld: false,
        signIn: "signed-in",
        adapter: "ready",
        accounts: [
          {
            id: "default",
            label: "default",
            email: "sarel@example.com",
            createdAt: 0,
            signIn: "signed-in",
            refused: false,
            ready: true,
          },
        ],
      } as unknown as HarnessView,
    ],
    invalidate: () => {
      invalidated++;
    },
    subscription: () => true,
    management: proxy,
  });
  // The scan read before the move would say the account is signed in through its CLI;
  // the cached rows must go, or the next brain.list keeps saying the same.
  expect(out.moved).toEqual([
    { runtimeId: "claude-code", accountId: "default" },
  ]);
  expect(invalidated).toBe(1);
});

/* ---------------------------------------------------------------------------------------
 * OB-69d: Grok in the pool, and per-account pinning
 * ------------------------------------------------------------------------------------- */

const grokFile = (email = "grok@example.com") => ({
  "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828": {
    key: "xai-access-secret",
    auth_mode: "oidc",
    create_time: "2026-11-14T01:00:00Z",
    user_id: "user-123",
    email,
    refresh_token: "xai-refresh-secret",
    expires_at: "2026-11-15T07:27:36Z",
    oidc_issuer: "https://auth.x.ai",
    oidc_client_id: "b1a00492-073a-47ea-816f-4c329264a828",
  },
});

async function grokSignIn(dataDir: string, accountId = "default") {
  const { home } = accountDirs(dataDir, "grok", accountId);
  await mkdir(join(home, ".grok"), { recursive: true });
  const file = join(home, ".grok", "auth.json");
  await writeFile(file, JSON.stringify(grokFile()));
  return file;
}

/** The same store, with the prefix patch the pool sign-in uses. */
function grokProxy(authDir: string, options: { existed?: string[] } = {}) {
  const base = fakeProxy(authDir);
  const prefixes: { name: string; prefix: string }[] = [];
  return {
    ...base,
    prefixes,
    uploads: base.uploads,
    setPrefix: async (name: string, prefix: string) => {
      prefixes.push({ name, prefix });
      const file = join(authDir, name);
      const raw = JSON.parse(await Bun.file(file).text());
      await writeFile(file, JSON.stringify({ ...raw, prefix }));
    },
    credentials: async (): Promise<CliProxyCredential[]> => {
      const listed = await base.credentials();
      return listed.map((c) => ({
        ...c,
        provider: c.name.startsWith("grok-") ? "xai" : c.provider,
      }));
    },
    existed: options.existed ?? [],
  };
}

describe("OB-69d: Grok's own login as a pooled credential", () => {
  test("the CLI's xAI OIDC login becomes an `xai` credential with its email and expiry, or null for another client", () => {
    expect(grokCredential(grokFile(), null, NOW)).toEqual({
      type: "xai",
      access_token: "xai-access-secret",
      refresh_token: "xai-refresh-secret",
      auth_kind: "oauth",
      email: "grok@example.com",
      expired: "2026-11-15T07:27:36Z",
      last_refresh: new Date(NOW).toISOString(),
      sub: "user-123",
    });
    const other = grokFile();
    other[
      "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828"
    ].oidc_client_id = "another-client";
    expect(grokCredential(other, null, NOW)).toBeNull();
    expect(
      grokCredential({ "https://example.com::x": {} }, null, NOW),
    ).toBeNull();
  });

  test("moving a Grok login uploads it pinned, and only deletes `auth.json` after the proxy answers", async () => {
    const { dataDir, authDir } = await setup();
    const cli = await grokSignIn(dataDir);
    const proxy = grokProxy(authDir);
    const verified: string[] = [];
    const out = await poolAccount({
      dataDir,
      authDir,
      runtimeId: "grok",
      accountId: "default",
      email: "grok@example.com",
      management: proxy,
      now: () => NOW,
      verify: async () => {
        verified.push("one");
        return { ok: true as const };
      },
    });
    expect(out).toEqual({
      ok: true,
      credential: "grok-default.json",
      moved: true,
    });
    expect(verified).toEqual(["one"]);
    expect(await Bun.file(cli).exists()).toBe(false);
    const stored = JSON.parse(
      await Bun.file(join(authDir, "grok-default.json")).text(),
    );
    expect(stored).toMatchObject({
      type: "xai",
      prefix: poolPrefix("grok", "default"),
    });
    expect(await pooledAccount(dataDir, "grok", "default")).toMatchObject({
      credential: "grok-default.json",
      prefix: poolPrefix("grok", "default"),
    });
  });

  test("a pooled call that fails leaves the direct login exactly as it was", async () => {
    const { dataDir, authDir } = await setup();
    const cli = await grokSignIn(dataDir);
    const before = await Bun.file(cli).text();
    const proxy = grokProxy(authDir);
    const out = await poolAccount({
      dataDir,
      authDir,
      runtimeId: "grok",
      accountId: "default",
      email: "grok@example.com",
      management: proxy,
      now: () => NOW,
      verify: async () => ({
        ok: false as const,
        reason: "Your Grok account has no credits.",
      }),
    });
    expect(out).toEqual({
      ok: false,
      reason: "Your Grok account has no credits.",
    });
    expect(await Bun.file(cli).text()).toBe(before);
    expect(await readdir(authDir)).toEqual([]);
    expect(await pooledAccount(dataDir, "grok", "default")).toBeNull();
  });

  test("at start a stray Grok credential is deleted, and a marker written before pinning gets its prefix", async () => {
    const { dataDir, authDir } = await setup();
    await grokSignIn(dataDir);
    const proxy = grokProxy(authDir);
    await poolAccount({
      dataDir,
      authDir,
      runtimeId: "grok",
      accountId: "default",
      email: "grok@example.com",
      management: proxy,
      now: () => NOW,
    });
    // A marker from before OB-69d carries no prefix; a file the Hub never named is stray.
    const { home } = accountDirs(dataDir, "grok", "default");
    await writeFile(
      join(home, ".boky-pool.json"),
      JSON.stringify({
        credential: "grok-default.json",
        email: "grok@example.com",
        at: 1,
        state: "pooled",
        source: "",
      }),
    );
    await writeFile(
      join(authDir, "grok-a-0123456789abcdef01234567.json"),
      "{}",
    );
    const out = await reconcilePool({
      dataDir,
      authDir,
      accounts: (id) => (id === "grok" ? ["default"] : []),
      management: proxy,
    });
    expect(out.removed).toBe(1);
    expect(await readdir(authDir)).toEqual(["grok-default.json"]);
    expect(await pooledAccount(dataDir, "grok", "default")).toMatchObject({
      prefix: poolPrefix("grok", "default"),
    });
    expect(proxy.prefixes).toEqual([
      { name: "grok-default.json", prefix: poolPrefix("grok", "default") },
    ]);
  });

  test("a Grok move cut short after the upload is verified on retry before the login goes (Sol, #506)", async () => {
    const crashed = async () => {
      const { dataDir, authDir } = await setup();
      const cli = await grokSignIn(dataDir);
      const text = await Bun.file(cli).text();
      const { home } = accountDirs(dataDir, "grok", "default");
      // The state a crash between upload and check leaves: the proxy lists the
      // credential, the marker says moving, the CLI's login is still there.
      await writeFile(
        join(authDir, "grok-default.json"),
        JSON.stringify({ type: "xai", refresh_token: "held-by-the-proxy" }),
      );
      await writeFile(
        join(home, ".boky-pool.json"),
        JSON.stringify({
          credential: "grok-default.json",
          email: "grok@example.com",
          at: 1,
          state: "moving",
          source: createHash("sha256").update(text).digest("hex"),
          prefix: poolPrefix("grok", "default"),
        }),
      );
      return { dataDir, authDir, cli, text, proxy: grokProxy(authDir) };
    };

    // The retry's check fails: the direct login stays, the proxy's copy and marker go.
    const failed = await crashed();
    const checked: string[] = [];
    const out = await poolAccount({
      dataDir: failed.dataDir,
      authDir: failed.authDir,
      runtimeId: "grok",
      accountId: "default",
      email: "grok@example.com",
      management: failed.proxy,
      now: () => NOW,
      verify: async (credential) => {
        checked.push(credential);
        return {
          ok: false as const,
          reason: "Your Grok account has no credits.",
        };
      },
    });
    expect(out).toEqual({
      ok: false,
      reason: "Your Grok account has no credits.",
    });
    expect(checked).toEqual(["grok-default.json"]);
    expect(await Bun.file(failed.cli).text()).toBe(failed.text);
    expect(
      await Bun.file(join(failed.authDir, "grok-default.json")).exists(),
    ).toBe(false);
    expect(await pooledAccount(failed.dataDir, "grok", "default")).toBeFalsy();

    // The retry's check passes: finished without uploading over the proxy's tokens.
    const passed = await crashed();
    const ok = await poolAccount({
      dataDir: passed.dataDir,
      authDir: passed.authDir,
      runtimeId: "grok",
      accountId: "default",
      email: "grok@example.com",
      management: passed.proxy,
      now: () => NOW,
      verify: async () => ({ ok: true as const }),
    });
    expect(ok).toEqual({
      ok: true,
      credential: "grok-default.json",
      moved: true,
    });
    expect(await Bun.file(passed.cli).exists()).toBe(false);
    expect(
      JSON.parse(
        await Bun.file(join(passed.authDir, "grok-default.json")).text(),
      ).refresh_token,
    ).toBe("held-by-the-proxy");
  });

  test("Grok is never moved unattended: poolSignedInAccounts skips it, and Claude/Codex still move", async () => {
    const { dataDir, authDir } = await setup();
    await grokSignIn(dataDir);
    const proxy = grokProxy(authDir);
    const out = await poolSignedInAccounts({
      dataDir,
      authDir,
      scan: async () =>
        [
          {
            id: "grok",
            found: "system",
            tooOld: false,
            signIn: "signed-in",
            adapter: "ready",
            accounts: [
              {
                id: "default",
                label: "default",
                email: "grok@example.com",
                createdAt: 0,
                signIn: "signed-in",
                refused: false,
                ready: true,
              },
            ],
          },
        ] as unknown as HarnessView[],
      subscription: () => true,
      management: proxy,
    });
    expect(out.moved).toEqual([]);
    expect(await readdir(authDir)).toEqual([]);
  });

  test("the pinned route names the account's own prefix, and `pool` names none", async () => {
    const { dataDir, authDir } = await setup();
    await grokSignIn(dataDir);
    await poolAccount({
      dataDir,
      authDir,
      runtimeId: "grok",
      accountId: "default",
      email: "grok@example.com",
      management: grokProxy(authDir),
      now: () => NOW,
    });
    const endpoint = {
      url: "http://127.0.0.1:40123",
      accessKey: "a".repeat(64),
    };
    expect(await poolRouteFor(dataDir, "grok", "default", endpoint)).toEqual({
      ...endpoint,
      prefix: poolPrefix("grok", "default"),
    });
    expect(await poolRouteFor(dataDir, "grok", "pool", endpoint)).toEqual({
      ...endpoint,
      prefix: null,
    });
  });
});
