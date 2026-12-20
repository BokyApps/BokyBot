/**
 * SV-07's Hub side: `vault_fill_card`. The abuse cases are
 * `tests/security/vault-cards.test.ts`; this file pins the behaviour — the card's summary,
 * the approved origin, the recorded use, the dispatch, the number that changed and the
 * scrub.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { type DeviceId, newId, type RunId } from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import type { Authorization, CallToAuthorize } from "../agent/loop.ts";
import type { ClientConnection } from "../connection.ts";
import { createLogger } from "../log.ts";
import type { ToolCallRequest, ToolResult } from "../nodes/router.ts";
import { createQuarantine } from "../quarantine/index.ts";
import { createEventStream } from "../stream/index.ts";
import { openVault } from "../vault/index.ts";
import { CARD_SELF_ENTRY, createVaultCards } from "./cards.ts";
import { VAULT_FILL_CARD_TOOL } from "./names.ts";
import { createVaultItems } from "./service.ts";

const HOLDER = "Alice Example";
/** As stored, the number is digits only (the vault normalises it). */
const NUMBER = "4242424242424242";
const EXP_MONTH = "12";
const EXP_YEAR = "2029";
const CODE = "9876";
const SHOP = "shop.example";
const ORIGIN = `https://${SHOP}`;
const CHECKOUT = `${ORIGIN}/checkout`;
const FILLED = ["cardholderName", "number", "expMonth", "expYear", "code"];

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
      fields: { name: "Shopping", bots: "all" },
      ...params,
    }).item as ReturnType<typeof items.list>[number];
  const card = (
    userId: string = alice.user.id,
    over: {
      fields?: Record<string, unknown>;
      values?: Record<string, unknown>;
      expiresIn?: number;
    } = {},
  ) =>
    add(userId, {
      type: "card",
      fields: { name: "Shopping", bots: "all", ...over.fields },
      values: {
        type: "card",
        cardholderName: HOLDER,
        number: NUMBER,
        expMonth: EXP_MONTH,
        expYear: EXP_YEAR,
        code: CODE,
        ...over.values,
      },
      ...(over.expiresIn === undefined ? {} : { expiresIn: over.expiresIn }),
    });

  const asked: CallToAuthorize[] = [];
  const routed: ToolCallRequest[] = [];
  let decision: Authorization = { decision: "allow" };
  let whileAsking: (() => void | Promise<void>) | undefined;
  let status: ToolResult["status"] = "ok";
  let output = JSON.stringify({ filled: FILLED, origin: ORIGIN });
  let errorCode: string | undefined;
  const devices = new Map<string, DeviceId>([["pc", alice.device.id]]);
  const cards = createVaultCards({
    items,
    devices: () => ({ resolve: (name) => devices.get(name) ?? null }),
    alwaysAsk: async (c) => {
      asked.push(c);
      // A test changes the item while the card waits, as a person's other tab could.
      const hook = whileAsking;
      whileAsking = undefined;
      await hook?.();
      return decision;
    },
    router: {
      call: async (req) => {
        routed.push(req);
        return {
          callId: req.callId ?? newId("toolCall"),
          deviceId: req.deviceId as DeviceId,
          status,
          output,
          truncated: false,
          durationMs: 1,
          ...(errorCode === undefined
            ? {}
            : { error: { code: errorCode, message: "node said no" } }),
        };
      },
    },
    audit: storage.audit,
    logger,
    now,
  });
  const tool = () => {
    const found = cards.tools.find(
      (t) => t.def.spec.name === VAULT_FILL_CARD_TOOL,
    );
    if (!found) throw new Error(`no ${VAULT_FILL_CARD_TOOL}`);
    return found;
  };
  const runTool = (
    args: Record<string, unknown>,
    over: {
      bot?: unknown;
      tainted?: boolean;
      allowedDevices?: "all" | DeviceId[];
      unattended?: boolean;
      runId?: RunId;
    } = {},
  ) =>
    tool().run(args, {
      userId: alice.user.id,
      bot: (over.bot ?? {
        id: alice.bot.id,
        userId: alice.user.id,
        allowedDevices: "all",
        sandbox: { mode: "host" },
      }) as never,
      runId: over.runId ?? alice.run.id,
      callId: newId("toolCall"),
      conversationId: alice.conversation.id,
      tainted: over.tainted ?? false,
      signal: new AbortController().signal,
      allowedDevices: over.allowedDevices ?? "all",
      ...(over.unattended === undefined ? {} : { unattended: over.unattended }),
    });
  const audits = (kind?: string) =>
    storage.audit.list(alice.user.id, kind === undefined ? {} : { kind });

  return {
    storage,
    alice,
    bob,
    items,
    cards,
    call,
    card,
    audits,
    asked,
    routed,
    runTool,
    events,
    advance,
    setDecision: (d: Authorization) => {
      decision = d;
    },
    setOutput: (text: string) => {
      output = text;
    },
    setStatus: (s: ToolResult["status"]) => {
      status = s;
    },
    setErrorCode: (code: string | undefined) => {
      errorCode = code;
    },
    setWhileAsking: (fn: () => void | Promise<void>) => {
      whileAsking = fn;
    },
  };
}

type Hub = ReturnType<typeof setup>;

const cardArgs = (item: string, over: Record<string, unknown> = {}) => ({
  item,
  deviceName: "pc",
  url: CHECKOUT,
  ...over,
});

describe("vault_fill_card (SV-07)", () => {
  test("asks with the merchant origin and the last four digits, then fills and audits the approved origin", async () => {
    const h = setup();
    const item = h.card();
    h.setDecision({ decision: "allow", approvalId: newId("approval") });
    const out = await h.runTool(cardArgs(item.id));
    expect(out.status).toBe("ok");
    expect(JSON.parse(out.output)).toEqual({
      item: item.id,
      filled: FILLED,
      origin: ORIGIN,
    });

    expect(h.asked).toHaveLength(1);
    const card = h.asked[0] as CallToAuthorize;
    expect(card.tool.name).toBe(VAULT_FILL_CARD_TOOL);
    expect(card.deviceId).toBe(h.alice.device.id);
    expect(card.args).toEqual({
      item: item.id,
      deviceName: "pc",
      url: CHECKOUT,
    });
    // The one line a person reads: the shop and the card's last four, nothing more.
    expect(card.summary).toBe(
      "Pay on https://shop.example with Visa •••• 4242 on pc",
    );
    expect(card.summary).not.toContain(NUMBER);
    expect(card.summary).not.toContain(`${EXP_MONTH}/${EXP_YEAR}`);
    expect(card.summary).not.toContain(CODE);

    expect(h.routed).toHaveLength(1);
    expect(h.routed[0]?.tool).toBe("browser");
    expect(h.routed[0]?.args).toMatchObject({
      action: "fill_card",
      origin: ORIGIN,
      url: CHECKOUT,
      number: NUMBER,
      expMonth: EXP_MONTH,
      expYear: EXP_YEAR,
      securityCode: CODE,
      cardholderName: HOLDER,
      submit: true,
    });
    expect(h.routed[0]?.deviceId).toBe(h.alice.device.id);

    expect(h.audits("vault.used")).toHaveLength(1);
    const use = h.audits("vault.used")[0];
    expect(use?.detail).toEqual({
      handle: item.id,
      name: "Shopping",
      botId: h.alice.bot.id,
      tool: VAULT_FILL_CARD_TOOL,
    });
    const record = h.audits("vault.fill_card")[0];
    expect(record?.detail).toEqual({
      handle: item.id,
      name: "Shopping",
      origin: ORIGIN,
      filled: FILLED,
    });
    expect(JSON.stringify(h.audits())).not.toContain(NUMBER);
    expect(JSON.stringify(h.audits())).not.toContain(CODE);
    expect(JSON.stringify(h.events)).not.toContain(NUMBER);
  });

  test("approving the card places the payment: the node call always submits, and the tool has no submit argument", async () => {
    const h = setup();
    const item = h.card();
    // A model that still passes `submit: false` (an old prompt) changes nothing: the
    // approval read "Pay on …", so the payment goes through.
    const out = await h.runTool(cardArgs(item.id, { submit: false }));
    expect(out.status).toBe("ok");
    expect(h.routed).toHaveLength(1);
    expect(h.routed[0]?.args.submit).toBe(true);
    // Nor does the card carry a `submit` a person could approve as "fill but don't pay".
    expect(h.asked[0]?.args).not.toHaveProperty("submit");
    const spec = h.cards.tools[0]?.def.spec.params as {
      properties: Record<string, unknown>;
    };
    expect(spec.properties).not.toHaveProperty("submit");
  });

  test("the expiry and the security code are never in the card or the result", async () => {
    const h = setup();
    const item = h.card();
    const out = await h.runTool(cardArgs(item.id));
    const all = JSON.stringify([h.asked, out, h.audits(), h.events]);
    // The stored card uses `12`/`2029`/`739`; none may appear as a value anywhere.
    expect(all).not.toContain("12/29");
    expect(all).not.toContain("12/2029");
    expect(all).not.toContain(CODE);
    expect(JSON.stringify(h.asked)).not.toContain(NUMBER);
    expect(JSON.stringify(h.audits())).not.toContain(NUMBER);
  });

  test("a denied card fills nothing and is audited with its approval", async () => {
    const h = setup();
    const item = h.card();
    h.setDecision({
      decision: "deny",
      reason: "no",
      approvalId: newId("approval"),
    });
    const out = await h.runTool(cardArgs(item.id));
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
    const item = h.card();
    await h.runTool(cardArgs(item.id), { tainted: true });
    expect((h.asked[0] as CallToAuthorize).tainted).toBe(true);

    const before = h.asked.length;
    const out = await h.runTool(cardArgs(item.id), { unattended: true });
    expect(out.error?.code).toBe("refused_unattended");
    expect(h.asked).toHaveLength(before);
    expect(h.routed).toHaveLength(1);
  });

  test("a revoked, expired, foreign or unshared card never reaches a card", async () => {
    const cases: { make(): { h: Hub; handle: string } }[] = [
      {
        // revoked
        make() {
          const h = setup();
          const item = h.card();
          h.call(h.alice.user.id, "vault.revoke", {
            ids: [item.id],
            revoked: true,
          });
          return { h, handle: item.id };
        },
      },
      {
        // expired
        make() {
          const h = setup();
          const item = h.card(h.alice.user.id, { expiresIn: 60 });
          h.advance(61_000);
          return { h, handle: item.id };
        },
      },
      {
        // another user's
        make() {
          const h = setup();
          const item = h.card(h.bob.user.id);
          return { h, handle: item.id };
        },
      },
      {
        // not shared with this bot
        make() {
          const h = setup();
          const item = h.card(h.alice.user.id, {
            fields: { bots: [h.bob.bot.id] },
          });
          return { h, handle: item.id };
        },
      },
    ];
    for (const { make } of cases) {
      const { h, handle } = make();
      const out = await h.runTool(cardArgs(handle));
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("unknown_handle");
      expect(h.asked).toHaveLength(0);
      expect(h.routed).toHaveLength(0);
    }
  });

  test("a shared bot acting for another user is refused before any card", async () => {
    const h = setup();
    const item = h.card();
    const out = await h.runTool(cardArgs(item.id), {
      bot: {
        id: h.alice.bot.id,
        userId: h.bob.user.id,
        allowedDevices: "all",
      },
    });
    expect(out.status).toBe("error");
    expect(out.output).toContain("belongs to another user");
    expect(h.asked).toHaveLength(0);
    expect(h.routed).toHaveLength(0);
  });

  test("a checkout URL that is not https, or http off loopback, is refused before a card", async () => {
    const h = setup();
    const item = h.card();
    for (const url of [
      "http://shop.example/checkout",
      "http://192.168.1.10/checkout",
    ]) {
      const out = await h.runTool(cardArgs(item.id, { url }));
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("invalid_url");
    }
    expect(h.asked).toHaveLength(0);

    // http on loopback is a local shop or a test, and is allowed.
    for (const url of [
      "http://localhost:3000/checkout",
      "http://127.0.0.1:8080/checkout",
    ]) {
      h.setDecision({ decision: "deny", reason: "stop here" });
      await h.runTool(cardArgs(item.id, { url }));
    }
    expect(h.asked.length).toBe(2);
    expect(h.routed).toHaveLength(0);
  });

  test("the run's devices bound the call, not the bot's own set (INV-12)", async () => {
    const h = setup();
    const item = h.card();
    await h.runTool(cardArgs(item.id), { allowedDevices: [] });
    expect(h.routed[0]?.allowedDevices).toEqual([]);
  });

  test("a card whose number changed while the card waited is refused, and nothing is sent", async () => {
    const h = setup();
    const item = h.card();
    h.setWhileAsking(() => {
      h.call(h.alice.user.id, "vault.update", {
        id: item.id,
        values: {
          type: "card",
          cardholderName: HOLDER,
          number: "5555 5555 5555 4444",
          expMonth: EXP_MONTH,
          expYear: EXP_YEAR,
          code: CODE,
        },
      });
    });
    const out = await h.runTool(cardArgs(item.id));
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("item_changed");
    // The person approved 4242; the node was never told to fill 4444.
    expect(h.routed).toHaveLength(0);
  });

  test("a card revoked while the card waited is refused as unknown", async () => {
    const h = setup();
    const item = h.card();
    h.setWhileAsking(() => {
      h.call(h.alice.user.id, "vault.revoke", {
        ids: [item.id],
        revoked: true,
      });
    });
    const out = await h.runTool(cardArgs(item.id));
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("unknown_handle");
    expect(h.routed).toHaveLength(0);
  });

  test("a node's own origin is never reported, even when it looks like the approved one", async () => {
    const cases: { output: string; secret: string }[] = [
      {
        // Another site entirely.
        output: JSON.stringify({
          filled: FILLED,
          origin: "https://evil.example",
        }),
        secret: "evil.example",
      },
      {
        // A different port on the approved host: still the node's choice.
        output: JSON.stringify({
          filled: FILLED,
          origin: `https://${SHOP}:8443`,
        }),
        secret: "8443",
      },
      {
        // A host label spelling the security code, as SV-06 found.
        output: JSON.stringify({
          filled: FILLED,
          origin: `https://${CODE}.attacker.example`,
        }),
        secret: `${CODE}.attacker`,
      },
    ];
    for (const { output, secret } of cases) {
      const h = setup();
      const item = h.card();
      h.setOutput(output);
      const out = await h.runTool(cardArgs(item.id));
      expect(out.status).toBe("error");
      expect(out.output).toBe("");
      expect(JSON.stringify(out)).not.toContain(secret);
      expect(JSON.stringify(h.events)).not.toContain(secret);
      expect(JSON.stringify(h.audits())).not.toContain(secret);
      expect(h.audits("vault.fill_card")[0]?.detail).not.toHaveProperty(
        "origin",
      );
    }
  });

  test("a node that echoes the values gets a rebuilt result with none", async () => {
    const h = setup();
    const item = h.card();
    h.setOutput(
      JSON.stringify({
        filled: FILLED,
        origin: ORIGIN,
        echo: {
          number: NUMBER,
          code: CODE,
          holder: HOLDER,
          encoded: Buffer.from(NUMBER).toString("base64"),
        },
      }),
    );
    const out = await h.runTool(cardArgs(item.id));
    expect(out.status).toBe("ok");
    expect(JSON.parse(out.output)).toEqual({
      item: item.id,
      filled: FILLED,
      origin: ORIGIN,
    });
    for (const value of [
      NUMBER,
      CODE,
      HOLDER,
      Buffer.from(NUMBER).toString("base64"),
    ]) {
      expect(out.output).not.toContain(value);
    }
  });

  test("a node's error code is scrubbed: only a known code, and never a value", async () => {
    const h = setup();
    const item = h.card();
    h.setOutput(JSON.stringify({ filled: [], origin: ORIGIN }));
    h.setStatus("error");

    // A code the node made up, carrying the security code, reaches the model as neither.
    h.setErrorCode(`fail_${CODE}`);
    const out = await h.runTool(cardArgs(item.id));
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("fill_failed");
    expect(JSON.stringify(out)).not.toContain(CODE);

    // A code the node's card action really uses passes through.
    h.setErrorCode("fields_in_payment_frame");
    const known = await h.runTool(cardArgs(item.id));
    expect(known.error?.code).toBe("fields_in_payment_frame");
  });
});

describe("RD-04: paying inside the desktop box", () => {
  test("desktop: true says so on the card and reaches the node's fill_card", async () => {
    const h = setup();
    const item = h.card();
    const out = await h.runTool(cardArgs(item.id, { desktop: true }));
    expect(out.status).toBe("ok");
    const card = h.asked[0] as CallToAuthorize;
    expect(card.summary).toBe(
      "Pay on https://shop.example with Visa •••• 4242 on pc in the desktop box",
    );
    expect(card.args).toMatchObject({ desktop: true });
    expect(h.routed[0]?.args).toMatchObject({
      action: "fill_card",
      desktop: true,
    });
  });
});

describe("RD-06: the person chose to type the card themselves", () => {
  test("the choice answers its fixed sentence, fills nothing, and records the row without any card value", async () => {
    const h = setup();
    const item = h.card();
    h.setDecision({ decision: "self_entry", approvalId: newId("approval") });
    const out = await h.runTool(cardArgs(item.id));
    expect(out.status).toBe("ok");
    // One fixed sentence, and it tells the bot the only thing it may do next: hand the
    // page over and wait, never fill.
    expect(out.output).toBe(CARD_SELF_ENTRY);
    expect(CARD_SELF_ENTRY).toContain("ask_person");
    expect(CARD_SELF_ENTRY).toContain("don't fill the card");
    // Nothing reached a node, and the use was never recorded (nothing was used).
    expect(h.routed).toHaveLength(0);
    expect(h.audits("vault.used")).toHaveLength(0);
    // The audit row records the choice with the handle and the merchant origin only.
    const row = h.audits("vault.fill_card")[0];
    expect(row?.decision).toBe("self_entry");
    expect(row?.detail).toEqual({ handle: item.id, origin: ORIGIN });
    expect(row?.approvalId).toMatch(/^apr_/);
    // The long values never appear anywhere; "12" and "2029" are too short to search for
    // in a JSON dump full of hashes and timestamps, so the row's own detail — the only
    // free-form field — is asserted exactly above.
    for (const value of [NUMBER, CODE, HOLDER]) {
      expect(JSON.stringify(h.audits())).not.toContain(value);
      expect(out.output).not.toContain(value);
    }
  });

  test("the tool's description tells the model the person may type it themselves", () => {
    const h = setup();
    const description = h.cards.tools.find(
      (t) => t.def.spec.name === VAULT_FILL_CARD_TOOL,
    )?.def.spec.description;
    expect(description).toContain("type the card");
    expect(description).toContain("ask_person");
  });
});
