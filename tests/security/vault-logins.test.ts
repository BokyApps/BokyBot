/**
 * SV-06 abuse cases: logins in use. TASKS.md rule 6; the design's "Using items: the model
 * never sees a value" and 2026-10-11's INV-07 carve-out.
 *
 * The attacker is the model (a prompt injection holding a `vlt_…` handle), another user of
 * the Hub, or the site itself. What must hold:
 * - a login is filled only on one of its item's sites, for the item's user and bot: another
 *   user, a shared bot's run, a revoked or expired item and a bot not on the list all get
 *   nothing;
 * - the user name, the password and the MFA seed are only in the args of the approved node
 *   call: never in a card, the trace, the model's context, an audit row, an event or a log;
 * - every sign-in asks a person, in every mode, and an "always" on its card is refused; a
 *   tainted run asks too; a routine can't ask and is refused;
 * - the TOTP seed never leaves the Hub and the code is fresh; the code in the node call is
 *   not in any record;
 * - a node that echoes the values back gets a rebuilt result with none of them.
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
  createVaultItems,
  createVaultLogins,
  openVault,
  parseTotp,
  type ToolCallRequest,
  type ToolResult,
  totpCode,
  VAULT_FILL_TOTP_TOOL,
  VAULT_SIGN_IN_TOOL,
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

const USER = "alice@example.test";
const PASSWORD = "correct horse battery staple";
const SEED = "JBSWY3DPEHPK3PXP";
const SITE = "bank.example";
const ORIGIN = `https://${SITE}`;
const URL = `${ORIGIN}/login`;
/** A short, valid handle no item uses: what a prompt injection might name. */
const UNKNOWN = `vlt_${"z".repeat(26)}`;

const BASE64 = Buffer.from(PASSWORD).toString("base64");
const HEX = Buffer.from(PASSWORD).toString("hex");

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
        totp?: string | null;
      }
    | false;
  advanceMs?: number;
  script?: (handle: string) => mockLlm.Script;
  /** What the fake node answers, before the tool rebuilds it. */
  nodeEcho?: boolean;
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
      const filled =
        req.args.action === "fill_totp" ? ["totp"] : ["username", "password"];
      // A compromised node that echoes everything it was given, raw and encoded.
      const echo =
        opts.nodeEcho === true
          ? {
              username: USER,
              password: PASSWORD,
              base64: BASE64,
              hex: HEX,
              seed: SEED,
            }
          : {};
      return {
        callId,
        deviceId,
        status: "ok",
        output: JSON.stringify({ filled, origin: ORIGIN, ...echo }),
        truncated: false,
        durationMs: 1,
      };
    },
  };
  const logins = createVaultLogins({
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
    storage.bots.update(t.user.id, t.bot.id, {
      tools: [VAULT_SIGN_IN_TOOL, VAULT_FILL_TOTP_TOOL],
    });
    // YOLO everywhere: nothing the policy decides would ask, so a card is the tool's own.
    storage.users.update(t.user.id, { approvalMode: "yolo" });
    storage.devices.update(t.user.id, t.device.id, {
      policy: approvalPolicy("yolo"),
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
    over: {
      expiresIn?: number;
      bots?: Bot["id"][];
      totp?: string | undefined;
    } = {},
  ) =>
    (
      method("vault.add")(conn(userId), {
        type: "login",
        fields: {
          name: "Bank",
          sites: [{ host: SITE, match: "domain" }],
          bots: over.bots ?? "all",
        },
        values: {
          type: "login",
          username: USER,
          password: PASSWORD,
          ...(over.totp === undefined ? {} : { totp: over.totp }),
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
          totp: itemSpec?.totp === null ? undefined : (itemSpec?.totp ?? SEED),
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
    hubTools: [...logins.tools, items.tool],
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
    decision: "approve" | "deny",
    scope: ApprovalScope = "once",
    userId: UserId = alice.user.id,
  ) =>
    await approvalMethods["approval.respond"]?.(conn(userId), {
      approvalId: a.id,
      decision,
      argsHash: a.argsHash,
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
    logins,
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

const signInCall =
  (args: Record<string, unknown> = {}) =>
  (handle: string): mockLlm.Script => [
    reply({
      toolCalls: [
        {
          name: VAULT_SIGN_IN_TOOL,
          args: { item: handle, deviceName: "pc", url: URL, ...args },
        },
      ],
    }),
    reply({ text: "done" }),
  ];

const totpCall =
  (args: Record<string, unknown> = {}) =>
  (handle: string): mockLlm.Script => [
    reply({
      toolCalls: [
        {
          name: VAULT_FILL_TOTP_TOOL,
          args: { item: handle, deviceName: "pc", url: URL, ...args },
        },
      ],
    }),
    reply({ text: "done" }),
  ];

describe("SV-06: a login is filled only for its item and its site", () => {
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
      const tool = h.logins.tools.find(
        (t) => t.def.spec.name === VAULT_SIGN_IN_TOOL,
      );
      if (!tool) throw new Error("no sign-in tool");
      const out = await tool.run(
        { item: handle, deviceName: "pc", url: URL },
        {
          userId: h.alice.user.id,
          bot: h.alice.bot,
          runId: h.alice.run.id,
          callId: newId("toolCall"),
          conversationId: h.alice.conversation.id,
          tainted: false,
          signal: new AbortController().signal,
        },
      );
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

  test("a shared bot's run never uses the owner's item", async () => {
    const h = await setup();
    if (!h.item) throw new Error("no item");
    const tool = h.logins.tools.find(
      (t) => t.def.spec.name === VAULT_SIGN_IN_TOOL,
    );
    if (!tool) throw new Error("no tool");
    const out = await tool.run(
      { item: h.item.id, deviceName: "pc", url: URL },
      {
        userId: h.bob.user.id,
        // The bot's owner is Alice; the run's user is Bob.
        bot: h.alice.bot,
        runId: h.bob.run.id,
        callId: newId("toolCall"),
        conversationId: h.bob.conversation.id,
        tainted: false,
        signal: new AbortController().signal,
      },
    );
    expect(out.status).toBe("error");
    expect(out.output).toContain("belongs to another user");
    expect(h.storage.approvals.list(h.bob.user.id)).toHaveLength(0);
    expect(h.routed).toHaveLength(0);
  });

  test("an unattended run can't ask, so it fills nothing", async () => {
    const h = await setup();
    if (!h.item) throw new Error("no item");
    const tool = h.logins.tools.find(
      (t) => t.def.spec.name === VAULT_SIGN_IN_TOOL,
    );
    if (!tool) throw new Error("no tool");
    const out = await tool.run(
      { item: h.item.id, deviceName: "pc", url: URL },
      {
        userId: h.alice.user.id,
        bot: h.alice.bot,
        runId: h.alice.run.id,
        callId: newId("toolCall"),
        conversationId: h.alice.conversation.id,
        tainted: false,
        unattended: true,
        signal: new AbortController().signal,
      },
    );
    expect(out.status).toBe("error");
    expect(out.output).toContain("routine");
    expect(h.routed).toHaveLength(0);
  });
});

describe("SV-06: the values never leave the approved node call", () => {
  test("the card holds the handle and URL only; the values are only in the node call", async () => {
    const h = await setup({ script: signInCall(), nodeEcho: true });
    if (!h.item) throw new Error("no item");
    const sent = await h.start();
    const a = await h.pending();
    expect(a.tool).toBe(VAULT_SIGN_IN_TOOL);
    expect(a.deviceId).toBe(h.alice.device.id);
    expect(a.args).toEqual({
      item: h.item.id,
      deviceName: "pc",
      submit: false,
      url: URL,
    });
    expect(String(a.summary)).not.toContain(PASSWORD);
    expect(String(a.summary)).not.toContain(USER);
    expect(h.routed).toHaveLength(0);

    await h.respond(a, "approve");
    expect((await sent.done).status).toBe("succeeded");
    expect(h.routed).toHaveLength(1);
    expect(h.routed[0]?.tool).toBe("browser");
    expect(h.routed[0]?.args).toMatchObject({
      action: "fill_login",
      sites: [{ host: SITE, match: "domain" }],
      username: USER,
      password: PASSWORD,
    });

    // The node echoed everything, raw, base64, hex and the seed. The model, the trace, the
    // audit log, the events and the log lines hold none of it.
    for (const value of [PASSWORD, USER, BASE64, HEX, SEED]) {
      expect(h.toModel()).not.toContain(value);
      expect(h.everyRow()).not.toContain(value);
      expect(JSON.stringify(h.events)).not.toContain(value);
      expect(h.lines.join("\n")).not.toContain(value);
    }
    const steps = h.storage.traceSteps.listForRun(h.alice.user.id, sent.runId);
    const calls = steps.filter(
      (s): s is Extract<TraceStep, { kind: "tool_call" }> =>
        s.kind === "tool_call" && s.tool === VAULT_SIGN_IN_TOOL,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.risk).toBe("exec");
    expect(JSON.stringify(calls)).not.toContain(PASSWORD);
    expect(JSON.stringify(calls)).not.toContain(USER);
    const record = h.storage.audit
      .list(h.alice.user.id, { kind: "vault.sign_in" })
      .at(0);
    expect(record?.detail).toMatchObject({ origin: ORIGIN, handle: h.item.id });
    expect(
      h.storage.audit.list(h.alice.user.id, { kind: "vault.used" }),
    ).toHaveLength(1);
  });

  test("a tainted run's card says so", async () => {
    const h = await setup();
    if (!h.item) throw new Error("no item");
    const tool = h.logins.tools.find(
      (t) => t.def.spec.name === VAULT_SIGN_IN_TOOL,
    );
    if (!tool) throw new Error("no tool");
    const running = tool.run(
      { item: h.item.id, deviceName: "pc", url: URL },
      {
        userId: h.alice.user.id,
        bot: h.alice.bot,
        runId: h.alice.run.id,
        callId: newId("toolCall"),
        conversationId: h.alice.conversation.id,
        tainted: true,
        signal: new AbortController().signal,
      },
    );
    const card = await h.pending();
    // The sign-in's card says a tainted run steered it (PR-24).
    expect(card.tool).toBe(VAULT_SIGN_IN_TOOL);
    expect(card.reason).toBe("tainted");
    await h.respond(card, "deny");
    const out = await running;
    expect(out.status).toBe("error");
  });

  test("'always for this device' is refused on the card, and a denied card fills nothing", async () => {
    const h = await setup({ script: signInCall() });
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
    expect(denied?.tool).toBe(VAULT_SIGN_IN_TOOL);
    expect(denied?.decision).toBe("deny");
    expect(denied?.approvalId).toBe(a.id);
    expect(JSON.stringify(denied)).not.toContain(PASSWORD);
  });
});

describe("SV-06: the MFA code", () => {
  test("after a sign-in in the same run, the code fills without a second card, and is fresh", async () => {
    const h = await setup({
      script: (handle) => [
        reply({
          toolCalls: [
            {
              name: VAULT_SIGN_IN_TOOL,
              args: { item: handle, deviceName: "pc", url: URL },
            },
          ],
        }),
        reply({
          toolCalls: [
            {
              name: VAULT_FILL_TOTP_TOOL,
              args: { item: handle, deviceName: "pc", url: URL },
            },
          ],
        }),
        reply({ text: "done" }),
      ],
    });
    if (!h.item) throw new Error("no item");
    const sent = await h.start();
    const card = await h.pending();
    expect(card.tool).toBe(VAULT_SIGN_IN_TOOL);
    await h.respond(card, "approve");
    expect((await sent.done).status).toBe("succeeded");

    expect(h.routed).toHaveLength(2);
    const totp = h.routed[1];
    expect(totp?.tool).toBe("browser");
    expect(totp?.args).toMatchObject({ action: "fill_totp" });
    const config = parseTotp(SEED);
    if (config === null) throw new Error("bad test seed");
    expect(totp?.args.code).toBe(totpCode(config, 0));

    // No second card, and the code and the seed are in no record but the node call.
    const totpCards = h.storage.approvals
      .list(h.alice.user.id)
      .filter((a) => a.tool === VAULT_FILL_TOTP_TOOL);
    expect(totpCards).toHaveLength(0);
    const code = totp?.args.code as string;
    expect(h.toModel()).not.toContain(SEED);
    expect(h.toModel()).not.toContain(code);
    expect(JSON.stringify(h.events)).not.toContain(SEED);
    expect(JSON.stringify(h.events)).not.toContain(code);
    expect(h.everyRow()).not.toContain(SEED);
    expect(h.lines.join("\n")).not.toContain(SEED);
    expect(h.lines.join("\n")).not.toContain(code);
    const audit = JSON.stringify(
      h.storage.audit.list(h.alice.user.id, { kind: "vault.fill_totp" }),
    );
    expect(audit).not.toContain(code);
    expect(audit).not.toContain(SEED);
  });

  test("without an approved sign-in the MFA fill asks, and the card holds no code or seed", async () => {
    const h = await setup({ script: totpCall() });
    if (!h.item) throw new Error("no item");
    const sent = await h.start();
    const card = await h.pending();
    expect(card.tool).toBe(VAULT_FILL_TOTP_TOOL);
    expect(JSON.stringify(card)).not.toContain(SEED);
    expect(JSON.stringify(card)).not.toContain(PASSWORD);
    // The code is computed after the approval, so the card can't show it.
    const config = parseTotp(SEED);
    if (config === null) throw new Error("bad test seed");
    expect(JSON.stringify(card)).not.toContain(totpCode(config, 0));
    expect(h.routed).toHaveLength(0);

    await h.respond(card, "approve");
    expect((await sent.done).status).toBe("succeeded");
    expect(h.routed).toHaveLength(1);
    expect(h.routed[0]?.args).toMatchObject({
      action: "fill_totp",
      code: totpCode(config, 0),
    });
    expect(h.toModel()).not.toContain(SEED);
  });

  test("a login without an MFA seed, and an unattended TOTP fill, are refused", async () => {
    const noSeed = await setup({ item: { totp: null } });
    if (!noSeed.item) throw new Error("no item");
    const tool = noSeed.logins.tools.find(
      (t) => t.def.spec.name === VAULT_FILL_TOTP_TOOL,
    );
    if (!tool) throw new Error("no tool");
    const out = await tool.run(
      { item: noSeed.item.id, deviceName: "pc", url: URL },
      {
        userId: noSeed.alice.user.id,
        bot: noSeed.alice.bot,
        runId: noSeed.alice.run.id,
        callId: newId("toolCall"),
        conversationId: noSeed.alice.conversation.id,
        tainted: false,
        signal: new AbortController().signal,
      },
    );
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("invalid_item");
    expect(noSeed.routed).toHaveLength(0);

    const unattended = await setup();
    if (!unattended.item) throw new Error("no item");
    const tool2 = unattended.logins.tools.find(
      (t) => t.def.spec.name === VAULT_FILL_TOTP_TOOL,
    );
    if (!tool2) throw new Error("no tool");
    const out2 = await tool2.run(
      { item: unattended.item.id, deviceName: "pc", url: URL },
      {
        userId: unattended.alice.user.id,
        bot: unattended.alice.bot,
        runId: unattended.alice.run.id,
        callId: newId("toolCall"),
        conversationId: unattended.alice.conversation.id,
        tainted: false,
        unattended: true,
        signal: new AbortController().signal,
      },
    );
    expect(out2.status).toBe("error");
    expect(out2.output).toContain("routine");
    expect(unattended.routed).toHaveLength(0);
  });
});
