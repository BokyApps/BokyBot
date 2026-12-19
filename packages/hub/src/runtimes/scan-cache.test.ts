/**
 * OB-58: a change the user just made — a sign-in, an account, an install — must be in the
 * next `brain.list`, not in a cached scan from before it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BrainView,
  HarnessView,
  ManagedRuntimeId,
} from "@bokybot/protocol";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import { captureLogs } from "../../testing/testing.ts";
import type { ClientConnection } from "../connection.ts";
import { createProviderService } from "../providers/manage.ts";
import { runtimeAccountHandler } from "./accounts.ts";
import { brainHandler } from "./brains.ts";
import { runtimeHandler } from "./handler.ts";
import type { RuntimeLoginService } from "./login.ts";
import type { RuntimeManager } from "./manager.ts";
import { harnessScanner } from "./scan.ts";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "ob57-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const home = join(root, "home");
  const empty = join(root, "empty");
  for (const dir of [bin, home, empty]) await mkdir(dir, { recursive: true });
  // A Claude Code that is always signed in as the same account.
  const claude = join(bin, "claude");
  await writeFile(
    claude,
    `#!/bin/sh
case "$1 $2" in
"--version ") echo "2.1.300 (Claude Code)";;
"auth status") echo '{"loggedIn":true,"email":"me@example.com"}';;
esac
`,
  );
  await chmod(claude, 0o755);

  const storage = memoryStorage();
  const owner = seedTenant(storage, "owner", "owner");
  const clock = { t: 1_000_000 };
  const probes = { managed: 0 };
  const scanner = harnessScanner({
    accounts: (id) => {
      storage.runtimeAccounts.ensureDefault(id, clock.t);
      return storage.runtimeAccounts.list(id);
    },
    accountStatus: (id, accountId, email) =>
      storage.runtimeAccounts.status(id, accountId, email),
    dataDir: join(root, "data"),
    env: { PATH: bin, HOME: home },
    managed: async () => {
      probes.managed++;
      return null;
    },
    claudeAuth: () => ({ mode: "subscription" }),
    systemDirs: [],
    timeoutMs: 2000,
    now: () => clock.t,
  });
  const brains = brainHandler({
    storage,
    scan: scanner.scan,
    adapter: () => ({ models: async () => [] }),
    apiBrains: async () => [],
  });
  const login: RuntimeLoginService = {
    active: () => undefined,
    hasActive: () => false,
    start: async (_user, _id, _account, options) => {
      await options?.createAccount?.();
      return "test-attempt";
    },
    submit: () => {},
    cancel: () => {},
    signOut: async () => {},
    close: () => {},
  };
  const manager = {
    install: async () => ({ ok: true, version: "2.1.300" }),
    check: async () => {},
  } as unknown as RuntimeManager;
  const accounts = runtimeAccountHandler({
    storage,
    dataDir: join(root, "data"),
    scan: scanner.scan,
    invalidate: scanner.invalidate,
    login,
    now: () => clock.t,
  });
  const runtime = runtimeHandler(
    manager,
    storage,
    scanner.scan,
    () => clock.t,
    undefined,
    scanner.invalidate,
  );
  const conn = {
    identity: { role: "client", userId: owner.user.id },
  } as unknown as ClientConnection;
  const listBrains = brains.client?.methods?.["brain.list"] as (
    c: ClientConnection,
    p: object,
  ) => Promise<{ brains: BrainView[] }>;
  const claudeRows = async () =>
    (await listBrains(conn, {})).brains.filter(
      (b) => b.ref.kind === "harness" && b.ref.runtimeId === "claude-code",
    );
  const claudeBrains = async () => (await claudeRows()).map((b) => b.id);
  return {
    root,
    bin,
    empty,
    storage,
    owner,
    conn,
    clock,
    probes,
    scanner,
    accounts,
    runtime,
    claudeRows,
    claudeBrains,
  };
}

const byId = (list: HarnessView[], id: HarnessView["id"]) => {
  const found = list.find((h) => h.id === id);
  if (!found) throw new Error(`no ${id} row`);
  return found;
};

type Accounts = ReturnType<typeof runtimeAccountHandler>;
const add = (h: Accounts) =>
  h.client?.methods?.["runtime.account.add"] as (
    c: ClientConnection,
    p: { runtimeId: ManagedRuntimeId },
  ) => Promise<{ accountId: string }>;
const rename = (h: Accounts) =>
  h.client?.methods?.["runtime.account.rename"] as (
    c: ClientConnection,
    p: { runtimeId: ManagedRuntimeId; accountId: string; label: string },
  ) => { ok: true };
const remove = (h: Accounts) =>
  h.client?.methods?.["runtime.account.remove"] as (
    c: ClientConnection,
    p: {
      runtimeId: ManagedRuntimeId;
      accountId: string;
      confirm?: boolean;
    },
  ) => Promise<{ bots: { id: string; name: string }[]; removed: boolean }>;

describe("OB-58: an account change is visible to the next brain.list", () => {
  test("adding an account drops the cached scan", async () => {
    const h = await setup();
    expect(await h.claudeBrains()).toEqual(["harness:claude-code:default"]);
    const { accountId } = await add(h.accounts)(h.conn, {
      runtimeId: "claude-code",
    });
    expect(await h.claudeBrains()).toEqual([
      "harness:claude-code:default",
      `harness:claude-code:${accountId}`,
    ]);
  });

  test("renaming an account drops the cached scan, so its new label shows", async () => {
    const h = await setup();
    const { accountId } = await add(h.accounts)(h.conn, {
      runtimeId: "claude-code",
    });
    const row = (await h.claudeRows()).find(
      (b) => b.id === `harness:claude-code:${accountId}`,
    );
    expect(row?.label).toBe("Claude Code – me@example.com");
    expect(
      rename(h.accounts)(h.conn, {
        runtimeId: "claude-code",
        accountId,
        label: "Work",
      }),
    ).toEqual({ ok: true });
    const renamed = (await h.claudeRows()).find(
      (b) => b.id === `harness:claude-code:${accountId}`,
    );
    expect(renamed?.label).toBe("Claude Code – Work");
  });

  test("removing an account drops the cached scan", async () => {
    const h = await setup();
    const { accountId } = await add(h.accounts)(h.conn, {
      runtimeId: "claude-code",
    });
    expect(await h.claudeBrains()).toHaveLength(2);
    await remove(h.accounts)(h.conn, {
      runtimeId: "claude-code",
      accountId,
      confirm: false,
    });
    expect(
      await remove(h.accounts)(h.conn, {
        runtimeId: "claude-code",
        accountId,
        confirm: true,
      }),
    ).toEqual({ removed: true, bots: [] });
    expect(await h.claudeBrains()).toEqual(["harness:claude-code:default"]);
  });
});

test("OB-58: a finished install drops the cached scan, so the new managed copy shows", async () => {
  const h = await setup();
  let installed: { path: string; version: string } | null = null;
  const scanner = harnessScanner({
    dataDir: join(h.root, "data"),
    env: { PATH: h.empty, HOME: join(h.root, "home") },
    managed: async () => installed,
    claudeAuth: () => ({ mode: "subscription" }),
    systemDirs: [],
    timeoutMs: 2000,
  });
  const manager = {
    install: () => {
      installed = { path: join(h.bin, "claude"), version: "2.1.300" };
      return Promise.resolve({ ok: true as const, version: "2.1.300" });
    },
    check: async () => {},
  } as unknown as RuntimeManager;
  const handler = runtimeHandler(
    manager,
    h.storage,
    scanner.scan,
    () => h.clock.t,
    undefined,
    scanner.invalidate,
  );
  const install = handler.client?.methods?.["runtime.install"] as (
    c: ClientConnection,
    p: { runtimeId: ManagedRuntimeId },
  ) => { ok: true };
  expect(byId(await scanner.scan(), "claude-code").found).toBe("none");
  expect(install(h.conn, { runtimeId: "claude-code" })).toEqual({ ok: true });
  // The install's audit close and invalidation run once its task settles.
  await Bun.sleep(10);
  expect(byId(await scanner.scan(), "claude-code").found).toBe("managed");
});

test("OB-58: switching a runtime on drops the cached scan, so the next read runs again", async () => {
  const h = await setup();
  await h.scanner.scan();
  const before = h.probes.managed;
  const enable = h.runtime.client?.methods?.["runtime.enable"] as (
    c: ClientConnection,
    p: { runtimeId: ManagedRuntimeId; enabled: boolean },
  ) => { ok: true };
  expect(enable(h.conn, { runtimeId: "claude-code", enabled: true })).toEqual({
    ok: true,
  });
  await h.scanner.scan();
  expect(h.probes.managed).toBe(before + 6);
});

test("OB-58: an explicit runtime.scan (Check again) ignores the cache", async () => {
  const h = await setup();
  await h.scanner.scan();
  const before = h.probes.managed;
  const scan = h.runtime.client?.methods?.["runtime.scan"] as (
    c: ClientConnection,
    p: object,
  ) => Promise<{ harnesses: HarnessView[] }>;
  const r = await scan(h.conn, {});
  expect(r.harnesses).toHaveLength(8);
  expect(h.probes.managed).toBe(before + 6);
});

describe("OB-58: a provider change is visible to the next scan (Sol, review 1)", () => {
  test("adding, disabling and removing the Anthropic provider moves API-key Claude Code's sign-in at once", async () => {
    const h = await setup();
    const vault = new Map<string, string>();
    let n = 0;
    let invalidate = () => {};
    const providers = createProviderService({
      storage: h.storage,
      vault: {
        put: (_user, _kind, value) => {
          const ref = `vault:${++n}`;
          vault.set(ref, value);
          return ref;
        },
        get: (_user, ref) => vault.get(ref) ?? null,
        delete: (_user, ref) => vault.delete(ref),
      },
      logger: captureLogs().logger,
      fetch: async () =>
        new Response(JSON.stringify({ data: [{ id: "claude-x" }] }), {
          headers: { "content-type": "application/json" },
        }),
      lookup: async () => ["93.184.216.34"],
      isOwner: (id) => id === h.owner.user.id,
      onChange: () => invalidate(),
    });
    // As `assemble.ts`'s `claudeAuth` in API-key mode: the owner's usable Anthropic key.
    const scanner = harnessScanner({
      accounts: (id) => {
        h.storage.runtimeAccounts.ensureDefault(id, h.clock.t);
        return h.storage.runtimeAccounts.list(id);
      },
      accountStatus: (id, accountId, email) =>
        h.storage.runtimeAccounts.status(id, accountId, email),
      dataDir: join(h.root, "data"),
      env: { PATH: h.bin, HOME: join(h.root, "home") },
      managed: async () => null,
      claudeAuth: () => {
        const p = h.storage.providers
          .listUsable(h.owner.user.id)
          .find((row) => row.kind === "anthropic" && row.auth === "api_key");
        const apiKey = p?.secretRef ? vault.get(p.secretRef) : undefined;
        return { mode: "api-key", ...(apiKey ? { apiKey } : {}) };
      },
      systemDirs: [],
      timeoutMs: 2000,
      now: () => h.clock.t,
    });
    invalidate = scanner.invalidate;
    const method = (
      name: "provider.add" | "provider.update" | "provider.remove",
    ) =>
      providers.handler.client.methods[name] as unknown as (
        c: ClientConnection,
        p: unknown,
      ) => Promise<{ provider?: { id: string } }>;
    const signIn = async () => byId(await scanner.scan(), "claude-code").signIn;

    // Warm the cache, then change the provider without advancing the clock or `fresh`.
    expect(await signIn()).toBe("signed-out");
    const added = await method("provider.add")(h.conn, {
      name: "Claude",
      kind: "anthropic",
      apiKey: "sk-ant-test-0123456789abcdefghijkl",
    });
    expect(await signIn()).toBe("signed-in");
    const id = added.provider?.id;
    await method("provider.update")(h.conn, { providerId: id, enabled: false });
    expect(await signIn()).toBe("signed-out");
    await method("provider.update")(h.conn, { providerId: id, enabled: true });
    expect(await signIn()).toBe("signed-in");
    await method("provider.remove")(h.conn, { providerId: id });
    expect(await signIn()).toBe("signed-out");
  });
});
