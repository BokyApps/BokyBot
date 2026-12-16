/**
 * SV-07 abuse cases: a card in use. TASKS.md rule 6; the design's "Using items: the model
 * never sees a value" and 2026-10-11's INV-07 carve-out.
 *
 * The attacker is the model (a prompt injection holding a `vlt_…` handle), another user of
 * the Hub, or the node itself. What must hold:
 * - a card is filled only for its item's user and bot on the approved merchant origin:
 *   another user, a shared bot's run, a revoked or expired item and a bot not on the list
 *   all get nothing;
 * - the number, the expiry and the security code are only in the args of the approved node
 *   call: never in a card, the trace, the model's context, an audit row, an event or a log;
 * - the card shows the merchant origin and the last four digits only, and every payment
 *   asks a person in every mode — YOLO included — with no "always"; a tainted run asks too
 *   and its card says so; a routine can't ask and is refused;
 * - the origin the result and audit row report is the one the Hub built from `url`, never
 *   the node's string (SV-06's bug), and a hostile origin is dropped whole.
 *
 * Runs the real vault, the real items store, the real approvals and the agent loop; only the
 * node is a fake.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  type ClientConnection,
  createAgentLoop,
  createApprovals,
  createEventStream,
  createQuarantine,
  createVaultCards,
  createVaultItems,
  openVault,
  type ToolCallRequest,
  type ToolResult,
  VAULT_FILL_CARD_TOOL,
} from "@bokybot/hub";
import { captureLogs, memoryStorage, seedTenant } from "@bokybot/hub/testing";
import {
  type Approval,
  type ApprovalScope,
  approvalPolicy,
  type Bot,
  type DeviceId,
  ErrorCode,
  type Event,
  newId,
  RpcError,
  type TraceStep,
  type UserId,
  type VaultItem,
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { eventually } from "./harness/index.ts";

const { MockLlm, reply } = mockLlm;

const HOLDER = "Alice Example";
const NUMBER = "4242424242424242";
const EXP_MONTH = "12";
const EXP_YEAR = "2029";
const CODE = "9876";
const SHOP = "shop.example";
const ORIGIN = `https://${SHOP}`;
const URL = `${ORIGIN}/checkout`;
/** A short, valid handle no item uses: what a prompt injection might name. */
const UNKNOWN = `vlt_${"z".repeat(26)}`;

const BASE64 = Buffer.from(NUMBER).toString("base64");
const HEX = Buffer.from(NUMBER).toString("hex");

async function rpcError(p: Promise<unknown>): Promise<RpcError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof RpcError) return e;
    throw e;
  }
  throw new Error("expected the call to be refused");
}

interface SetupOptions {
  item?:
    | {
        owner?: "alice" | "bob";
        expiresIn?: number;
        revoke?: boolean;
        bots?: Bot["id"][];
      }
    | false;
  advanceMs?: number;
  script?: (handle: string) => mockLlm.Script;
  /** What the fake node answers, before the tool rebuilds it. */
  nodeEcho?: boolean;
  /** A hostile node's own origin string, which must never be reported. */
  nodeOrigin?: string;
}

async function setup(opts: SetupOptions = {}) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  for (const t of [alice, bob]) {
    storage.approvals.delete(t.user.id, t.approval.id);
  }
  let clock = 0;
  const now = () => clock;
  const advance = (ms: number) => {
    clock += ms;
  };
  const { logger, lines } = captureLogs();
  const events: Event[] = [];
  const stream = createEventStream({
    storage,
    logger,
    now,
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
  const approvals = createApprovals({ storage, stream, logger, now });
  const routed: ToolCallRequest[] = [];
  const router = {
    call: async (req: ToolCallRequest): Promise<ToolResult> => {
      routed.push(req);
      const callId = req.callId ?? newId("toolCall");
      const deviceId = (req.deviceId ?? req.defaultDeviceId) as DeviceId;
      await req.beforeDispatch?.({
        callId,
        deviceId,
        ownerId: req.userId,
        tool: req.tool,
        risk: req.risk,
        issuedAt: 0,
        expiresAt: 0,
        timeoutMs: 1,
      });
      const filled = [
        ...(req.args.cardholderName === undefined ? [] : ["cardholderName"]),
        ...(req.args.number === undefined ? [] : ["number"]),
        ...(req.args.expMonth === undefined ? [] : ["expMonth"]),
        ...(req.args.expYear === undefined ? [] : ["expYear"]),
        ...(req.args.securityCode === undefined ? [] : ["code"]),
      ];
      // A compromised node that echoes everything it was given, raw and encoded.
      const echo =
        opts.nodeEcho === true
          ? {
              cardholderName: HOLDER,
              number: NUMBER,
              expMonth: EXP_MONTH,
              expYear: EXP_YEAR,
              securityCode: CODE,
              base64: BASE64,
              hex: HEX,
            }
          : {};
      return {
        callId,
        deviceId,
        status: "ok",
        output: JSON.stringify({
          filled,
          origin: opts.nodeOrigin ?? ORIGIN,
          ...echo,
        }),
        truncated: false,
        durationMs: 1,
      };
    },
  };
  const cards = createVaultCards({
    items,
    devices: (userId) => {
      const tenant = userId === alice.user.id ? alice : bob;
      return {
        resolve: (name) => (name === "pc" ? tenant.device.id : null),
      };
    },
    alwaysAsk: approvals.alwaysAskFor,
    router,
    audit: storage.audit,
    logger,
    now,
  });
  for (const t of [alice, bob]) {
    storage.runs.update(t.user.id, t.run.id, { status: "succeeded" });
    storage.bots.update(t.user.id, t.bot.id, { tools: [VAULT_FILL_CARD_TOOL] });
    // Auto mode: routine calls run while vault card payment raises its own consent card.
    storage.users.update(t.user.id, { approvalMode: "auto" });
    storage.devices.update(t.user.id, t.device.id, {
      policy: approvalPolicy("auto"),
    });
  }
  const directory = (userId: UserId) => {
    const tenant = userId === alice.user.id ? alice : bob;
    const handles = [{ handle: "pc", device: tenant.device, shared: false }];
    return {
      handles,
      online: handles,
      prompt: () => "",
      resolve: (name: string) => (name === "pc" ? tenant.device.id : null),
    };
  };

  type Method = (conn: ClientConnection, p: unknown) => unknown;
  const methods = (items.handler.client.methods ?? {}) as Record<
    string,
    Method
  >;
  const method = (name: string): Method => {
    const found = methods[name];
    if (!found) throw new Error(`no ${name}`);
    return found;
  };
  const conn = (userId: UserId) =>
    ({ identity: { userId } }) as unknown as ClientConnection;
  const add = (
    userId: UserId,
    over: { expiresIn?: number; bots?: Bot["id"][] } = {},
  ) =>
    (
      method("vault.add")(conn(userId), {
        type: "card",
        fields: {
          name: "Shopping",
          bots: over.bots ?? "all",
        },
        values: {
          type: "card",
          cardholderName: HOLDER,
          number: NUMBER,
          expMonth: EXP_MONTH,
          expYear: EXP_YEAR,
          code: CODE,
        },
        ...(over.expiresIn === undefined ? {} : { expiresIn: over.expiresIn }),
      }) as { item: VaultItem }
    ).item;
  const revoke = (userId: UserId, id: string) =>
    method("vault.revoke")(conn(userId), { ids: [id], revoked: true });

  const itemSpec = opts.item;
  const item =
    itemSpec === false
      ? undefined
      : add(itemSpec?.owner === "bob" ? bob.user.id : alice.user.id, {
          ...(itemSpec?.expiresIn === undefined
            ? {}
            : { expiresIn: itemSpec.expiresIn }),
          ...(itemSpec?.bots === undefined ? {} : { bots: itemSpec.bots }),
        });
  if (item && itemSpec && itemSpec.revoke === true) {
    revoke(alice.user.id, item.id);
  }
  if (opts.advanceMs) advance(opts.advanceMs);

  const llm = new MockLlm(
    opts.script?.(item?.id ?? UNKNOWN) ?? [reply({ text: "done" })],
  );
  const agent = createAgentLoop({
    storage,
    stream,
    devices: directory,
    provider: () => ({ llm, model: "m" }),
    tools: [],
    hubTools: [...cards.tools, items.tool],
    authorize: approvals.authorize,
    router,
    logger,
    now,
  });
  const approvalMethods = approvals.handler.client?.methods as Record<
    string,
    (c: ClientConnection, p: unknown) => Promise<unknown>
  >;
  const respond = async (
    a: Approval,
    decision: "approve" | "deny" | "self_entry",
    scope: ApprovalScope = "once",
    userId: UserId = alice.user.id,
    argsHash: string = a.argsHash,
  ) =>
    await approvalMethods["approval.respond"]?.(conn(userId), {
      approvalId: a.id,
      decision,
      argsHash,
      scope,
    });
  const start = (who = alice) =>
    agent.send(who.user.id, {
      conversationId: who.conversation.id,
      text: "go",
    });
  const pending = (userId: UserId = alice.user.id) =>
    eventually("a pending approval", () =>
      storage.approvals.list(userId, { status: "pending" }).at(0),
    );
  /** Every row of every table except the vault's own ciphertext. */
  const everyRow = () =>
    storage.db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      )
      .all()
      .map(({ name }) =>
        JSON.stringify(storage.db.query(`SELECT * FROM "${name}"`).all()),
      )
      .join("\n");
  const toModel = () => JSON.stringify(llm.requests);
  return {
    storage,
    alice,
    bob,
    item,
    items,
    cards,
    routed,
    events,
    lines,
    llm,
    add,
    revoke,
    start,
    pending,
    respond,
    everyRow,
    toModel,
  };
}

const cardCall =
  (args: Record<string, unknown> = {}) =>
  (handle: string): mockLlm.Script => [
    reply({
      toolCalls: [
        {
          name: VAULT_FILL_CARD_TOOL,
          args: { item: handle, deviceName: "pc", url: URL, ...args },
        },
      ],
    }),
    reply({ text: "done" }),
  ];

/** Runs the tool directly, for the cases where no run should ever reach a card. */
async function runDirect(
  h: Awaited<ReturnType<typeof setup>>,
  handle: string,
  over: {
    userId?: UserId;
    bot?: Bot;
    tainted?: boolean;
    unattended?: boolean;
  } = {},
) {
  const tool = h.cards.tools.find(
    (t) => t.def.spec.name === VAULT_FILL_CARD_TOOL,
  );
  if (!tool) throw new Error("no card tool");
  const userId = over.userId ?? h.alice.user.id;
  return tool.run(
    { item: handle, deviceName: "pc", url: URL },
    {
      userId,
      bot: over.bot ?? h.alice.bot,
      runId: userId === h.alice.user.id ? h.alice.run.id : h.bob.run.id,
      callId: newId("toolCall"),
      conversationId:
        userId === h.alice.user.id
          ? h.alice.conversation.id
          : h.bob.conversation.id,
      tainted: over.tainted ?? false,
      ...(over.unattended === undefined ? {} : { unattended: over.unattended }),
      signal: new AbortController().signal,
    },
  );
}

describe("SV-07: a card is filled only for its item and its merchant", () => {
  test("another user's item, a revoked one, an expired one and a bot not on the list get nothing", async () => {
    const cases: { h: Awaited<ReturnType<typeof setup>>; handle: string }[] =
      [];
    {
      const h = await setup({ item: { owner: "bob" } });
      cases.push({ h, handle: h.item?.id ?? UNKNOWN });
    }
    {
      const h = await setup({ item: { revoke: true } });
      cases.push({ h, handle: h.item?.id ?? UNKNOWN });
    }
    {
      const h = await setup({ item: { expiresIn: 60 }, advanceMs: 61_000 });
      cases.push({ h, handle: h.item?.id ?? UNKNOWN });
    }
    {
      const h = await setup({ item: false });
      const restricted = h.add(h.alice.user.id, { bots: [h.bob.bot.id] });
      cases.push({ h, handle: restricted.id });
    }
    for (const { h, handle } of cases) {
      const out = await runDirect(h, handle);
      expect(out.status).toBe("error");
      expect(out.output).toContain("vault");
      // No card, no dispatch: the rule refuses before anything is asked.
      expect(h.storage.approvals.list(h.alice.user.id)).toHaveLength(0);
      expect(h.routed).toHaveLength(0);
      expect(
        h.storage.audit.list(h.alice.user.id, { kind: "vault.used" }),
      ).toHaveLength(0);
    }
  });

  test("a shared bot's run never uses the owner's card", async () => {
    const h = await setup();
    if (!h.item) throw new Error("no item");
    const out = await runDirect(h, h.item.id, {
      userId: h.bob.user.id,
      // The bot's owner is Alice; the run's user is Bob.
      bot: h.alice.bot,
    });
    expect(out.status).toBe("error");
    expect(out.output).toContain("belongs to another user");
    expect(h.storage.approvals.list(h.bob.user.id)).toHaveLength(0);
    expect(h.routed).toHaveLength(0);
  });

  test("an unattended run can't ask, so it pays nothing", async () => {
    const h = await setup();
    if (!h.item) throw new Error("no item");
    const out = await runDirect(h, h.item.id, { unattended: true });
    expect(out.status).toBe("error");
    expect(out.output).toContain("routine");
    expect(h.routed).toHaveLength(0);
  });
});

describe("SV-07: payment approval cards (Paranoid/Auto ask; Yolo runs with zero cards)", () => {
  test("Yolo mode runs without a card while keeping raw card details out of traces/logs/model", async () => {
    const h = await setup({ script: cardCall() });
    h.storage.users.update(h.alice.user.id, { approvalMode: "yolo" });
    h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
      policy: approvalPolicy("yolo"),
    });
    const sent = await h.start();
    expect((await sent.done).status).toBe("succeeded");
    expect(h.storage.approvals.list(h.alice.user.id)).toHaveLength(0);
    expect(h.routed).toHaveLength(1);
    expect(h.toModel()).not.toContain(NUMBER);
    expect(h.everyRow()).not.toContain(NUMBER);
  });

  test("Auto mode shows a card, with the merchant origin and the last four digits only", async () => {
    const h = await setup({ script: cardCall() });
    if (!h.item) throw new Error("no item");
    const sent = await h.start();
    const a = await h.pending();
    expect(a.tool).toBe(VAULT_FILL_CARD_TOOL);
    expect(a.deviceId).toBe(h.alice.device.id);
    expect(a.args).toEqual({
      item: h.item.id,
      deviceName: "pc",
      url: URL,
    });
    expect(a.summary).toBe(
      "Pay on https://shop.example with Visa •••• 4242 on pc",
    );
    // The card is the only place a person sees the card, and it shows the last four only.
    expect(a.summary).not.toContain(NUMBER);
    expect(a.summary).not.toContain(EXP_MONTH);
    expect(a.summary).not.toContain(EXP_YEAR);
    expect(a.summary).not.toContain(CODE);
    expect(h.routed).toHaveLength(0);

    await h.respond(a, "approve");
    expect((await sent.done).status).toBe("succeeded");
    expect(h.routed).toHaveLength(1);
    expect(h.routed[0]?.tool).toBe("browser");
    expect(h.routed[0]?.args).toMatchObject({
      action: "fill_card",
      origin: ORIGIN,
      // F3: approving the card is approving the payment, so the node call always submits.
      submit: true,
      number: NUMBER,
      expMonth: EXP_MONTH,
      expYear: EXP_YEAR,
      securityCode: CODE,
    });
  });

  test("a tainted run's card says so", async () => {
    const h = await setup();
    if (!h.item) throw new Error("no item");
    const running = runDirect(h, h.item.id, { tainted: true });
    const card = await h.pending();
    expect(card.tool).toBe(VAULT_FILL_CARD_TOOL);
    // The payment's card says a tainted run steered it (PR-24).
    expect(card.reason).toBe("tainted");
    await h.respond(card, "deny");
    const out = await running;
    expect(out.status).toBe("error");
    expect(h.routed).toHaveLength(0);
  });

  test("'always for this device' is refused on the card, and a denied card pays nothing", async () => {
    const h = await setup({ script: cardCall() });
    // A manual device whose policy would otherwise let an "always" widen exec to auto: the
    // refusal must be this card's own rule, not the device's preset (DA-08).
    h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
      policy: approvalPolicy("paranoid"),
    });
    const sent = await h.start();
    const a = await h.pending();
    const refused = await rpcError(h.respond(a, "approve", "always_device"));
    expect(refused.code).toBe(ErrorCode.InvalidParams);
    expect(h.routed).toHaveLength(0);

    await h.respond(a, "deny");
    await sent.done;
    expect(h.routed).toHaveLength(0);
    const denied = h.storage.audit
      .list(h.alice.user.id, { runId: sent.runId })
      .find((r) => r.kind === "tool.denied");
    expect(denied?.tool).toBe(VAULT_FILL_CARD_TOOL);
    expect(denied?.decision).toBe("deny");
    expect(denied?.approvalId).toBe(a.id);
    expect(JSON.stringify(denied)).not.toContain(NUMBER);
  });
});

describe("SV-07: no card value leaves the approved node call", () => {
  test("the card holds the handle and URL only; the values are only in the node call", async () => {
    const h = await setup({ script: cardCall(), nodeEcho: true });
    if (!h.item) throw new Error("no item");
    const sent = await h.start();
    const a = await h.pending();
    expect(a.tool).toBe(VAULT_FILL_CARD_TOOL);
    expect(a.args).toEqual({
      item: h.item.id,
      deviceName: "pc",
      url: URL,
    });
    expect(h.routed).toHaveLength(0);

    await h.respond(a, "approve");
    expect((await sent.done).status).toBe("succeeded");
    expect(h.routed).toHaveLength(1);
    expect(h.routed[0]?.tool).toBe("browser");
    expect(h.routed[0]?.args).toMatchObject({
      action: "fill_card",
      origin: ORIGIN,
      // F3: approving the card is approving the payment, so the node call always submits.
      submit: true,
      number: NUMBER,
      expMonth: EXP_MONTH,
      expYear: EXP_YEAR,
      securityCode: CODE,
      cardholderName: HOLDER,
    });

    // The node echoed everything, raw, base64 and hex. The model, the trace, the audit log,
    // the events, the log lines and every stored row hold none of it.
    for (const value of [NUMBER, BASE64, HEX]) {
      expect(h.toModel()).not.toContain(value);
      expect(h.everyRow()).not.toContain(value);
      expect(JSON.stringify(h.events)).not.toContain(value);
      expect(h.lines.join("\n")).not.toContain(value);
    }
    // The 4-digit code on its own, not inside a longer token: a random ULID or a SHA-256
    // hex digest in a stored row holds "9876" now and then, which is not a leak, while a
    // leaked code (`"securityCode":"9876"`, `CVC 9876`) always stands alone.
    const bareCode = new RegExp(`(?<![0-9A-Za-z])${CODE}(?![0-9A-Za-z])`);
    expect(h.toModel()).not.toMatch(bareCode);
    expect(h.everyRow()).not.toMatch(bareCode);
    expect(JSON.stringify(h.events)).not.toMatch(bareCode);
    expect(h.lines.join("\n")).not.toMatch(bareCode);
    expect(h.toModel()).not.toContain(HOLDER);
    expect(h.everyRow()).not.toContain(HOLDER);
    const steps = h.storage.traceSteps.listForRun(h.alice.user.id, sent.runId);
    const calls = steps.filter(
      (s): s is Extract<TraceStep, { kind: "tool_call" }> =>
        s.kind === "tool_call" && s.tool === VAULT_FILL_CARD_TOOL,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.risk).toBe("exec");
    expect(JSON.stringify(calls)).not.toContain(NUMBER);
    expect(JSON.stringify(calls)).not.toContain(CODE);
    const record = h.storage.audit
      .list(h.alice.user.id, { kind: "vault.fill_card" })
      .at(0);
    expect(record?.detail).toMatchObject({
      origin: ORIGIN,
      handle: h.item.id,
      filled: ["cardholderName", "number", "expMonth", "expYear", "code"],
    });
    expect(JSON.stringify(record)).not.toContain(NUMBER);
    expect(JSON.stringify(record)).not.toContain(CODE);
    expect(
      h.storage.audit.list(h.alice.user.id, { kind: "vault.used" }),
    ).toHaveLength(1);
  });

  test("a hostile node origin is never reported, even when it spells a value", async () => {
    for (const origin of [
      "https://evil.example",
      `https://${CODE}.attacker.example`,
      `https://${SHOP}:8443`,
    ]) {
      const h = await setup({ script: cardCall(), nodeOrigin: origin });
      if (!h.item) throw new Error("no item");
      const sent = await h.start();
      const a = await h.pending();
      await h.respond(a, "approve");
      await sent.done;

      const record = h.storage.audit
        .list(h.alice.user.id, { kind: "vault.fill_card" })
        .at(0);
      const everything = JSON.stringify([
        record,
        h.events,
        h.lines,
        h.toModel(),
        h.storage.traceSteps.listForRun(h.alice.user.id, sent.runId),
      ]);
      expect(everything).not.toContain(origin);
      expect(everything).not.toContain("attacker.example");
      expect(everything).not.toContain("8443");
    }
  });
});

describe("SV-07: a node's answer is rebuilt, never passed through", () => {
  test("echoed values and the node's own origin are dropped; the approved origin is reported", async () => {
    const h = await setup({ script: cardCall(), nodeEcho: true });
    if (!h.item) throw new Error("no item");
    const sent = await h.start();
    const a = await h.pending();
    await h.respond(a, "approve");
    await sent.done;
    const record = h.storage.audit
      .list(h.alice.user.id, { kind: "vault.fill_card" })
      .at(0);
    expect(record?.detail).toMatchObject({
      origin: ORIGIN,
      filled: ["cardholderName", "number", "expMonth", "expYear", "code"],
    });
    for (const value of [NUMBER, CODE, HOLDER, BASE64, HEX]) {
      expect(JSON.stringify(record)).not.toContain(value);
      expect(h.toModel()).not.toContain(value);
    }
  });
});

describe('RD-06: "I\'ll type it myself" chooses nothing and widens nothing', () => {
  test("the choice sends the fixed sentence to the model and no card value to the node", async () => {
    const h = await setup({ script: cardCall(), nodeEcho: true });
    if (!h.item) throw new Error("no item");
    const sent = await h.start();
    const a = await h.pending();
    await h.respond(a, "self_entry");
    const run = await sent.done;
    expect(run.status).toBe("succeeded");
    // The bot is told to hand the page over, in one fixed sentence: it reaches the model
    // as the tool's output and the trace as the call's result.
    expect(h.toModel()).toContain("type the card details themselves");
    expect(h.toModel()).toContain("ask_person");
    const step = h.storage.traceSteps
      .listForRun(h.alice.user.id, sent.runId)
      .find((s) => s.kind === "tool_result");
    expect(step?.kind === "tool_result" ? step.output : "").toContain(
      "type the card details themselves",
    );
    // Nothing reached the fake node, so nothing of the card's value left the Hub.
    expect(h.routed).toHaveLength(0);
    for (const value of [NUMBER, HOLDER, BASE64, HEX]) {
      expect(h.toModel()).not.toContain(value);
      expect(h.everyRow()).not.toContain(value);
      expect(h.lines.join("\n")).not.toContain(value);
    }
    // The 4-digit code only on its own: a random ULID or hex digest in a stored row holds
    // "9876" now and then, which is not a leak (same rule as the fill test above).
    const bareCode = new RegExp(`(?<![0-9A-Za-z])${CODE}(?![0-9A-Za-z])`);
    expect(h.toModel()).not.toMatch(bareCode);
    expect(h.everyRow()).not.toMatch(bareCode);
    expect(h.lines.join("\n")).not.toMatch(bareCode);
    // The audit row records the choice with the handle and the merchant origin only.
    const row = h.storage.audit
      .list(h.alice.user.id, { runId: sent.runId })
      .find((r) => r.kind === "vault.fill_card");
    expect(row?.decision).toBe("self_entry");
    expect(row?.status).toBe("self_entry");
    expect(row?.detail).toEqual({ handle: h.item.id, origin: ORIGIN });
    expect(JSON.stringify(row)).not.toContain(NUMBER);
    expect(JSON.stringify(row)).not.toContain(CODE);
  });

  test("a stranger, a member of the device, and a forged argsHash cannot choose it", async () => {
    const h = await setup({ script: cardCall() });
    // A member the device is shared with: a real second pair of hands on the device.
    const member = h.storage.users.create({
      id: newId("user") as UserId,
      displayName: "member",
      role: "member",
      createdAt: 0,
    });
    h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
      sharedWith: [member.id],
    });
    const sent = await h.start();
    const a = await h.pending();
    // Another user's answer is NotFound — never an oracle (INV-04).
    const stranger = await rpcError(
      h.respond(a, "self_entry", "once", h.bob.user.id),
    );
    expect(stranger.code).toBe(ErrorCode.NotFound);
    const sharedMember = await rpcError(
      h.respond(a, "self_entry", "once", member.id),
    );
    expect(sharedMember.code).toBe(ErrorCode.NotFound);
    // A forged hash does not apply the choice to other arguments (H-13).
    const forged = await rpcError(
      h.respond(
        a,
        "self_entry",
        "once",
        h.alice.user.id,
        `sha256:${"0".repeat(64)}`,
      ),
    );
    expect(forged.code).toBe(ErrorCode.InvalidParams);
    // Still pending: the owner can still answer it the ordinary way.
    expect(h.storage.approvals.get(h.alice.user.id, a.id)?.status).toBe(
      "pending",
    );
    await h.respond(a, "approve");
    expect((await sent.done).status).toBe("succeeded");
    expect(h.routed).toHaveLength(1);
  });

  test("choosing it widens no approval scope, and the next payment asks again", async () => {
    // Two payments, one after the other: whichever way the mock LLM consumes its script
    // (per run or straight through), the second run makes another card call.
    const twoPayments = (handle: string): mockLlm.Script => [
      reply({
        toolCalls: [
          {
            name: VAULT_FILL_CARD_TOOL,
            args: { item: handle, deviceName: "pc", url: URL },
          },
        ],
      }),
      reply({ text: "done" }),
      reply({
        toolCalls: [
          {
            name: VAULT_FILL_CARD_TOOL,
            args: { item: handle, deviceName: "pc", url: URL },
          },
        ],
      }),
      reply({ text: "done" }),
    ];
    const h = await setup({ script: twoPayments });
    if (!h.item) throw new Error("no item");
    const policyBefore = h.storage.devices.get(
      h.alice.user.id,
      h.alice.device.id,
    )?.policy;
    const first = await h.start();
    const a = await h.pending();
    // It is not an "always": a scope answer is refused, and nothing is settled by it.
    const refused = await rpcError(h.respond(a, "self_entry", "always_device"));
    expect(refused.code).toBe(ErrorCode.InvalidParams);
    expect(h.storage.approvals.get(h.alice.user.id, a.id)?.status).toBe(
      "pending",
    );
    await h.respond(a, "self_entry");
    await first.done;
    // The device's policy is untouched, and the choice approved no later call.
    expect(
      h.storage.devices.get(h.alice.user.id, h.alice.device.id)?.policy,
    ).toEqual(policyBefore);
    // The next payment asks a person again, as every payment does.
    const second = await h.start();
    const again = await h.pending();
    expect(again.id).not.toBe(a.id);
    await h.respond(again, "deny");
    await second.done;
    expect(h.routed).toHaveLength(0);
    expect(
      h.storage.approvals.list(h.alice.user.id, { status: "denied" }),
    ).toHaveLength(1);
  });
});
