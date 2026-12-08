/** DF-54: `runtime.install`'s audit row says how the install ended, with the manager's reason. */
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId } from "@bokybot/protocol";
import { assembleHub } from "../assemble.ts";
import type { ClientConnection } from "../connection.ts";
import { createLogger } from "../log.ts";
import { testConfig } from "../testing.ts";
import { runtimeHandler } from "./handler.ts";
import {
  createRuntimeManager,
  type InstallOutcome,
  unlockTree,
} from "./manager.ts";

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
      error: "Couldn't download Claude Code 2.1.299 (HTTP 403)",
    },
  });
});
