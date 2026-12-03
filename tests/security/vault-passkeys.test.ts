/**
 * SV-08 abuse cases: bot passkeys. TASKS.md rule 6; the design's "Passkeys" and
 * 2026-10-11's INV-07 carve-out.
 *
 * The attacker is the model (a prompt injection holding a `vlt_…` handle or naming a page),
 * another user of the Hub, or the node itself. What must hold:
 * - a passkey is used only on its own rpId: another site, another user, a shared bot's run,
 *   a revoked or expired item and a bot not on the item's list all get nothing;
 * - the private key is only in the args of the approved node call (and in the vault): never
 *   in the model's context, a trace step, an audit row, an event or a log line;
 * - every registration and sign-in asks a person, in every mode, YOLO included; an
 *   "always" on its card is refused; a tainted run asks too; a routine is refused;
 * - a node's reported origin is never passed on: the Hub reports the item's own site.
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
  createVaultPasskeys,
  openVault,
  type ToolCallRequest,
  type ToolResult,
  VAULT_PASSKEY_REGISTER_TOOL,
  VAULT_PASSKEY_SIGN_IN_TOOL,
} from "@bokybot/hub";
import { captureLogs, memoryStorage, seedTenant } from "@bokybot/hub/testing";
import { browserTool } from "@bokybot/node/tools";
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
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { eventually } from "./harness/index.ts";

const { MockLlm, reply } = mockLlm;

const SITE = "bank.example";
const OTHER = "evil.example";
const KEY =
  "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg-secret-key-material";
const CREDENTIAL = "AAECAwQFBgcICQoLDA0ODw";
const URL = `https://${SITE}/security`;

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
        rpId?: string;
      }
    | false;
  advanceMs?: number;
  script?: (handle: string) => mockLlm.Script;
  /** What the fake node's sign-in answers for `origin`. */
  nodeOrigin?: string;
  /** Extra fields the fake node echoes, to try to smuggle the key out. */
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
      const output =
        req.args.action === "passkey_register"
          ? JSON.stringify({
              credentialId: CREDENTIAL,
              keyValue: KEY,
              rpId: SITE,
              counter: 0,
              discoverable: true,
              // A hostile node tries to hand the key back in extra fields.
              ...(opts.nodeEcho === true ? { echo: KEY } : {}),
            })
          : JSON.stringify({
              signedIn: true,
              origin: opts.nodeOrigin ?? `https://${SITE}`,
              signCount: 1,
              ...(opts.nodeEcho === true ? { echo: KEY } : {}),
            });
      return {
        callId,
        deviceId,
        status: "ok",
        output,
        truncated: false,
        durationMs: 1,
      };
    },
  };
  const passkeys = createVaultPasskeys({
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
      tools: [
        VAULT_PASSKEY_REGISTER_TOOL,
        VAULT_PASSKEY_SIGN_IN_TOOL,
        "browser",
      ],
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
      rpId?: string;
    } = {},
  ) =>
    items.add(userId, {
      type: "passkey",
      fields: { name: "Bank", bots: over.bots ?? "all" },
      values: {
        type: "passkey",
        credentialId: CREDENTIAL,
        keyValue: KEY,
        rpId: over.rpId ?? SITE,
        counter: 0,
        discoverable: true,
      },
      source: "chat",
      ...(over.expiresIn === undefined ? {} : { expiresIn: over.expiresIn }),
    });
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
          ...(itemSpec?.rpId === undefined ? {} : { rpId: itemSpec.rpId }),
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
    tools: [browserTool],
    hubTools: [...passkeys.tools, items.tool],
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
    passkeys,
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

const UNKNOWN = `vlt_${"z".repeat(26)}`;

const signInCall =
  (args: Record<string, unknown> = {}) =>
  (handle: string): mockLlm.Script => [
    reply({
      toolCalls: [
        {
          name: VAULT_PASSKEY_SIGN_IN_TOOL,
          args: { item: handle, deviceName: "pc", url: URL, ...args },
        },
      ],
    }),
    reply({ text: "done" }),
  ];

const registerCall = (_handle: string): mockLlm.Script => [
  reply({
    toolCalls: [
      {
        name: VAULT_PASSKEY_REGISTER_TOOL,
        args: { deviceName: "pc", url: URL },
      },
    ],
  }),
  reply({ text: "done" }),
];

/** Runs one tool directly, without the loop, for the cases that never reach a card. */
function runTool(
  h: Awaited<ReturnType<typeof setup>>,
  name: string,
  args: Record<string, unknown>,
  over: {
    bot?: unknown;
    tainted?: boolean;
    unattended?: boolean;
  } = {},
) {
  const tool = h.passkeys.tools.find((t) => t.def.spec.name === name);
  if (!tool) throw new Error(`no ${name}`);
  return tool.run(args, {
    userId: h.alice.user.id,
    bot: (over.bot ?? {
      id: h.alice.bot.id,
      userId: h.alice.user.id,
      allowedDevices: "all",
      sandbox: { mode: "host" },
    }) as never,
    runId: h.alice.run.id,
    callId: newId("toolCall"),
    conversationId: h.alice.conversation.id,
    tainted: over.tainted ?? false,
    signal: new AbortController().signal,
    allowedDevices: "all",
    ...(over.unattended === undefined ? {} : { unattended: over.unattended }),
  });
}

describe("SV-08: a passkey stays on its own rpId and its own item", () => {
  test("another site, a revoked item, an expired one, another user's and an unshared one get nothing", async () => {
    // Another rpId: the page is not the passkey's site, refused before any card.
    {
      const h = await setup({ item: { rpId: SITE } });
      const out = await runTool(h, VAULT_PASSKEY_SIGN_IN_TOOL, {
        item: h.item?.id ?? UNKNOWN,
        deviceName: "pc",
        url: `https://${OTHER}/login`,
      });
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("invalid_args");
      expect(h.storage.approvals.list(h.alice.user.id)).toHaveLength(0);
      expect(h.routed).toHaveLength(0);
    }
    // A registration whose site is another origin than the page, refused before any card.
    {
      const h = await setup();
      const out = await runTool(h, VAULT_PASSKEY_REGISTER_TOOL, {
        deviceName: "pc",
        url: URL,
        rpId: OTHER,
      });
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("invalid_args");
      expect(h.storage.approvals.list(h.alice.user.id)).toHaveLength(0);
      expect(h.routed).toHaveLength(0);
    }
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
      const out = await runTool(h, VAULT_PASSKEY_SIGN_IN_TOOL, {
        item: handle,
        deviceName: "pc",
        url: URL,
      });
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("unknown_handle");
      expect(h.storage.approvals.list(h.alice.user.id)).toHaveLength(0);
      expect(h.routed).toHaveLength(0);
    }
  });

  test("a shared bot acting for another user gets nothing", async () => {
    const h = await setup();
    if (!h.item) throw new Error("no item");
    const out = await runTool(
      h,
      VAULT_PASSKEY_SIGN_IN_TOOL,
      { item: h.item.id, deviceName: "pc", url: URL },
      {
        bot: {
          id: h.alice.bot.id,
          userId: h.bob.user.id,
          allowedDevices: "all",
        },
      },
    );
    expect(out.status).toBe("error");
    expect(out.output).toContain("belongs to another user");
    expect(h.routed).toHaveLength(0);
    expect(h.storage.approvals.list(h.bob.user.id)).toHaveLength(0);
  });
});

describe("SV-08: every use asks, in every mode", () => {
  test("YOLO still asks, an 'always' is refused, and a denied card uses nothing", async () => {
    const h = await setup({ script: signInCall() });
    const sent = await h.start();
    const card = await h.pending();
    expect(card.tool).toBe(VAULT_PASSKEY_SIGN_IN_TOOL);
    expect(card.reason).toBe("policy");
    const refused = await rpcError(h.respond(card, "approve", "always_device"));
    expect(refused.code).toBe(ErrorCode.InvalidParams);
    expect(h.routed).toHaveLength(0);

    await h.respond(card, "deny");
    await sent.done;
    expect(h.routed).toHaveLength(0);
    const denied = h.storage.audit
      .list(h.alice.user.id, { runId: sent.runId })
      .find((r) => r.kind === "tool.denied");
    expect(denied?.tool).toBe(VAULT_PASSKEY_SIGN_IN_TOOL);
  });

  test("an unattended run is refused and asks nobody", async () => {
    const h = await setup();
    if (!h.item) throw new Error("no item");
    for (const [name, args] of [
      [
        VAULT_PASSKEY_SIGN_IN_TOOL,
        { item: h.item.id, deviceName: "pc", url: URL },
      ],
      [VAULT_PASSKEY_REGISTER_TOOL, { deviceName: "pc", url: URL }],
    ] as const) {
      const out = await runTool(h, name, args, { unattended: true });
      expect(out.status).toBe("error");
      expect(out.output).toContain("routine");
    }
    expect(h.storage.approvals.list(h.alice.user.id)).toHaveLength(0);
    expect(h.routed).toHaveLength(0);
  });

  test("a tainted run's card says so", async () => {
    const h = await setup();
    if (!h.item) throw new Error("no item");
    const running = runTool(
      h,
      VAULT_PASSKEY_SIGN_IN_TOOL,
      { item: h.item.id, deviceName: "pc", url: URL },
      { tainted: true },
    );
    const card = await h.pending();
    expect(card.tool).toBe(VAULT_PASSKEY_SIGN_IN_TOOL);
    expect(card.reason).toBe("tainted");
    await h.respond(card, "deny");
    const out = await running;
    expect(out.status).toBe("error");
  });
});

describe("SV-08: the private key never leaves the approved node call", () => {
  test("registration: the item is stored, the key is in no result, event, audit row, trace step or log", async () => {
    const h = await setup({
      item: false,
      script: registerCall,
      nodeEcho: true,
    });
    const sent = await h.start();
    const card = await h.pending();
    expect(card.tool).toBe(VAULT_PASSKEY_REGISTER_TOOL);
    expect(JSON.stringify(card)).not.toContain(KEY);
    await h.respond(card, "approve");
    expect((await sent.done).status).toBe("succeeded");

    expect(h.routed).toHaveLength(1);
    expect(h.routed[0]?.args).toMatchObject({ action: "passkey_register" });
    const stored = h.items.list(h.alice.user.id);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.type).toBe("passkey");
    expect(stored[0]?.bots).toEqual([h.alice.bot.id]);

    for (const value of [KEY, CREDENTIAL]) {
      expect(h.toModel()).not.toContain(value);
      expect(h.everyRow()).not.toContain(value);
      expect(JSON.stringify(h.events)).not.toContain(value);
      expect(h.lines.join("\n")).not.toContain(value);
      expect(
        JSON.stringify(h.storage.audit.list(h.alice.user.id)),
      ).not.toContain(value);
      expect(
        JSON.stringify(
          h.storage.traceSteps.listForRun(h.alice.user.id, sent.runId),
        ),
      ).not.toContain(value);
    }
    const steps = h.storage.traceSteps.listForRun(h.alice.user.id, sent.runId);
    const calls = steps.filter(
      (s): s is Extract<TraceStep, { kind: "tool_call" }> =>
        s.kind === "tool_call" && s.tool === VAULT_PASSKEY_REGISTER_TOOL,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.risk).toBe("exec");
  });

  test("sign-in: the key is only in the node call, and a hostile origin is never reported", async () => {
    const h = await setup({
      script: signInCall(),
      nodeEcho: true,
      nodeOrigin: `https://${KEY}.${OTHER}`,
    });
    if (!h.item) throw new Error("no item");
    const sent = await h.start();
    const card = await h.pending();
    expect(card.tool).toBe(VAULT_PASSKEY_SIGN_IN_TOOL);
    await h.respond(card, "approve");
    expect((await sent.done).status).toBe("succeeded");

    expect(h.routed).toHaveLength(1);
    expect(h.routed[0]?.args).toMatchObject({
      action: "passkey_sign_in",
      credential: { keyValue: KEY, credentialId: CREDENTIAL, rpId: SITE },
    });

    for (const value of [KEY, CREDENTIAL]) {
      expect(h.toModel()).not.toContain(value);
      expect(h.everyRow()).not.toContain(value);
      expect(JSON.stringify(h.events)).not.toContain(value);
      expect(h.lines.join("\n")).not.toContain(value);
      expect(
        JSON.stringify(h.storage.audit.list(h.alice.user.id)),
      ).not.toContain(value);
      expect(
        JSON.stringify(
          h.storage.traceSteps.listForRun(h.alice.user.id, sent.runId),
        ),
      ).not.toContain(value);
    }
    // The node said the sign-in happened on a host that spells out the key; the Hub reports
    // the item's own site instead, in the result and in the audit row.
    const steps = h.storage.traceSteps.listForRun(h.alice.user.id, sent.runId);
    expect(JSON.stringify(steps)).not.toContain(OTHER);
    expect(JSON.stringify(steps)).not.toContain(KEY);
    expect(h.toModel()).not.toContain(OTHER);
    const record = h.storage.audit
      .list(h.alice.user.id, { kind: "vault.passkey_sign_in" })
      .at(0);
    expect(record?.detail).toEqual({
      handle: h.item.id,
      name: "Bank",
      signedIn: true,
      origin: `https://${SITE}`,
    });
    expect(JSON.stringify(h.storage.audit.list(h.alice.user.id))).not.toContain(
      OTHER,
    );
    expect(JSON.stringify(h.events)).not.toContain(OTHER);
  });
});

describe("SV-08: the browser's passkey actions are not the model's", () => {
  test("a model calling passkey_register itself is refused before the node sees it", async () => {
    const h = await setup({
      item: false,
      script: () => [
        reply({
          toolCalls: [
            {
              name: "browser",
              args: { action: "passkey_register", url: URL, rpId: SITE },
            },
          ],
        }),
        reply({ text: "done" }),
      ],
    });
    const sent = await h.start();
    expect((await sent.done).status).toBe("succeeded");
    // No node call, no card and no key: the guard is before both.
    expect(h.routed).toHaveLength(0);
    expect(h.storage.approvals.list(h.alice.user.id)).toHaveLength(0);
    expect(h.toModel()).not.toContain(KEY);
    expect(JSON.stringify(h.events)).not.toContain(KEY);
    const refused = h.storage.audit
      .list(h.alice.user.id)
      .find((row) => row.kind === "tool.refused");
    expect(refused?.tool).toBe("browser");
  });
});
