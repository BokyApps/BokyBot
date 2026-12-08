/**
 * End-to-end journey for Background Task Threads ("Tasks", mini T3 Code) and the
 * per-brain "Allow swarm" toggle (`brain.swarm.set`).
 *
 * Exercises the full stack: real `assembleHub` + `startHub` + passkey login + `HubClient`
 * WebSocket hydration:
 * - Main-chat bot spawns a background task via `task_spawn` while immediately answering and
 *   keeping the main conversation free for concurrent chatting.
 * - Live WebSocket events hydrate `HubClient.store` (`task.updated`, task conversation
 *   messages/runs, `selectWorkingTaskCount`).
 * - User steers the running/idle background task directly inside its dedicated thread.
 * - Handing the task off to another bot (`client.taskHandoff`) preserves thread history,
 *   adds a handoff boundary message, updates `botId` / `handedOffFromBotId`, and starts
 *   the new bot's run.
 * - Toggling `brain.swarm.set` updates persisted per-brain swarm policy.
 * - Settling (`task.update`) and deleting (`task.delete`) stay live-synced through `HubClient`.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HubClient,
  selectMessages,
  selectTask,
  selectTaskByConversation,
  selectTasks,
  selectWorkingTaskCount,
} from "@bokybot/client";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  ensureDefaultBot,
  type ResolvedModel,
  silentLogger,
  startHub,
} from "@bokybot/hub";
import { enableAllFeatures, testConfig } from "@bokybot/hub/testing";
import { newId } from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { SoftAuthenticator } from "../security/harness/webauthn.ts";

setDefaultTimeout(30_000);

const PASSWORD = "correct horse battery staple";
const { MockLlm } = mockLlm;
const TASK_TOOL_NAMES = [
  "task_spawn",
  "task_list",
  "task_checkin",
  "task_handoff",
  "task_settle",
] as const;

let cleanups: (() => Promise<void> | void)[] = [];
beforeEach(() => {
  cleanups = [];
});
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function eventually<T>(
  read: () => T | undefined,
  ms = 10_000,
): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const val = read();
    if (val !== undefined) return val;
    if (Date.now() > until) throw new Error("Timed out waiting for condition");
    await Bun.sleep(20);
  }
}

type PasskeyOptions = { ceremony: string; options: { challenge: string } };
type WsInit = { headers: Record<string, string> };

describe("Tasks end-to-end flow", () => {
  test("bot spawns background task while main chat stays free, client steers, hands off, toggles brain swarm, settles, and deletes", async () => {
    const dir = tempDir("e2e-tasks-");
    const config = testConfig({ dataDir: dir });

    let spawnedTaskStarted = false;
    const llm = new MockLlm([
      // Main chat turn 1: Boss calls task_spawn to offload slow work
      {
        when: (t) => t.includes("Configure this staging server"),
        turn: mockLlm.reply({
          toolCalls: [
            {
              name: "task_spawn",
              args: {
                title: "Configure staging server",
                prompt:
                  "TASK_INITIAL: Install Nginx, firewall rules, and TLS certs.",
              },
            },
          ],
        }),
      },
      // Main chat turn 1 after tool result OR any other main chat turn
      {
        when: (t) => t.includes("Keep chatting on main thread?"),
        turn: mockLlm.reply({
          text: "Yes, the main thread is completely free while the background task runs.",
        }),
      },
      // Background task initial run
      {
        when: (t) => t.includes("TASK_INITIAL:"),
        turn: () => {
          spawnedTaskStarted = true;
          return [
            { type: "text", text: "Nginx installed and firewall configured." },
          ];
        },
      },
      // User steering turn inside the background task thread
      {
        when: (t) => t.includes("Also enable HTTP/3 QUIC."),
        turn: mockLlm.reply({
          text: "Added HTTP/3 QUIC listener settings to the Nginx config.",
        }),
      },
      // Handoff run on Worker bot in the same task thread
      {
        when: (t) => t.includes("Verify TLS certificates and reload Nginx."),
        turn: mockLlm.reply({
          text: "TLS certificates verified and Nginx reloaded cleanly.",
        }),
      },
      // Fallback for Boss post-tool reply in main chat
      mockLlm.reply({
        text: "Spawned background task 'Configure staging server'; we can keep chatting here.",
      }),
    ]);

    const model: ResolvedModel = { llm, model: "scripted" };
    const assembled = await assembleHub(config, {
      logger: silentLogger,
      model,
      judge: null,
    });
    enableAllFeatures(assembled.storage);

    const ownerId = BOOTSTRAP_USER_ID;
    const boss = ensureDefaultBot(assembled.storage, ownerId);
    if (!boss) throw new Error("Expected default boss bot");
    assembled.storage.bots.update(ownerId, boss.id, {
      tools: [...boss.tools, ...TASK_TOOL_NAMES],
    });

    const provider = assembled.storage.providers.create(ownerId, {
      id: newId("provider"),
      scope: "user",
      name: "Primary API",
      kind: "openai-compatible",
      auth: "api_key",
      enabled: true,
      createdAt: Date.now(),
    });
    const worker = assembled.storage.bots.create(ownerId, {
      id: newId("bot"),
      name: "Worker",
      avatar: "preset:coder",
      instructions: "",
      tools: [...TASK_TOOL_NAMES],
      skills: [],
      allowedDevices: "all",
      visibility: "personal",
      sharedWith: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sandbox: { mode: "sandboxed" },
      model: { providerId: provider.id, model: "scripted" },
      brain: { kind: "api", providerId: provider.id, model: "scripted" },
    });

    const server = await startHub(config, {
      logger: silentLogger,
      handler: assembled.handler,
      authenticator: assembled.authenticator,
      routes: assembled.routes,
      pairing: assembled.pairing,
    });
    cleanups.push(async () => {
      await server.stop();
      await assembled.close();
    });

    const port = new URL(server.url).port;
    const origin = `http://localhost:${port}`;
    const post = (
      path: string,
      body: unknown,
      headers: Record<string, string> = {},
    ) =>
      fetch(`${server.url}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: `localhost:${port}`,
          origin,
          ...headers,
        },
        body: JSON.stringify(body),
      });
    const cookieOf = (r: Response) =>
      (r.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

    const claimed = await post("/api/setup/admin", {
      username: "sarel",
      password: PASSWORD,
    });
    expect(claimed.status).toBe(201);
    const signedIn = cookieOf(claimed);
    const key = new SoftAuthenticator();
    const regOpts = (await (
      await post("/api/auth/passkey/register/options", {}, { cookie: signedIn })
    ).json()) as PasskeyOptions;
    const reg = await post(
      "/api/auth/passkey/register/verify",
      {
        ceremony: regOpts.ceremony,
        response: key.create(regOpts.options.challenge, "localhost", origin),
      },
      { cookie: signedIn },
    );
    expect(reg.status).toBe(201);
    const loginOpts = (await (
      await post("/api/auth/passkey/login/options", {})
    ).json()) as PasskeyOptions;
    const verified = await post("/api/auth/passkey/login/verify", {
      ceremony: loginOpts.ceremony,
      response: key.get(loginOpts.options.challenge, "localhost", origin),
    });
    const cookie = cookieOf(verified);
    if (!cookie) throw new Error("Failed passkey login");

    const client = new HubClient({
      url: `ws://localhost:${port}/ws/client`,
      session: true,
      cache: false,
      webSocket: (url: string) =>
        new WebSocket(url, {
          headers: { cookie, Origin: origin },
        } satisfies WsInit as never),
    });
    cleanups.push(() => client.close());
    await client.connect();

    // 1. Main chat Boss spawns a background task cleanly
    const mainChat = await client.chatSend({
      botId: boss.id,
      text: "Configure this staging server",
    });

    const spawned = await eventually(() => {
      const list = selectTasks(client.store.getState());
      const first = list[0];
      return first && first.lastRunStatus === "succeeded" ? first : undefined;
    });
    expect(spawnedTaskStarted).toBe(true);
    expect(spawned.title).toBe("Configure staging server");
    expect(spawned.botId).toBe(boss.id);
    expect(spawned.state).toBe("working");
    expect(spawned.createdBy).toEqual({ kind: "bot", botId: boss.id });
    expect(spawned.sourceConversationId).toBe(mainChat.conversationId);
    expect(
      selectTaskByConversation(client.store.getState(), spawned.conversationId)
        ?.id,
    ).toBe(spawned.id);
    expect(selectWorkingTaskCount(client.store.getState())).toBe(1);

    // Task thread AND main chat both receive the initial task report
    await eventually(() =>
      selectMessages(client.store.getState(), spawned.conversationId).some(
        (m) =>
          m.role === "assistant" &&
          m.text.includes("Nginx installed and firewall configured."),
      )
        ? true
        : undefined,
    );
    await eventually(() =>
      selectMessages(client.store.getState(), mainChat.conversationId).some(
        (m) =>
          m.role === "assistant" &&
          m.text.includes("**Task update:** Configure staging server") &&
          m.text.includes("Nginx installed and firewall configured."),
      )
        ? true
        : undefined,
    );

    // 2. Main chat remains responsive for concurrent chatting
    await client.chatSend({
      conversationId: mainChat.conversationId,
      text: "Keep chatting on main thread?",
    });
    await eventually(() =>
      selectMessages(client.store.getState(), mainChat.conversationId).some(
        (m) =>
          m.role === "assistant" &&
          m.text.includes("main thread is completely free"),
      )
        ? true
        : undefined,
    );

    // 3. User steers inside the background task's dedicated thread
    await client.chatSend({
      conversationId: spawned.conversationId,
      text: "Also enable HTTP/3 QUIC.",
    });
    await eventually(() =>
      selectMessages(client.store.getState(), spawned.conversationId).some(
        (m) =>
          m.role === "assistant" && m.text.includes("HTTP/3 QUIC listener"),
      )
        ? true
        : undefined,
    );

    // 4. Hand off the task to Worker via client.taskHandoff
    const handed = await client.taskHandoff({
      taskId: spawned.id,
      botId: worker.id,
      note: "Verify TLS certificates and reload Nginx.",
    });
    expect(handed.task.botId).toBe(worker.id);
    expect(handed.task.handedOffFromBotId).toBe(boss.id);
    expect(handed.task.state).toBe("working");

    await eventually(() =>
      selectMessages(client.store.getState(), spawned.conversationId).some(
        (m) =>
          m.role === "assistant" &&
          m.text.includes("TLS certificates verified and Nginx reloaded"),
      )
        ? true
        : undefined,
    );
    await eventually(() =>
      selectMessages(client.store.getState(), mainChat.conversationId).some(
        (m) =>
          m.role === "assistant" &&
          m.text.includes(
            "**Task update (Worker):** Configure staging server",
          ) &&
          m.text.includes("TLS certificates verified and Nginx reloaded"),
      )
        ? true
        : undefined,
    );
    const threadMsgs = selectMessages(
      client.store.getState(),
      spawned.conversationId,
    );
    expect(threadMsgs.some((m) => m.boundary?.kind === "brain")).toBe(true);

    // 5. Toggle per-brain "Allow swarm" on and off via client.brainSwarmSet
    const apiBrain = { kind: "api" as const, providerId: provider.id };
    const enabledRes = await client.brainSwarmSet(apiBrain, true);
    expect(enabledRes).toEqual({ brain: apiBrain, allowSwarm: true });
    expect(
      assembled.storage.runtimeSettings.allowSwarm(`api:${provider.id}`),
    ).toBe(true);

    const disabledRes = await client.brainSwarmSet(apiBrain, false);
    expect(disabledRes).toEqual({ brain: apiBrain, allowSwarm: false });
    expect(
      assembled.storage.runtimeSettings.allowSwarm(`api:${provider.id}`),
    ).toBe(false);

    // 6. Fetch via taskGet & taskList, settle via taskUpdate, then delete via taskDelete
    const fetched = await client.taskGet(spawned.id);
    expect(fetched.task.id).toBe(spawned.id);
    const listed = await client.taskList();
    expect(listed.tasks.map((t) => t.id)).toEqual([spawned.id]);

    const settled = await client.taskUpdate({
      taskId: spawned.id,
      state: "settled",
    });
    expect(settled.task.state).toBe("settled");
    expect(settled.task.settledAt).toBeDefined();
    expect(selectWorkingTaskCount(client.store.getState())).toBe(0);

    const del = await client.taskDelete(spawned.id);
    expect(del).toEqual({ ok: true, taskId: spawned.id });
    await eventually(() =>
      selectTask(client.store.getState(), spawned.id) === undefined
        ? true
        : undefined,
    );
    expect(selectTasks(client.store.getState())).toEqual([]);
  });
});
