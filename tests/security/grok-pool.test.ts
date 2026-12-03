/**
 * OB-69d's abuse cases: the subscription pool is the owner's, and an account pin is a
 * choice only the owner may make. The tests here fail if any of these regress:
 *
 * - another user cannot list a runtime's pooled accounts or move a login into the pool;
 * - a shared bot cannot pin the owner's pooled account (nor spend it through a pin);
 * - a pin names a pooled account of the same runtime and nothing else;
 * - the proxy's access key and an account's OAuth token never appear in a sign-in event,
 *   a marker, an error, a log line or a failed verification's sentence.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientConnection } from "@bokybot/hub";
import {
  type CapabilityAdapter,
  createAttachmentStore,
  createCapabilities,
  silentLogger,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import {
  type BrainView,
  type CapabilitySelection,
  ErrorCode,
  newId,
  RpcError,
} from "@bokybot/protocol";
import { poolPrefix } from "../../packages/hub/src/runtimes/cliproxy/pool.ts";
import { poolLogin } from "../../packages/hub/src/runtimes/cliproxy/pool-login.ts";
import { verifyPooledGrok } from "../../packages/hub/src/runtimes/grok.ts";
import { runtimePoolHandler } from "../../packages/hub/src/runtimes/pool-handler.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const dir = () => {
  const d = mkdtempSync(join(tmpdir(), "boky-grok-pool-sec-"));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

const ACCESS = "a".repeat(64);
const TOKEN = "xai-access-token-secret";

/** The management client as the pool login uses it, one credential and one event. */
function fakeProxy(options: { email?: string } = {}) {
  const calls = { removed: [] as string[], prefixes: [] as string[] };
  let started = false;
  return {
    calls,
    startLogin: async () => {
      started = true;
      return {
        flow: "device" as const,
        state: "0123456789abcdef",
        url: "https://accounts.x.ai/device",
        userCode: "ABCD-EFGH",
      };
    },
    loginStatus: async () => ({ status: "ok" }) as const,
    submitRedirect: async () => {},
    cancelLogin: async () => {},
    credentials: async () => [
      {
        name: "grok-owner@example.com.json",
        provider: "xai",
        email: options.email ?? "owner@example.com",
        disabled: false,
        status: "active",
        statusMessage: null,
        unavailable: false,
        authIndex: null,
        accountId: null,
        // The proxy may carry claims; this list must never leak a token.
        id_token: { chatgpt_account_id: null },
      },
    ],
    setPrefix: async (name: string, prefix: string) => {
      calls.prefixes.push(`${name}:${prefix}`);
    },
    remove: async (name: string) => {
      calls.removed.push(name);
    },
    started: () => started,
  };
}

test("a non-owner cannot list a runtime's pooled accounts or move a login into the pool", async () => {
  const storage = memoryStorage();
  cleanups.push(() => storage.close());
  const owner = seedTenant(storage, "owner", "owner");
  const member = seedTenant(storage, "member");
  const proxy = fakeProxy();
  let moved = 0;
  const handler = runtimePoolHandler({
    storage,
    dataDir: dir(),
    management: () => proxy,
    move: async () => {
      moved++;
      return { ok: true };
    },
    accounts: () => ["default"],
  });
  const conn = (userId: string) =>
    ({ identity: { userId } }) as unknown as ClientConnection;
  const list = handler.client?.methods?.["runtime.pool.list"];
  const move = handler.client?.methods?.["runtime.pool.move"];
  for (const method of [list, move]) {
    const error = await Promise.resolve(
      method?.(conn(member.user.id), {
        runtimeId: "grok",
        accountId: "default",
      }),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcError);
    expect((error as RpcError).code).toBe(ErrorCode.Forbidden);
  }
  expect(moved).toBe(0);
  // The owner's read carries an email and status, never a credential or a token.
  const listed = (await list?.(conn(owner.user.id), { runtimeId: "grok" })) as {
    accounts: {
      email: string | null;
      status: string | null;
      disabled: boolean;
    }[];
  };
  expect(JSON.stringify(listed)).not.toContain(TOKEN);
  expect(JSON.stringify(listed)).not.toContain("token");
});

test("a move only names an account this Hub has", async () => {
  const storage = memoryStorage();
  cleanups.push(() => storage.close());
  const owner = seedTenant(storage, "owner", "owner");
  const handler = runtimePoolHandler({
    storage,
    dataDir: dir(),
    management: () => fakeProxy(),
    move: async () => ({ ok: true }),
  });
  const conn = (userId: string) =>
    ({ identity: { userId } }) as unknown as ClientConnection;
  const error = await Promise.resolve(
    handler.client?.methods?.["runtime.pool.move"]?.(conn(owner.user.id), {
      runtimeId: "grok",
      accountId: "a-ffffffffffffffffffffffff",
    }),
  ).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(RpcError);
  expect((error as RpcError).code).toBe(ErrorCode.NotFound);
});

test("a pooled Grok sign-in's events, marker and errors never carry the access key or the token", async () => {
  const proxy = fakeProxy();
  const events: unknown[] = [];
  const logs: unknown[] = [];
  const dataDir = dir();
  const service = poolLogin({
    dataDir,
    management: () => proxy,
    publish: (_user, login) => events.push(login),
    invalidate: () => {},
    logger: {
      info: (...args: unknown[]) => logs.push(args),
      warn: (...args: unknown[]) => logs.push(args),
    },
    sleep: () => new Promise((resolve) => setTimeout(resolve, 0)),
    pollMs: 1,
    now: () => 1,
  });
  await service.start("user-owner" as never, "grok", "default");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const marker = readFileSync(
    join(dataDir, "runtimes/grok/home/.boky-pool.json"),
    "utf8",
  );
  for (const text of [JSON.stringify(events), JSON.stringify(logs), marker]) {
    expect(text).not.toContain(ACCESS);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("refresh_token");
  }
});

test("a failed pooled verification says a fixed sentence, never the far-end body or the key", async () => {
  const answer = await verifyPooledGrok({
    url: "http://127.0.0.1:40123",
    accessKey: ACCESS,
    prefix: poolPrefix("grok", "default"),
    fetch: async (url) =>
      url.endsWith("/v1/models")
        ? Response.json({
            data: [{ id: `${poolPrefix("grok", "default")}/grok-4.7` }],
          })
        : new Response(
            `{"error":"personal-team-blocked:spending-limit ${ACCESS} ${TOKEN}"}`,
            { status: 402 },
          ),
  });
  expect(answer.ok).toBe(false);
  const text = JSON.stringify(answer);
  expect(text).toContain("no credits");
  expect(text).not.toContain("spending-limit");
  expect(text).not.toContain(ACCESS);
  expect(text).not.toContain(TOKEN);
});

test("a shared bot cannot pin the owner's pooled Grok account", async () => {
  const storage = memoryStorage();
  cleanups.push(() => storage.close());
  const owner = seedTenant(storage, "owner", "owner");
  const member = seedTenant(storage, "member");
  let ran = 0;
  const capabilities = createCapabilities({
    storage,
    ownerId: owner.user.id,
    adapters: [] as CapabilityAdapter[],
    attachments: createAttachmentStore({
      dir: dir(),
      attachments: storage.attachments,
      now: () => 1,
    }),
    sources: {
      brains: async () =>
        [
          {
            id: "harness:grok:default",
            ref: { kind: "harness", runtimeId: "grok", accountId: "default" },
            label: "Grok",
            ready: true,
            pooled: true,
            models: [],
          },
        ] as BrainView[],
      pool: () => ({ url: "http://127.0.0.1:40123", accessKey: ACCESS }),
      pin: async () => poolPrefix("grok", "default"),
      grokRun: async () => {
        ran++;
        return "Grok answer";
      },
      logger: silentLogger,
      now: () => 1,
    },
  });
  const methods = capabilities.handler.client.methods;
  const conn = (userId: string) =>
    ({ identity: { userId } }) as unknown as ClientConnection;
  const selection: CapabilitySelection = {
    source: { kind: "brain", brainId: "harness:grok:default" },
    model: "default",
    accountId: "default",
  };
  await methods?.["capability.set"]?.(conn(owner.user.id), {
    slot: "x_search",
    selection,
  });
  const shared = storage.bots.update(owner.user.id, owner.bot.id, {
    visibility: "shared",
    sharedWith: [member.user.id],
  });
  if (!shared) throw new Error("shared bot missing");
  const tool = capabilities.tools.find((t) => t.def.spec.name === "x_search");
  const result = await tool?.run(
    { text: "query" },
    {
      bot: shared,
      userId: owner.user.id,
      callId: newId("toolCall"),
      tainted: false,
      signal: AbortSignal.timeout(1000),
    },
  );
  expect(result?.status).toBe("error");
  expect(result?.error?.message).toContain("subscription brain");
  expect(ran).toBe(0);
});

test("a pin from another runtime is refused before any run", async () => {
  const storage = memoryStorage();
  cleanups.push(() => storage.close());
  const owner = seedTenant(storage, "owner", "owner");
  const capabilities = createCapabilities({
    storage,
    ownerId: owner.user.id,
    adapters: [] as CapabilityAdapter[],
    attachments: createAttachmentStore({
      dir: dir(),
      attachments: storage.attachments,
      now: () => 1,
    }),
    sources: {
      brains: async () =>
        [
          {
            id: "harness:grok:default",
            ref: { kind: "harness", runtimeId: "grok", accountId: "default" },
            label: "Grok",
            ready: true,
            models: [],
          },
        ] as BrainView[],
      pool: () => ({ url: "http://127.0.0.1:40123", accessKey: ACCESS }),
      // Only one Grok slot is pooled; another id is not this runtime's account.
      pin: async (_runtimeId, accountId) =>
        accountId === "default" ? poolPrefix("grok", "default") : null,
      grokRun: async () => "Grok answer",
      logger: silentLogger,
      now: () => 1,
    },
  });
  const conn = {
    identity: { userId: owner.user.id },
  } as unknown as ClientConnection;
  const error = await Promise.resolve(
    capabilities.handler.client.methods?.["capability.set"]?.(conn, {
      slot: "x_search",
      selection: {
        source: { kind: "brain", brainId: "harness:grok:default" },
        model: "default",
        accountId: "a-member-account",
      },
    }),
  ).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(RpcError);
  expect((error as RpcError).code).toBe(ErrorCode.InvalidParams);
  expect((error as RpcError).message).toContain("not available");
});
