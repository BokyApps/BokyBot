/** DF-58: real offline CLI children, account RPCs, runtime turns and migration. */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type BotBrain,
  ClientToHub,
  ErrorCode,
  type ManagedRuntimeId,
  newId,
  type RuntimeLogin,
  type UserId,
} from "@bokybot/protocol";
import { requireRecentAuth } from "../../packages/hub/src/accounts/index.ts";
import { createAgentLoop } from "../../packages/hub/src/agent/loop.ts";
import { botManager } from "../../packages/hub/src/bots/manage.ts";
import type { ClientConnection } from "../../packages/hub/src/connection.ts";
import { createLogger, silentLogger } from "../../packages/hub/src/log.ts";
import {
  accountDirs,
  createAccountHome,
  deleteAccountHome,
} from "../../packages/hub/src/runtimes/account-home.ts";
import { runtimeAccountHandler } from "../../packages/hub/src/runtimes/accounts.ts";
import { brainHandler } from "../../packages/hub/src/runtimes/brains.ts";
import { claudeCodeRuntime } from "../../packages/hub/src/runtimes/claude-code.ts";
import { codexRuntime } from "../../packages/hub/src/runtimes/codex.ts";
import { runtimeHandler } from "../../packages/hub/src/runtimes/handler.ts";
import { runtimeRegistry } from "../../packages/hub/src/runtimes/index.ts";
import { runtimeLimits } from "../../packages/hub/src/runtimes/limits.ts";
import { runtimeLogin } from "../../packages/hub/src/runtimes/login.ts";
import {
  createRuntimeManager,
  unlockTree,
} from "../../packages/hub/src/runtimes/manager.ts";
import { harnessScanner } from "../../packages/hub/src/runtimes/scan.ts";
import {
  MIGRATIONS,
  migrate,
  openStorage,
} from "../../packages/hub/src/storage/index.ts";
import { runtimeSessionsRepo } from "../../packages/hub/src/storage/runtime-sessions.ts";
import { createEventStream } from "../../packages/hub/src/stream/index.ts";
import { seedTenant, T0 } from "../../packages/hub/testing/storage/testing.ts";

const cleanup: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
const rootDir = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "df58-")));
  cleanup.push(async () => {
    await unlockTree(root);
    rmSync(root, { recursive: true, force: true });
  });
  return root;
};
const rows = (file: string): Record<string, unknown>[] =>
  readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((s) => JSON.parse(s));

function setup() {
  const root = rootDir();
  const dataDir = join(root, "data");
  const bin = join(root, "bin");
  mkdirSync(bin);
  const fixture = resolve(import.meta.dir, "../e2e/fakes/accounts.ts");
  for (const [name, runtimeId] of [
    ["claude", "claude-code"],
    ["codex", "codex"],
  ] as const) {
    writeFileSync(
      join(bin, name),
      `#!/bin/sh\nexec '${process.execPath}' '${fixture}' '${name}' "$@"\n`,
      { mode: 0o755 },
    );
    const dirs = accountDirs(dataDir, runtimeId);
    mkdirSync(dirs.home, { recursive: true });
    mkdirSync(dirs.shellHome, { recursive: true });
    writeFileSync(
      join(dirs.home, "status.json"),
      JSON.stringify({ email: "a@example.com" }),
    );
  }
  symlinkSync(process.execPath, join(bin, "bun"));
  writeFileSync(join(bin, "bwrap"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const storage = openStorage({ dir: dataDir, now: () => T0 });
  cleanup.push(() => storage.close());
  const owner = seedTenant(storage, "owner", "owner");
  const member = seedTenant(storage, "member", "member");
  const env = {
    PATH: bin,
    HOME: join(root, "operator"),
    CLAUDE_CONFIG_DIR: "/stray/a",
    CODEX_HOME: "/stray/b",
    ANTHROPIC_API_KEY: "stray-credential",
  };
  const denyAccounts = ["denied@example.com"];
  const scanner = harnessScanner({
    dataDir,
    env,
    managed: async (id) => ({
      path: join(bin, id === "claude-code" ? "claude" : "codex"),
      version: id === "codex" ? "0.164.0" : "2.1.300",
    }),
    systemDirs: [],
    claudeAuth: () => ({ mode: "subscription" }),
    denyAccounts,
    timeoutMs: 1500,
    accounts: (id) => storage.runtimeAccounts.list(id),
    accountStatus: (id, accountId, email) =>
      storage.runtimeAccounts.status(id, accountId, email),
  });
  const scan = scanner.scan;
  const events: RuntimeLogin[] = [];
  const logs: string[] = [];
  const login = runtimeLogin({
    dataDir,
    env,
    scan,
    invalidate: scanner.invalidate,
    publish: (_u, e) => events.push(e),
    accountExists: (id, a) => !!storage.runtimeAccounts.get(id, a),
    timeoutMs: 4000,
    logger: createLogger({ level: "debug", sink: (line) => logs.push(line) }),
  });
  cleanup.push(() => login.close());
  const opts = {
    dataDir,
    env,
    auth: () => ({ mode: "subscription" as const }),
    enabled: () => true,
    ownerOnly: () => true,
    denyAccounts,
    logger: silentLogger,
  };
  const claude = claudeCodeRuntime({
    ...opts,
    accountExists: (a) => !!storage.runtimeAccounts.get("claude-code", a),
    detect: async () => ({
      status: "system",
      path: join(bin, "claude"),
      version: "2.1.300",
    }),
  });
  const codex = codexRuntime({
    ...opts,
    accountExists: (a) => !!storage.runtimeAccounts.get("codex", a),
    detect: async () => ({
      status: "system",
      path: join(bin, "codex"),
      version: "0.164.0",
    }),
  });
  const stream = createEventStream({ storage, logger: silentLogger });
  const bots = botManager({
    storage,
    stream,
    toolNames: () => new Set(),
    skillNames: () => new Set(),
    isOwner: (u) => u === owner.user.id,
    stepUp: () => {},
    accountReady: async (id, accountId) =>
      !!(await scan())
        .find((h) => h.id === id)
        ?.accounts?.some((a) => a.id === accountId && a.ready && !a.refused),
  });
  const accounts = runtimeAccountHandler({
    storage,
    dataDir,
    scan,
    invalidate: scanner.invalidate,
    login,
    now: () => T0,
  });
  const brains = brainHandler({
    storage,
    scan,
    adapter: (id) => (id === "codex" ? codex : claude),
    apiBrains: async () => [],
  });
  const runtime = runtimeHandler(
    createRuntimeManager({
      dataDir,
      env,
      logger: silentLogger,
      onChange: scanner.invalidate,
    }),
    storage,
    scan,
    () => T0,
    login,
    scanner.invalidate,
  );
  const methods = {
    ...accounts.client?.methods,
    ...brains.client?.methods,
    ...runtime.client?.methods,
    ...bots.client?.methods,
  };
  const conn = (userId: UserId) =>
    ({ identity: { role: "client", userId } }) as unknown as ClientConnection;
  const call = async <M extends keyof typeof ClientToHub>(
    method: M,
    params: unknown,
    userId = owner.user.id,
  ) => {
    const fn = methods[method as keyof typeof methods] as unknown as (
      c: ClientConnection,
      p: unknown,
    ) => unknown;
    return ClientToHub[method].result.parse(
      await fn(conn(userId), ClientToHub[method].params.parse(params)),
    ) as ReturnType<(typeof ClientToHub)[M]["result"]["parse"]>;
  };
  const until = async (
    accountId: string,
    state: RuntimeLogin["state"] | "paste",
  ) => {
    for (let n = 0; n < 200; n++) {
      const last = events.findLast(
        (e) => (e.accountId ?? "default") === accountId,
      );
      if (state === "paste" ? last?.paste : last?.state === state) return last;
      await Bun.sleep(10);
    }
    throw new Error("login fixture did not finish");
  };
  const add = async (id: ManagedRuntimeId = "claude-code") => {
    const r = await call("runtime.account.add", { runtimeId: id });
    if (id === "claude-code") {
      await until(r.accountId, "paste");
      await call("runtime.login.submit", {
        runtimeId: id,
        accountId: r.accountId,
        code: "allow",
      });
      await until(r.accountId, "signed-in");
    } else {
      // Codex device auth uses its browser in production; complete the offline CLI fixture through the terminal.
      for (
        let n = 0;
        n < 100 &&
        !events.findLast((e) => e.accountId === r.accountId)?.deviceCode;
        n++
      )
        await Bun.sleep(10);
      login.submit(id, "allow", r.accountId, owner.user.id);
      await until(r.accountId, "signed-in");
    }
    return r.accountId;
  };
  const agent = createAgentLoop({
    storage,
    stream,
    logger: silentLogger,
    tools: [],
    hubTools: [],
    provider: () => null,
    authorize: () => ({ decision: "deny", reason: "no tools" }),
    devices: () => ({
      handles: [],
      online: [],
      prompt: () => "",
      resolve: () => null,
    }),
    router: {
      call: async () => {
        throw new Error("no node calls");
      },
    },
    runtimes: {
      registry: runtimeRegistry([claude, codex]),
      dataDir,
      folders: (_u, b) => {
        const cwd = join(root, "workspaces", b.id);
        mkdirSync(cwd, { recursive: true });
        return { cwd, roots: [cwd] };
      },
    },
  });
  const turn = async (botId: typeof owner.bot.id) => {
    const cnv = storage.conversations.create(owner.user.id, {
      id: newId("conversation"),
      botId,
      title: "turn",
      createdAt: T0,
      updatedAt: T0,
    });
    const sent = await agent.send(owner.user.id, {
      conversationId: cnv.id,
      text: "hello",
    });
    return { run: await sent.done, cnv };
  };
  return {
    storage,
    owner,
    member,
    dataDir,
    root,
    scan,
    invalidate: scanner.invalidate,
    call,
    add,
    until,
    login,
    events,
    logs,
    turn,
    methods,
    conn,
  };
}

test("two bots on separate Claude accounts spawn turns with only their own homes and the second CLI never touches the first home's canary", async () => {
  const h = setup();
  const b = await h.add();
  const aHome = accountDirs(h.dataDir, "claude-code").home;
  const bHome = accountDirs(h.dataDir, "claude-code", b).home;
  const canary = join(aHome, "credential-canary");
  writeFileSync(canary, "account-A-private");
  expect(statSync(bHome).mode & 0o777).toBe(0o700);
  expect(h.storage.runtimeAccounts.list("claude-code")).toHaveLength(2);
  const second = h.storage.bots.create(h.owner.user.id, {
    id: newId("bot"),
    name: "Second",
    avatar: h.owner.bot.avatar,
    allowedDevices: "all",
    instructions: "",
    createdAt: T0,
    updatedAt: T0,
  });
  for (const [botId, accountId] of [
    [h.owner.bot.id, "default"],
    [second.id, b],
  ] as const) {
    await h.call("bot.update", {
      botId,
      brain: { kind: "harness", runtimeId: "claude-code", accountId },
    });
    const { run, cnv } = await h.turn(botId);
    expect(run.status).toBe("succeeded");
    expect(
      h.storage.runtimeSessions.get(
        h.owner.user.id,
        cnv.id,
        `claude-code:${accountId}:${botId}`,
      ),
    ).toBeTruthy();
    const home = accountDirs(h.dataDir, "claude-code", accountId).home;
    const process = rows(join(home, "processes.jsonl")).findLast((r) =>
      (r.args as string[]).includes("--output-format"),
    );
    expect(process?.CLAUDE_CONFIG_DIR).toBe(home);
    expect(process?.CODEX_HOME).toBeUndefined();
    expect(process?.HOME).toBe(
      accountDirs(h.dataDir, "claude-code", accountId).shellHome,
    );
  }
  expect(readFileSync(canary, "utf8")).toBe("account-A-private");
  const touches = rows(join(bHome, "touches.jsonl"));
  expect(touches.some((r) => r.op === "read")).toBe(true);
  for (const r of touches)
    expect(String(r.path).startsWith(`${bHome}/`)).toBe(true);
  expect(JSON.stringify(rows(join(bHome, "processes.jsonl")))).not.toContain(
    aHome,
  );
  expect(h.logs.join("\n")).not.toContain("credential-canary-DF58-never-log");
  const brains = await h.call("brain.list", {});
  expect(
    brains.brains
      .filter(
        (r) => r.ref.kind === "harness" && r.ref.runtimeId === "claude-code",
      )
      .map((r) => r.id),
  ).toEqual(
    expect.arrayContaining([
      "harness:claude-code:default",
      `harness:claude-code:${b}`,
    ]),
  );
}, 15000);

test("two Codex accounts spawn each turn with its own CODEX_HOME and no Claude home", async () => {
  const h = setup();
  const b = await h.add("codex");
  for (const accountId of ["default", b]) {
    await h.call("bot.update", {
      botId: h.owner.bot.id,
      brain: { kind: "harness", runtimeId: "codex", accountId },
    });
    expect((await h.turn(h.owner.bot.id)).run.status).toBe("succeeded");
    const home = accountDirs(h.dataDir, "codex", accountId).home;
    const children = rows(join(home, "processes.jsonl")).filter((r) =>
      (r.args as string[]).includes("app-server"),
    );
    expect(children.length).toBeGreaterThan(0);
    for (const child of children) {
      expect(child.CODEX_HOME).toBe(home);
      expect(child.HOME).toBe(home);
      expect(child.CLAUDE_CONFIG_DIR).toBeUndefined();
    }
  }
}, 15000);

test("removal requires a preview, logs out only that account, moves its bots, keeps the stale Approval brain (OB-88 fails closed), and deletes only its home", async () => {
  const h = setup();
  const b = await h.add();
  const params = { runtimeId: "claude-code" as const, accountId: b };
  await h.call("bot.update", {
    botId: h.owner.bot.id,
    brain: { kind: "harness", ...params },
  });
  await h.call("brain.approval.set", { brain: { kind: "harness", ...params } });
  const aHome = accountDirs(h.dataDir, "claude-code").home;
  const bHome = accountDirs(h.dataDir, "claude-code", b).home;
  await expect(
    h.call("runtime.account.remove", { ...params, confirm: true }),
  ).rejects.toMatchObject({ code: ErrorCode.Conflict });
  const preview = await h.call("runtime.account.remove", params);
  expect(preview).toEqual({
    removed: false,
    bots: [{ id: h.owner.bot.id, name: h.owner.bot.name }],
  });
  expect(existsSync(bHome)).toBe(true);
  expect(
    h.storage.bots.get(h.owner.user.id, h.owner.bot.id)?.brain,
  ).toMatchObject({ accountId: b });
  expect(
    await h.call("runtime.account.remove", { ...params, confirm: true }),
  ).toMatchObject({ removed: true, bots: preview.bots });
  expect(existsSync(bHome)).toBe(false);
  expect(existsSync(aHome)).toBe(true);
  expect(JSON.parse(readFileSync(join(aHome, "status.json"), "utf8"))).toEqual({
    email: "a@example.com",
  });
  expect(h.storage.bots.get(h.owner.user.id, h.owner.bot.id)?.brain).toEqual({
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "default",
  });
  // OB-88: the removed account stays selected for approvals, so judging fails closed to
  // a person until the owner picks another Approval brain; it never moves silently.
  expect(h.storage.runtimeSettings.approvalBrainRef()).toMatchObject({
    accountId: b,
  });
  await expect(
    h.call("runtime.account.remove", {
      runtimeId: "claude-code",
      accountId: "default",
    }),
  ).rejects.toMatchObject({ code: ErrorCode.Conflict });
}, 15000);

test("removal leaves a bot with no brain when the harness's first account is not usable: no Hub default to borrow (OB-89)", async () => {
  const h = setup();
  const b = await h.add();
  await h.call("bot.update", {
    botId: h.owner.bot.id,
    brain: { kind: "harness", runtimeId: "claude-code", accountId: b },
  });
  rmSync(join(accountDirs(h.dataDir, "claude-code").home, "status.json"));
  // OB-58: a change made outside the Hub is not in its cached scan.
  h.invalidate();
  const p = { runtimeId: "claude-code" as const, accountId: b };
  await h.call("runtime.account.remove", p);
  await h.call("runtime.account.remove", { ...p, confirm: true });
  const bot = h.storage.bots.get(h.owner.user.id, h.owner.bot.id);
  expect(bot?.brain).toEqual({ kind: "api" });
  expect(bot?.model).toBeUndefined();
  // It answers "pick a brain" rather than running on some other account or model.
  expect((await h.turn(h.owner.bot.id)).run.error?.code).toBe("no_model");
}, 15000);

test.each([true, false])(
  "removal previews the bots on the account, archived ones too, never a bot with no brain, clears their sessions, and moves them (first account ready: %s)",
  async (firstReady) => {
    const h = setup();
    const accountId = await h.add();
    const params = { runtimeId: "claude-code" as const, accountId };
    const brain = { kind: "harness" as const, ...params };
    h.storage.bots.update(h.owner.user.id, h.owner.bot.id, { brain });
    const brainless = h.storage.bots.create(h.owner.user.id, {
      ...h.owner.bot,
      id: newId("bot"),
      name: "No brain",
      brain: { kind: "api" },
    });
    const { run, cnv } = await h.turn(h.owner.bot.id);
    expect(run.status).toBe("succeeded");
    const oldKey = `claude-code:${accountId}:${h.owner.bot.id}`;
    expect(
      h.storage.runtimeSessions.get(h.owner.user.id, cnv.id, oldKey),
    ).toBeTruthy();
    const staleKey = `claude-code:default:${h.owner.bot.id}`;
    h.storage.runtimeSessions.put(
      h.owner.user.id,
      cnv.id,
      staleKey,
      "stale-first-account-session",
    );
    const archived = h.storage.bots.create(h.owner.user.id, {
      ...h.owner.bot,
      id: newId("bot"),
      name: "Archived bot on the account",
      brain,
      archivedAt: T0,
    });
    const explicitApi = h.storage.bots.create(h.owner.user.id, {
      ...h.owner.bot,
      id: newId("bot"),
      name: "Explicit API bot",
      brain: { kind: "api" },
      model: { providerId: h.owner.provider.id, model: "m1" },
    });
    const unrelatedKey = `codex:default:${explicitApi.id}`;
    h.storage.runtimeSessions.put(
      h.owner.user.id,
      cnv.id,
      unrelatedKey,
      "unrelated-session",
    );
    const firstHome = accountDirs(h.dataDir, "claude-code").home;
    if (!firstReady) {
      rmSync(join(firstHome, "status.json"));
      // OB-58: a change made outside the Hub is not in its cached scan.
      h.invalidate();
    }
    const preview = await h.call("runtime.account.remove", params);
    expect(preview.removed).toBe(false);
    expect(preview.bots).toHaveLength(2);
    expect(preview.bots).toEqual(
      expect.arrayContaining([
        { id: h.owner.bot.id, name: h.owner.bot.name },
        { id: archived.id, name: archived.name },
      ]),
    );
    expect(
      await h.call("runtime.account.remove", { ...params, confirm: true }),
    ).toEqual({ bots: preview.bots, removed: true });
    const moved: BotBrain = firstReady
      ? { kind: "harness", runtimeId: "claude-code", accountId: "default" }
      : { kind: "api" };
    for (const id of [h.owner.bot.id, archived.id])
      expect(h.storage.bots.get(h.owner.user.id, id)?.brain).toEqual(moved);
    expect(h.storage.bots.get(h.owner.user.id, brainless.id)?.brain).toEqual({
      kind: "api",
    });
    for (const key of [oldKey, staleKey])
      expect(
        h.storage.runtimeSessions.get(h.owner.user.id, cnv.id, key),
      ).toBeNull();
    expect(
      h.storage.runtimeSessions.get(h.owner.user.id, cnv.id, unrelatedKey),
    ).toBe("unrelated-session");
    expect(
      existsSync(accountDirs(h.dataDir, "claude-code", accountId).home),
    ).toBe(false);
    expect(existsSync(firstHome)).toBe(true);
  },
  15000,
);

test.each(["before confirmation", "during logout"])(
  "removal requires a fresh preview when a bot moves onto the account %s",
  async (when) => {
    const h = setup();
    const accountId = await h.add();
    const params = { runtimeId: "claude-code" as const, accountId };
    const preview = await h.call("runtime.account.remove", params);
    expect(preview).toEqual({ bots: [], removed: false });
    const chooseAccount = () =>
      h.storage.bots.update(h.owner.user.id, h.owner.bot.id, {
        brain: { kind: "harness", ...params },
      });
    if (when === "before confirmation") chooseAccount();
    else {
      const signOut = h.login.signOut;
      h.login.signOut = async (...args) => {
        await signOut(...args);
        chooseAccount();
      };
    }
    await expect(
      h.call("runtime.account.remove", { ...params, confirm: true }),
    ).rejects.toMatchObject({ code: ErrorCode.Conflict });
    expect(
      h.storage.runtimeAccounts.get("claude-code", accountId),
    ).toBeTruthy();
    expect(
      existsSync(accountDirs(h.dataDir, "claude-code", accountId).home),
    ).toBe(true);
  },
  15000,
);

test("path traversal, a supplied home, symlinked homes and a sixth account are refused", async () => {
  const h = setup();
  for (const accountId of ["../default", "a/b", "a..b", "/tmp/escape", "a_b"]) {
    for (const method of [
      "runtime.login.start",
      "runtime.login.signOut",
      "runtime.account.remove",
      "runtime.account.rename",
    ] as const)
      await expect(
        h.call(method, { runtimeId: "claude-code", accountId, label: "x" }),
      ).rejects.toThrow();
  }
  await expect(
    h.call("runtime.account.add", {
      runtimeId: "claude-code",
      home: "/tmp/client-home",
    }),
  ).rejects.toThrow();
  const b = await h.add();
  const bHome = accountDirs(h.dataDir, "claude-code", b).home;
  const bShell = accountDirs(h.dataDir, "claude-code", b).shellHome;
  rmSync(bShell, { recursive: true });
  symlinkSync(accountDirs(h.dataDir, "claude-code").shellHome, bShell);
  await expect(
    h.call("runtime.login.start", { runtimeId: "claude-code", accountId: b }),
  ).rejects.toThrow();
  rmSync(bShell);
  mkdirSync(bShell, { mode: 0o700 });
  rmSync(bHome, { recursive: true });
  symlinkSync(accountDirs(h.dataDir, "claude-code").home, bHome);
  await expect(
    deleteAccountHome(h.dataDir, "claude-code", b),
  ).rejects.toThrow();
  await expect(
    h.call("runtime.login.start", { runtimeId: "claude-code", accountId: b }),
  ).rejects.toThrow();
  for (const id of ["a-test2", "a-test3", "a-test4"]) {
    await createAccountHome(h.dataDir, "claude-code", id);
    h.storage.runtimeAccounts.add("claude-code", id, T0);
  }
  expect(h.storage.runtimeAccounts.list("claude-code")).toHaveLength(5);
  await expect(
    h.call("runtime.account.add", { runtimeId: "claude-code" }),
  ).rejects.toMatchObject({ code: ErrorCode.Conflict });
}, 15000);

test.each(["claude-code", "codex"] as const)(
  "the %s deny list is applied to each account and rejected by bot.update and brain.approval.set, while explicit Sign out works",
  async (runtimeId) => {
    const h = setup();
    const b = await h.add(runtimeId);
    const home = accountDirs(h.dataDir, runtimeId, b).home;
    writeFileSync(
      join(home, "status.json"),
      JSON.stringify({ email: "Denied@example.com" }),
    );
    // OB-58: the CLI's own state changed outside the Hub; drop its cached scan.
    h.invalidate();
    const list = await h.call("runtime.account.list", {
      runtimeId: runtimeId,
    });
    expect(list.accounts.find((a) => a.id === b)).toMatchObject({
      refused: true,
      ready: false,
      signIn: "refused",
    });
    const brain = {
      kind: "harness" as const,
      runtimeId: runtimeId,
      accountId: b,
    };
    await expect(h.call("brain.approval.set", { brain })).rejects.toThrow();
    await expect(
      h.call("bot.update", { botId: h.owner.bot.id, brain }),
    ).rejects.toThrow();
    await expect(
      h.call("bot.update", {
        botId: h.owner.bot.id,
        brain: { ...brain, accountId: "unknown" },
      }),
    ).rejects.toThrow();
    await expect(
      h.call("brain.approval.set", {
        brain: { ...brain, accountId: "unknown" },
      }),
    ).rejects.toThrow();
    h.storage.bots.update(h.owner.user.id, h.owner.bot.id, { brain });
    expect((await h.turn(h.owner.bot.id)).run.error?.message).toContain(
      "refused",
    );
    expect(h.storage.bots.get(h.owner.user.id, h.owner.bot.id)?.brain).toEqual(
      brain,
    );
    await h.call("runtime.login.signOut", {
      runtimeId: runtimeId,
      accountId: b,
    });
    expect(existsSync(join(home, "status.json"))).toBe(false);
    expect(
      existsSync(join(accountDirs(h.dataDir, runtimeId).home, "status.json")),
    ).toBe(true);
  },
  15000,
);

test("unknown or removed runtime accounts fail clearly without picking a signed-in neighbour", async () => {
  const h = setup();
  h.storage.bots.update(h.owner.user.id, h.owner.bot.id, {
    brain: { kind: "harness", runtimeId: "claude-code", accountId: "removed" },
  });
  const { run } = await h.turn(h.owner.bot.id);
  expect(run.status).toBe("failed");
  expect(run.error?.message).toContain("account not found");
  expect(
    h.storage.bots.get(h.owner.user.id, h.owner.bot.id)?.brain,
  ).toMatchObject({ accountId: "removed" });
});

test("limited accounts wait on themselves and never rotate to another account", async () => {
  const limits = runtimeLimits({ now: () => T0 });
  limits.hit("claude-code", T0 + 1000, "a-one");
  expect(limits.until("claude-code", "a-one")).toBe(T0 + 1000);
  expect(limits.until("claude-code", "a-two")).toBeUndefined();
  expect(limits.until("claude-code", "default")).toBeUndefined();
  const abort = new AbortController();
  abort.abort();
  await limits.wait("claude-code", abort.signal, "a-one");
  expect(limits.until("claude-code", "a-one")).toBe(T0 + 1000);
});

test("a member never reads or changes the Hub owner's accounts, and credential changes require a live session", async () => {
  const h = setup();
  const memberId = h.member.user.id;
  await createAccountHome(h.dataDir, "claude-code", "a-owners");
  h.storage.runtimeAccounts.add("claude-code", "a-owners", T0, h.owner.user.id);
  h.invalidate();
  expect(
    (
      await h.call(
        "runtime.account.list",
        { runtimeId: "claude-code" },
        memberId,
      )
    ).accounts,
  ).toEqual([]);
  const scanned = JSON.stringify(await h.call("runtime.scan", {}, memberId));
  for (const secret of ["a@example.com", "a-owners", h.dataDir])
    expect(scanned).not.toContain(secret);
  // Off on this Hub: a member can't turn it on by adding an account.
  await expect(
    h.call("runtime.account.add", { runtimeId: "claude-code" }, memberId),
  ).rejects.toMatchObject({ code: ErrorCode.Conflict });
  expect(h.storage.runtimeSettings.enabled("claude-code")).toBe(false);
  for (const [accountId, code] of [
    ["default", ErrorCode.Forbidden],
    ["a-owners", ErrorCode.NotFound],
    ["a-unknown", ErrorCode.NotFound],
  ] as const)
    for (const method of [
      "runtime.account.rename",
      "runtime.login.start",
      "runtime.login.signOut",
    ] as const)
      await expect(
        h.call(
          method,
          { runtimeId: "claude-code", accountId, label: "Mine" },
          memberId,
        ),
      ).rejects.toMatchObject({ code });
  await expect(
    h.call(
      "runtime.account.remove",
      { runtimeId: "claude-code", accountId: "a-owners", confirm: true },
      memberId,
    ),
  ).rejects.toMatchObject({ code: ErrorCode.NotFound });
  expect(
    existsSync(accountDirs(h.dataDir, "claude-code", "a-owners").home),
  ).toBe(true);
  const wrapped = requireRecentAuth(
    { client: { methods: h.methods } },
    { claimed: () => true, recent: () => false, trusted: () => false },
  );
  for (const method of [
    "runtime.account.add",
    "runtime.account.rename",
    "runtime.account.remove",
    "runtime.login.start",
    "runtime.login.signOut",
  ] as const) {
    const fn = wrapped.client?.methods?.[method] as (
      c: ClientConnection,
      p: unknown,
    ) => unknown;
    expect(() => fn(h.conn(h.owner.user.id), {})).toThrow();
  }
});

test("the versioned migration rekeys old sessions to default in a temp database without moving an existing home", () => {
  const root = rootDir();
  const dbPath = join(root, "hub.sqlite");
  const db = new Database(dbPath);
  db.exec("PRAGMA foreign_keys = ON");
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version < 73),
  );
  // Seed the actual pre-v73 schema. Today's tenant helper needs newer columns and tables.
  const user = newId("user");
  const bot = newId("bot");
  const conversation = newId("conversation");
  db.query(
    "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES (?, 'Owner', 'owner', 1, 0)",
  ).run(user);
  db.query(`INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at)
    VALUES (?, ?, 'Boss', 'preset:boss', '', '[]', '[]', '"all"', 'personal', 1, 2)`).run(
    bot,
    user,
  );
  db.query(
    "INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at) VALUES (?, ?, ?, 'Chat', 1, 2)",
  ).run(conversation, user, bot);
  const sessions = runtimeSessionsRepo(db);
  const key = `claude-code:${bot}`;
  sessions.put(user, conversation, key, "original-session");
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version <= 73),
  );
  expect(sessions.get(user, conversation, `claude-code:default:${bot}`)).toBe(
    "original-session",
  );
  expect(sessions.get(user, conversation, key)).toBeNull();
  expect(
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 73),
    ).applied,
  ).toEqual([]);
  db.close();
  const dataDir = join(root, "data");
  const home = accountDirs(dataDir, "claude-code").home;
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "canary"), "unchanged");
  const storage = openStorage({ dir: dataDir, now: () => T0 });
  expect(storage.runtimeAccounts.list("claude-code")).toEqual([
    {
      id: "default",
      runtimeId: "claude-code",
      ownerUserId: null,
      label: "",
      email: null,
      createdAt: T0,
    },
  ]);
  expect(storage.runtimeAccounts.list("codex")).toEqual([]);
  expect(readFileSync(join(home, "canary"), "utf8")).toBe("unchanged");
  storage.close();
});

test("a failed CLI logout prevents removing the home or moving bots", async () => {
  const h = setup();
  const b = await h.add();
  const brain = {
    kind: "harness" as const,
    runtimeId: "claude-code",
    accountId: b,
  };
  await h.call("bot.update", { botId: h.owner.bot.id, brain });
  const home = accountDirs(h.dataDir, "claude-code", b).home;
  writeFileSync(join(home, "logout-refused"), "fixture");
  const p = { runtimeId: "claude-code" as const, accountId: b };
  await h.call("runtime.account.remove", p);
  await expect(
    h.call("runtime.account.remove", { ...p, confirm: true }),
  ).rejects.toMatchObject({ code: ErrorCode.Internal });
  expect(existsSync(home)).toBe(true);
  expect(h.storage.bots.get(h.owner.user.id, h.owner.bot.id)?.brain).toEqual(
    brain,
  );
  expect(h.storage.runtimeAccounts.get("claude-code", b)).toBeTruthy();
}, 15000);

test("rename can return to the CLI email and switching back clears old native sessions", async () => {
  const h = setup();
  const b = await h.add();
  const p = { runtimeId: "claude-code" as const, accountId: b };
  await h.call("runtime.account.rename", { ...p, label: "Personal" });
  expect(
    (
      await h.call("runtime.account.list", { runtimeId: "claude-code" })
    ).accounts.find((a) => a.id === b)?.label,
  ).toBe("Personal");
  await h.call("runtime.account.rename", { ...p, label: "" });
  expect(
    (
      await h.call("runtime.account.list", { runtimeId: "claude-code" })
    ).accounts.find((a) => a.id === b)?.label,
  ).toBe("b@example.com");
  h.storage.runtimeSessions.put(
    h.owner.user.id,
    h.owner.conversation.id,
    `claude-code:default:${h.owner.bot.id}`,
    "old-A-session",
  );
  await h.call("bot.update", {
    botId: h.owner.bot.id,
    brain: { kind: "harness", ...p },
  });
  expect(
    h.storage.runtimeSessions.get(
      h.owner.user.id,
      h.owner.conversation.id,
      `claude-code:default:${h.owner.bot.id}`,
    ),
  ).toBeNull();
}, 15000);

test("guided sign-in refuses a denied extra account and logs it out without touching the first account", async () => {
  const h = setup();
  const { accountId } = await h.call("runtime.account.add", {
    runtimeId: "claude-code",
  });
  await h.until(accountId, "paste");
  await h.call("runtime.login.submit", {
    runtimeId: "claude-code",
    accountId,
    code: "refuse",
  });
  expect(await h.until(accountId, "refused")).toMatchObject({
    runtimeId: "claude-code",
    accountId,
    state: "refused",
  });
  expect(
    existsSync(
      join(
        accountDirs(h.dataDir, "claude-code", accountId).home,
        "status.json",
      ),
    ),
  ).toBe(false);
  expect(
    JSON.parse(
      readFileSync(
        join(accountDirs(h.dataDir, "claude-code").home, "status.json"),
        "utf8",
      ),
    ),
  ).toEqual({ email: "a@example.com" });
  expect(h.logs.join("\n")).not.toContain("credential-canary-DF58-never-log");
}, 15000);

test.each([true, false])(
  "OB-88: removing the selected Approval Brain account leaves brain.approval.get on the stale selection (firstReady=%s)",
  async (firstReady) => {
    const h = setup();
    const accountId = await h.add();
    const chosen = {
      kind: "harness" as const,
      runtimeId: "claude-code",
      accountId,
    };
    await h.call("brain.approval.set", { brain: chosen });
    expect((await h.call("brain.approval.get", {})).brain).toEqual(chosen);

    if (!firstReady) {
      rmSync(join(accountDirs(h.dataDir, "claude-code").home, "status.json"));
      h.invalidate();
    }
    const params = { runtimeId: "claude-code" as const, accountId };
    await h.call("runtime.account.remove", params);
    expect(
      await h.call("runtime.account.remove", { ...params, confirm: true }),
    ).toMatchObject({ removed: true });

    // Must not silently swap in "default" or clear to Automatic (null).
    expect((await h.call("brain.approval.get", {})).brain).toEqual(chosen);
    expect(h.storage.runtimeSettings.approvalBrainRef()).toEqual(chosen);
  },
  15000,
);
