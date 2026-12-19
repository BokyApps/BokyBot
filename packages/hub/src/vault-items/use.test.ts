/**
 * SV-05's use paths on the Items service: `resolveForBot` (every refusal, the recorded use)
 * and `vault_run` (the ask, the environment, the confinement, the scrub). The Hub-side
 * abuse cases are `tests/security/vault-use.test.ts`; this file pins the behaviour.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { type BotId, type DeviceId, newId } from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import type { Authorization, CallToAuthorize } from "../agent/loop.ts";
import type { ClientConnection } from "../connection.ts";
import { createLogger } from "../log.ts";
import type { ToolCallRequest } from "../nodes/router.ts";
import { createQuarantine } from "../quarantine/index.ts";
import { createEventStream } from "../stream/index.ts";
import { openVault } from "../vault/index.ts";
import { createVaultItems } from "./service.ts";
import { createVaultUses } from "./use.ts";

const KEY = "tvly-sv05-unit-0123456789";

function setup() {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  // No pending approval from the seed stands in for a card the test would answer.
  storage.approvals.delete(alice.user.id, alice.approval.id);
  storage.approvals.delete(bob.user.id, bob.approval.id);
  let clock = T0;
  const now = () => clock;
  const advance = (ms: number) => {
    clock += ms;
  };
  const logger = createLogger({ level: "silent" });
  const events: unknown[] = [];
  const stream = createEventStream({
    storage,
    logger,
    now,
    onEvents: (_userId, batch) => events.push(...batch),
  });
  const vault = openVault({
    db: storage.db,
    dataDir: "/nonexistent/data",
    key: {
      secretFile: "/nonexistent/secret",
      secretFileRequired: false,
      envSecret: randomBytes(32).toString("base64"),
    },
    logger,
    now,
  });
  const quarantine = createQuarantine({
    db: storage.db,
    vault,
    stream,
    logger,
    now,
  });
  const items = createVaultItems({
    db: storage.db,
    vault,
    stream,
    audit: storage.audit,
    quarantine,
    logger,
    now,
  });
  // biome-ignore lint/suspicious/noExplicitAny: test-only dispatch across method types
  type Dispatch = (conn: ClientConnection, params: unknown) => any;
  const methods = (items.handler.client.methods ?? {}) as Record<
    string,
    Dispatch
  >;
  const call = (userId: string, method: string, params: unknown) =>
    (methods[method] as Dispatch)(
      { identity: { userId } } as unknown as ClientConnection,
      params,
    );
  const add = (userId: string, params: Record<string, unknown>) =>
    call(userId, "vault.add", {
      fields: { name: "Item", bots: "all" },
      ...params,
    }).item as ReturnType<typeof items.list>[number];

  const asked: CallToAuthorize[] = [];
  const routed: ToolCallRequest[] = [];
  let decision: Authorization = { decision: "allow" };
  let output = "ok";
  const rewrites: unknown[] = [];
  const devices = new Map<string, DeviceId>([["pc", alice.device.id]]);
  const vaultUses = createVaultUses({
    items,
    devices: () => ({ resolve: (name) => devices.get(name) ?? null }),
    alwaysAsk: async (c) => {
      asked.push(c);
      return decision;
    },
    router: {
      call: async (req) => {
        routed.push(req);
        const callId = req.callId ?? newId("toolCall");
        const deviceId = req.deviceId as DeviceId;
        const rewrite = await req.beforeDispatch?.({
          callId,
          deviceId,
          ownerId: req.userId,
          tool: req.tool,
          risk: req.risk,
          issuedAt: 0,
          expiresAt: 0,
          timeoutMs: 1,
        });
        if (rewrite) rewrites.push(rewrite);
        return {
          callId,
          deviceId,
          status: "ok",
          output,
          truncated: false,
          durationMs: 1,
        };
      },
    },
    audit: storage.audit,
    sandboxCeiling: () => undefined,
    logger,
    now,
  });
  const runTool = (
    args: Record<string, unknown>,
    over: {
      bot?: unknown;
      tainted?: boolean;
      allowedDevices?: "all" | DeviceId[];
      unattended?: boolean;
    } = {},
  ) => {
    const tool = vaultUses.tools[0];
    if (!tool) throw new Error("no vault_run tool");
    return tool.run(args, {
      userId: alice.user.id,
      bot: (over.bot ?? {
        id: alice.bot.id,
        userId: alice.user.id,
        allowedDevices: "all",
        sandbox: { mode: "host" },
      }) as never,
      runId: alice.run.id,
      callId: newId("toolCall"),
      conversationId: alice.conversation.id,
      tainted: over.tainted ?? false,
      signal: new AbortController().signal,
      allowedDevices: over.allowedDevices ?? "all",
      ...(over.unattended === undefined ? {} : { unattended: over.unattended }),
    });
  };
  const apiKey = (
    userId: string = alice.user.id,
    fields: Record<string, unknown> = {},
    expiresIn?: number,
  ) =>
    add(userId, {
      type: "api_key",
      fields: { name: "Tavily", service: "tavily", bots: "all", ...fields },
      values: { type: "api_key", key: KEY },
      ...(expiresIn === undefined ? {} : { expiresIn }),
    });
  const audits = (kind?: string) =>
    storage.audit.list(alice.user.id, kind === undefined ? {} : { kind });

  return {
    storage,
    alice,
    bob,
    items,
    vaultUses,
    call,
    add,
    apiKey,
    audits,
    asked,
    routed,
    rewrites,
    runTool,
    events,
    advance,
    setDecision: (d: Authorization) => {
      decision = d;
    },
    setOutput: (text: string) => {
      output = text;
    },
  };
}

type Hub = ReturnType<typeof setup>;

/** The run's context as `resolveForBot` takes it: the user, and the bot's owner. */
const useCtx = (h: Hub, over: { botId?: BotId; botUserId?: string } = {}) => ({
  userId: h.alice.user.id,
  bot: {
    id: over.botId ?? h.alice.bot.id,
    userId: (over.botUserId ?? h.alice.user.id) as typeof h.alice.user.id,
  },
});

describe("resolveForBot (SV-05)", () => {
  test("a use opens the key, records lastUsedAt and audits the handle, never the value", () => {
    const h = setup();
    const item = h.apiKey();
    const used = h.items.resolveForBot(useCtx(h), item.id, {
      type: "api_key",
      tool: "vault_run",
    });
    if ("error" in used) throw new Error(used.error);
    expect(used.values.key).toBe(KEY);

    const rows = h.audits("vault.used");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.detail).toEqual({
      handle: item.id,
      name: item.name,
      botId: h.alice.bot.id,
      tool: "vault_run",
    });
    expect(JSON.stringify(rows)).not.toContain(KEY);
    const listed = h.items.list(h.alice.user.id).find((i) => i.id === item.id);
    expect(listed?.lastUsedAt).toBe(T0);
  });

  test("record: false authorizes without a lastUsedAt or a vault.used row", () => {
    const h = setup();
    const item = h.apiKey();
    const used = h.items.resolveForBot(useCtx(h), item.id, {
      type: "api_key",
      tool: "vault_run",
      record: false,
    });
    expect("error" in used).toBe(false);
    expect(h.audits("vault.used")).toHaveLength(0);
    expect(
      h.items.list(h.alice.user.id).find((i) => i.id === item.id)?.lastUsedAt,
    ).toBeUndefined();
  });

  test("an unknown handle, another user's item and an expired item are one answer", () => {
    const h = setup();
    const bobs = h.apiKey(h.bob.user.id);
    const expiring = h.apiKey(h.alice.user.id, {}, 60);
    h.advance(61_000);
    const answers = [
      h.items.resolveForBot(useCtx(h), `vlt_${"z".repeat(26)}`, {
        type: "api_key",
        tool: "t",
      }),
      h.items.resolveForBot(useCtx(h), bobs.id, { type: "api_key", tool: "t" }),
      h.items.resolveForBot(useCtx(h), expiring.id, {
        type: "api_key",
        tool: "t",
      }),
    ];
    for (const answer of answers) {
      expect(answer).toEqual({ error: "no vault item by that handle" });
    }
  });

  test("a revoked item and a wrong type name the rule they refused", () => {
    const h = setup();
    const item = h.apiKey();
    h.call(h.alice.user.id, "vault.revoke", {
      ids: [item.id],
      revoked: true,
    });
    expect(
      h.items.resolveForBot(useCtx(h), item.id, { type: "api_key", tool: "t" }),
    ).toEqual({ error: "that vault item is revoked" });

    const login = h.add(h.alice.user.id, {
      type: "login",
      fields: {
        name: "Bank",
        sites: [{ host: "bank.example", match: "domain" }],
        bots: "all",
      },
      values: { type: "login", username: "alice", password: "pw" },
    });
    expect(
      h.items.resolveForBot(useCtx(h), login.id, {
        type: "api_key",
        tool: "t",
      }),
    ).toEqual({ error: "that vault item is not an api_key item" });
  });

  test("a bot not on the item's list, and a bot of another user, are refused", () => {
    const h = setup();
    const item = h.apiKey(h.alice.user.id, { bots: [h.bob.bot.id] });
    expect(
      h.items.resolveForBot(useCtx(h), item.id, { type: "api_key", tool: "t" }),
    ).toEqual({ error: "this bot is not on that vault item's list" });
    // The shared bot: its owner is Alice, the run's user is Bob.
    expect(
      h.items.resolveForBot(useCtx(h, { botUserId: h.bob.user.id }), item.id, {
        type: "api_key",
        tool: "t",
      }),
    ).toEqual({
      error:
        "this bot belongs to another user, so it can't use your vault items",
    });
  });

  test("web search takes only active api_key items marked useFor web_search, newest first", () => {
    const h = setup();
    const tavily = h.add(h.alice.user.id, {
      type: "api_key",
      fields: {
        name: "Tavily",
        service: "tavily",
        useFor: ["web_search"],
        bots: "all",
      },
      values: { type: "api_key", key: KEY },
    });
    h.advance(1_000);
    const exa = h.add(h.alice.user.id, {
      type: "api_key",
      fields: {
        name: "Exa",
        service: "exa",
        useFor: ["web_search"],
        bots: "all",
      },
      values: { type: "api_key", key: "exa-sv05-0123456789abcdef" },
    });
    // No useFor: an unknown key may be used for nothing until a person turns a power on.
    h.add(h.alice.user.id, {
      type: "api_key",
      fields: {
        name: "Other",
        service: "custom",
        hosts: ["api.example.com"],
        bots: "all",
      },
      values: { type: "api_key", key: "custom-sv05-0123456789abcdef" },
    });
    h.add(h.alice.user.id, {
      type: "api_key",
      fields: {
        name: "GitHub",
        service: "github",
        useFor: ["web_search"],
        bots: "all",
      },
      values: { type: "api_key", key: "ghp-sv05-0123456789abcdef" },
    });
    expect(h.items.webSearchItems(h.alice.user.id).map((i) => i.id)).toEqual([
      exa.id,
      tavily.id,
    ]);
  });
});

describe("vault_run (SV-05)", () => {
  const args = (item: string) => ({
    item,
    deviceName: "pc",
    command:
      'curl -s -H "X-Api-Key: $TAVILY_API_KEY" https://api.tavily.com/search',
  });

  test("asks a person first with the handle only, then puts the key in the command's env", async () => {
    const h = setup();
    const item = h.apiKey();
    h.setDecision({ decision: "allow", approvalId: newId("approval") });
    const out = await h.runTool(args(item.id));
    expect(out.status).toBe("ok");

    expect(h.asked).toHaveLength(1);
    const card = h.asked[0] as CallToAuthorize;
    expect(card.tool.name).toBe("vault_run");
    expect(card.deviceId).toBe(h.alice.device.id);
    expect(card.args).toEqual(args(item.id));
    expect(JSON.stringify(card)).not.toContain(KEY);
    expect(card.tainted).toBe(false);

    expect(h.routed).toHaveLength(1);
    expect(h.routed[0]?.tool).toBe("shell");
    expect(h.routed[0]?.args).toEqual({
      command: args(item.id).command,
      env: { TAVILY_API_KEY: KEY },
    });
    expect(h.routed[0]?.deviceId).toBe(h.alice.device.id);

    // The use is recorded once, at dispatch, with the handle and not the value.
    expect(h.audits("vault.used")).toHaveLength(1);
    const dispatch = h.audits("vault.run");
    expect(dispatch[0]?.detail).toMatchObject({
      handle: item.id,
      envName: "TAVILY_API_KEY",
      sandboxMode: "host",
    });
    expect(JSON.stringify(h.audits())).not.toContain(KEY);
  });

  test("a denied card runs nothing and is audited with the decision", async () => {
    const h = setup();
    const item = h.apiKey();
    h.setDecision({
      decision: "deny",
      reason: "no",
      approvalId: newId("approval"),
    });
    const out = await h.runTool(args(item.id));
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("denied");
    expect(h.routed).toHaveLength(0);
    expect(h.audits("vault.used")).toHaveLength(0);
    const denied = h.audits("tool.denied");
    expect(denied[0]?.decision).toBe("deny");
    expect(typeof denied[0]?.approvalId).toBe("string");
  });

  test("a tainted run's card says so, and an unattended run asks nobody", async () => {
    const h = setup();
    const item = h.apiKey();
    await h.runTool(args(item.id), { tainted: true });
    expect((h.asked[0] as CallToAuthorize).tainted).toBe(true);

    const before = h.asked.length;
    const out = await h.runTool(args(item.id), { unattended: true });
    expect(out.error?.code).toBe("refused_unattended");
    expect(h.asked).toHaveLength(before);
    expect(h.routed).toHaveLength(1);
  });

  test("a confined bot's command is sent as the node's sandbox call, key and all", async () => {
    const h = setup();
    const item = h.apiKey();
    await h.runTool(args(item.id), {
      bot: {
        id: h.alice.bot.id,
        userId: h.alice.user.id,
        allowedDevices: "all",
        sandbox: { mode: "sandboxed" },
      },
    });
    const rewrite = h.rewrites[0] as {
      tool: string;
      args: { command: string; env: Record<string, string> };
    };
    expect(rewrite.tool).toBe("sandbox");
    expect(rewrite.args.command).toBe(args(item.id).command);
    expect(rewrite.args.env).toEqual({ TAVILY_API_KEY: KEY });
    expect(h.audits("vault.run")[0]?.detail).toMatchObject({
      sandboxMode: "sandboxed",
    });
  });

  test("the run's devices bound the call, not the bot's own set (INV-12)", async () => {
    const h = setup();
    const item = h.apiKey();
    await h.runTool(args(item.id), { allowedDevices: [] });
    expect(h.routed[0]?.allowedDevices).toEqual([]);
  });

  test("an item with no usable environment name never reaches a command", async () => {
    const h = setup();
    // An item stored before SV-01's env-name rule (or a hand-edited row) has no name; the
    // schema refuses the dangerous ones at `vault.add`, and the tool checks again (SV-05).
    const item = h.apiKey();
    h.storage.db
      .query("UPDATE vault_items SET fields = ? WHERE id = ?")
      .run(
        JSON.stringify({ service: "custom", hosts: ["api.example.com"] }),
        item.id,
      );
    const out = await h.runTool(args(item.id));
    expect(out.error?.code).toBe("invalid_item");
    expect(h.asked).toHaveLength(0);
    expect(h.routed).toHaveLength(0);
  });

  test("a key echoed by the command is scrubbed, raw and encoded", async () => {
    const h = setup();
    const item = h.apiKey();
    const encoded = Buffer.from(KEY).toString("base64");
    const hex = Buffer.from(KEY).toString("hex");
    h.setOutput(`key=${KEY} b64=${encoded} hex=${hex}`);
    const out = await h.runTool(args(item.id));
    expect(out.output).not.toContain(KEY);
    expect(out.output).not.toContain(encoded);
    expect(out.output.toLowerCase()).not.toContain(hex);
  });
});
