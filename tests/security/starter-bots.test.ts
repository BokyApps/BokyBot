import { afterEach, expect, test } from "bun:test";
import { botManager, createEventStream, silentLogger } from "@bokybot/hub";
import {
  memoryStorage,
  startTestHub,
  staticAuthenticator,
  TestSocket,
} from "@bokybot/hub/testing";
import { ClientToHub, ErrorCode, newId, RpcError } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

test("starter setup rejects a member and another user's private model without creating any bots or exposing a receipt", async () => {
  const storage = memoryStorage();
  cleanups.push(() => storage.close());
  const owner = storage.users.create({
    id: newId("user"),
    displayName: "Owner",
    role: "owner",
    createdAt: 1,
  });
  const member = storage.users.create({
    id: newId("user"),
    displayName: "Member",
    role: "member",
    createdAt: 1,
  });
  const privateProvider = storage.providers.create(member.id, {
    ...f.provider,
    id: newId("provider"),
    scope: "user",
  });
  const provider = storage.providers.create(owner.id, {
    ...f.provider,
    id: newId("provider"),
  });
  const stream = createEventStream({ storage, logger: silentLogger });
  const hub = await startTestHub(
    {},
    {
      logger: silentLogger,
      authenticator: staticAuthenticator({
        owner: { role: "client", userId: owner.id, user: owner },
        member: { role: "client", userId: member.id, user: member },
      }),
      handler: botManager({
        storage,
        stream,
        isOwner: (u) => u === owner.id,
        toolNames: () => new Set(),
        skillNames: () => new Set(),
      }),
    },
  );
  cleanups.push(() => hub.stop());
  const connect = async (token: string) => {
    const { socket } = await TestSocket.client(
      `${hub.url.replace(/^http/, "ws")}/ws/client`,
      token,
    );
    cleanups.push(() => socket.close());
    return socket;
  };
  const alice = await connect("owner");
  const bob = await connect("member");
  const denied = await bob.call(ClientToHub, "bot.starters.create", {
    bots: [
      {
        preset: "boss",
        model: { providerId: provider.id, model: provider.models[0] ?? "m1" },
      },
    ],
  });
  expect(denied).toMatchObject({ error: { code: ErrorCode.Forbidden } });
  const stolen = await alice.call(ClientToHub, "bot.starters.create", {
    bots: [
      {
        preset: "boss",
        model: { providerId: provider.id, model: provider.models[0] ?? "m1" },
      },
      {
        preset: "coder",
        model: {
          providerId: privateProvider.id,
          model: privateProvider.models[0] ?? "m1",
        },
      },
    ],
  });
  expect(stolen).toMatchObject({ error: { code: ErrorCode.NotFound } });
  expect(JSON.stringify(stolen)).not.toContain(privateProvider.id);
  expect(storage.bots.list(owner.id)).toEqual([]);
  expect(storage.bots.list(member.id)).toEqual([]);
  expect(storage.db.query("SELECT * FROM starter_bots").all()).toEqual([]);
  const result = await alice.call(ClientToHub, "bot.starters.create", {
    bots: [
      {
        preset: "boss",
        model: { providerId: provider.id, model: provider.models[0] ?? "m1" },
      },
    ],
  });
  expect("result" in result).toBe(true);
  const replay = await bob.call(ClientToHub, "bot.starters.create", {
    bots: [{ preset: "boss" }],
  });
  expect(replay).toMatchObject({ error: { code: ErrorCode.Forbidden } });
  expect(storage.bots.list(owner.id)).toHaveLength(1);
});

test("the starter request caps the batch and ignores smuggled identity, tools and host access", () => {
  const schema = ClientToHub["bot.starters.create"].params;
  expect(
    schema.safeParse({
      bots: Array.from({ length: 17 }, () => ({ preset: "boss" })),
    }).success,
  ).toBe(false);
  expect(schema.safeParse({ bots: [{ preset: "x".repeat(33) }] }).success).toBe(
    false,
  );
  expect(
    schema.parse({
      userId: f.owner.id,
      bots: [{ preset: "boss", tools: ["shell"], sandbox: { mode: "host" } }],
    }),
  ).toEqual({ bots: [{ preset: "boss" }] });
});

test("OB-89: starter setup refuses forged brains (another user's provider, unlisted model, unknown/not-ready harness, stale step-up) with no bots or runtime enabled", async () => {
  const storage = memoryStorage();
  cleanups.push(() => storage.close());
  const owner = storage.users.create({
    id: newId("user"),
    displayName: "Owner",
    role: "owner",
    createdAt: 1,
  });
  const member = storage.users.create({
    id: newId("user"),
    displayName: "Member",
    role: "member",
    createdAt: 1,
  });
  const privateProvider = storage.providers.create(member.id, {
    ...f.provider,
    id: newId("provider"),
    scope: "user",
    models: ["secret-member-model"],
  });
  const ownerProvider = storage.providers.create(owner.id, {
    ...f.provider,
    id: newId("provider"),
    models: ["tested-model"],
  });
  // This account exists in Hub storage and in the harness scan, but the scan says it is
  // signed out. Keep it distinct from `ghost`, which has no stored account row at all.
  storage.runtimeAccounts.add("claude-code", "not-ready", 1);
  const stream = createEventStream({ storage, logger: silentLogger });
  const readyAccounts = new Set(["claude-code:default"]);
  const scannedAccounts = new Set([
    "claude-code:default",
    "claude-code:not-ready",
  ]);
  let steppedUp = false;
  const hub = await startTestHub(
    {},
    {
      logger: silentLogger,
      authenticator: staticAuthenticator({
        owner: { role: "client", userId: owner.id, user: owner },
        member: { role: "client", userId: member.id, user: member },
      }),
      handler: botManager({
        storage,
        stream,
        isOwner: (u) => u === owner.id,
        stepUp: () => {
          if (!steppedUp) {
            throw new RpcError(
              ErrorCode.ReauthRequired,
              "confirm it's you: sign in again first",
            );
          }
        },
        accountReady: async (id, accountId) =>
          scannedAccounts.has(`${id}:${accountId}`) &&
          readyAccounts.has(`${id}:${accountId}`),
        toolNames: () => new Set(),
        skillNames: () => new Set(),
      }),
    },
  );
  cleanups.push(() => hub.stop());
  const connect = async (token: string) => {
    const { socket } = await TestSocket.client(
      `${hub.url.replace(/^http/, "ws")}/ws/client`,
      token,
    );
    cleanups.push(() => socket.close());
    return socket;
  };
  const alice = await connect("owner");
  const bob = await connect("member");

  const assertClean = () => {
    expect(storage.bots.list(owner.id)).toEqual([]);
    expect(storage.bots.list(member.id)).toEqual([]);
    expect(storage.db.query("SELECT * FROM starter_bots").all()).toEqual([]);
    expect(storage.runtimeSettings.enabled("claude-code")).toBe(false);
  };

  // 1. Member attempting to create starters with owner's ready harness brain is Forbidden.
  const memberHarness = await bob.call(ClientToHub, "bot.starters.create", {
    bots: [
      {
        preset: "boss",
        brain: {
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "default",
        },
      },
    ],
  });
  expect(memberHarness).toMatchObject({ error: { code: ErrorCode.Forbidden } });
  assertClean();

  // 2. Owner forging another user's private API provider via `brain` is refused without leaking its id.
  const stolenBrain = await alice.call(ClientToHub, "bot.starters.create", {
    bots: [
      {
        preset: "boss",
        brain: {
          kind: "api",
          providerId: ownerProvider.id,
          model: "tested-model",
        },
      },
      {
        preset: "coder",
        brain: {
          kind: "api",
          providerId: privateProvider.id,
          model: "secret-member-model",
        },
      },
    ],
  });
  expect(stolenBrain).toMatchObject({ error: { code: ErrorCode.NotFound } });
  expect(JSON.stringify(stolenBrain)).not.toContain(privateProvider.id);
  assertClean();

  // 3. Owner forging an unlisted model on a tested provider via `brain` is InvalidParams.
  const forgedModel = await alice.call(ClientToHub, "bot.starters.create", {
    bots: [
      {
        preset: "boss",
        brain: {
          kind: "api",
          providerId: ownerProvider.id,
          model: "not-a-tested-model",
        },
      },
    ],
  });
  expect(forgedModel).toMatchObject({
    error: { code: ErrorCode.InvalidParams },
  });
  assertClean();

  // 4. Unknown harness accounts and unknown runtimes are refused.
  for (const brain of [
    { kind: "harness" as const, runtimeId: "claude-code", accountId: "ghost" },
    { kind: "harness" as const, runtimeId: "codex", accountId: "default" },
    { kind: "harness" as const, runtimeId: "evil-cli", accountId: "default" },
  ]) {
    const res = await alice.call(ClientToHub, "bot.starters.create", {
      bots: [{ preset: "boss", brain }],
    });
    expect(res).toMatchObject({ error: { code: ErrorCode.InvalidParams } });
    assertClean();
  }

  // 4a. An existing account present in the harness scan is still refused when not ready.
  expect(storage.runtimeAccounts.get("claude-code", "not-ready")).toBeTruthy();
  expect(scannedAccounts.has("claude-code:not-ready")).toBe(true);
  const notReady = await alice.call(ClientToHub, "bot.starters.create", {
    bots: [
      {
        preset: "boss",
        brain: {
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "not-ready",
        },
      },
    ],
  });
  expect(notReady).toMatchObject({ error: { code: ErrorCode.InvalidParams } });
  assertClean();

  // 5. No brain and no model (or bare `{ kind: "api" }`) is refused — never borrows a default.
  for (const pick of [
    { preset: "boss" },
    { preset: "boss", brain: { kind: "api" as const } },
  ]) {
    const res = await alice.call(ClientToHub, "bot.starters.create", {
      bots: [pick],
    });
    expect(res).toMatchObject({ error: { code: ErrorCode.InvalidParams } });
    assertClean();
  }

  // 6. Enabling a disabled ready harness goes through step-up; a refused one (an ended
  //    session, since 2026-12-16 never a merely old one) changes nothing.
  const stale = await alice.call(ClientToHub, "bot.starters.create", {
    bots: [
      {
        preset: "boss",
        brain: {
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "default",
        },
      },
    ],
  });
  expect(stale).toMatchObject({ error: { code: ErrorCode.ReauthRequired } });
  assertClean();

  // 7. Atomicity: even with step-up, a forged second starter rolls back enabling the harness.
  steppedUp = true;
  const mixed = await alice.call(ClientToHub, "bot.starters.create", {
    bots: [
      {
        preset: "boss",
        brain: {
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "default",
        },
      },
      {
        preset: "coder",
        brain: {
          kind: "api",
          providerId: privateProvider.id,
          model: "secret-member-model",
        },
      },
    ],
  });
  expect(mixed).toMatchObject({ error: { code: ErrorCode.NotFound } });
  assertClean();

  // 8. Control: a ready harness with step-up succeeds and stores the brain on every starter.
  const ok = await alice.call(ClientToHub, "bot.starters.create", {
    bots: [
      {
        preset: "boss",
        brain: {
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "default",
        },
      },
    ],
  });
  expect("result" in ok).toBe(true);
  expect(storage.bots.list(owner.id)).toHaveLength(1);
  expect(storage.bots.list(owner.id)[0]?.brain).toEqual({
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "default",
  });
  expect(storage.runtimeSettings.enabled("claude-code")).toBe(true);
});
