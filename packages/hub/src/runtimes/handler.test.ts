/** DF-54: `runtime.install`'s audit row says how the install ended, with the manager's reason. */
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ErrorCode, newId, type RuntimeLogin } from "@bokybot/protocol";
import { testConfig } from "../../testing/testing.ts";
import { assembleHub } from "../assemble.ts";
import type { ClientConnection } from "../connection.ts";
import { createLogger } from "../log.ts";
import { runtimeHandler } from "./handler.ts";
import type { RuntimeLoginService } from "./login.ts";
import {
  createRuntimeManager,
  type InstallOutcome,
  type RuntimeManager,
  unlockTree,
} from "./manager.ts";
import lockJson from "./runtimes.lock.json";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

test("an install that fails closes its audit row as failed with the reason, and never as finished", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "df54-audit-"));
  cleanups.push(() =>
    unlockTree(dataDir).then(() =>
      rm(dataDir, { recursive: true, force: true }),
    ),
  );
  const assembled = await assembleHub(testConfig({ dataDir }), {
    logger: createLogger({ level: "silent", sink: () => {} }),
  });
  cleanups.push(() => assembled.close());
  const ownerId = newId("user");
  assembled.storage.users.create({
    id: ownerId,
    displayName: "Owner",
    role: "owner",
    createdAt: 1,
    disabled: false,
  });
  const manager = createRuntimeManager({
    dataDir,
    env: {},
    platform: "linux-x64",
    libc: "glibc",
    which: () => null,
    lookup: async () => ["93.184.216.34"],
    fetch: (async () =>
      new Response("denied", { status: 403 })) as unknown as typeof fetch,
  });
  cleanups.push(() => manager.close());
  const tasks: Promise<InstallOutcome>[] = [];
  const watched = {
    ...manager,
    install: (id: Parameters<typeof manager.install>[0]) => {
      const task = manager.install(id);
      tasks.push(task);
      return task;
    },
  };
  const handler = runtimeHandler(watched, assembled.storage, async () => []);
  const install = handler.client?.methods?.["runtime.install"] as (
    conn: ClientConnection,
    params: { runtimeId: "claude-code" },
  ) => unknown;
  const conn = { identity: { userId: ownerId } } as ClientConnection;
  expect(install(conn, { runtimeId: "claude-code" })).toEqual({ ok: true });
  await tasks[0];
  await Bun.sleep(0);
  const rows = assembled.storage.audit.list(ownerId, {
    kind: "runtime.install",
  });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    status: "failed",
    detail: {
      runtimeId: "claude-code",
      error: `Couldn't download Claude Code ${lockJson["claude-code"].version} (HTTP 403)`,
    },
  });
});

/** The handler with a stub owner and a stub sign-in service: only the wiring is under test. */
function wired(login: Partial<RuntimeLoginService>) {
  const ownerId = newId("user");
  const storage = {
    users: {
      get: (id: string) =>
        id === ownerId ? { role: "owner", disabled: false } : undefined,
    },
    runtimeAccounts: {
      getForUser: (_runtimeId: string, id: string, userId: string) =>
        id === "a-1" && userId === ownerId ? { id } : undefined,
    },
  } as unknown as Parameters<typeof runtimeHandler>[1];
  const handler = runtimeHandler(
    {} as RuntimeManager,
    storage,
    async () => [],
    Date.now,
    login as RuntimeLoginService,
  );
  const methods = handler.client?.methods as Record<
    string,
    (conn: ClientConnection, params: unknown) => Promise<unknown>
  >;
  const conn = { identity: { userId: ownerId } } as ClientConnection;
  return { ownerId, methods, conn };
}

test("runtime.scan reports the owner's running sign-in, so a reload or another device can show it", async () => {
  const view: RuntimeLogin = {
    runtimeId: "claude-code",
    state: "waiting",
    attemptId: "scan-attempt",
    url: "https://claude.ai/oauth/authorize?x=1",
    paste: true,
  };
  let running = true;
  const seen: string[] = [];
  const { ownerId, methods, conn } = wired({
    active: (userId) => {
      seen.push(userId);
      return running ? view : undefined;
    },
  });
  expect(await methods["runtime.scan"]?.(conn, { fresh: false })).toEqual({
    harnesses: [],
    activeLogin: view,
  });
  expect(seen).toEqual([ownerId]);
  running = false;
  expect(await methods["runtime.scan"]?.(conn, {})).toEqual({
    harnesses: [],
  });
});

test("runtime.login.start passes replace through, and leaves it off otherwise", async () => {
  const calls: unknown[][] = [];
  const { ownerId, methods, conn } = wired({
    start: async (...args: unknown[]) => {
      calls.push(args);
      return "started-attempt";
    },
  });
  expect(
    await methods["runtime.login.start"]?.(conn, {
      runtimeId: "claude-code",
      accountId: "a-1",
      replace: true,
    }),
  ).toEqual({ ok: true, attemptId: "started-attempt" });
  await methods["runtime.login.start"]?.(conn, { runtimeId: "codex" });
  expect(calls).toEqual([
    [ownerId, "claude-code", "a-1", { replace: true }],
    [ownerId, "codex", undefined, {}],
  ]);
  // An account that isn't the caller's never reaches the sign-in service.
  await expect(
    methods["runtime.login.start"]?.(conn, {
      runtimeId: "claude-code",
      accountId: "a-someone-else",
    }),
  ).rejects.toMatchObject({ code: ErrorCode.NotFound });
  expect(calls).toHaveLength(2);
});
