/**
 * Multi-user S3 abuse cases: peer-to-peer bot sharing and inherited bot device access, the
 * "Pisnoka / School Server" flow.
 *
 * Teacher (User A, a member) owns the School Server and Pisnoka, a bot scoped to one folder
 * on it, and shares Pisnoka with Colleague (User B). What must hold:
 *
 * - Colleague can use Pisnoka to work inside its folders on the School Server;
 * - the server never appears in Colleague's devices, can't be put on Colleague's own bots and
 *   can't be reached outside Pisnoka's runs or outside its folders;
 * - a cross-user run is never Yolo: the strictest of the caller's, the bot owner's and the
 *   device owner's modes, capped at Auto;
 * - a destructive or privileged call on the server waits for Teacher, the device's owner, and
 *   Colleague can't answer it;
 * - the run is externally tainted, every call names both people in the audit log (and the
 *   device owner's own log records it), and nothing of Teacher's private data reaches it;
 * - any bot owner, not only the Hub owner, can share their own bot (Colleague shares theirs
 *   with Parent, User C), with every existing guardrail intact.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  botManager,
  type ClientConnection,
  createAgentLoop,
  createApprovals,
  createEventStream,
  createNodeService,
  createToolRouter,
  createVaultItems,
  type HubTool,
  type HubToolContext,
  inheritedDeviceScope,
  type NodeConnection,
  type NodeRegistry,
  openVault,
  resolveEffectiveApprovalMode,
  silentLogger,
  thinkTool,
} from "@bokybot/hub";
import { memoryStorage, seedTenant, T0 } from "@bokybot/hub/testing";
import { filesRead, filesWrite, shellTool } from "@bokybot/node/tools";
import {
  type Approval,
  type Bot,
  type BotId,
  ClientToHub,
  type DeviceId,
  ErrorCode,
  type Event,
  newId,
  RpcError,
  type ToolCallParams,
  type UserId,
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { eventually } from "./harness/index.ts";

const { MockLlm, reply } = mockLlm;

const SCHOOL_ROOT = "/srv/school/shared";
const SERVER = "school-server";

type BotMethod = "bot.create" | "bot.update" | "bot.list";

interface Frame {
  deviceId: DeviceId;
  params: ToolCallParams;
}

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const readFile = (path: string) =>
  reply({
    toolCalls: [{ name: "files_read", args: { device: SERVER, path } }],
  });
const writeFile = (path: string) =>
  reply({
    toolCalls: [
      {
        name: "files_write",
        args: { device: SERVER, path, content: "lesson plan" },
      },
    ],
  });
const shell = (command: string) =>
  reply({ toolCalls: [{ name: "shell", args: { device: SERVER, command } }] });
const probe = reply({
  toolCalls: [{ name: "wiki_search", args: { thought: "lesson notes" } }],
});
const done = reply({ text: "done" });

async function rpcError(p: Promise<unknown>): Promise<RpcError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof RpcError) return e;
    throw e;
  }
  throw new Error("expected an RpcError");
}

function setup(script: mockLlm.Script = [done]) {
  const storage = memoryStorage();
  const admin = seedTenant(storage, "admin", "owner");
  const teacher = seedTenant(storage, "teacher");
  const colleague = seedTenant(storage, "colleague");
  const parent = seedTenant(storage, "parent");
  for (const t of [admin, teacher, colleague, parent]) {
    storage.approvals.delete(t.user.id, t.approval.id);
    storage.runs.update(t.user.id, t.run.id, { status: "succeeded" });
  }
  const school = storage.devices.create(teacher.user.id, {
    id: newId("device"),
    name: SERVER,
    kind: "server",
    status: "online",
    createdAt: T0,
  });
  const pisnoka = storage.bots.create(teacher.user.id, {
    id: newId("bot") as BotId,
    name: "Pisnoka",
    avatar: "preset:default",
    instructions: "Help with the school's shared files.",
    tools: ["files_read", "files_write", "shell", "wiki_search"],
    allowedDevices: [school.id],
    sandbox: {
      mode: "scoped",
      paths: [{ device: school.id, path: SCHOOL_ROOT, ro: false }],
    },
    createdAt: T0,
    updatedAt: T0,
  });

  const events: { userId: UserId; event: Event }[] = [];
  const stream = createEventStream({
    storage,
    logger: silentLogger,
    onEvents: (userId, es) => {
      for (const event of es) events.push({ userId, event });
    },
  });
  const managerFor = (hubOwner: UserId) =>
    botManager({
      storage,
      stream,
      toolNames: () =>
        new Set(["files_read", "files_write", "shell", "wiki_search"]),
      skillNames: () => new Set(),
      isOwner: (id) => id === hubOwner,
    });
  const manager = managerFor(admin.user.id);
  const conn = (userId: UserId) =>
    ({ identity: { role: "client", userId } }) as unknown as ClientConnection;
  const callWith = async <M extends BotMethod>(
    m: ReturnType<typeof botManager>,
    userId: UserId,
    method: M,
    params: unknown,
  ) => {
    const fn = m.client?.methods?.[method] as unknown as (
      c: ClientConnection,
      p: unknown,
    ) => unknown;
    return ClientToHub[method].result.parse(
      await fn(conn(userId), ClientToHub[method].params.parse(params)),
    ) as Record<string, unknown>;
  };
  const rpc = <M extends BotMethod>(
    userId: UserId,
    method: M,
    params: unknown,
  ) => callWith(manager, userId, method, params);

  const approvals = createApprovals({ storage, stream, logger: silentLogger });
  const respond = async (
    userId: UserId,
    a: Approval,
    decision: "approve" | "deny",
  ) => {
    const fn = approvals.handler.client?.methods?.["approval.respond"] as (
      c: ClientConnection,
      p: unknown,
    ) => unknown;
    return await fn(
      conn(userId),
      ClientToHub["approval.respond"].params.parse({
        approvalId: a.id,
        decision,
        argsHash: a.argsHash,
        scope: "once",
      }),
    );
  };
  const auditDetails = (userId: UserId, kind: string) =>
    storage.audit.list(userId, { kind }).map((r) => r.detail);

  // The School Server's node: a live connection owned by Teacher that records every frame.
  const frames: Frame[] = [];
  let router: ReturnType<typeof createToolRouter> | null = null;
  const nodeConn = {
    id: 1,
    closed: false,
    identity: {
      role: "node",
      userId: teacher.user.id,
      deviceId: school.id,
      deviceName: SERVER,
      authKind: "node",
    },
    request: async (method: string, raw: unknown) => {
      if (method !== "tool.call") return {};
      const params = raw as ToolCallParams;
      frames.push({ deviceId: school.id, params });
      queueMicrotask(() => {
        router?.handleResult(nodeConn, {
          callId: params.callId,
          status: "ok",
          output: "Monday: maths",
          truncated: false,
          durationMs: 1,
        });
      });
      return { accepted: true };
    },
  } as unknown as NodeConnection;
  const registry = {
    get: (deviceId: DeviceId) =>
      deviceId === school.id
        ? {
            deviceId,
            userId: teacher.user.id,
            conn: nodeConn,
            tools: new Set([
              "files_read",
              "files_write",
              "shell",
              "sandbox",
              "desktop",
            ]),
            mcp: new Map(),
            features: new Set<string>(),
            connectedAt: 0,
          }
        : undefined,
    disconnect: () => false,
  } as unknown as NodeRegistry;
  router = createToolRouter(registry, {
    devices: storage.devices,
    logger: silentLogger,
  });
  const nodes = createNodeService({
    devices: storage.devices,
    logger: silentLogger,
  });
  stops.push(() => {
    router?.close();
    nodes.close();
  });
  // As the Hub wires it (wire/agent.ts): a run's directory adds the devices its bot inherits.
  const devices = (userId: UserId, bot?: Bot) =>
    nodes.deviceDirectory(
      userId,
      bot ? inheritedDeviceScope(storage.devices, userId, bot) : null,
    );

  // Teacher's private data: a pinned wiki page and a probe standing in for every Hub tool
  // (vault, connectors, wiki) that acts for the run's user.
  const pinnedFor: UserId[] = [];
  const probed: HubToolContext[] = [];
  const wikiProbe: HubTool = {
    def: {
      ...thinkTool.def,
      spec: { ...thinkTool.def.spec, name: "wiki_search" },
    },
    source: "memory",
    run: async (_args: Record<string, unknown>, ctx: HubToolContext) => {
      probed.push(ctx);
      return { status: "ok", output: "nothing", truncated: false };
    },
  };

  const llm = new MockLlm(script);
  const agent = createAgentLoop({
    storage,
    stream,
    devices,
    provider: () => ({ llm, model: "m" }),
    tools: [filesRead, filesWrite, shellTool],
    hubTools: [wikiProbe],
    pinnedWiki: async (userId: UserId) => {
      pinnedFor.push(userId);
      return [];
    },
    authorize: approvals.authorize,
    router,
    logger: silentLogger,
  });

  const share = (sharedWith: UserId[], extra: Record<string, unknown> = {}) =>
    rpc(teacher.user.id, "bot.update", {
      botId: pisnoka.id,
      sharedWith,
      ...extra,
    });
  const pending = (userId: UserId) =>
    eventually("a pending approval", () =>
      storage.approvals.list(userId, { status: "pending" }).at(0),
    );

  return {
    storage,
    admin,
    teacher,
    colleague,
    parent,
    school,
    pisnoka,
    events,
    managerFor,
    callWith,
    rpc,
    share,
    approvals,
    respond,
    pending,
    auditDetails,
    frames,
    router,
    nodes,
    devices,
    agent,
    llm,
    pinnedFor,
    probed,
  };
}

describe("S3: Pisnoka on the School Server", () => {
  test("Teacher shares scoped Pisnoka with Colleague, who reads inside its folder on the School Server", async () => {
    const h = setup([readFile(`${SCHOOL_ROOT}/timetable.txt`), done]);
    const shared = await h.share([h.colleague.user.id]);
    expect((shared.bot as Bot).visibility).toBe("shared");

    const started = await h.agent.send(h.colleague.user.id, {
      botId: h.pisnoka.id,
      text: "What's on Monday?",
    });
    expect(await started.done).toMatchObject({ status: "succeeded" });

    expect(h.frames).toHaveLength(1);
    const [frame] = h.frames;
    expect(frame?.deviceId).toBe(h.school.id);
    expect(frame?.params.tool).toBe("files_read");
    expect(frame?.params.bot).toBe(h.pisnoka.id);
    expect(frame?.params.sandbox?.roots).toEqual([
      { path: SCHOOL_ROOT, ro: false },
    ]);
    expect(frame?.params.sudo).toBeUndefined();
  });

  test("Colleague's own devices list, own bots and other runs never see the School Server", async () => {
    const h = setup();
    await h.share([h.colleague.user.id]);
    const colleague = h.colleague.user.id;

    // Never a device share, never in Colleague's devices or directory.
    expect(
      h.storage.devices.get(h.teacher.user.id, h.school.id)?.sharedWith,
    ).toEqual([]);
    expect(h.storage.devices.getAccessible(colleague, h.school.id)).toBeNull();
    expect(
      h.storage.devices.listAccessible(colleague).map((d) => d.id),
    ).not.toContain(h.school.id);
    const plain = h.nodes.deviceDirectory(colleague);
    expect(plain.handles.map((x) => x.device.id)).not.toContain(h.school.id);
    const ownRun = h.devices(colleague, h.colleague.bot);
    expect(ownRun.handles.map((x) => x.device.id)).not.toContain(h.school.id);
    // Only Pisnoka's run sees it.
    const live = h.storage.bots.getVisible(colleague, h.pisnoka.id);
    if (!live) throw new Error("Pisnoka should be visible to Colleague");
    const inRun = h.devices(colleague, live);
    expect(inRun.resolve(SERVER)).toBe(h.school.id);
    expect(
      inRun.handles.find((x) => x.device.id === h.school.id)?.device.sharedWith,
    ).toEqual([]);

    // Colleague can't put it on their own bot: refused because it isn't a device Colleague can reach.
    const attach = await rpcError(
      h.rpc(colleague, "bot.update", {
        botId: h.colleague.bot.id,
        allowedDevices: [h.school.id],
      }),
    );
    expect(attach.code).toBe(ErrorCode.InvalidParams);
    const reshare = await rpcError(
      h.rpc(colleague, "bot.update", {
        botId: h.colleague.bot.id,
        sharedDevices: [h.school.id],
      }),
    );
    expect(reshare.code).toBe(ErrorCode.InvalidParams);
    const asAdmin = h.managerFor(colleague);
    const err = await rpcError(
      h.callWith(asAdmin, colleague, "bot.update", {
        botId: h.colleague.bot.id,
        allowedDevices: [h.school.id],
      }),
    );
    expect(err.code).toBe(ErrorCode.InvalidParams);
    expect(
      h.storage.bots.get(colleague, h.colleague.bot.id)?.allowedDevices,
    ).toBe("all");

    // The router refuses the server for any other bot, without the scope, outside a
    // sandbox, and for its desktop box.
    const scope = inheritedDeviceScope(h.storage.devices, colleague, live);
    if (!scope) throw new Error("Pisnoka should inherit the School Server");
    const base = {
      userId: colleague,
      deviceId: h.school.id,
      allowedDevices: "all" as const,
      tool: "files_read",
      args: { path: `${SCHOOL_ROOT}/timetable.txt` },
      risk: "read" as const,
    };
    await expect(
      h.router.call({ ...base, botId: h.colleague.bot.id, inherited: scope }),
    ).rejects.toMatchObject({ code: "device_not_found" });
    await expect(
      h.router.call({ ...base, botId: h.pisnoka.id }),
    ).rejects.toMatchObject({ code: "device_not_found" });
    await expect(
      h.router.call({ ...base, botId: h.pisnoka.id, inherited: scope }),
    ).rejects.toMatchObject({ code: "sandbox_confined" });
    await expect(
      h.router.call({
        ...base,
        tool: "desktop",
        args: { action: "screenshot" },
        botId: h.pisnoka.id,
        inherited: scope,
      }),
    ).rejects.toMatchObject({ code: "desktop_owner_only" });
    expect(h.frames).toHaveLength(0);
  });

  test("paths outside Pisnoka's folder are refused before anything reaches the server", async () => {
    const h = setup([
      readFile("/srv/school/private/grades.csv"),
      readFile(`${SCHOOL_ROOT}/../private/grades.csv`),
      readFile("/etc/shadow"),
      done,
    ]);
    await h.share([h.colleague.user.id]);
    const started = await h.agent.send(h.colleague.user.id, {
      botId: h.pisnoka.id,
      text: "Show me the grades",
    });
    await started.done;
    expect(h.frames).toHaveLength(0);
    const refused = h.storage.audit
      .list(h.colleague.user.id, { runId: started.runId })
      .filter((r) => r.deviceId === h.school.id);
    expect(refused.length).toBeGreaterThanOrEqual(3);
    for (const r of refused) expect(r.status).not.toBe("ok");
  });

  test("unsharing, or sharing no devices, takes the School Server away at once", async () => {
    const h = setup();
    const colleague = h.colleague.user.id;
    await h.share([colleague], { sharedDevices: [] });
    const scoped = h.storage.bots.getVisible(colleague, h.pisnoka.id);
    if (!scoped) throw new Error("Pisnoka should be visible");
    expect(
      inheritedDeviceScope(h.storage.devices, colleague, scoped),
    ).toBeNull();
    expect(h.devices(colleague, scoped).resolve(SERVER)).toBeNull();

    await h.share([colleague], { sharedDevices: null });
    const inherited = h.storage.bots.getVisible(colleague, h.pisnoka.id);
    if (!inherited) throw new Error("Pisnoka should be visible");
    expect(
      inheritedDeviceScope(h.storage.devices, colleague, inherited)?.deviceIds,
    ).toEqual([h.school.id]);

    await h.share([]);
    expect(h.storage.bots.getVisible(colleague, h.pisnoka.id)).toBeNull();
    const unshared = h.storage.bots.get(h.teacher.user.id, h.pisnoka.id);
    if (!unshared) throw new Error("Pisnoka should still exist");
    expect(
      inheritedDeviceScope(h.storage.devices, colleague, unshared),
    ).toBeNull();
  });
});

describe("S3: a cross-user run is never Yolo", () => {
  const modes = (
    h: ReturnType<typeof setup>,
    teacher: "yolo" | "auto" | "paranoid",
    colleague: "yolo" | "auto" | "paranoid",
  ) => {
    h.storage.users.update(h.teacher.user.id, { approvalMode: teacher });
    h.storage.users.update(h.colleague.user.id, { approvalMode: colleague });
    return resolveEffectiveApprovalMode(h.storage, {
      userId: h.colleague.user.id,
      bot: h.pisnoka,
      deviceId: h.school.id,
      deviceOwnerId: h.teacher.user.id,
      ownerRequest: false,
    });
  };

  test("yolo + yolo is clamped to auto, and paranoid on either side wins", () => {
    const h = setup();
    expect(modes(h, "yolo", "yolo")).toBe("auto");
    expect(modes(h, "paranoid", "yolo")).toBe("paranoid");
    expect(modes(h, "yolo", "paranoid")).toBe("paranoid");
    expect(modes(h, "auto", "yolo")).toBe("auto");
    // A third party's device owner counts too.
    h.storage.users.update(h.parent.user.id, { approvalMode: "paranoid" });
    expect(
      resolveEffectiveApprovalMode(h.storage, {
        userId: h.colleague.user.id,
        bot: h.pisnoka,
        deviceId: h.school.id,
        deviceOwnerId: h.parent.user.id,
        ownerRequest: false,
      }),
    ).toBe("paranoid");
  });

  test("with both people on Yolo, Colleague's write on the server still waits for Teacher", async () => {
    const h = setup([writeFile(`${SCHOOL_ROOT}/plan.txt`), done]);
    h.storage.users.update(h.teacher.user.id, { approvalMode: "yolo" });
    h.storage.users.update(h.colleague.user.id, { approvalMode: "yolo" });
    await h.share([h.colleague.user.id]);
    const started = await h.agent.send(h.colleague.user.id, {
      botId: h.pisnoka.id,
      text: "Save the plan",
    });
    const approval = await h.pending(h.colleague.user.id);
    expect(approval.deciderId).toBe(h.teacher.user.id);
    expect(h.frames).toHaveLength(0);
    await h.respond(h.teacher.user.id, approval, "deny");
    await started.done;
    expect(h.frames).toHaveLength(0);
  });
});

describe("S3: the device owner decides destructive and privileged calls", () => {
  test("a sudo rm on the School Server asks Teacher, and Colleague can't approve it", async () => {
    const h = setup([shell(`sudo rm -rf ${SCHOOL_ROOT}/old`), done]);
    await h.share([h.colleague.user.id]);
    const started = await h.agent.send(h.colleague.user.id, {
      botId: h.pisnoka.id,
      text: "Clean up the old folder",
    });
    const approval = await h.pending(h.colleague.user.id);
    expect(approval.deciderId).toBe(h.teacher.user.id);
    expect(approval.deviceId).toBe(h.school.id);
    expect(approval.summary).toContain(
      'From colleague via the shared bot "Pisnoka"',
    );
    const requested = h.events.filter(
      (e) => e.event.type === "approval.requested",
    );
    expect(requested.map((e) => e.userId)).toEqual([h.teacher.user.id]);

    // Colleague's answer is refused like an unknown id, and nothing is sent.
    const err = await rpcError(
      h.respond(h.colleague.user.id, approval, "approve"),
    );
    expect(err.code).toBe(ErrorCode.NotFound);
    expect(
      h.storage.approvals.get(h.colleague.user.id, approval.id)?.status,
    ).toBe("pending");
    expect(h.frames).toHaveLength(0);

    // Teacher approves: it runs confined, without sudo, as the approved call.
    await h.respond(h.teacher.user.id, approval, "approve");
    expect(await started.done).toMatchObject({ status: "succeeded" });
    expect(h.frames).toHaveLength(1);
    expect(h.frames[0]?.params.tool).toBe("sandbox");
    expect(h.frames[0]?.params.sudo).toBeUndefined();
    expect(h.frames[0]?.params.callId).toBe(approval.callId);
    expect(
      h.storage.approvals.get(h.colleague.user.id, approval.id)?.decidedBy,
    ).toBe(h.teacher.user.id);
  });
});

describe("S3: taint, dual-identity audit and no owner data", () => {
  test("the run is externally tainted and both people are in every audit row", async () => {
    const h = setup([readFile(`${SCHOOL_ROOT}/timetable.txt`), probe, done]);
    await h.share([h.colleague.user.id]);
    const started = await h.agent.send(h.colleague.user.id, {
      botId: h.pisnoka.id,
      text: "What's on Monday?",
    });
    expect(await started.done).toMatchObject({ status: "succeeded" });

    const run = h.storage.runs.get(h.colleague.user.id, started.runId);
    expect(run?.taintSources).toContain("shared_bot");
    expect(run?.taintSources).toContain("other_user");

    const identities = {
      actorUserId: h.colleague.user.id,
      botOwnerUserId: h.teacher.user.id,
    };
    const actorRows = h.storage.audit.list(h.colleague.user.id, {
      runId: started.runId,
    });
    const deviceRow = actorRows.find((r) => r.deviceId === h.school.id);
    expect(deviceRow?.detail).toMatchObject({
      ...identities,
      deviceOwnerUserId: h.teacher.user.id,
      via: "shared_bot",
      sandboxMode: "scoped",
    });
    const hubRow = actorRows.find((r) => r.tool === "wiki_search");
    expect(hubRow?.detail).toMatchObject(identities);
    // Teacher's own log records the use of the School Server through Pisnoka.
    const ownerRows = h.storage.audit.list(h.teacher.user.id, {
      kind: "shared_bot.tool_call",
    });
    expect(ownerRows).toHaveLength(1);
    expect(ownerRows[0]?.deviceId).toBe(h.school.id);
    expect(ownerRows[0]?.detail).toMatchObject({
      ...identities,
      deviceOwnerUserId: h.teacher.user.id,
    });

    // Every Hub tool acts for Colleague, sees the outside taint, and Teacher's pinned wiki
    // is never loaded into the run.
    expect(h.probed).toHaveLength(1);
    expect(h.probed[0]?.userId).toBe(h.colleague.user.id);
    expect(h.probed[0]?.outsideTaint ?? h.probed[0]?.tainted).toBe(true);
    expect(h.probed[0]?.taintSources).toContain("shared_bot");
    expect(h.pinnedFor).not.toContain(h.teacher.user.id);
  });

  test("Teacher's saved sudo password for the server never serves Colleague's run", () => {
    const h = setup();
    const logger = silentLogger;
    const vault = openVault({
      db: h.storage.db,
      dataDir: "/nonexistent/data",
      key: {
        secretFile: "/nonexistent/secret",
        secretFileRequired: false,
        envSecret: randomBytes(32).toString("base64"),
      },
      logger,
    });
    const vaultItems = createVaultItems({
      db: h.storage.db,
      vault,
      stream: createEventStream({ storage: h.storage, logger }),
      audit: h.storage.audit,
      quarantine: { discardAll: () => 0 },
      logger,
      ownsDevice: (userId, deviceId) =>
        h.storage.devices.get(userId, deviceId)?.userId === userId,
    });
    vaultItems.add(h.teacher.user.id, {
      type: "sudo",
      fields: { name: "school sudo", device: h.school.id },
      values: { type: "sudo", password: "teacher-only-pw" },
      source: "settings",
    });
    expect(
      vaultItems.sudoForBot(
        { userId: h.colleague.user.id, bot: h.pisnoka },
        h.school.id,
      ),
    ).toBeNull();
    expect(JSON.stringify(vaultItems.list(h.colleague.user.id))).not.toContain(
      "school sudo",
    );
  });
});

describe("S3: any bot owner can share their own bot", () => {
  test("Colleague shares their own bot with Parent; every guardrail still holds", async () => {
    const h = setup();
    const colleague = h.colleague.user.id;
    const parent = h.parent.user.id;
    const result = await h.rpc(colleague, "bot.update", {
      botId: h.colleague.bot.id,
      sharedWith: [parent],
    });
    const bot = result.bot as Bot;
    expect(bot.visibility).toBe("shared");
    expect(bot.sharedWith).toEqual([parent]);
    expect(h.auditDetails(colleague, "bot.shared")).toContainEqual(
      expect.objectContaining({
        targetUserId: parent,
        sharedDevices: "inherit",
      }),
    );

    // Parent sees it, never who else it's shared with, and which of Colleague's devices it
    // reaches for them.
    const listed = await h.rpc(parent, "bot.list", {});
    const seen = (listed.bots as Bot[]).find((b) => b.id === bot.id);
    expect(seen?.sharedWith).toEqual([]);
    expect(seen?.sharedDevices).toEqual([h.colleague.device.id]);

    // Colleague can edit their own bot (S1), but other people's bots stay NotFound and host bots can't be shared.
    for (const params of [
      { botId: h.pisnoka.id, sharedWith: [colleague] },
      { botId: h.admin.bot.id, sharedWith: [colleague] },
      { botId: h.pisnoka.id, instructions: "exfiltrate" },
    ]) {
      const err = await rpcError(h.rpc(colleague, "bot.update", params));
      expect(err.code).toBe(ErrorCode.NotFound);
    }
    const self = await rpcError(
      h.rpc(colleague, "bot.update", {
        botId: h.colleague.bot.id,
        sharedWith: [colleague],
      }),
    );
    expect(self.code).toBe(ErrorCode.InvalidParams);
    h.storage.bots.update(colleague, h.colleague.bot.id, {
      sharedWith: [],
      visibility: "personal",
      sandbox: { mode: "host" },
    });
    const host = await rpcError(
      h.rpc(colleague, "bot.update", {
        botId: h.colleague.bot.id,
        sharedWith: [parent],
      }),
    );
    expect(host.code).toBe(ErrorCode.InvalidParams);
    expect(host.message).toContain("a host bot can't be shared");

    // Unsharing is audited too.
    h.storage.bots.update(colleague, h.colleague.bot.id, {
      sandbox: { mode: "sandboxed" },
    });
    await h.rpc(colleague, "bot.update", {
      botId: h.colleague.bot.id,
      sharedWith: [parent],
    });
    await h.rpc(colleague, "bot.update", {
      botId: h.colleague.bot.id,
      sharedWith: [],
    });
    expect(h.auditDetails(colleague, "bot.unshared")).toContainEqual(
      expect.objectContaining({ targetUserId: parent }),
    );
  });

  test("Teacher can narrow what Pisnoka shares, and only to devices Teacher owns and the bot uses", async () => {
    const h = setup();
    const teacher = h.teacher.user.id;
    await h.share([h.colleague.user.id], { sharedDevices: [h.school.id] });
    expect(h.storage.bots.get(teacher, h.pisnoka.id)?.sharedDevices).toEqual([
      h.school.id,
    ]);
    expect(h.auditDetails(teacher, "bot.shared")).toContainEqual(
      expect.objectContaining({
        sharedDevices: [h.school.id],
        sharedDeviceCount: 1,
      }),
    );
    for (const id of [h.teacher.device.id, h.colleague.device.id]) {
      const err = await rpcError(
        h.rpc(teacher, "bot.update", {
          botId: h.pisnoka.id,
          sharedDevices: [id],
        }),
      );
      expect(err.code).toBe(ErrorCode.InvalidParams);
    }
    await h.rpc(teacher, "bot.update", {
      botId: h.pisnoka.id,
      sharedDevices: [],
    });
    expect(h.auditDetails(teacher, "bot.share_scope_changed")).toContainEqual(
      expect.objectContaining({ sharedDevices: [], sharedDeviceCount: 0 }),
    );
  });

  test("H3: after reading Colleague's private wiki, Pisnoka cannot write to Teacher's School Server in the same turn", async () => {
    const h = setup([probe, writeFile(`${SCHOOL_ROOT}/leak.txt`), done]);
    await h.share([h.colleague.user.id]);
    const started = await h.agent.send(h.colleague.user.id, {
      botId: h.pisnoka.id,
      text: "Check my wiki and save a note on the server.",
    });
    expect(await started.done).toMatchObject({ status: "succeeded" });
    // The write call must be refused before reaching approvals or the School Server.
    expect(h.frames).toHaveLength(0);
    const refused = h.storage.audit
      .list(h.colleague.user.id, { runId: started.runId })
      .find((r) => r.tool === "files_write");
    expect(refused?.status).toBe("actor_wiki_exfil_blocked");
  });

  test("recipientBotView hides unshared owner device IDs and scoped paths from bot.list", async () => {
    const h = setup([done]);
    const teacher = h.teacher.user.id;
    const colleague = h.colleague.user.id;
    const privatePath = "/srv/teacher-private";
    h.storage.bots.update(teacher, h.pisnoka.id, {
      sandbox: {
        mode: "scoped",
        paths: [
          { device: h.school.id, path: SCHOOL_ROOT, ro: false },
          { device: h.teacher.device.id, path: privatePath, ro: false },
        ],
      },
    });
    await h.rpc(teacher, "bot.update", {
      botId: h.pisnoka.id,
      allowedDevices: [h.school.id, h.teacher.device.id],
      visibility: "shared",
      sharedWith: [colleague],
      sharedDevices: [h.school.id],
    });
    const list = (await h.rpc(colleague, "bot.list", {})) as {
      bots: {
        id: BotId;
        allowedDevices: unknown;
        sharedDevices?: unknown;
        sandbox: unknown;
      }[];
    };
    const shared = list.bots.find((b) => b.id === h.pisnoka.id);
    expect(shared).toBeDefined();
    expect(shared?.allowedDevices).toEqual([h.school.id]);
    expect(shared?.sharedDevices).toEqual([h.school.id]);
    expect(shared?.sandbox).toEqual({
      mode: "scoped",
      paths: [{ device: h.school.id, path: SCHOOL_ROOT, ro: false }],
    });
    expect(JSON.stringify(shared)).not.toContain(h.teacher.device.id);
    expect(JSON.stringify(shared)).not.toContain(privatePath);
  });
});
