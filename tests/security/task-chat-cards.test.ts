/**
 * Security & integration suite for surfacing background task interactive cards into the
 * owning bot's main/source chat across the assembled Hub:
 *
 * - Both `stream.commit` (`approval.requested`, `secret.requested`) and `stream.publish`
 *   (`browser.help`, `desktop.help`) paths trigger `EventStream.onEvents` (`beforePush`)
 *   to create a missing `main` chat or touch an existing target chat before `push.notify`.
 * - Push previews for task approvals route `conversationId` to the target chat even when
 *   the bot's `main` chat did not exist until the approval was requested.
 * - Resolving from bot chat via `approval.respond`, `secret.submit`, and
 *   `desktophelp.finish` resolves the single underlying record and resumes the task.
 * - Ownership/decider isolation, `argsHash` binding, OQ-01 cross-user content-free
 *   push & zero conversation creation, and secret non-leakage remain strictly enforced.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  type ClientConnection,
  createLogger,
  type PushRequest,
  silentLogger,
  startHub,
} from "@bokybot/hub";
import {
  enableAllFeatures,
  newPushTestSubscription,
  T0,
  TEST_TOKEN,
  testConfig,
} from "@bokybot/hub/testing";
import { type DesktopManager, Node, registerDesktopTool } from "@bokybot/node";
import {
  approvalPolicy,
  ClientToHub,
  type DesktopBoxId,
  type DesktopBoxView,
  type DesktopHelp,
  ErrorCode,
  newId,
} from "@bokybot/protocol";
import { fixtures, mockLlm, tools } from "@bokybot/protocol/testing";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function eventually<T>(
  read: () => T | undefined | null | false,
  ms = 8000,
): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const val = read();
    if (val !== undefined && val !== null && val !== false) return val;
    if (Date.now() > until) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

describe("task interactive cards in bot chat (Hub security & wiring)", () => {
  test("task approval creates missing main chat before push.notify, enforces argsHash + ownership, and preserves OQ-01 isolation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sec-task-appr-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const pushes: PushRequest[] = [];
    let nowMs = T0;
    const assembled = await assembleHub(
      testConfig({ dataDir: join(dir, "data") }),
      {
        logger: silentLogger,
        judge: null,
        now: () => nowMs,
        pushSend: async (req) => {
          pushes.push(req);
          return "sent";
        },
      },
    );
    cleanups.push(() => assembled.close());
    enableAllFeatures(assembled.storage);

    const ownerId = BOOTSTRAP_USER_ID;
    const memberId = assembled.storage.users.create({
      id: newId("user"),
      displayName: "Member",
      role: "member",
      createdAt: T0,
    }).id;

    const workerBot = assembled.storage.bots.create(ownerId, {
      id: newId("bot"),
      name: "WorkerBot",
      avatar: "preset:coder",
      instructions: "",
      tools: ["files_write"],
      skills: [],
      allowedDevices: "all",
      visibility: "personal",
      sharedWith: [],
      createdAt: T0,
      updatedAt: T0,
      sandbox: { mode: "sandboxed" },
      brain: { kind: "api" },
    });

    const ownerDevice = assembled.storage.devices.create(ownerId, {
      id: newId("device"),
      name: "Workstation",
      kind: "desktop",
      status: "offline",
      createdAt: T0,
      policy: approvalPolicy("paranoid"),
    });

    const sub = newPushTestSubscription();
    assembled.storage.db
      .query(
        "INSERT INTO sessions (digest, user_id, created_at, last_seen_at, expires_at, user_agent) VALUES ('sess_owner', ?, ?, ?, ?, NULL)",
      )
      .run(ownerId, T0, T0, T0 + 1_000_000);
    const pushSubMethods = assembled.push.handler.client.methods as Record<
      string,
      (c: ClientConnection, p: unknown) => unknown
    >;
    pushSubMethods["push.subscribe"]?.(
      {
        identity: { role: "client", userId: ownerId, session: "sess_owner" },
      } as unknown as ClientConnection,
      ClientToHub["push.subscribe"].params.parse({
        endpoint: "https://push.example/owner",
        keys: { p256dh: sub.p256dh, auth: sub.auth },
        content: "preview",
      }),
    );

    // No main conversation exists for WorkerBot yet.
    expect(
      assembled.storage.conversations.main(ownerId, workerBot.id),
    ).toBeNull();

    const taskConv = assembled.storage.conversations.create(ownerId, {
      id: newId("conversation"),
      botId: workerBot.id,
      title: "Patch nginx",
      createdAt: T0,
      updatedAt: T0,
      kind: "topic",
      expiryDays: null,
    });
    const task = assembled.projects.repo.insert({
      id: newId("task"),
      userId: ownerId,
      botId: workerBot.id,
      conversationId: taskConv.id,
      title: "Patch nginx",
      prompt: "Patch config",
      state: "working",
      createdBy: { kind: "user" },
      createdAt: T0,
      updatedAt: T0,
    });
    const taskRun = assembled.storage.runs.create(ownerId, {
      id: newId("run"),
      botId: workerBot.id,
      conversationId: taskConv.id,
      trigger: "task",
      status: "running",
      startedAt: T0,
    });

    nowMs += 1_000;
    const verdictPromise = assembled.approvals.alwaysAskFor({
      userId: ownerId,
      bot: workerBot,
      runId: taskRun.id,
      callId: newId("toolCall"),
      deviceId: ownerDevice.id,
      tool: tools.filesWrite.spec,
      args: { path: "/etc/nginx/conf.d/app.conf", content: "secret-content" },
      risk: "write",
      summary: "Write nginx config",
      tainted: false,
      signal: new AbortController().signal,
    });

    const apprEvent = await eventually(() =>
      assembled.storage.events
        .list(ownerId)
        .find((e) => e.type === "approval.requested"),
    );
    expect(apprEvent.type).toBe("approval.requested");
    const approval =
      apprEvent.type === "approval.requested" ? apprEvent.data.approval : null;
    if (!approval) throw new Error("Expected approval");

    // `beforePush` ensured WorkerBot's main chat BEFORE `push.notify` ran.
    const mainChat = assembled.storage.conversations.main(
      ownerId,
      workerBot.id,
    );
    expect(mainChat).not.toBeNull();
    expect(
      assembled.storage.events
        .list(ownerId)
        .some(
          (e) =>
            e.type === "conversation.created" &&
            e.data.conversation.id === mainChat?.id,
        ),
    ).toBe(true);

    await assembled.push.close();
    expect(pushes).toHaveLength(1);
    const previewJson = JSON.parse(
      new TextDecoder().decode(pushes[0]?.payload),
    ) as Record<string, unknown>;
    expect(previewJson.conversationId).toBe(mainChat?.id);
    expect(previewJson.botId).toBe(workerBot.id);
    expect(previewJson.botName).toBe(workerBot.name);
    expect(JSON.stringify(previewJson)).not.toContain("secret-content");

    const clientMethods = assembled.handler.client?.methods as Record<
      string,
      (c: ClientConnection, p: unknown) => Promise<unknown> | unknown
    >;
    const respond = clientMethods["approval.respond"];
    if (!respond) throw new Error("Missing approval.respond");

    // Wrong user (member) cannot see or answer owner's task approval -> NotFound.
    await expect(
      Promise.resolve().then(() =>
        respond(
          {
            identity: { role: "client", userId: memberId },
          } as unknown as ClientConnection,
          ClientToHub["approval.respond"].params.parse({
            approvalId: approval.id,
            decision: "approve",
            argsHash: approval.argsHash,
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: ErrorCode.NotFound });

    // Mismatched argsHash is refused -> InvalidParams.
    await expect(
      Promise.resolve().then(() =>
        respond(
          {
            identity: { role: "client", userId: ownerId },
          } as unknown as ClientConnection,
          ClientToHub["approval.respond"].params.parse({
            approvalId: approval.id,
            decision: "approve",
            argsHash: `sha256:${"0".repeat(64)}`,
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });

    // Owner approves from bot chat with exact approvalId & argsHash -> resumes task call!
    const res = await respond(
      {
        identity: { role: "client", userId: ownerId },
      } as unknown as ClientConnection,
      ClientToHub["approval.respond"].params.parse({
        approvalId: approval.id,
        decision: "approve",
        argsHash: approval.argsHash,
      }),
    );
    expect(res).toEqual({ status: "approved" });
    expect(await verdictPromise).toMatchObject({ decision: "allow" });
    expect(assembled.projects.repo.get(ownerId, task.id)?.conversationId).toBe(
      taskConv.id,
    );

    // OQ-01: a member's run on ownerDevice creates a cross-user approval for ownerId.
    // Must NEVER touch/create any owner chat, preview must be content-free, and member cannot answer it.
    const memberBot = assembled.storage.bots.create(memberId, {
      id: newId("bot"),
      name: "MemberBot",
      avatar: "preset:coder",
      instructions: "",
      tools: ["files_write"],
      skills: [],
      allowedDevices: "all",
      visibility: "personal",
      sharedWith: [],
      createdAt: T0,
      updatedAt: T0,
      sandbox: { mode: "sandboxed" },
      brain: { kind: "api" },
    });
    const memberConv = assembled.storage.conversations.create(memberId, {
      id: newId("conversation"),
      botId: memberBot.id,
      title: "Member secret task",
      createdAt: T0,
      updatedAt: T0,
      kind: "topic",
      expiryDays: null,
    });
    const memberRun = assembled.storage.runs.create(memberId, {
      id: newId("run"),
      botId: memberBot.id,
      conversationId: memberConv.id,
      trigger: "task",
      status: "running",
      startedAt: T0,
    });
    assembled.storage.devices.update(ownerId, ownerDevice.id, {
      sharedWith: [memberId],
    });
    pushes.length = 0;
    const seqBeforeOq01 = assembled.storage.events.headSeq(ownerId);

    const oq01Promise = assembled.approvals.alwaysAskFor({
      userId: memberId,
      bot: memberBot,
      runId: memberRun.id,
      callId: newId("toolCall"),
      deviceId: ownerDevice.id,
      tool: tools.filesWrite.spec,
      args: { path: "/tmp/member-secret" },
      risk: "write",
      summary: "Member write",
      tainted: false,
      signal: new AbortController().signal,
    });

    const oq01Ev = await eventually(() =>
      assembled.storage.events
        .list(ownerId, { after: seqBeforeOq01 })
        .find((e) => e.type === "approval.requested"),
    );
    const ownerEventsAfter = assembled.storage.events.list(ownerId, {
      after: seqBeforeOq01,
    });
    expect(
      ownerEventsAfter.some(
        (e) =>
          e.type === "conversation.created" ||
          e.type === "conversation.updated",
      ),
    ).toBe(false);
    await assembled.push.close();
    expect(pushes).toHaveLength(1);
    expect(pushes[0]?.payload).toBeUndefined();

    const oq01Appr =
      oq01Ev.type === "approval.requested" ? oq01Ev.data.approval : null;
    if (!oq01Appr) throw new Error("Expected OQ-01 approval");
    // Member cannot decide owner's shared-device approval.
    await expect(
      Promise.resolve().then(() =>
        respond(
          {
            identity: { role: "client", userId: memberId },
          } as unknown as ClientConnection,
          ClientToHub["approval.respond"].params.parse({
            approvalId: oq01Appr.id,
            decision: "approve",
            argsHash: oq01Appr.argsHash,
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: ErrorCode.NotFound });

    await respond(
      {
        identity: { role: "client", userId: ownerId },
      } as unknown as ClientConnection,
      ClientToHub["approval.respond"].params.parse({
        approvalId: oq01Appr.id,
        decision: "deny",
        argsHash: oq01Appr.argsHash,
      }),
    );
    expect(await oq01Promise).toMatchObject({ decision: "deny" });
  });

  test("task secret_request ensures target chat, secret.submit enforces ownership & non-leakage, and resumes task", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sec-task-secret-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const SECRET_CANARY = "sk-task-secret-canary-9a8b7c6d5e4f";
    const llm = new mockLlm.MockLlm([
      {
        when: (t) => t.includes("Need deploy key"),
        turn: mockLlm.reply({
          toolCalls: [
            {
              name: "secret_request",
              args: {
                label: "Deploy key",
                purpose: "Authenticate deploy API",
                use: "http",
                host: "deploy.example.com",
              },
            },
          ],
        }),
      },
      {
        when: (t) => t.includes("Need deploy key"),
        turn: mockLlm.reply({ text: "Deploy succeeded cleanly." }),
      },
    ]);

    const lines: string[] = [];
    const logger = createLogger({
      level: "debug",
      sink: (line) => lines.push(line),
    });

    const assembled = await assembleHub(
      testConfig({ dataDir: join(dir, "data") }),
      {
        logger,
        model: { llm, model: "scripted" },
        judge: null,
        now: () => T0,
      },
    );
    cleanups.push(() => assembled.close());
    enableAllFeatures(assembled.storage);

    const ownerId = BOOTSTRAP_USER_ID;
    const memberId = assembled.storage.users.create({
      id: newId("user"),
      displayName: "Member",
      role: "member",
      createdAt: T0,
    }).id;
    const provider = assembled.storage.providers.create(ownerId, {
      id: newId("provider"),
      scope: "user",
      name: "Scripted",
      kind: "openai-compatible",
      auth: "api_key",
      enabled: true,
      createdAt: T0,
    });
    const bot = assembled.storage.bots.create(ownerId, {
      id: newId("bot"),
      name: "DeployBot",
      avatar: "preset:coder",
      instructions: "",
      tools: ["secret_request"],
      skills: [],
      allowedDevices: "all",
      visibility: "personal",
      createdAt: T0,
      updatedAt: T0,
      sandbox: { mode: "sandboxed" },
      model: { providerId: provider.id, model: "scripted" },
      brain: { kind: "api", providerId: provider.id, model: "scripted" },
    });

    const task = await assembled.projects.createTask(
      ownerId,
      { kind: "user" },
      {
        title: "Ship release",
        prompt: "Need deploy key",
        botId: bot.id,
      },
    );

    const reqEv = await eventually(() =>
      assembled.storage.events
        .list(ownerId)
        .find((e) => e.type === "secret.requested"),
    );
    const req =
      reqEv.type === "secret.requested" ? reqEv.data.request : undefined;
    if (!req) throw new Error("Expected secret.requested");

    // DeployBot had no main chat before -> created automatically on secret.requested.
    const mainChat = assembled.storage.conversations.main(ownerId, bot.id);
    expect(mainChat).not.toBeNull();

    const methods = assembled.handler.client?.methods as Record<
      string,
      (c: ClientConnection, p: unknown) => Promise<unknown> | unknown
    >;
    const secretSubmit = methods["secret.submit"];
    if (!secretSubmit) throw new Error("Missing secret.submit");

    // Member cannot submit owner's secret -> NotFound.
    await expect(
      Promise.resolve().then(() =>
        secretSubmit(
          {
            identity: { role: "client", userId: memberId },
          } as unknown as ClientConnection,
          ClientToHub["secret.submit"].params.parse({
            requestId: req.id,
            secret: "wrong",
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: ErrorCode.NotFound });

    // Owner submits secret from bot chat -> resumes task to completion without leaking secret.
    const submitted = await secretSubmit(
      {
        identity: { role: "client", userId: ownerId },
      } as unknown as ClientConnection,
      ClientToHub["secret.submit"].params.parse({
        requestId: req.id,
        secret: SECRET_CANARY,
      }),
    );
    expect(submitted).toMatchObject({ status: "submitted" });

    const doneTask = await eventually(() => {
      const t = assembled.projects.repo.get(ownerId, task.id);
      return t?.lastRunStatus === "succeeded" ? t : undefined;
    });
    expect(doneTask.lastRunStatus).toBe("succeeded");
    if (!mainChat) throw new Error("Expected mainChat");
    expect(
      assembled.storage.messages
        .listByConversation(ownerId, mainChat.id)
        .some((m) => m.text.includes("Deploy succeeded cleanly.")),
    ).toBe(true);
    expect(
      JSON.stringify(assembled.storage.events.list(ownerId)),
    ).not.toContain(SECRET_CANARY);
    expect(lines.join("\n")).not.toContain(SECRET_CANARY);
  });

  test("stream.publish path (desktop.help) touches existing source chat and desktophelp.finish resumes task", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sec-task-desktop-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const BOX = "dsb_taskbox0001" as DesktopBoxId;
    const box: DesktopBoxView = {
      id: BOX,
      deviceId: "dev_node00001" as DesktopBoxView["deviceId"],
      name: "Desktop",
      state: "running",
      createdAt: T0,
    };
    const manager = {
      runtimeKind: "podman",
      runtime: async () => "podman",
      setDevice: () => {},
      reconcile: async () => {},
      views: () => [box],
      target: () => ({ id: BOX, port: 13_300 }),
      start: async () => box,
      stop: async () => box,
      remove: async () => true,
      touch: () => {},
      exec: async () => ({ code: 0, stdout: new Uint8Array(0), stderr: "" }),
      sweep: () => {},
      onStopped: () => {},
      dispose: () => {},
    } as unknown as DesktopManager;

    const llm = new mockLlm.MockLlm([
      {
        when: (t) => t.includes("Complete 2FA"),
        turn: mockLlm.reply({
          toolCalls: [
            {
              name: "desktop",
              args: {
                action: "ask_person",
                reason: "2FA required",
                device: "pc",
              },
            },
          ],
        }),
      },
      {
        when: (t) => t.includes("Complete 2FA"),
        turn: mockLlm.reply({ text: "2FA done." }),
      },
    ]);

    const config = testConfig({ dataDir: join(dir, "data") });
    const assembled = await assembleHub(config, {
      logger: silentLogger,
      model: { llm, model: "scripted" },
      judge: null,
    });
    enableAllFeatures(assembled.storage);
    const hub = await startHub(config, {
      logger: silentLogger,
      handler: assembled.handler,
    });
    cleanups.push(async () => {
      await hub.stop();
      await assembled.close();
    });

    const ownerId = BOOTSTRAP_USER_ID;
    const memberId = assembled.storage.users.create({
      id: newId("user"),
      displayName: "Member",
      role: "member",
      createdAt: T0,
    }).id;
    const provider = assembled.storage.providers.create(ownerId, {
      id: newId("provider"),
      scope: "user",
      name: "Scripted",
      kind: "openai-compatible",
      auth: "api_key",
      enabled: true,
      createdAt: T0,
    });
    const bot = assembled.storage.bots.create(ownerId, {
      id: newId("bot"),
      name: "BrowserBot",
      avatar: "preset:coder",
      instructions: "",
      tools: ["desktop"],
      skills: [],
      allowedDevices: "all",
      visibility: "personal",
      createdAt: T0,
      updatedAt: T0,
      sandbox: { mode: "host" },
      model: { providerId: provider.id, model: "scripted" },
      brain: { kind: "api", providerId: provider.id, model: "scripted" },
    });
    const sourceChat = assembled.storage.conversations.create(ownerId, {
      id: newId("conversation"),
      botId: bot.id,
      title: "BrowserBot",
      createdAt: T0,
      updatedAt: T0,
      kind: "main",
    });

    const node = new Node({
      hubUrl: hub.url.replace(/^http/, "ws"),
      token: TEST_TOKEN,
      deviceInfo: () => ({ ...fixtures.pcInfo, hostname: "pc" }),
    });
    registerDesktopTool(node, { manager });
    node.start();
    cleanups.push(() => node.stop());

    await eventually(() => assembled.nodes.registry.list()[0]);

    const beforeUpdatedAt = sourceChat.updatedAt;
    const task = await assembled.projects.createTask(
      ownerId,
      { kind: "user" },
      {
        title: "Sign in portal",
        prompt: "Complete 2FA",
        botId: bot.id,
        sourceConversationId: sourceChat.id,
      },
    );

    const helpEv = await eventually(() =>
      assembled.storage.events
        .list(ownerId)
        .find((e) => e.type === "desktop.help"),
    );
    const help: DesktopHelp | undefined =
      helpEv.type === "desktop.help" ? helpEv.data.help : undefined;
    if (!help) throw new Error("Expected desktop.help");
    expect(help.conversationId).toBe(task.conversationId);

    // `stream.publish` went through `EventStream.onEvents` -> `beforePush` -> touched sourceChat!
    const touchedEv = await eventually(() =>
      assembled.storage.events
        .list(ownerId)
        .find(
          (e) =>
            e.type === "conversation.updated" &&
            e.data.conversation.id === sourceChat.id &&
            e.data.conversation.updatedAt > beforeUpdatedAt,
        ),
    );
    expect(touchedEv.type).toBe("conversation.updated");

    const clientMethods = assembled.handler.client?.methods as Record<
      string,
      (c: ClientConnection, p: unknown) => Promise<unknown> | unknown
    >;
    const finishHelp = clientMethods["desktophelp.finish"];
    if (!finishHelp) throw new Error("Missing desktophelp.finish");

    // Wrong user refused -> NotFound.
    await expect(
      Promise.resolve().then(() =>
        finishHelp(
          {
            identity: { role: "client", userId: memberId },
          } as unknown as ClientConnection,
          ClientToHub["desktophelp.finish"].params.parse({
            helpId: help.id,
            outcome: "done",
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: ErrorCode.NotFound });

    // Owner answers from bot chat -> task completes!
    const finished = await finishHelp(
      {
        identity: { role: "client", userId: ownerId },
      } as unknown as ClientConnection,
      ClientToHub["desktophelp.finish"].params.parse({
        helpId: help.id,
        outcome: "done",
      }),
    );
    expect(finished).toEqual({ ok: true });

    const doneTask = await eventually(() => {
      const t = assembled.projects.repo.get(ownerId, task.id);
      return t?.lastRunStatus === "succeeded" ? t : undefined;
    });
    expect(doneTask.lastRunStatus).toBe("succeeded");
  }, 30_000);
});
