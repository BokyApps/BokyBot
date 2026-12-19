import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ErrorCode,
  type HarnessView,
  type ManagedRuntimeId,
} from "@bokybot/protocol";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import type { ClientConnection } from "../connection.ts";
import { silentLogger } from "../log.ts";
import { createAccountHome } from "./account-home.ts";
import { runtimeAccountHandler } from "./accounts.ts";
import { runtimeLogin } from "./login.ts";

const cleanup: string[] = [];
afterEach(async () => {
  for (const dir of cleanup.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runtime.account.remove deletes per-brain allowSwarm settings for the removed account only", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "accounts-swarm-"));
  cleanup.push(dataDir);
  const storage = memoryStorage();
  const owner = seedTenant(storage, "owner", "owner");
  storage.runtimeAccounts.ensureDefault("claude-code", 1);
  storage.runtimeAccounts.add("claude-code", "a-work", 2);
  await createAccountHome(dataDir, "claude-code", "a-work");

  storage.runtimeSettings.setAllowSwarm("harness:claude-code:default", true, 1);
  storage.runtimeSettings.setAllowSwarm("harness:claude-code:a-work", true, 2);

  const handler = runtimeAccountHandler({
    storage,
    dataDir,
    scan: async () => [
      {
        id: "claude-code",
        found: "managed",
        version: "2.1.300",
        tooOld: false,
        signIn: "signed-in",
        adapter: "ready",
        accounts: [
          {
            id: "default",
            label: "default",
            email: null,
            createdAt: 1,
            signIn: "signed-in",
            refused: false,
            ready: true,
          },
          {
            id: "a-work",
            label: "Work",
            email: null,
            createdAt: 2,
            signIn: "signed-in",
            refused: false,
            ready: true,
          },
        ],
      },
    ],
    login: {
      start: async () => "test-attempt",
      active: () => undefined,
      hasActive: () => false,
      submit: () => {},
      cancel: () => {},
      signOut: async () => {},
      close: () => {},
    },
  });

  const conn = {
    identity: { role: "client", userId: owner.user.id },
  } as unknown as ClientConnection;
  const remove = handler.client?.methods?.["runtime.account.remove"] as (
    c: ClientConnection,
    p: { runtimeId: ManagedRuntimeId; accountId: string; confirm?: boolean },
  ) => Promise<{ removed: boolean }>;

  await remove(conn, { runtimeId: "claude-code", accountId: "a-work" });
  expect(
    await remove(conn, {
      runtimeId: "claude-code",
      accountId: "a-work",
      confirm: true,
    }),
  ).toMatchObject({ removed: true });

  expect(storage.runtimeSettings.allowSwarm("harness:claude-code:a-work")).toBe(
    false,
  );
  expect(
    storage.runtimeSettings.allowSwarm("harness:claude-code:default"),
  ).toBe(true);
});

test("account.add creates no row or directory if another sign-in wins before or during its scan", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "accounts-conflict-"));
  cleanup.push(dataDir);
  const storage = memoryStorage();
  const { user } = seedTenant(storage, "owner", "owner");
  storage.runtimeAccounts.ensureDefault("claude-code", 1);
  const conn = {
    identity: { role: "client", userId: user.id },
  } as ClientConnection;
  const accountScan = Promise.withResolvers<HarnessView[]>();
  const loginScan = Promise.withResolvers<HarnessView[]>();
  const preparing = Promise.withResolvers<void>();
  const login = runtimeLogin({
    dataDir,
    env: {},
    logger: silentLogger,
    publish: () => {},
    scan: () => {
      preparing.resolve();
      return loginScan.promise;
    },
  });
  let scans = 0;
  const handler = runtimeAccountHandler({
    storage,
    dataDir,
    login,
    scan: () => {
      scans++;
      return accountScan.promise;
    },
  });
  const add = handler.client?.methods?.["runtime.account.add"];
  if (!add) throw new Error("missing account.add");
  const params = { runtimeId: "claude-code" } as const;
  const before = storage.runtimeAccounts.list("claude-code");
  const racing = add(conn, params);
  const pending = login.start(user.id, "codex");
  await preparing.promise;
  try {
    const conflict = {
      code: ErrorCode.Conflict,
      message: "a sign-in is already running",
    };
    await expect(add(conn, params)).rejects.toMatchObject(conflict);
    expect(scans).toBe(1);
    accountScan.resolve([
      {
        id: "claude-code",
        found: "managed",
        tooOld: false,
        signIn: "signed-out",
        adapter: "ready",
      },
    ]);
    await expect(racing).rejects.toMatchObject(conflict);
    expect(storage.runtimeAccounts.list("claude-code")).toEqual(before);
    expect(await readdir(dataDir)).toEqual([]);
    expect(login.active(user.id)?.runtimeId).toBe("codex");
  } finally {
    login.close();
    loginScan.resolve([]);
    await pending;
  }
});
