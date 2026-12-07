import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ManagedRuntimeId } from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import { memoryStorage, seedTenant } from "../storage/testing.ts";
import { createAccountHome } from "./account-home.ts";
import { runtimeAccountHandler } from "./accounts.ts";
import type { RuntimeLoginService } from "./login.ts";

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
      start: async () => {},
      submit: () => {},
      cancel: () => {},
      signOut: async () => {},
      close: () => {},
    } as unknown as RuntimeLoginService,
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
