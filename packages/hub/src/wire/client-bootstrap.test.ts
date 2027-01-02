import { describe, expect, test } from "bun:test";
import {
  ErrorCode,
  hashArgs,
  newId,
  RpcError,
  type Task,
} from "@bokybot/protocol";
import { Hono } from "hono";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import { turnedOff } from "../features.ts";
import type { HubEnv } from "../http.ts";
import { tasksRepo } from "../projects/repo.ts";
import { secretsRepo } from "../secrets/repo.ts";
import {
  type ClientBootstrapPayload,
  clientBootstrapRoutes,
} from "./client-bootstrap.ts";

describe("GET /api/client/bootstrap", () => {
  function setup() {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const bob = seedTenant(storage, "bob");
    const tokens = new Map<string, typeof alice.user.id>([
      ["alice-token-1234567890", alice.user.id],
      ["bob-token-1234567890ab", bob.user.id],
    ]);
    const tasksByUser = new Map<string, Task[]>();
    const app = new Hono<HubEnv>();
    clientBootstrapRoutes({
      sessionUser: (t) => (t ? (tokens.get(t) ?? null) : null),
      storage,
      projects: {
        listTasks: (userId) => tasksByUser.get(userId) ?? [],
      },
    })(app);
    return { storage, alice, bob, app, tasksByUser };
  }

  test("rejects unauthenticated requests and fails closed when Bearer is invalid even with a valid cookie", async () => {
    const { app, storage } = setup();
    try {
      const noAuth = await app.request("/api/client/bootstrap");
      expect(noAuth.status).toBe(401);
      expect(noAuth.headers.get("cache-control")).toBe("no-store");

      const badBearerGoodCookie = await app.request("/api/client/bootstrap", {
        headers: {
          authorization: "Bearer invalid-token",
          cookie: "boky_session=alice-token-1234567890",
        },
      });
      expect(badBearerGoodCookie.status).toBe(401);
    } finally {
      storage.close();
    }
  });

  test("returns lean gzipped snapshot without trace_steps, bounded recentMessages, and strict user isolation", async () => {
    const { storage, alice, bob, app, tasksByUser } = setup();
    try {
      // Seed 5 messages in alice's conversation + finished run with trace steps + active run.
      const finishedRun = storage.runs.create(alice.user.id, {
        id: newId("run"),
        conversationId: alice.conversation.id,
        botId: alice.bot.id,
        status: "succeeded",
        trigger: "user",
        startedAt: T0,
        finishedAt: T0 + 100,
      });
      storage.traceSteps.put(alice.user.id, {
        id: newId("traceStep"),
        runId: finishedRun.id,
        conversationId: alice.conversation.id,
        index: 0,
        kind: "reasoning",
        text: "HUGE HISTORICAL TRACE THAT MUST NOT APPEAR IN BOOTSTRAP",
        startedAt: T0 + 10,
      });
      const activeRun = storage.runs.create(alice.user.id, {
        id: newId("run"),
        conversationId: alice.conversation.id,
        botId: alice.bot.id,
        status: "running",
        trigger: "user",
        startedAt: T0 + 200,
      });
      for (let i = 0; i < 5; i++) {
        storage.messages.create(alice.user.id, {
          id: newId("message"),
          conversationId: alice.conversation.id,
          role: i % 2 === 0 ? "user" : "assistant",
          text: `alice-msg-${i}`,
          final: true,
          runId: i === 3 ? finishedRun.id : undefined,
          createdAt: T0 + (i + 1) * 1000,
        });
      }
      // Pending approval + pending secret for alice.
      const approval = storage.approvals.create(alice.user.id, {
        id: newId("approval"),
        runId: activeRun.id,
        conversationId: alice.conversation.id,
        callId: newId("toolCall"),
        deviceId: alice.device.id,
        tool: "shell",
        risk: "exec",
        summary: "run ls",
        args: { command: "ls" },
        argsHash: await hashArgs({ command: "ls" }),
        reason: "policy",
        status: "pending",
        createdAt: T0 + 300,
        expiresAt: T0 + 60_000,
      });
      const secretReq = secretsRepo(storage.db).createRequest({
        id: newId("secretRequest"),
        userId: alice.user.id,
        botId: alice.bot.id,
        runId: activeRun.id,
        conversationId: alice.conversation.id,
        callId: newId("toolCall"),
        label: "API Key",
        purpose: "test",
        use: { kind: "http", host: "api.example.com" },
        tainted: false,
        status: "pending",
        createdAt: T0 + 350,
        expiresAt: T0 + 60_000,
      });
      // Advance event_seq for alice.
      storage.events.append(alice.user.id, {
        ts: T0 + 400,
        type: "message.created",
        data: { message: alice.message },
      });
      // Seed pending & resolved secret_quarantines for alice plus pending for bob.
      const alicePendingQId = newId("quarantine");
      const aliceResolvedQId = newId("quarantine");
      const bobPendingQId = newId("quarantine");
      const qSource = JSON.stringify({ kind: "tool", tool: "files" });
      storage.db.run(
        `INSERT INTO secret_quarantines (id, user_id, run_id, bot_id, vault_ref, kind, label, source, exposed, status, created_at, expires_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          alicePendingQId,
          alice.user.id,
          activeRun.id,
          alice.bot.id,
          "vlt_secret_ref_1",
          "api_key",
          "Example Key",
          qSource,
          0,
          "pending",
          T0 + 360,
          T0 + 86_400_000,
          null,
        ],
      );
      storage.db.run(
        `INSERT INTO secret_quarantines (id, user_id, run_id, bot_id, vault_ref, kind, label, source, exposed, status, created_at, expires_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          aliceResolvedQId,
          alice.user.id,
          activeRun.id,
          alice.bot.id,
          "vlt_secret_ref_2",
          "api_key",
          "Old Key",
          qSource,
          0,
          "discarded",
          T0 + 300,
          T0 + 86_400_000,
          T0 + 320,
        ],
      );
      storage.db.run(
        `INSERT INTO secret_quarantines (id, user_id, run_id, bot_id, vault_ref, kind, label, source, exposed, status, created_at, expires_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          bobPendingQId,
          bob.user.id,
          null,
          bob.bot.id,
          "vlt_secret_ref_bob",
          "api_key",
          "Bob Key",
          qSource,
          0,
          "pending",
          T0 + 370,
          T0 + 86_400_000,
          null,
        ],
      );
      // Share bob's device with alice (sharedWith must be redacted for alice).
      storage.devices.update(bob.user.id, bob.device.id, {
        sharedWith: [alice.user.id],
      });
      tasksByUser.set(alice.user.id, [
        {
          id: newId("task"),
          userId: alice.user.id,
          botId: alice.bot.id,
          conversationId: alice.conversation.id,
          title: "Background job",
          prompt: "Do work",
          state: "working",
          createdBy: { kind: "user" },
          createdAt: T0,
          updatedAt: T0 + 500,
        },
      ]);

      const res = await app.request(
        "/api/client/bootstrap?messagesPerConversation=3",
        {
          headers: {
            authorization: "Bearer alice-token-1234567890",
            "accept-encoding": "gzip",
          },
        },
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-encoding")).toBe("gzip");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("vary")).toBe("Accept-Encoding");

      const compressed = new Uint8Array(await res.arrayBuffer());
      const rawJson = new TextDecoder().decode(Bun.gunzipSync(compressed));
      expect(rawJson).not.toContain("HUGE HISTORICAL TRACE");
      expect(rawJson).not.toContain("vlt_secret_ref");

      const body = JSON.parse(rawJson) as ClientBootstrapPayload;
      expect(body.headSeq).toBe(2);
      expect(body.user.id).toBe(alice.user.id);
      expect(body.bots.map((b) => b.id)).toContain(alice.bot.id);
      expect(body.tasks).toHaveLength(1);
      expect(body.activeRuns.map((r) => r.id)).toContain(activeRun.id);
      expect(body.activeRuns.map((r) => r.id)).not.toContain(finishedRun.id);
      expect(body.recentRuns.map((r) => r.id)).toEqual([finishedRun.id]);
      expect(body.pendingApprovals.map((a) => a.id)).toContain(approval.id);
      expect(body.pendingSecrets.map((s) => s.id)).toContain(secretReq.id);
      expect(body.pendingQuarantines.map((q) => q.id)).toEqual([
        alicePendingQId,
      ]);
      expect("vault_ref" in (body.pendingQuarantines[0] ?? {})).toBe(false);
      expect("run_id" in (body.pendingQuarantines[0] ?? {})).toBe(false);
      expect("runId" in (body.pendingQuarantines[0] ?? {})).toBe(false);
      expect(body.conversations.map((c) => c.id)).toEqual([
        alice.conversation.id,
      ]);
      // Bounded to newest 3 of the 6 messages (1 seeded + 5 created)
      const msgs = body.recentMessages[alice.conversation.id] ?? [];
      expect(msgs.map((m) => m.text)).toEqual([
        "alice-msg-2",
        "alice-msg-3",
        "alice-msg-4",
      ]);
      expect(body.hasMoreMessages[alice.conversation.id]).toBe(true);
      // Shared device visible, but sharedWith is redacted (PR-27)
      const sharedBobDev = body.devices.find((d) => d.id === bob.device.id);
      expect(sharedBobDev).toBeDefined();
      expect(sharedBobDev?.sharedWith).toEqual([]);
      // Bob's conversation does NOT leak into Alice's bootstrap
      expect(body.conversations.map((c) => c.id)).not.toContain(
        bob.conversation.id,
      );
    } finally {
      storage.close();
    }
  });

  test("returns HTTP 200 with tasks: [] when projects.listTasks throws Forbidden (member user or disabled projects feature)", async () => {
    const storage = memoryStorage();
    try {
      const alice = seedTenant(storage, "alice", "owner");
      const bob = seedTenant(storage, "bob", "member");
      const tokens = new Map<string, typeof alice.user.id>([
        ["alice-token-1234567890", alice.user.id],
        ["bob-token-1234567890ab", bob.user.id],
      ]);
      let projectsEnabled = true;
      const app = new Hono<HubEnv>();
      clientBootstrapRoutes({
        sessionUser: (t) => (t ? (tokens.get(t) ?? null) : null),
        storage,
        projects: {
          listTasks: (userId) => {
            if (userId !== alice.user.id) {
              throw new RpcError(ErrorCode.Forbidden, "owner only");
            }
            if (!projectsEnabled) {
              throw turnedOff("projects");
            }
            return [];
          },
        },
      })(app);

      const memberRes = await app.request("/api/client/bootstrap", {
        headers: { authorization: "Bearer bob-token-1234567890ab" },
      });
      expect(memberRes.status).toBe(200);
      const memberBody = (await memberRes.json()) as ClientBootstrapPayload;
      expect(memberBody.user.id).toBe(bob.user.id);
      expect(memberBody.tasks).toEqual([]);

      projectsEnabled = false;
      const disabledRes = await app.request("/api/client/bootstrap", {
        headers: { authorization: "Bearer alice-token-1234567890" },
      });
      expect(disabledRes.status).toBe(200);
      const disabledBody = (await disabledRes.json()) as ClientBootstrapPayload;
      expect(disabledBody.user.id).toBe(alice.user.id);
      expect(disabledBody.tasks).toEqual([]);
    } finally {
      storage.close();
    }
  });

  test("keeps main and working-task conversations ahead of >500 settled task threads in bootstrap", async () => {
    const { storage, alice, app, tasksByUser } = setup();
    try {
      const repo = tasksRepo(storage.db);
      // Seed 520 newer settled task conversations (exceeding MAX_BOOTSTRAP_CONVERSATIONS = 500).
      const allTasks: Task[] = [];
      for (let i = 0; i < 520; i++) {
        const ts = T0 + 10_000 + i * 1_000;
        const conv = storage.conversations.create(alice.user.id, {
          id: newId("conversation"),
          botId: alice.bot.id,
          kind: "topic",
          expiryDays: null,
          title: `Settled task ${i}`,
          createdAt: ts,
          updatedAt: ts,
        });
        const t = repo.insert({
          id: newId("task"),
          userId: alice.user.id,
          botId: alice.bot.id,
          conversationId: conv.id,
          title: `Settled task ${i}`,
          prompt: "done",
          state: "settled",
          createdBy: { kind: "user" },
          createdAt: ts,
          updatedAt: ts,
          settledAt: ts,
        });
        allTasks.push(t);
      }

      // Seed an older working task whose conversation is older than all 520 settled tasks.
      const workingConv = storage.conversations.create(alice.user.id, {
        id: newId("conversation"),
        botId: alice.bot.id,
        kind: "topic",
        expiryDays: null,
        title: "Active working task",
        createdAt: T0 + 1,
        updatedAt: T0 + 1,
      });
      const workingTask = repo.insert({
        id: newId("task"),
        userId: alice.user.id,
        botId: alice.bot.id,
        conversationId: workingConv.id,
        title: "Active working task",
        prompt: "still running",
        state: "working",
        createdBy: { kind: "user" },
        createdAt: T0 + 1,
        updatedAt: T0 + 1,
      });
      allTasks.push(workingTask);
      tasksByUser.set(alice.user.id, allTasks);

      const res = await app.request("/api/client/bootstrap", {
        headers: { authorization: "Bearer alice-token-1234567890" },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as ClientBootstrapPayload;

      // All 521 tasks are returned, and neither Alice's older main chat nor the older working task
      // conversation is evicted by the 520 newer settled task threads.
      expect(body.tasks).toHaveLength(521);
      const convIds = new Set(body.conversations.map((c) => c.id));
      expect(convIds.has(alice.conversation.id)).toBe(true);
      expect(convIds.has(workingConv.id)).toBe(true);
      expect(body.conversations).toHaveLength(500);
    } finally {
      storage.close();
    }
  });
});
