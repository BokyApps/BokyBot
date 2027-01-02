/**
 * DF-65 abuse cases, the scope cut (Sarel 2026-10-30): sharing, routines, projects and
 * devices are off on a fresh Hub, refused by the Hub itself (not only hidden), and only the
 * owner, after a recent sign-in, can turn one back on. Nothing stored is removed: a bot
 * shared before the cut is its owner's alone while sharing is off and shared again after.
 * The Hub's own device keeps serving chat with every area off.
 *
 * A real assembled Hub; client calls go through its composed handler (the same one the
 * socket serves), and the device cases through real sockets and the Hub's own node.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  createLogger,
  ensureDefaultBot,
  startHub,
} from "@bokybot/hub";

import { testConfig } from "@bokybot/hub/testing";
import {
  type BotId,
  ClientToHub,
  type DeviceId,
  ErrorCode,
  exportPublicKey,
  generateSigningKeyPair,
  type HubFeature,
  newId,
  newNonce,
  nodeAuthSigningInput,
  PROTOCOL_VERSION,
  RpcError,
  sign,
  type UserId,
} from "@bokybot/protocol";
import { fixtures, mockLlm } from "@bokybot/protocol/testing";
import { RawPeer } from "./harness/index.ts";

const PROJECT_TOOL_NAMES = [
  "task_spawn",
  "task_list",
  "task_checkin",
  "task_handoff",
  "task_settle",
  "task_cancel",
] as const;

// The Hub's own node is a real process.
setDefaultTimeout(30_000);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

type Method = keyof typeof ClientToHub & string;

async function hub(script: mockLlm.Script = []) {
  const dir = mkdtempSync(join(tmpdir(), "df65-"));
  const lines: string[] = [];
  const logger = createLogger({ level: "info", sink: (l) => lines.push(l) });
  const clock = { t: Date.parse("2026-10-30T08:00:00Z") };
  const llm = new mockLlm.MockLlm(script);
  const config = testConfig({ dataDir: dir });
  const assembled = await assembleHub(config, {
    logger,
    model: { llm, model: "scripted" },
    judge: null,
    now: () => clock.t,
  });
  cleanups.push(async () => {
    await assembled.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const owner = BOOTSTRAP_USER_ID;
  const member = newId("user") as UserId;
  assembled.storage.users.create({
    id: member,
    displayName: "Anna",
    role: "member",
    createdAt: clock.t,
  });
  ensureDefaultBot(assembled.storage, owner);
  /** A connection as the Hub binds one; no session is the setup token on an unclaimed Hub. */
  const call = async (
    userId: UserId,
    method: Method,
    params: unknown,
    session?: string,
  ): Promise<Record<string, unknown>> => {
    const methods = assembled.handler.client?.methods as
      | Record<string, (c: unknown, p: unknown) => unknown>
      | undefined;
    const fn = methods?.[method];
    if (!fn) throw new Error(`no ${method}`);
    const conn = {
      identity: {
        role: "client",
        userId,
        ...(session ? { session } : {}),
      },
    };
    return (await fn(conn, ClientToHub[method].params.parse(params))) as Record<
      string,
      unknown
    >;
  };
  const refusal = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      if (e instanceof RpcError) return { code: e.code, message: e.message };
      throw e;
    }
    throw new Error("not refused");
  };
  const set = (key: HubFeature | "runtimeSandbox", value: boolean) =>
    call(owner, "hub.settings.set", { key, value });
  return {
    assembled,
    config,
    owner,
    member,
    call,
    refusal,
    set,
    llm,
    clock,
    lines,
  };
}

const OFF = {
  sharing: "Bot sharing is turned off for now",
  routines: "Routines are turned off for now",
  projects: "Tasks are turned off for now",
  devices: "Devices are turned off for now",
} as const;

test("a fresh Hub has sharing, routines, projects, devices and runtime sandbox on, and anyone signed in may read that", async () => {
  const h = await hub();
  const expected = {
    features: {
      sharing: true,
      routines: true,
      projects: true,
      devices: true,
    },
    runtimeSandbox: true,
  };
  expect(await h.call(h.owner, "hub.settings.get", {})).toEqual(expected);
  expect(await h.call(h.member, "hub.settings.get", {})).toEqual(expected);
});

test("each area off refuses its methods with one 'turned off for now' error naming it; on, the same call works as before", async () => {
  const h = await hub();
  for (const feature of ["routines", "projects", "devices", "sharing"] as const)
    await h.set(feature, false);
  const sampleTaskId = newId("task");
  const cases: [HubFeature, Method, () => unknown][] = [
    ["routines", "routine.list", () => ({})],
    ["projects", "task.list", () => ({})],
    ["projects", "task.get", () => ({ taskId: sampleTaskId })],
    ["devices", "device.revoke", () => ({ deviceId: newId("device") })],
    ["devices", "device.delete", () => ({ deviceId: newId("device") })],
    [
      "sharing",
      "bot.create",
      () => ({ name: "Family helper", sharedWith: [h.member] }),
    ],
    ["sharing", "brain.share.list", () => ({})],
    ["sharing", "brain.spend.summary", () => ({})],
  ];
  for (const [feature, method, params] of cases) {
    expect(await h.refusal(h.call(h.owner, method, params()))).toEqual({
      code: ErrorCode.Forbidden,
      message: OFF[feature],
    });
  }
  for (const feature of ["routines", "projects", "devices", "sharing"] as const)
    await h.set(feature, true);
  expect(await h.call(h.owner, "routine.list", {})).toEqual({ routines: [] });
  expect(await h.call(h.owner, "task.list", {})).toMatchObject({
    tasks: [],
  });
  expect(
    await h.refusal(h.call(h.owner, "task.get", { taskId: sampleTaskId })),
  ).toMatchObject({ code: ErrorCode.NotFound });
  expect(
    await h.call(h.owner, "device.revoke", { deviceId: newId("device") }),
  ).toEqual({ revoked: false });
  expect(
    await h.call(h.owner, "device.delete", { deviceId: newId("device") }),
  ).toEqual({ deleted: false });
  const made = await h.call(h.owner, "bot.create", {
    name: "Family helper",
    sharedWith: [h.member],
  });
  expect(made.bot).toMatchObject({
    visibility: "shared",
    sharedWith: [h.member],
  });
});

test("only the owner turns an area on, and only on a live session; a refused change changes nothing", async () => {
  const h = await hub();
  h.assembled.storage.hubSettings.set("devices", false);
  const before = await h.call(h.owner, "hub.settings.get", {});
  expect(
    await h.refusal(
      h.call(h.member, "hub.settings.set", { key: "routines", value: true }),
    ),
  ).toMatchObject({ code: ErrorCode.Forbidden });
  expect(
    await h.refusal(
      h.call(h.member, "hub.settings.set", {
        key: "runtimeSandbox",
        value: false,
      }),
    ),
  ).toMatchObject({ code: ErrorCode.Forbidden });
  expect(
    await h.refusal(
      h.call(
        h.member,
        "hub.settings.set",
        {
          key: "sharing",
          value: true,
        },
        "a-stale-member-session",
      ),
    ),
  ).toMatchObject({ code: ErrorCode.Forbidden });
  // A session the Hub doesn't know (ended or never existed) gets the usual step-up error.
  expect(
    await h.refusal(
      h.call(
        h.owner,
        "hub.settings.set",
        { key: "devices", value: true },
        "a-stale-session-digest",
      ),
    ),
  ).toMatchObject({ code: ErrorCode.ReauthRequired });
  expect(await h.call(h.owner, "hub.settings.get", {})).toEqual(before);
  expect(
    h.assembled.storage.audit.list(h.owner, { kind: "hub.settings.set" }),
  ).toHaveLength(0);

  const after = await h.set("devices", true);
  expect(after).toMatchObject({ features: { devices: true } });
  const rows = h.assembled.storage.audit.list(h.owner, {
    kind: "hub.settings.set",
  });
  expect(rows.map((r) => r.detail)).toEqual([{ key: "devices", value: true }]);
});

test("routines off: a due routine never fires and its row is kept; turned on, it runs without a restart", async () => {
  const h = await hub([mockLlm.reply({ text: "Disk is fine." })]);
  await h.set("routines", true);
  const [bot] = h.assembled.storage.bots.list(h.owner);
  const { routine } = (await h.call(h.owner, "routine.create", {
    botId: bot?.id,
    title: "Morning check",
    prompt: "Check the disk.",
    cron: "0 9 * * *",
    timezone: "UTC",
  })) as { routine: { id: string; nextRunAt: number } };
  await h.set("routines", false);
  h.clock.t = routine.nextRunAt + 60_000;
  const stored = () =>
    h.assembled.storage.db
      .query("SELECT * FROM routines WHERE id = ?")
      .get(routine.id);
  const before = stored();
  h.assembled.routines.tick();
  h.assembled.routines.tick();
  expect(stored()).toEqual(before);
  expect(h.llm.requests).toHaveLength(0);
  expect(await h.refusal(h.call(h.owner, "routine.list", {}))).toMatchObject({
    message: OFF.routines,
  });

  await h.set("routines", true);
  h.assembled.routines.tick();
  for (let i = 0; i < 100 && h.llm.requests.length === 0; i++)
    await Bun.sleep(20);
  expect(h.llm.requests).toHaveLength(1);
  expect(stored()).not.toEqual(before);
});

test("routines and projects off: the routines and project tools are not offered; on, all are offered", async () => {
  const h = await hub([
    mockLlm.reply({ text: "one" }),
    mockLlm.reply({ text: "two" }),
  ]);
  h.assembled.storage.hubSettings.set("routines", false);
  h.assembled.storage.hubSettings.set("projects", false);
  const [bot] = h.assembled.storage.bots.list(h.owner);
  if (!bot) throw new Error("no bot");
  h.assembled.storage.bots.update(h.owner, bot.id, {
    tools: [...bot.tools, "routines", ...PROJECT_TOOL_NAMES],
  });
  const offered = (i: number) =>
    (h.llm.requests[i]?.tools ?? []).map((t) => t.name);
  await (await h.assembled.agent.send(h.owner, { botId: bot.id, text: "hi" }))
    .done;
  expect(offered(0)).not.toContain("routines");
  for (const name of PROJECT_TOOL_NAMES) {
    expect(offered(0)).not.toContain(name);
  }

  await h.set("routines", true);
  await h.set("projects", true);
  await (await h.assembled.agent.send(h.owner, { botId: bot.id, text: "hi" }))
    .done;
  expect(offered(1)).toContain("routines");
  for (const name of PROJECT_TOOL_NAMES) {
    expect(offered(1)).toContain(name);
  }
});

test("tasks off: a task's rows stay, its methods are refused, and it is listed again once tasks are on", async () => {
  const h = await hub();
  h.assembled.storage.hubSettings.set("projects", true);
  const [bot] = h.assembled.storage.bots.list(h.owner);
  if (!bot) throw new Error("no bot");
  const created = await h.assembled.projects.createTask(
    h.owner,
    { kind: "user" },
    {
      title: "Check backups",
      prompt: "Verify last backup",
      botId: bot.id,
      scheduledAt: h.clock.t + 60_000,
    },
  );
  h.assembled.storage.hubSettings.set("projects", false);
  const rows = () => h.assembled.storage.db.query("SELECT * FROM tasks").all();
  const before = rows();
  expect(
    await h.refusal(h.call(h.owner, "task.get", { taskId: created.id })),
  ).toMatchObject({ code: ErrorCode.Forbidden, message: OFF.projects });
  expect(
    await h.refusal(
      h.call(h.owner, "task.update", {
        taskId: created.id,
        state: "settled",
      }),
    ),
  ).toMatchObject({ message: OFF.projects });
  expect(rows()).toEqual(before);
  await h.set("projects", true);
  const listed = (await h.call(h.owner, "task.list", {})) as {
    tasks: { id: string }[];
  };
  expect(listed.tasks.map((t) => t.id)).toEqual([created.id]);
});

test("sharing off: a bot shared with a member is its owner's alone, stored as it was; on again, the member has it back", async () => {
  const h = await hub([
    mockLlm.reply({ text: "Hello Anna." }),
    mockLlm.reply({ text: "Hello again." }),
  ]);
  await h.set("sharing", true);
  const made = (await h.call(h.owner, "bot.create", {
    name: "Family helper",
    sharedWith: [h.member],
  })) as { bot: { id: BotId } };
  const botId = made.bot.id;
  const sent = await h.assembled.agent.send(h.member, {
    botId,
    text: "hi",
  });
  await sent.done;
  const stored = () =>
    h.assembled.storage.db
      .query("SELECT visibility, shared_with FROM bots WHERE id = ?")
      .get(botId);
  const before = stored();
  expect(before).toEqual({
    visibility: "shared",
    shared_with: JSON.stringify([h.member]),
  });

  await h.set("sharing", false);
  const memberBots = (await h.call(h.member, "bot.list", {})) as {
    bots: { id: string }[];
  };
  expect(memberBots.bots.map((b) => b.id)).not.toContain(botId);
  // The delegate / list_bots roster is built from the same view (DF-64).
  expect(
    h.assembled.storage.bots.listVisible(h.member).map((b) => b.id),
  ).not.toContain(botId);
  await expect(
    h.assembled.agent.send(h.member, { botId, text: "still there?" }),
  ).rejects.toMatchObject({ code: ErrorCode.NotFound });
  expect(
    await h.refusal(
      h.call(h.member, "conversation.setBots", {
        conversationId: sent.conversationId,
        botIds: [botId],
      }),
    ),
  ).toEqual({ code: ErrorCode.Forbidden, message: OFF.sharing });
  for (const method of [
    "bot.memberConversations",
    "bot.readConversation",
  ] as const)
    expect(
      await h.refusal(
        h.call(h.owner, method, {
          botId,
          conversationId: sent.conversationId,
        }),
      ),
    ).toEqual({ code: ErrorCode.Forbidden, message: OFF.sharing });
  // Sharing again is refused; making it personal is not a share.
  expect(
    await h.refusal(
      h.call(h.owner, "bot.update", { botId, visibility: "shared" }),
    ),
  ).toEqual({ code: ErrorCode.Forbidden, message: OFF.sharing });
  // The owner still has it, as stored, and the row is untouched.
  const ownerBots = (await h.call(h.owner, "bot.list", {})) as {
    bots: { id: string; sharedWith?: string[] }[];
  };
  expect(ownerBots.bots.find((b) => b.id === botId)?.sharedWith).toEqual([
    h.member,
  ]);
  expect(stored()).toEqual(before);
  expect(h.llm.requests).toHaveLength(1);

  await h.set("sharing", true);
  const back = (await h.call(h.member, "bot.list", {})) as {
    bots: { id: string }[];
  };
  expect(back.bots.map((b) => b.id)).toContain(botId);
  await (await h.assembled.agent.send(h.member, { botId, text: "back?" })).done;
  expect(h.llm.requests).toHaveLength(2);
});

test("devices off: the Hub's own device still runs a chat's tool, another paired device is refused and kept, and a new one can't join", async () => {
  const work = mkdtempSync(join(tmpdir(), "df65-work-"));
  cleanups.push(() => rmSync(work, { recursive: true, force: true }));
  writeFileSync(join(work, "groceries.md"), "milk");
  // The model names the Hub's device by the handle its prompt gave it.
  const target = { handle: "" };
  const h = await hub([
    () =>
      mockLlm.reply({
        toolCalls: [
          { name: "files_list", args: { path: work, device: target.handle } },
        ],
      }),
    mockLlm.reply({ text: "You have groceries.md." }),
  ]);
  h.assembled.storage.hubSettings.set("devices", false);
  const server = await startHub(h.config, {
    logger: createLogger({ level: "silent", sink: () => {} }),
    handler: h.assembled.handler,
    authenticator: h.assembled.authenticator,
    routes: h.assembled.routes,
    pairing: h.assembled.pairing,
  });
  cleanups.push(async () => {
    h.assembled.hubNode.stop();
    await server.stop();
  });
  const hubDevice = (await h.assembled.hubNode.start(
    Number(new URL(server.url).port),
    server.nodePort,
  )) as DeviceId;
  for (
    let i = 0;
    i < 250 && !h.assembled.nodes.registry.isOnline(hubDevice);
    i++
  )
    await Bun.sleep(40);
  expect(h.assembled.nodes.registry.isOnline(hubDevice)).toBe(true);

  // A chat with an API-brain bot lists files on the Hub's own device.
  target.handle =
    h.assembled.nodes
      .deviceDirectory(h.owner)
      .handles.find((d) => d.device.id === hubDevice)?.handle ?? "";
  expect(target.handle).not.toBe("");
  const [bot] = h.assembled.storage.bots.list(h.owner);
  if (!bot) throw new Error("no bot");
  h.assembled.storage.bots.update(h.owner, bot.id, {
    sandbox: { mode: "host" },
  });
  const policy = h.assembled.storage.devices.get(h.owner, hubDevice)?.policy;
  if (!policy) throw new Error("no device policy");
  h.assembled.storage.devices.update(h.owner, hubDevice, {
    policy: { ...policy, read: "auto" },
  });
  const run = await (
    await h.assembled.agent.send(h.owner, { botId: bot.id, text: "files?" })
  ).done;
  expect(run.status).toBe("succeeded");
  const tool = h.llm.requests[1]?.messages.find((m) => m.role === "tool");
  expect(tool?.content).toContain("groceries.md");
  // Management stays off; tool dispatch on this device remains available to chat.
  expect(
    await h.refusal(h.call(h.owner, "device.facts", { deviceId: hubDevice })),
  ).toMatchObject({ message: OFF.devices });

  // Another of the owner's paired devices, with a valid signature, is refused and logged.
  const keys = await generateSigningKeyPair();
  const laptop = h.assembled.storage.devices.create(h.owner, {
    id: newId("device") as DeviceId,
    name: "laptop",
    kind: "desktop",
    status: "offline",
    createdAt: h.clock.t,
    publicKey: await exportPublicKey(keys.publicKey),
    certSerial: "0".repeat(32),
  });
  const nodeUrl = `${server.url.replace(/^http/, "ws")}/ws/node`;
  const signIn = async () => {
    const peer = await RawPeer.open(nodeUrl);
    cleanups.push(() => peer.close());
    const hello = await peer.nodeHello(fixtures.pcInfo);
    const nodeNonce = newNonce();
    const sig = await sign(
      keys.privateKey,
      nodeAuthSigningInput({
        hubNonce: RawPeer.nonceOf(hello),
        nodeNonce,
        hubKeyId: h.assembled.pairing.hubKeyId,
        deviceId: laptop.id,
        protocolVersion: PROTOCOL_VERSION,
      }),
    );
    return peer.callRaw("node.auth", {
      method: "device-sig",
      deviceId: laptop.id,
      nodeNonce,
      sig,
    });
  };
  const refused = await signIn();
  expect(refused.kind === "error" && refused.error).toMatchObject({
    code: ErrorCode.Forbidden,
    message: OFF.devices,
  });
  expect(h.assembled.nodes.registry.isOnline(laptop.id)).toBe(false);
  expect(h.lines.join("\n")).toContain(
    "a device was refused: devices are turned off for now",
  );
  expect(h.assembled.storage.devices.get(h.owner, laptop.id)?.name).toBe(
    "laptop",
  );
  expect(
    await h.refusal(h.call(h.owner, "device.facts", { deviceId: laptop.id })),
  ).toEqual({ code: ErrorCode.Forbidden, message: OFF.devices });

  // A new device can't start joining, nor fetch the node installer.
  const joiner = await RawPeer.open(nodeUrl);
  cleanups.push(() => joiner.close());
  await joiner.nodeHello(fixtures.pcInfo);
  const joined = await joiner.callRaw("device.register", {
    publicKey: await exportPublicKey(keys.publicKey),
    nodeNonce: newNonce(),
    name: "intruder",
    sig: "A".repeat(86),
  });
  expect(joined.kind === "error" && joined.error).toMatchObject({
    code: ErrorCode.Forbidden,
    message: OFF.devices,
  });
  const installer = await fetch(`${server.url}/install/node.sh`);
  expect(installer.status).toBe(403);
  expect(await installer.text()).toContain(OFF.devices);

  // On again, the same device signs in.
  await h.set("devices", true);
  expect((await signIn()).kind).toBe("result");
});
