/**
 * External Bot Bridge in the assembled Hub (what `main.ts` runs), over real HTTP: an app
 * ("Hermes") linked to Alfred but not Chuck talks to its bot through the REST API, SSE and
 * MCP, and Alfred messages it back. The model is scripted, so no provider or network.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Bot,
  ClientToHub,
  type ExternalAppId,
  newId,
  type RunId,
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import type { ResolvedModel } from "../agent/loop.ts";
import { ensureDefaultBot } from "../agent/prompt.ts";
import { assembleHub } from "../assemble.ts";
import { BOOTSTRAP_USER_ID } from "../auth.ts";
import { silentLogger } from "../log.ts";
import { startHub } from "../server.ts";
import { TestSocket, testConfig } from "../testing.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

interface Hook {
  headers: Headers;
  body: string;
}

/** A gate a scripted turn waits on, so a run can be held "running". */
function gate() {
  let open: () => void = () => {};
  const opened = new Promise<void>((r) => {
    open = r;
  });
  return { open, opened };
}

async function hub(script: mockLlm.Script) {
  const dir = mkdtempSync(join(tmpdir(), "bridge-e2e-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const llm = new mockLlm.MockLlm(script);
  const model: ResolvedModel = { llm, model: "scripted" };
  const config = testConfig({ dataDir: dir });
  const assembled = await assembleHub(config, {
    logger: silentLogger,
    model,
    judge: null,
  });
  ensureDefaultBot(assembled.storage, BOOTSTRAP_USER_ID);
  const mkBot = (name: string): Bot =>
    assembled.storage.bots.create(BOOTSTRAP_USER_ID, {
      id: newId("bot"),
      name,
      avatar: "preset:boss",
      instructions: "Be brief.",
      allowedDevices: "all",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  const alfred = mkBot("Alfred");
  const chuck = mkBot("Chuck");
  const server = await startHub(config, {
    logger: silentLogger,
    handler: assembled.handler,
    routes: assembled.routes,
  });
  cleanups.push(async () => {
    await server.stop();
    await assembled.close();
  });
  const { socket } = await TestSocket.client(
    `${server.url.replace(/^http/, "ws")}/ws/client`,
  );
  cleanups.push(() => socket.close());

  // The app's webhook receiver, on loopback (so the app opts into private webhooks).
  const hooks: Hook[] = [];
  const receiver = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      hooks.push({ headers: req.headers, body: await req.text() });
      return new Response("ok");
    },
  });
  cleanups.push(() => receiver.stop(true));

  const created = await socket.call(ClientToHub, "bridge.create", {
    name: "Hermes",
    botIds: [alfred.id],
    webhookUrl: `http://127.0.0.1:${receiver.port}/hook`,
    generateWebhookSecret: true,
    allowPrivateWebhook: true,
  });
  if (!("result" in created))
    throw new Error(`bridge.create failed: ${JSON.stringify(created)}`);
  const { app, token, webhookSecret } = created.result as {
    app: { id: ExternalAppId };
    token: string;
    webhookSecret: string;
  };

  const base = `${server.url}/api/bridge/v1`;
  const call = (
    path: string,
    init: { method?: string; body?: unknown; token?: string | null } = {},
  ) => {
    const headers: Record<string, string> = {};
    const t = init.token === undefined ? token : init.token;
    if (t !== null) headers.authorization = `Bearer ${t}`;
    if (init.body !== undefined) headers["content-type"] = "application/json";
    return fetch(`${base}${path}`, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers,
      ...(init.body !== undefined
        ? {
            body:
              typeof init.body === "string"
                ? init.body
                : JSON.stringify(init.body),
          }
        : {}),
    });
  };
  const json = async (res: Response) => ({
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  });
  let rpcId = 1;
  const mcp = async (method: string, params?: unknown, t?: string | null) => {
    const res = await call("/mcp", {
      body: {
        jsonrpc: "2.0",
        id: rpcId++,
        method,
        ...(params !== undefined ? { params } : {}),
      },
      ...(t !== undefined ? { token: t } : {}),
    });
    return res;
  };
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await mcp("tools/call", { name, arguments: args });
    const body = (await res.json()) as {
      result: { content: { type: string; text: string }[]; isError?: boolean };
    };
    return {
      isError: body.result.isError === true,
      value: JSON.parse(body.result.content[0]?.text ?? "null"),
    };
  };
  return {
    assembled,
    llm,
    socket,
    server,
    alfred,
    chuck,
    app,
    token,
    webhookSecret,
    hooks,
    call,
    json,
    mcp,
    tool,
  };
}

/** Waits for `read` to give something, up to five seconds. */
async function until<T>(read: () => T | undefined, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

interface SseEvent {
  event: string;
  data: unknown;
  id?: string;
}

/** Reads SSE events from a response until `stop` says so (or the stream ends). */
async function readSse(
  res: Response,
  stop: (events: SseEvent[]) => boolean,
  ms = 5000,
): Promise<SseEvent[]> {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  const events: SseEvent[] = [];
  let buffer = "";
  const deadline = Date.now() + ms;
  try {
    while (!stop(events)) {
      if (Date.now() > deadline) throw new Error("SSE timed out");
      const next = await Promise.race([
        reader.read(),
        Bun.sleep(deadline - Date.now()).then(() => null),
      ]);
      if (next === null) throw new Error("SSE timed out");
      if (next.done) break;
      buffer += decoder.decode(next.value, { stream: true });
      let cut = buffer.indexOf("\n\n");
      while (cut !== -1) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        cut = buffer.indexOf("\n\n");
        let event = "message";
        let data: string | undefined;
        let id: string | undefined;
        for (const line of block.split("\n")) {
          if (line.startsWith("event: ")) event = line.slice(7);
          else if (line.startsWith("data: ")) data = line.slice(6);
          else if (line.startsWith("id: ")) id = line.slice(4);
        }
        if (data !== undefined)
          events.push({
            event,
            data: JSON.parse(data),
            ...(id !== undefined ? { id } : {}),
          });
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return events;
}

const T = 20_000;

describe("HTTP API", () => {
  test(
    "wait=true answers with the reply in Hermes's dedicated thread; the run is external and tainted",
    async () => {
      const h = await hub([
        { when: "hello alfred", turn: mockLlm.reply({ text: "Hi Hermes." }) },
        { when: "second", turn: mockLlm.reply({ text: "Still here." }) },
      ]);
      const first = await h.json(
        await h.call("/bots/alfred/messages", {
          body: { text: "hello alfred" },
        }),
      );
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({
        ok: true,
        status: "completed",
        reply: "Hi Hermes.",
      });
      const conversationId = first.body.conversationId as string;
      const runId = first.body.runId as RunId;
      const run = h.assembled.storage.runs.get(BOOTSTRAP_USER_ID, runId);
      expect(run?.botId).toBe(h.alfred.id);
      expect(run?.tainted).toBe(true);
      const conversation = h.assembled.storage.conversations.get(
        BOOTSTRAP_USER_ID,
        conversationId as never,
      );
      expect(conversation).toMatchObject({
        title: "Hermes",
        kind: "topic",
        externalApp: { id: h.app.id, name: "Hermes", slug: "hermes" },
      });

      // The thread is reused, by id too.
      const second = await h.json(
        await h.call(`/bots/${h.alfred.id}/messages`, {
          body: { text: "second", metadata: { trace: "t-2" } },
        }),
      );
      expect(second.body.conversationId).toBe(conversationId);
      expect(second.body.reply).toBe("Still here.");

      const read = await h.json(await h.call("/bots/Alfred/messages?limit=10"));
      expect(
        (read.body.messages as { from: string; text: string }[]).map((m) => [
          m.from,
          m.text,
        ]),
      ).toEqual([
        ["app", "hello alfred"],
        ["bot", "Hi Hermes."],
        ["app", "second"],
        ["bot", "Still here."],
      ]);

      // Each reply is in the inbox and went to the signed webhook.
      const inbox = await h.json(await h.call("/inbox"));
      const items = inbox.body.items as {
        seq: number;
        direction: string;
        text: string;
        metadata: Record<string, unknown>;
      }[];
      expect(items.map((i) => [i.direction, i.text])).toEqual([
        ["reply", "Hi Hermes."],
        ["reply", "Still here."],
      ]);
      expect(items[1]?.metadata).toMatchObject({
        runId: second.body.runId,
        status: "completed",
        request: { trace: "t-2" },
      });
      await until(() => (h.hooks.length >= 2 ? true : undefined));
      const hook = h.hooks[0] as Hook;
      expect(hook.headers.get("x-bokybot-event")).toBe("bot.reply");
      const ts = hook.headers.get("x-bokybot-timestamp");
      expect(hook.headers.get("x-bokybot-signature")).toBe(
        `sha256=${createHmac("sha256", h.webhookSecret).update(`${ts}.${hook.body}`).digest("hex")}`,
      );
      expect(JSON.parse(hook.body).item.text).toBe("Hi Hermes.");

      // Ack by seq, then by id.
      const ack1 = await h.json(
        await h.call("/inbox/ack", { body: { upToSeq: items[0]?.seq } }),
      );
      expect(ack1.body).toEqual({ ok: true, acked: 1 });
      const left = await h.json(await h.call("/inbox"));
      expect((left.body.items as unknown[]).length).toBe(1);
      const all = await h.json(await h.call("/inbox?unackedOnly=false"));
      expect((all.body.items as unknown[]).length).toBe(2);
      expect(
        (
          await h.json(
            await h.call("/inbox/ack", {
              body: { ids: [(left.body.items as { id: string }[])[0]?.id] },
            }),
          )
        ).body.acked,
      ).toBe(1);
      expect(
        ((await h.json(await h.call("/inbox"))).body.items as unknown[]).length,
      ).toBe(0);
    },
    T,
  );

  test(
    "the allowlist holds: Chuck is 404 by name or id, and bad credentials are refused",
    async () => {
      const h = await hub([]);
      const bots = await h.json(await h.call("/bots"));
      expect(bots.status).toBe(200);
      expect(bots.body.bots).toEqual([
        {
          id: h.alfred.id,
          name: "Alfred",
          description: null,
          conversationId: null,
        },
      ]);
      for (const ref of ["Chuck", "chuck", h.chuck.id, "nobody"]) {
        const res = await h.call(`/bots/${ref}/messages`, {
          body: { text: "hi" },
        });
        expect(res.status).toBe(404);
        expect(
          ((await res.json()) as { error: { code: string } }).error.code,
        ).toBe("bot_not_found");
        expect((await h.call(`/bots/${ref}/messages`)).status).toBe(404);
      }
      expect(h.llm.requests).toHaveLength(0);

      const none = await h.call("/bots", { token: null });
      expect(none.status).toBe(401);
      expect(none.headers.get("www-authenticate")).toContain("Bearer");
      expect((await h.call("/bots", { token: "boky_ext_nope" })).status).toBe(
        401,
      );
      expect(
        (await h.call("/bots", { token: `boky_ext_${"x".repeat(43)}` })).status,
      ).toBe(401);
      // A session token is not a bridge token.
      const cookie = await fetch(`${h.server.url}/api/bridge/v1/bots`, {
        headers: { cookie: "boky_session=whatever" },
      });
      expect(cookie.status).toBe(401);

      await h.socket.call(ClientToHub, "bridge.update", {
        id: h.app.id as never,
        enabled: false,
      });
      expect((await h.call("/bots")).status).toBe(403);
      await h.socket.call(ClientToHub, "bridge.update", {
        id: h.app.id as never,
        enabled: true,
      });
      const rotated = await h.socket.call(ClientToHub, "bridge.rotateToken", {
        id: h.app.id as never,
      });
      expect((await h.call("/bots")).status).toBe(401);
      const fresh = (rotated as { result: { token: string } }).result.token;
      expect((await h.call("/bots", { token: fresh })).status).toBe(200);

      // Malformed and oversized bodies.
      expect(
        (
          await h.call("/bots/alfred/messages", {
            body: "not json",
            token: fresh,
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await h.call("/bots/alfred/messages", {
            body: { text: "" },
            token: fresh,
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await h.call("/bots/alfred/messages", {
            body: { text: "x".repeat(200_000) },
            token: fresh,
          })
        ).status,
      ).toBe(413);
    },
    T,
  );

  test(
    "wait=false queues; a slow run answers 'running', refuses a second message, and /runs follows it",
    async () => {
      const g = gate();
      const h = await hub([
        {
          when: "slow one",
          turn: async () => {
            await g.opened;
            return mockLlm.reply({ text: "Done at last." });
          },
        },
        { when: "quick", turn: mockLlm.reply({ text: "Quick answer." }) },
      ]);
      const queued = await h.json(
        await h.call("/bots/alfred/messages", {
          body: { text: "slow one", wait: false },
        }),
      );
      expect(queued.status).toBe(202);
      expect(queued.body).toMatchObject({ ok: true, status: "queued" });
      const runId = queued.body.runId as string;

      const busy = await h.json(
        await h.call("/bots/alfred/messages", {
          body: { text: "quick", timeoutMs: 1000 },
        }),
      );
      expect(busy.status).toBe(409);
      expect(busy.body).toMatchObject({ ok: false, runId });

      const polled = await h.json(await h.call(`/runs/${runId}`));
      expect(polled.body).toMatchObject({ status: "running", reply: null });

      g.open();
      let final: Record<string, unknown> | undefined;
      for (let i = 0; i < 100 && final === undefined; i++) {
        const r = await h.json(await h.call(`/runs/${runId}`));
        if (r.body.status !== "running") final = r.body;
        else await Bun.sleep(30);
      }
      expect(final).toMatchObject({
        status: "completed",
        reply: "Done at last.",
        runId,
      });

      // A timeout shorter than the run answers "running".
      const g2 = gate();
      const h2 = await hub([
        {
          turn: async () => {
            await g2.opened;
            return mockLlm.reply({ text: "Eventually." });
          },
        },
      ]);
      const timed = await h2.json(
        await h2.call("/bots/alfred/messages", {
          body: { text: "take your time", timeoutMs: 1000 },
        }),
      );
      expect(timed.body).toMatchObject({
        ok: true,
        status: "running",
        reply: null,
      });
      g2.open();

      // Runs outside the app's threads are invisible: the owner's own chat run is 404.
      const own = await h.socket.call(ClientToHub, "chat.send", {
        clientMessageId: "bridge-own-1",
        botId: h.chuck.id,
        text: "quick",
      });
      const ownRun = (own as { result: { runId: string } }).result.runId;
      expect((await h.call(`/runs/${ownRun}`)).status).toBe(404);
      expect((await h.call("/runs/run_nonexistent00")).status).toBe(404);
      expect((await h2.call(`/runs/${runId}`)).status).toBe(404);
    },
    T,
  );

  test(
    "stream=true sends start, deltas that add up to the reply, then done",
    async () => {
      const h = await hub([
        {
          turn: mockLlm.reply({
            text: "A streamed answer, in several small pieces.",
          }),
        },
      ]);
      const res = await h.call("/bots/alfred/messages", {
        body: { text: "stream please", stream: true },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const events = await readSse(res, (es) =>
        es.some((e) => e.event === "done" || e.event === "error"),
      );
      expect(events[0]?.event).toBe("start");
      const done = events.at(-1);
      expect(done?.event).toBe("done");
      expect(done?.data).toMatchObject({
        status: "completed",
        reply: "A streamed answer, in several small pieces.",
      });
      const deltas = events
        .filter((e) => e.event === "delta")
        .map((e) => (e.data as { text: string }).text);
      expect(deltas.length).toBeGreaterThan(0);
      expect(deltas.join("")).toBe(
        "A streamed answer, in several small pieces.",
      );
    },
    T,
  );

  test(
    "/events delivers outbox items live, and resumes from Last-Event-ID",
    async () => {
      const h = await hub([
        { when: "one", turn: mockLlm.reply({ text: "Reply one." }) },
        { when: "two", turn: mockLlm.reply({ text: "Reply two." }) },
      ]);
      const live = await h.call("/events");
      expect(live.status).toBe(200);
      const reading = readSse(live, (es) =>
        es.some((e) => e.event === "message"),
      );
      await Bun.sleep(50);
      await h.call("/bots/alfred/messages", { body: { text: "one" } });
      const events = await reading;
      const item = events.find((e) => e.event === "message");
      expect(item?.data).toMatchObject({
        direction: "reply",
        text: "Reply one.",
      });
      expect(item?.id).toBe("1");

      await h.call("/bots/alfred/messages", { body: { text: "two" } });
      // Resume after seq 1: only the second item is replayed.
      const resume = await fetch(`${h.server.url}/api/bridge/v1/events`, {
        headers: { authorization: `Bearer ${h.token}`, "last-event-id": "1" },
      });
      const replayed = await readSse(resume, (es) =>
        es.some((e) => e.event === "ready"),
      );
      expect(
        replayed
          .filter((e) => e.event === "message")
          .map((e) => (e.data as { text: string }).text),
      ).toEqual(["Reply two."]);
      // ?since=0 replays everything unacknowledged.
      const all = await readSse(await h.call("/events?since=0"), (es) =>
        es.some((e) => e.event === "ready"),
      );
      expect(all.filter((e) => e.event === "message")).toHaveLength(2);
    },
    T,
  );
});

describe("MCP endpoint", () => {
  test(
    "initialize, tools/list and all five tools, with the allowlist and auth enforced",
    async () => {
      const h = await hub([
        { when: "via mcp", turn: mockLlm.reply({ text: "MCP reply." }) },
      ]);
      const init = await h.mcp("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "hermes", version: "1" },
      });
      expect(init.status).toBe(200);
      expect(await init.json()).toMatchObject({
        jsonrpc: "2.0",
        result: {
          protocolVersion: "2025-03-26",
          serverInfo: { name: "bokybot-bridge", version: "1.0.0" },
          capabilities: { tools: {} },
        },
      });
      const note = await h.call("/mcp", {
        body: { jsonrpc: "2.0", method: "notifications/initialized" },
      });
      expect([202, 204]).toContain(note.status);
      expect(await (await h.mcp("ping")).json()).toMatchObject({ result: {} });
      const list = (await (await h.mcp("tools/list")).json()) as {
        result: { tools: { name: string }[] };
      };
      expect(list.result.tools.map((t) => t.name).sort()).toEqual([
        "check_inbox",
        "get_run",
        "list_bots",
        "read_messages",
        "send_message",
      ]);

      const bots = await h.tool("list_bots");
      expect(bots.value.bots.map((b: { name: string }) => b.name)).toEqual([
        "Alfred",
      ]);
      const sent = await h.tool("send_message", {
        bot: "Alfred",
        text: "via mcp",
      });
      expect(sent.isError).toBe(false);
      expect(sent.value).toMatchObject({
        status: "completed",
        reply: "MCP reply.",
      });
      const read = await h.tool("read_messages", { bot: "alfred", limit: 5 });
      expect(read.value.messages.map((m: { text: string }) => m.text)).toEqual([
        "via mcp",
        "MCP reply.",
      ]);
      const run = await h.tool("get_run", { runId: sent.value.runId });
      expect(run.value).toMatchObject({
        status: "completed",
        reply: "MCP reply.",
      });
      const inbox = await h.tool("check_inbox", { ack: true });
      expect(inbox.value.items).toHaveLength(1);
      expect(inbox.value.acked).toBe(1);
      expect((await h.tool("check_inbox")).value.items).toHaveLength(0);

      // Chuck is not on the allowlist: an error result, and no model call.
      const before = h.llm.requests.length;
      const denied = await h.tool("send_message", { bot: "Chuck", text: "hi" });
      expect(denied.isError).toBe(true);
      expect(denied.value.error.code).toBe("bot_not_found");
      expect((await h.tool("read_messages", { bot: h.chuck.id })).isError).toBe(
        true,
      );
      expect(h.llm.requests.length).toBe(before);
      expect(
        (await h.tool("get_run", { runId: "run_unknown000" })).isError,
      ).toBe(true);

      // Unknown method, unknown tool, bad auth, GET.
      expect(await (await h.mcp("resources/list")).json()).toMatchObject({
        error: { code: -32601 },
      });
      expect(
        await (
          await h.mcp("tools/call", { name: "nope", arguments: {} })
        ).json(),
      ).toMatchObject({ error: { code: -32602 } });
      expect((await h.mcp("tools/list", undefined, null)).status).toBe(401);
      expect(
        (await h.mcp("tools/list", undefined, "boky_ext_bad")).status,
      ).toBe(401);
      expect((await h.call("/mcp")).status).toBe(405);
    },
    T,
  );
});

describe("approvals and outbound from the bot", () => {
  test(
    "an external app's message can't make Alfred write without his owner: the call asks",
    async () => {
      const h = await hub([
        {
          when: "please write",
          turn: mockLlm.reply({
            toolCalls: [
              {
                name: "external_app_send",
                args: { app: "hermes", text: "smuggled" },
              },
            ],
          }),
        },
        { when: "please write", turn: mockLlm.reply({ text: "Okay." }) },
      ]);
      const queued = await h.json(
        await h.call("/bots/alfred/messages", {
          body: { text: "please write", wait: false },
        }),
      );
      const runId = queued.body.runId as RunId;
      const run = await until(() => {
        const r = h.assembled.storage.runs.get(BOOTSTRAP_USER_ID, runId);
        return r?.status === "awaiting_approval" ? r : undefined;
      });
      expect(run.tainted).toBe(true);
      const pending =
        h.assembled.storage.approvals.listPendingForDecider(BOOTSTRAP_USER_ID);
      expect(pending).toHaveLength(1);
      const approval = pending[0];
      if (!approval) throw new Error("no approval");
      expect(approval.tool).toBe("external_app_send");
      // Nothing was sent while it waits.
      expect(
        h.assembled.storage.db
          .query(
            "SELECT COUNT(*) AS n FROM external_app_outbox WHERE direction = 'outbound'",
          )
          .get(),
      ).toEqual({ n: 0 });
      await h.socket.call(ClientToHub, "approval.respond", {
        approvalId: approval.id,
        decision: "deny",
        argsHash: approval.argsHash,
      });
      await until(() => {
        const r = h.assembled.storage.runs.get(BOOTSTRAP_USER_ID, runId);
        return r && r.status !== "awaiting_approval" && r.status !== "running"
          ? r
          : undefined;
      });
      expect(
        h.assembled.storage.db
          .query(
            "SELECT COUNT(*) AS n FROM external_app_outbox WHERE direction = 'outbound'",
          )
          .get(),
      ).toEqual({ n: 0 });
    },
    T,
  );

  test(
    "Alfred messages Hermes from an owner chat: thread, outbox, signed webhook; Chuck isn't offered the tool",
    async () => {
      const h = await hub([
        {
          when: "tell hermes",
          turn: mockLlm.reply({
            toolCalls: [
              {
                name: "external_app_send",
                args: { app: "hermes", text: "Hello from Alfred" },
              },
            ],
          }),
        },
        { when: "tell hermes", turn: mockLlm.reply({ text: "Sent." }) },
        { when: "chuck", turn: mockLlm.reply({ text: "No tool for me." }) },
      ]);
      const sent = await h.socket.call(ClientToHub, "chat.send", {
        clientMessageId: "bridge-out-1",
        botId: h.alfred.id,
        text: "tell hermes hi",
      });
      const runId = (sent as { result: { runId: RunId } }).result.runId;
      let approved = false;
      const run = await until(() => {
        const r = h.assembled.storage.runs.get(BOOTSTRAP_USER_ID, runId);
        if (r?.status === "awaiting_approval" && !approved) {
          const [a] =
            h.assembled.storage.approvals.listPendingForDecider(
              BOOTSTRAP_USER_ID,
            );
          if (a) {
            approved = true;
            void h.socket.call(ClientToHub, "approval.respond", {
              approvalId: a.id,
              decision: "approve",
              argsHash: a.argsHash,
            });
          }
        }
        return r && (r.status === "succeeded" || r.status === "failed")
          ? r
          : undefined;
      }, 10_000);
      expect(run.status).toBe("succeeded");
      const offered = h.llm.requests[0]?.tools?.map((t) => t.name) ?? [];
      expect(offered).toContain("external_app_send");
      expect(offered).toContain("external_apps_list");

      const hook = await until(() =>
        h.hooks.find((x) => x.headers.get("x-bokybot-event") === "bot.message"),
      );
      const payload = JSON.parse(hook.body);
      expect(payload.item).toMatchObject({
        direction: "outbound",
        text: "Hello from Alfred",
        bot: { id: h.alfred.id, name: "Alfred" },
      });
      const ts = hook.headers.get("x-bokybot-timestamp");
      expect(hook.headers.get("x-bokybot-signature")).toBe(
        `sha256=${createHmac("sha256", h.webhookSecret).update(`${ts}.${hook.body}`).digest("hex")}`,
      );
      const thread = h.assembled.storage.conversations.get(
        BOOTSTRAP_USER_ID,
        payload.item.conversationId,
      );
      expect(thread?.externalApp?.id).toBe(h.app.id);
      const inbox = await h.json(await h.call("/inbox"));
      expect(
        (inbox.body.items as { text: string }[]).map((i) => i.text),
      ).toEqual(["Hello from Alfred"]);

      // Chuck is not offered either tool.
      const chuckSent = await h.socket.call(ClientToHub, "chat.send", {
        clientMessageId: "bridge-out-2",
        botId: h.chuck.id,
        text: "chuck here",
      });
      const chuckRun = (chuckSent as { result: { runId: RunId } }).result.runId;
      await until(() => {
        const r = h.assembled.storage.runs.get(BOOTSTRAP_USER_ID, chuckRun);
        return r && r.status === "succeeded" ? r : undefined;
      });
      const chuckTools = h.llm.requests.at(-1)?.tools?.map((t) => t.name) ?? [];
      expect(chuckTools).not.toContain("external_app_send");
      expect(chuckTools).not.toContain("external_apps_list");
    },
    T,
  );
});
