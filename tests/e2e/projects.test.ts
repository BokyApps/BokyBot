/**
 * End-to-end journey for rewritten agent-friendly project todo lists.
 *
 * Exercises the full stack: real `assembleHub` + `startHub` + `HubClient` WebSocket
 * store hydration, owner's active bots collaborating via the 6 project Hub tools
 * (`project_list`, `project_manage`, `task_list`, `task_get`, `task_manage`,
 * `task_comment`), bot-to-bot task handoffs (`assignedBy: { kind: "bot", botId }`),
 * subtasks, prerequisite blockers (`blockedBy`), comments, owner UI/RPC edits, and
 * cascading deletes across Hub SQLite and the live client store.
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
  selectProjects,
  selectProjectTasks,
  selectTaskComments,
  selectTaskSubtasks,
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
import { newId, type ProjectId, type TaskId } from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { SoftAuthenticator } from "../security/harness/webauthn.ts";

setDefaultTimeout(30_000);

const PASSWORD = "correct horse battery staple";
const { MockLlm } = mockLlm;
const PROJECT_TOOL_NAMES = [
  "project_list",
  "project_manage",
  "task_list",
  "task_get",
  "task_manage",
  "task_comment",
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

function extractId(text: string, prefix: string): string {
  const match = text.match(new RegExp(`\\b(${prefix}_[a-z0-9]+)\\b`));
  if (!match?.[1]) {
    throw new Error(`Could not find ${prefix}_* ID in: ${text}`);
  }
  return match[1];
}

describe("Projects end-to-end flow", () => {
  test("bots create, assign, block/subtask, and comment on tasks while HubClient stays live-synced and handles owner edits + cascading deletes", async () => {
    const dir = tempDir("e2e-projects-");
    const config = testConfig({ dataDir: dir });

    let capturedProjectId: string | undefined;
    let capturedRootId: string | undefined;
    let capturedBlockerId: string | undefined;
    let capturedSubtaskId: string | undefined;

    const llm = new MockLlm([
      // Boss turn 1: create project
      [
        {
          type: "tool_call",
          name: "project_manage",
          args: {
            action: "create",
            name: "Q4 API Launch",
            description: "Ship endpoints and docs cleanly",
          },
        },
      ],
      // Boss turn 2: read created projectId and create root task + prerequisite blocker task
      (req) => {
        const lastTool = [...req.messages]
          .reverse()
          .find((m) => m.role === "tool");
        if (lastTool?.role !== "tool") {
          throw new Error("Missing project_manage tool result");
        }
        capturedProjectId = extractId(lastTool.content, "prj");
        return [
          {
            type: "tool_call",
            callId: "call_root",
            name: "task_manage",
            args: {
              action: "create",
              projectId: capturedProjectId,
              title: "Ship authentication",
              priority: "high",
              status: "in_progress",
            },
          },
          {
            type: "tool_call",
            callId: "call_blocker",
            name: "task_manage",
            args: {
              action: "create",
              projectId: capturedProjectId,
              title: "Provision staging DB",
              priority: "urgent",
              assignee: "Boss",
            },
          },
        ];
      },
      // Boss turn 3: create subtask under root blocked by blocker and assign to Worker
      (req) => {
        const toolMsgs = req.messages.filter((m) => m.role === "tool");
        const rootMsg = toolMsgs.find(
          (m) => m.role === "tool" && m.callId === "call_root",
        );
        const blockerMsg = toolMsgs.find(
          (m) => m.role === "tool" && m.callId === "call_blocker",
        );
        if (
          rootMsg?.role !== "tool" ||
          blockerMsg?.role !== "tool" ||
          !capturedProjectId
        ) {
          throw new Error("Missing task_manage results");
        }
        capturedRootId = extractId(rootMsg.content, "tsk");
        capturedBlockerId = extractId(blockerMsg.content, "tsk");
        return [
          {
            type: "tool_call",
            name: "task_manage",
            args: {
              action: "create",
              projectId: capturedProjectId,
              parentTaskId: capturedRootId,
              title: "Implement token endpoint",
              description: "Handle passkey + session issue",
              priority: "high",
              status: "blocked",
              assignee: "Worker",
              blockedBy: [capturedBlockerId],
            },
          },
        ];
      },
      // Boss turn 4: add handoff comment on assigned subtask
      (req) => {
        const lastTool = [...req.messages]
          .reverse()
          .find((m) => m.role === "tool");
        if (lastTool?.role !== "tool") {
          throw new Error("Missing subtask result");
        }
        capturedSubtaskId = extractId(lastTool.content, "tsk");
        return [
          {
            type: "tool_call",
            name: "task_comment",
            args: {
              taskId: capturedSubtaskId,
              body: "Assigned to Worker; blocked until staging DB is ready.",
            },
          },
        ];
      },
      // Boss turn 5: final reply
      [
        {
          type: "text",
          text: "Created project and delegated subtask to Worker.",
        },
      ],
      // Worker turn 1: list tasks assigned to Worker
      () => {
        if (!capturedProjectId) throw new Error("Missing projectId");
        return [
          {
            type: "tool_call",
            name: "task_list",
            args: { projectId: capturedProjectId, assignee: "Worker" },
          },
        ];
      },
      // Worker turn 2: inspect subtask details via task_get
      () => {
        if (!capturedSubtaskId) throw new Error("Missing subtaskId");
        return [
          {
            type: "tool_call",
            name: "task_get",
            args: { taskId: capturedSubtaskId },
          },
        ];
      },
      // Worker turn 3: mark blocker done, mark subtask done, and post completion comment
      () => {
        if (!capturedBlockerId || !capturedSubtaskId) {
          throw new Error("Missing task IDs for Worker update");
        }
        return [
          {
            type: "tool_call",
            name: "task_manage",
            args: {
              action: "update",
              taskId: capturedBlockerId,
              status: "done",
            },
          },
          {
            type: "tool_call",
            name: "task_manage",
            args: {
              action: "update",
              taskId: capturedSubtaskId,
              status: "done",
            },
          },
          {
            type: "tool_call",
            name: "task_comment",
            args: {
              taskId: capturedSubtaskId,
              body: "Staging DB provisioned and token endpoint completed.",
            },
          },
        ];
      },
      // Worker turn 4: final reply
      [
        {
          type: "text",
          text: "Completed the blocker and token endpoint subtask.",
        },
      ],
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
      tools: [...boss.tools, ...PROJECT_TOOL_NAMES],
    });
    const worker = assembled.storage.bots.create(ownerId, {
      id: newId("bot"),
      name: "Worker",
      avatar: "preset:coder",
      instructions: "",
      tools: [...PROJECT_TOOL_NAMES],
      skills: [],
      allowedDevices: "all",
      visibility: "personal",
      sharedWith: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sandbox: { mode: "sandboxed" },
      brain: { kind: "api" },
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

    // Turn 1: Boss creates project, root task, blocker task, Worker subtask + handoff comment
    await (
      await assembled.agent.send(ownerId, {
        botId: boss.id,
        text: "Set up Q4 API Launch project and assign token work to Worker.",
      })
    ).done;

    const projectId = capturedProjectId as ProjectId;
    const rootId = capturedRootId as TaskId;
    const blockerId = capturedBlockerId as TaskId;
    const subtaskId = capturedSubtaskId as TaskId;

    // Live WebSocket events hydrate HubClient store without manual refetch
    await eventually(() =>
      selectTaskComments(client.store.getState(), subtaskId).length === 1
        ? true
        : undefined,
    );
    expect(selectProjects(client.store.getState()).map((p) => p.name)).toEqual([
      "Q4 API Launch",
    ]);
    const liveSubtasks = selectTaskSubtasks(client.store.getState(), rootId);
    expect(liveSubtasks).toHaveLength(1);
    expect(liveSubtasks[0]).toMatchObject({
      id: subtaskId,
      assigneeBotId: worker.id,
      assignedBy: { kind: "bot", botId: boss.id },
      blockedBy: [blockerId],
      status: "blocked",
    });

    // Turn 2: Worker inspects its assigned task via task_list + task_get and completes both tasks
    await (
      await assembled.agent.send(ownerId, {
        botId: worker.id,
        text: "Check your assigned tasks in Q4 API Launch and finish them.",
      })
    ).done;

    await eventually(() =>
      selectTaskComments(client.store.getState(), subtaskId).length === 2
        ? true
        : undefined,
    );
    const hydratedAfterWorker = selectProjectTasks(
      client.store.getState(),
      projectId,
    );
    expect(hydratedAfterWorker.find((t) => t.id === blockerId)?.status).toBe(
      "done",
    );
    expect(hydratedAfterWorker.find((t) => t.id === subtaskId)?.status).toBe(
      "done",
    );

    // Owner reads and adjusts tasks/projects via HubClient RPCs
    const loaded = await client.projectGet(projectId);
    expect(loaded.tasks).toHaveLength(3);

    const updatedProject = await client.projectUpdate({
      projectId,
      name: "Q4 API Launch (Verified)",
      status: "archived",
    });
    expect(updatedProject.project.status).toBe("archived");

    const ownerComment = await client.taskCommentAdd({
      taskId: rootId,
      body: "Owner verified launch checklist.",
    });
    expect(ownerComment.comment.author).toEqual({ kind: "user" });

    // Create a dependent task blocked by rootId so deleting rootId verifies blocker stripping + subtree cascade
    const followUp = await client.taskCreate({
      projectId,
      title: "Announce release",
      blockedBy: [rootId],
    });
    const delTask = await client.taskDelete(rootId);
    expect(delTask).toEqual({
      ok: true,
      projectId,
      taskId: rootId,
    });

    await eventually(() => {
      const tasks = selectProjectTasks(client.store.getState(), projectId);
      const dependent = tasks.find((t) => t.id === followUp.task.id);
      return tasks.length === 2 && dependent?.blockedBy.length === 0
        ? true
        : undefined;
    });
    expect(selectTaskComments(client.store.getState(), rootId)).toEqual([]);
    expect(selectTaskComments(client.store.getState(), subtaskId)).toEqual([]);

    // Delete entire project -> cascades cleanup in client store & Hub DB
    await client.projectDelete(projectId);
    await eventually(() =>
      selectProjects(client.store.getState()).length === 0 ? true : undefined,
    );
    expect(selectProjectTasks(client.store.getState(), projectId)).toEqual([]);
  });
});
