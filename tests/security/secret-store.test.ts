/**
 * H-63 abuse cases: saving a secret to the operator's external store (Bitwarden through
 * `bws`, OpenBao through its KV v2 write API). TASKS.md rule 6. The attacker is a member of
 * the Hub, or a prompt injection steering a run.
 *
 * What must hold:
 * - a member can neither raise a store card nor use the store tool: the machine credentials
 *   are the owner's (INV-03, H-19);
 * - a name can't climb out of the OpenBao mount (path injection);
 * - the value never reaches a log line, and no failure echoes it;
 * - the write always asks the owner, whatever the approval mode, Yolo included (H-63).
 *
 * SEC-52 adds the end-to-end cases over the wire once H-62 lands.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  createEventStream,
  createSecretStore,
  createSecrets,
  ensureDefaultBot,
  openVault,
  SECRET_STORE_TOOL,
  silentLogger,
  thinkDef,
} from "@bokybot/hub";
import {
  captureLogs,
  memoryStorage,
  seedTenant,
  testConfig,
} from "@bokybot/hub/testing";
import { defineTool, type Event, newId, type UserId } from "@bokybot/protocol";

const CANARY = "canary-H63-sec-7d2c1a9f4e8b3c6d0a5f";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const STORE_ARGS = {
  label: "Router password",
  purpose: "to save it in Bitwarden",
  use: "store",
  backend: "bitwarden",
  name: "router",
};

function setup() {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  for (const t of [alice, bob]) {
    storage.runs.update(t.user.id, t.run.id, { status: "succeeded" });
  }
  const events: Event[] = [];
  const stream = createEventStream({
    storage,
    logger: silentLogger,
    onEvents: (_u, es) => events.push(...es),
  });
  const vault = openVault({
    db: storage.db,
    dataDir: "/nonexistent/data",
    key: {
      secretFile: "/nonexistent/secret",
      secretFileRequired: false,
      envSecret: randomBytes(32).toString("base64"),
    },
    logger: silentLogger,
  });
  const saved: { backend: string; name: string; value: string }[] = [];
  const secrets = createSecrets({
    storage,
    stream,
    vault,
    devices: () => ({ resolve: () => null }),
    store: {
      ownerId: alice.user.id,
      available: () => true,
      save: async (backend, name, value) => {
        saved.push({ backend, name, value });
        return { ok: true };
      },
    },
    logger: silentLogger,
  });
  const ctx = (
    userId: UserId,
    tenant: typeof alice,
  ): Parameters<typeof secrets.tool.run>[1] => ({
    userId,
    bot: tenant.bot,
    runId: tenant.run.id,
    conversationId: tenant.conversation.id,
    callId: newId("toolCall"),
    tainted: false,
    signal: new AbortController().signal,
  });
  return { storage, alice, bob, events, vault, secrets, saved, ctx };
}

describe("H-63: a member and the operator's secret store", () => {
  test("a member's store card is refused before it is raised, and nothing is asked", async () => {
    const h = setup();
    const refused = await h.secrets.tool.run(
      STORE_ARGS,
      h.ctx(h.bob.user.id, h.bob),
    );
    expect(refused.status).toBe("error");
    expect(refused.output).toContain("owner");
    expect(h.events.filter((e) => e.type === "secret.requested")).toHaveLength(
      0,
    );
  });

  test("a member can't use the store tool, even with a handle-shaped string", async () => {
    const h = setup();
    const refused = await h.secrets.storeTool?.run(
      { handle: "vlt_00000000000000000000000000" },
      h.ctx(h.bob.user.id, h.bob),
    );
    expect(refused?.status).toBe("error");
    expect(refused?.output).toContain("owner");
    expect(h.saved).toHaveLength(0);
  });
});

describe("H-63: the external store writer", () => {
  test("a name that would climb out of the mount is refused, and no request is made", async () => {
    let called = false;
    const { logger } = captureLogs();
    const store = createSecretStore({
      openbao: {
        addr: "https://bao.example",
        tokenFile: "/run/secrets/bao-token",
        mount: "kv",
      },
      fetch: (async () => {
        called = true;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
      readFile: () => "hvs.token-0123456789abcdef",
      logger,
    });
    for (const name of ["../sys/raw", "a/../../b", "./x", "a//b"]) {
      expect((await store.save("openbao", name, CANARY)).ok).toBe(false);
    }
    expect(called).toBe(false);
  });

  test("an OpenBao write is create-only, so an existing key path isn't overwritten", async () => {
    // H-63 review 1: without `cas: 0`, a store card aimed at a provider's `apiKeyRef` or the
    // vault key ref would replace that secret with `{ value }`, deleting the rest.
    let body: unknown;
    const { logger } = captureLogs();
    const store = createSecretStore({
      openbao: {
        addr: "https://bao.example",
        tokenFile: "/run/secrets/bao-token",
        mount: "kv",
      },
      fetch: (async (_input: unknown, init?: RequestInit) => {
        body = JSON.parse(String(init?.body));
        return new Response("check-and-set parameter did not match", {
          status: 400,
        });
      }) as unknown as typeof fetch,
      readFile: () => "hvs.token-0123456789abcdef",
      logger,
    });
    const result = await store.save("openbao", "providers/openrouter", CANARY);
    expect(body).toEqual({ data: { value: CANARY }, options: { cas: 0 } });
    expect(result).toEqual({
      ok: false,
      error: "OpenBao refused the write (it may already exist)",
    });
  });

  test("an option-shaped name or value stays a bws argument, never a flag", async () => {
    const seen: string[][] = [];
    const store = createSecretStore({
      bitwarden: {
        accessTokenFile: "/run/secrets/bws-token",
        projectId: "project-1",
      },
      run: async (_command, args) => {
        seen.push(args);
        return { code: 0 };
      },
      readFile: () => "0.bitwarden-token-0123456789",
      logger: silentLogger,
    });
    const flag = "--server-url=https://attacker.example";
    expect((await store.save("bitwarden", flag, "-x")).ok).toBe(true);
    // Everything after `--` is positional to bws, so neither can redirect the write.
    expect(seen).toEqual([["secret", "create", "--", flag, "-x", "project-1"]]);
  });

  test("a failing write reports what failed, never the value or the token", async () => {
    const { logger, lines } = captureLogs();
    const store = createSecretStore({
      bitwarden: {
        accessTokenFile: "/run/secrets/bws-token",
        projectId: "project-1",
      },
      run: async () => ({ code: 1 }),
      readFile: () => "0.bitwarden-token-0123456789",
      logger,
    });
    const result = await store.save("bitwarden", "router", CANARY);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(CANARY);
    expect(JSON.stringify(result)).not.toContain("bitwarden-token");
    expect(lines.join("\n")).not.toContain(CANARY);
  });

  test("the value is scrubbed from a log line written during the save", async () => {
    const { logger } = captureLogs();
    let scrubbed: string | undefined;
    const store = createSecretStore({
      openbao: {
        addr: "https://bao.example",
        tokenFile: "/run/secrets/bao-token",
        mount: "kv",
      },
      fetch: (async () => {
        scrubbed = logger.scrub(`sent ${CANARY}`);
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
      readFile: () => "hvs.token-0123456789abcdef",
      logger,
    });
    expect(await store.save("openbao", "router", CANARY)).toEqual({ ok: true });
    expect(scrubbed).not.toContain(CANARY);
  });
});

describe("H-63: the store write always asks", () => {
  /**
   * H-63 review 3: this goes through `assembleHub`, so it fails if the `alwaysAskTool`
   * wiring in `assemble.ts` is removed, not just if the policy is wrong. Under YOLO a Hub
   * tool normally runs, so a `deny` after expiry and an approval row are the proof the ask
   * happened.
   */
  test("through the assembled Hub, the owner in YOLO still gets an approval for secret_save", async () => {
    const dir = mkdtempSync(join(tmpdir(), "h63-always-ask-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const config = testConfig({
      dataDir: dir,
      externalSecrets: {
        bitwarden: {
          accessTokenFile: "/run/secrets/bws-token",
          projectId: "project-1",
        },
      },
    });
    const assembled = await assembleHub(config, {
      logger: silentLogger,
      approvalTtlMs: 20,
    });
    cleanups.push(() => assembled.close());

    const owner = BOOTSTRAP_USER_ID;
    assembled.storage.users.update(owner, { approvalMode: "yolo" });
    ensureDefaultBot(assembled.storage, owner);
    const [bot] = assembled.storage.bots.list(owner);
    if (!bot) throw new Error("no default bot");
    const conversation = assembled.storage.conversations.create(owner, {
      id: newId("conversation"),
      botId: bot.id,
      title: "h63",
      createdAt: 0,
      updatedAt: 0,
    });
    const message = assembled.storage.messages.create(owner, {
      id: newId("message"),
      conversationId: conversation.id,
      role: "user",
      text: "save it",
      final: true,
      createdAt: 0,
    });
    const run = assembled.storage.runs.create(owner, {
      id: newId("run"),
      conversationId: conversation.id,
      botId: bot.id,
      triggerMessageId: message.id,
      status: "running",
      startedAt: 0,
    });
    const def = (name: string) =>
      defineTool({
        name,
        description: "test",
        params: thinkDef.params,
        targetable: false,
        risk: "write",
      });
    const call = (name: string, summary?: string) => ({
      userId: owner,
      bot,
      runId: run.id,
      tool: def(name).spec,
      args: {},
      deviceId: undefined,
      risk: "write" as const,
      tainted: false,
      callId: newId("toolCall"),
      signal: new AbortController().signal,
      ...(summary !== undefined ? { summary } : {}),
    });

    // A Hub tool that isn't the store tool runs unasked under YOLO: the control.
    expect((await assembled.approvals.authorize(call("think"))).decision).toBe(
      "allow",
    );

    // H-63 review 3: the card carries the caller's summary through to the approval row,
    // so the owner sees what is saved where, never the value.
    const summary = 'Save "Router password" to bitwarden as "router"';
    const asked = await assembled.approvals.authorize(
      call(SECRET_STORE_TOOL, summary),
    );
    expect(asked.decision).toBe("deny");
    if (asked.decision !== "deny") throw new Error("expected deny");
    expect(asked.reason).toContain("approved");
    const raised = assembled.storage.approvals.list(owner, { runId: run.id });
    expect(raised).toHaveLength(1);
    expect(raised[0]?.tool).toBe(SECRET_STORE_TOOL);
    expect(raised[0]?.summary).toBe(summary);
    expect(JSON.stringify(raised[0])).not.toContain(CANARY);
  });
});
