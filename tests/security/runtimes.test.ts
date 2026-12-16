import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleHub,
  type ClientConnection,
  createAccounts,
  createLogger,
  createRuntimeManager,
  REAUTH_MS,
  requireRecentAuth,
  runtimeHandler,
  SESSION_IDLE_MS,
  unlockTree,
} from "@bokybot/hub";
import { testConfig } from "@bokybot/hub/testing";
import {
  ClientToHub,
  ErrorCode,
  type HarnessView,
  newId,
  RpcError,
} from "@bokybot/protocol";
import { brainHandler } from "../../packages/hub/src/runtimes/brains.ts";

const cleanups: (() => Promise<unknown>)[] = [];
const rmDir = (dir: string) =>
  unlockTree(dir).then(() => rm(dir, { recursive: true, force: true }));
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

test("every runtime operation rejects members, and every runtime change rejects dead or session-less calls, before any registry or process access", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "df33-auth-"));
  cleanups.push(() => rmDir(dataDir));
  const assembled = await assembleHub(testConfig({ dataDir }), {
    logger: createLogger({ level: "silent", sink: () => {} }),
  });
  cleanups.push(() => assembled.close());
  const memberId = newId("user");
  assembled.storage.users.create({
    id: memberId,
    displayName: "Member",
    role: "member",
    createdAt: 1,
    disabled: false,
  });
  let fetches = 0;
  let executions = 0;
  const manager = createRuntimeManager({
    dataDir,
    env: {},
    which: () => {
      executions++;
      return null;
    },
    fetch: async () => {
      fetches++;
      throw new Error("must not fetch");
    },
  });
  cleanups.push(() => manager.close());
  // DF-48: a login service that counts any use, so a refused caller provably spawned nothing.
  const used = async () => {
    executions++;
  };
  const login: NonNullable<Parameters<typeof runtimeHandler>[4]> = {
    start: async () => {
      await used();
      return "test-attempt";
    },
    hasActive: () => false,
    // The scan's running sign-in is the owner's alone too: a refused caller never reads it.
    active: () => {
      executions++;
      return undefined;
    },
    submit: used,
    cancel: used,
    signOut: used,
    close: used,
  };
  const handler = runtimeHandler(
    manager,
    assembled.storage,
    async () => {
      executions++;
      return [];
    },
    Date.now,
    login,
  );
  const conn = { identity: { userId: memberId } } as ClientConnection;
  // A claimed Hub with no live session: every runtime change fails closed at the gate.
  const stale = requireRecentAuth(handler, {
    claimed: () => true,
    recent: () => false,
    trusted: () => false,
  });
  // DF-55: the two reads need no session check here, but are still the owner's alone.
  for (const method of ["runtime.list", "runtime.scan"] as const) {
    const guarded = stale.client?.methods?.[method] as (
      conn: ClientConnection,
      params: object,
    ) => unknown;
    await expect(
      Promise.resolve().then(() => guarded(conn, {})),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });
  }
  for (const method of [
    "runtime.list",
    "runtime.scan",
    "runtime.check",
    "runtime.install",
    "runtime.cancel",
    "runtime.enable",
    "runtime.login.start",
    "runtime.login.submit",
    "runtime.login.cancel",
    "runtime.login.signOut",
  ] as const) {
    const call = handler.client?.methods?.[method] as (
      conn: ClientConnection,
      params: { runtimeId?: "codex"; code?: string },
    ) => unknown;
    try {
      await call(conn, { runtimeId: "codex", code: "pasted-code-1234" });
      throw new Error("must refuse");
    } catch (e) {
      expect(e).toBeInstanceOf(RpcError);
      expect((e as RpcError).code).toBe(ErrorCode.Forbidden);
    }
    if (method === "runtime.list" || method === "runtime.scan") continue;
    const guarded = stale.client?.methods?.[method] as typeof call;
    try {
      await guarded(conn, { runtimeId: "codex", code: "pasted-code-1234" });
      throw new Error("must refuse");
    } catch (e) {
      expect((e as RpcError).code).toBe(ErrorCode.ReauthRequired);
    }
  }
  expect(fetches).toBe(0);
  expect(executions).toBe(0);
});

test("Claude Code is off on a fresh Hub, only the owner can turn it on or off, the env var does nothing, and every change is audited (DF-49)", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "df49-enable-"));
  cleanups.push(() => rmDir(dataDir));
  const assembled = await assembleHub(
    testConfig({ dataDir, runtimeEnv: { BOKY_EXPERIMENTAL_CLAUDE_CODE: "1" } }),
    { logger: createLogger({ level: "silent", sink: () => {} }) },
  );
  cleanups.push(() => assembled.close());
  const { storage } = assembled;
  const [ownerId, memberId] = [newId("user"), newId("user")];
  for (const [id, role] of [
    [ownerId, "owner"],
    [memberId, "member"],
  ] as const)
    storage.users.create({
      id,
      displayName: role,
      role,
      createdAt: 1,
      disabled: false,
    });
  const manager = createRuntimeManager({ dataDir, env: {}, which: () => null });
  cleanups.push(() => manager.close());
  const handler = runtimeHandler(
    manager,
    storage,
    async () => [],
    () => 42,
  );
  const methods = handler.client?.methods ?? {};
  const enable = methods["runtime.enable"] as (
    conn: ClientConnection,
    params: { runtimeId: "claude-code"; enabled: boolean },
  ) => Promise<{ ok: boolean }>;
  const list = methods["runtime.list"] as (
    conn: ClientConnection,
    params: object,
  ) => Promise<{ runtimes: { id: string; enabled?: boolean }[] }>;
  const owner = { identity: { userId: ownerId } } as ClientConnection;
  const member = { identity: { userId: memberId } } as ClientConnection;
  const shown = async () =>
    (await list(owner, {})).runtimes.find((r) => r.id === "claude-code")
      ?.enabled;

  expect(storage.runtimeSettings.enabled("claude-code")).toBe(false);
  expect(await shown()).toBe(false);

  for (const enabled of [true, false])
    await expect(
      (async () => enable(member, { runtimeId: "claude-code", enabled }))(),
    ).rejects.toMatchObject({ code: ErrorCode.Forbidden });
  expect(storage.runtimeSettings.enabled("claude-code")).toBe(false);
  expect(storage.audit.list(memberId, { kind: "runtime.enable" })).toEqual([]);

  expect(
    await enable(owner, { runtimeId: "claude-code", enabled: true }),
  ).toEqual({ ok: true });
  expect(storage.runtimeSettings.enabled("claude-code")).toBe(true);
  expect(await shown()).toBe(true);
  await enable(owner, { runtimeId: "claude-code", enabled: false });
  expect(storage.runtimeSettings.enabled("claude-code")).toBe(false);
  expect(
    storage.audit
      .list(ownerId, { kind: "runtime.enable" })
      .map((e) => ({ detail: e.detail, status: e.status })),
  ).toEqual([
    {
      detail: { runtimeId: "claude-code", enabled: false },
      status: "finished",
    },
    { detail: { runtimeId: "claude-code", enabled: true }, status: "finished" },
  ]);
});

test("runtime.enable accepts only a managed runtime (Claude Code, Codex since DF-36) and a boolean, never a forged owner or another runtime", () => {
  const params = ClientToHub["runtime.enable"].params;
  expect(params.parse({ runtimeId: "codex", enabled: false })).toEqual({
    runtimeId: "codex",
    enabled: false,
  });
  for (const bad of [
    { runtimeId: "gemini", enabled: true },
    { runtimeId: "acp:custom", enabled: true },
    { runtimeId: "claude-code", enabled: "true" },
    { runtimeId: "claude-code", enabled: 1 },
    { runtimeId: "claude-code" },
  ])
    expect(params.safeParse(bad).success).toBe(false);
  expect(
    params.parse({ runtimeId: "claude-code", enabled: true, userId: "other" }),
  ).toEqual({ runtimeId: "claude-code", enabled: true });
});

test("runtime RPCs reject command, URL and path injection as runtime ids", () => {
  for (const runtimeId of [
    "../../etc",
    "codex; env",
    "/usr/bin/claude",
    "https://evil.test/payload",
    "acp:custom",
    "x".repeat(100000),
  ]) {
    expect(
      ClientToHub["runtime.install"].params.safeParse({ runtimeId }).success,
    ).toBe(false);
    expect(
      ClientToHub["runtime.cancel"].params.safeParse({ runtimeId }).success,
    ).toBe(false);
  }
  expect(
    ClientToHub["runtime.install"].params.parse({
      runtimeId: "codex",
      url: "https://evil.test/",
      command: "env",
      userId: "other",
    }),
  ).toEqual({ runtimeId: "codex" });
});

test("runtime downloads reject upstream names that resolve to private or metadata addresses before fetching", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "df33-egress-"));
  cleanups.push(() => rmDir(dataDir));
  for (const address of ["127.0.0.1", "10.0.0.1", "169.254.169.254", "::1"]) {
    let fetched = false;
    const manager = createRuntimeManager({
      dataDir,
      env: {},
      platform: "linux-x64",
      which: () => null,
      lookup: async () => [address],
      fetch: async () => {
        fetched = true;
        return new Response("must not fetch");
      },
    });
    await manager.install("codex");
    expect(fetched).toBe(false);
    expect(await manager.detect("codex")).toEqual({ status: "missing" });
    await manager.close();
  }
});

test("only a ready, signed-in harness can become the Approval brain; choosing it turns that harness on and is audited, null clears it, and the scan names no Hub default (DF-50, DF-60, OB-88, OB-89)", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "df50-default-"));
  cleanups.push(() => rmDir(dataDir));
  const assembled = await assembleHub(testConfig({ dataDir }), {
    logger: createLogger({ level: "silent", sink: () => {} }),
  });
  cleanups.push(() => assembled.close());
  const { storage } = assembled;
  const ownerId = newId("user");
  storage.users.create({
    id: ownerId,
    displayName: "Owner",
    role: "owner",
    createdAt: 1,
    disabled: false,
  });
  const manager = createRuntimeManager({ dataDir, env: {}, which: () => null });
  cleanups.push(() => manager.close());
  const ready: HarnessView = {
    id: "claude-code",
    found: "managed",
    path: "/data/claude",
    version: "2.1.300",
    tooOld: false,
    signIn: "signed-in",
    mode: "subscription",
    adapter: "ready",
  };
  let row = ready;
  const handler = runtimeHandler(
    manager,
    storage,
    async () => [row],
    () => 42,
  );
  // OB-89: the Hub default is gone; the Approval brain is the one Hub-wide brain left, and
  // it takes the same ready-harness check the default did.
  const brains = brainHandler({
    storage,
    scan: async () => [row],
    adapter: () => undefined,
    apiBrains: async () => [],
    now: () => 42,
  });
  const set = brains.client?.methods?.["brain.approval.set"] as (
    conn: ClientConnection,
    params: unknown,
  ) => Promise<unknown>;
  const choose = (
    conn: ClientConnection,
    { runtimeId }: { runtimeId: "claude-code" | "codex" | null },
  ) =>
    set(conn, {
      brain: runtimeId && { kind: "harness", runtimeId, accountId: "default" },
    });
  const methods = handler.client?.methods ?? {};
  const scan = methods["runtime.scan"] as (
    conn: ClientConnection,
    params: object,
  ) => Promise<Record<string, unknown>>;
  const owner = { identity: { userId: ownerId } } as ClientConnection;
  const chosen = () => {
    const b = storage.runtimeSettings.approvalBrainRef();
    return b?.kind === "harness" ? b.runtimeId : null;
  };

  for (const notReady of [
    { signIn: "signed-out" },
    { signIn: "refused", account: "work@corp.example" },
    { signIn: "unknown" },
    { tooOld: true },
    { found: "none" },
    { adapter: "coming-soon" },
  ] as const) {
    row = { ...ready, ...notReady };
    await expect(
      choose(owner, { runtimeId: "claude-code" }),
    ).rejects.toMatchObject({ code: ErrorCode.Conflict });
  }
  expect(chosen()).toBeNull();
  expect(storage.runtimeSettings.enabled("claude-code")).toBe(false);
  expect(storage.audit.list(ownerId, { kind: "brain.approval" })).toEqual([]);
  expect(await scan(owner, {})).not.toHaveProperty("defaultBrain");

  row = ready;
  expect(await choose(owner, { runtimeId: "claude-code" })).toEqual({
    brain: { kind: "harness", runtimeId: "claude-code", accountId: "default" },
  });
  expect(chosen()).toBe("claude-code");
  expect(storage.runtimeSettings.enabled("claude-code")).toBe(true);
  const scanned = await scan(owner, {});
  expect(scanned).not.toHaveProperty("defaultBrain");
  expect(scanned).not.toHaveProperty("defaultAccountId");
  await choose(owner, { runtimeId: null });
  expect(chosen()).toBeNull();
  expect(
    storage.audit
      .list(ownerId, { kind: "brain.approval" })
      .map((e) => e.detail),
  ).toEqual([{ brain: null }, { brain: "harness:claude-code:default" }]);
  // DF-36: Codex follows the same rule, and choosing it turns Codex on, not Claude Code.
  storage.runtimeSettings.setEnabled("claude-code", false);
  row = { ...ready, id: "codex", signIn: "signed-out" };
  await expect(choose(owner, { runtimeId: "codex" })).rejects.toMatchObject({
    code: ErrorCode.Conflict,
  });
  expect(storage.runtimeSettings.enabled("codex")).toBe(false);
  row = { ...ready, id: "codex" };
  await choose(owner, { runtimeId: "codex" });
  expect(chosen()).toBe("codex");
  expect(storage.runtimeSettings.enabled("codex")).toBe(true);
  expect(storage.runtimeSettings.enabled("claude-code")).toBe(false);
  for (const runtimeId of ["gemini", "acp:custom"])
    await expect(
      set(owner, {
        brain: { kind: "harness", runtimeId, accountId: "default" },
      }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
  for (const bad of [
    { kind: "harness", runtimeId: "/usr/bin/claude", accountId: "default" },
    { kind: "harness", runtimeId: "codex", accountId: "../../home" },
    // DF-60: a DF-32 `runtime` brain must name its account.
    { kind: "runtime", runtimeId: "codex" },
    { kind: "harness", runtimeId: "codex" },
  ])
    expect(
      ClientToHub["brain.approval.set"].params.safeParse({ brain: bad })
        .success,
    ).toBe(false);
  expect(chosen()).toBe("codex");
});

test("an owner whose sign-in is older than ten minutes can scan, list and change brains on an active session; an ended session changes nothing (DF-55)", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "df55-stale-"));
  cleanups.push(() => rmDir(dataDir));
  const clock = { t: 1_000_000 };
  const logger = createLogger({ level: "silent", sink: () => {} });
  const assembled = await assembleHub(testConfig({ dataDir }), { logger });
  cleanups.push(() => assembled.close());
  const { storage } = assembled;
  const ownerId = newId("user");
  storage.users.create({
    id: ownerId,
    displayName: "Owner",
    role: "owner",
    createdAt: 1,
    disabled: false,
  });
  // The real session rules (`trustedSession` liveness), on a clock the test moves.
  const accounts = createAccounts({
    db: storage.db,
    vault: {
      put: () => {
        throw new Error("unused");
      },
      get: () => null,
      delete: () => false,
    },
    logger,
    ownerId,
    now: () => clock.t,
  });
  const session = accounts.digestOf(accounts.startSession(ownerId, null));
  const manager = createRuntimeManager({ dataDir, env: {}, which: () => null });
  cleanups.push(() => manager.close());
  let scans = 0;
  const handler = requireRecentAuth(
    runtimeHandler(
      manager,
      storage,
      async () => {
        scans++;
        return [];
      },
      () => clock.t,
    ),
    {
      recent: accounts.recentAuth,
      trusted: accounts.trustedSession,
      claimed: () => true,
    },
  );
  const methods = handler.client?.methods ?? {};
  const rpc = (method: string, params: object) =>
    Promise.resolve().then(() =>
      (methods as Record<string, (c: ClientConnection, p: object) => unknown>)[
        method
      ]?.(owner, params),
    );
  const owner = {
    identity: { userId: ownerId, session },
  } as unknown as ClientConnection;

  clock.t += REAUTH_MS + 60_000;
  expect(accounts.recentAuth(session)).toBe(false);
  expect(await rpc("runtime.scan", {})).toEqual({ harnesses: [] });
  expect(scans).toBe(1);
  const list = (await rpc("runtime.list", {})) as {
    runtimes: { id: string }[];
  };
  expect(list.runtimes.map((r) => r.id).sort()).toEqual([
    "antigravity",
    "claude-code",
    "codex",
    "commandcode",
    "grok",
    "opencode",
  ]);
  // An active session is enough for a change: no recent sign-in (2026-12-16).
  for (const runtimeId of ["claude-code", "grok"] as const) {
    const code = await rpc("runtime.enable", { runtimeId, enabled: true }).then(
      () => undefined,
      (e: unknown) => (e as { code?: number }).code,
    );
    expect([runtimeId, code]).not.toEqual([
      runtimeId,
      ErrorCode.ReauthRequired,
    ]);
  }

  // Idle past the session's own limit: the session has ended, and every change is refused.
  const auditBefore = storage.audit.list(ownerId, {}).length;
  const enabledBefore = ["claude-code", "grok", "antigravity"].map((id) =>
    storage.runtimeSettings.enabled(id as "claude-code"),
  );
  clock.t += SESSION_IDLE_MS + 60_000;
  for (const [method, params] of [
    ["runtime.install", { runtimeId: "claude-code" }],
    ["runtime.install", { runtimeId: "antigravity" }],
    ["runtime.check", {}],
    ["runtime.enable", { runtimeId: "claude-code", enabled: false }],
    ["runtime.login.start", { runtimeId: "claude-code" }],
    // OB-11: Grok's switch and sign-in are changes too.
    ["runtime.enable", { runtimeId: "grok", enabled: false }],
    ["runtime.login.start", { runtimeId: "grok" }],
    ["runtime.enable", { runtimeId: "antigravity", enabled: true }],
    ["runtime.login.start", { runtimeId: "antigravity" }],
  ] as const)
    await expect(rpc(method, params)).rejects.toMatchObject({
      code: ErrorCode.ReauthRequired,
    });
  expect(storage.audit.list(ownerId, {})).toHaveLength(auditBefore);
  expect(
    ["claude-code", "grok", "antigravity"].map((id) =>
      storage.runtimeSettings.enabled(id as "claude-code"),
    ),
  ).toEqual(enabledBefore);
});

// A registration smoke test only: the run stops at the bot's missing runtime folders before it
// reaches the adapter, so it does not prove the experimental-off refusal (TASKS.md DF-36).
test("registration smoke test: production registers the Codex brain, so an owner's Codex bot never fails as an unregistered runtime, and the switch stays off (DF-36)", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "df36-assemble-"));
  cleanups.push(() => rmDir(dataDir));
  const assembled = await assembleHub(testConfig({ dataDir }), {
    logger: createLogger({ level: "silent", sink: () => {} }),
  });
  cleanups.push(() => assembled.close());
  const { storage, agent } = assembled;
  const ownerId = newId("user");
  storage.users.create({
    id: ownerId,
    displayName: "Owner",
    role: "owner",
    createdAt: 1,
    disabled: false,
  });
  const bot = storage.bots.create(ownerId, {
    id: newId("bot"),
    name: "Coder",
    avatar: "preset:boss",
    instructions: "",
    allowedDevices: "all",
    createdAt: 1,
    updatedAt: 1,
    brain: { kind: "harness", runtimeId: "codex", accountId: "default" },
  });
  const sent = await agent.send(ownerId, { botId: bot.id, text: "hello" });
  const run = await sent.done;
  expect(run.status).toBe("failed");
  // An unregistered runtime fails as "not installed" before any adapter is asked.
  expect(run.error?.message).not.toContain("not installed on this Hub");
  expect(storage.runtimeSettings.enabled("codex")).toBe(false);
});
