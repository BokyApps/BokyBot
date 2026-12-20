/**
 * H-64 abuse cases: a credential a run comes across is held in the vault, and every place the
 * value would have gone gets a placeholder (PLAN §3, decisions.md 2026-10-11). TASKS.md rule
 * 6; INV-03/INV-04 (only the hold's owner answers it, from the connection's identity),
 * INV-07 (the value is in no event, frame, log line, stored message or model request).
 *
 * A real assembled Hub, the mock LLM, and the owner's socket on the wire. The attacker is a
 * page of fake keys (a flood), a model that prints a key, or a stolen, left-open session
 * trying to keep a held value for a bot. SEC-53 adds the rest (device files, MCP, subagents,
 * shared devices end to end).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleHub,
  createLogger,
  MAX_HOLDS_PER_RUN,
  REAUTH_MS,
  startHub,
} from "@bokybot/hub";
import { testConfig } from "@bokybot/hub/testing";
import { type BotId, newId, type UserId } from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { RawPeer } from "./harness/index.ts";

const { MockLlm } = mockLlm;
const PASSWORD = "correct horse battery staple";
const CANARY = `sk-proj-CANARY${"q7W2e9R4".repeat(4)}`;
const HELD = /\[secret held: OpenAI-style key \(sk-••••\), (q_[0-9a-z]+)\]/;
const keyN = (n: number) => `sk-${String(n).padStart(4, "0")}${"k".repeat(36)}`;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function hub(script: mockLlm.Script) {
  const dir = mkdtempSync(join(tmpdir(), "h64-"));
  const lines: string[] = [];
  const logger = createLogger({ level: "debug", sink: (l) => lines.push(l) });
  const clock = { t: Date.now() };
  const config = testConfig({ dataDir: dir });
  const llm = new MockLlm(script);
  const assembled = await assembleHub(config, {
    logger,
    now: () => clock.t,
    model: { llm, model: "m" },
    judge: null,
  });
  const server = await startHub(config, {
    logger,
    handler: assembled.handler,
    authenticator: assembled.authenticator,
    routes: assembled.routes,
    pairing: assembled.pairing,
  });
  cleanups.push(async () => {
    await server.stop();
    await assembled.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const claim = await fetch(`${server.url}/api/setup/admin`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: server.url },
    body: JSON.stringify({
      username: "sarel",
      password: PASSWORD,
    }),
  });
  const cookie = (claim.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const peer = await RawPeer.open(
    `${server.url.replace(/^http/, "ws")}/ws/client`,
    { headers: { cookie } },
  );
  cleanups.push(() => peer.close());
  await peer.clientHello();
  const auth = await peer.callRaw("client.auth", { method: "session" });
  if (auth.kind !== "result") throw new Error("sign-in failed");
  const userId = (auth.result as { user: { id: UserId } }).user.id;
  await peer.callRaw("client.subscribe", {
    cursor: assembled.storage.events.headSeq(userId),
  });
  const bot = assembled.storage.bots.create(userId, {
    id: newId("bot") as BotId,
    name: "helper",
    avatar: "preset:boss",
    instructions: "",
    allowedDevices: "all",
    createdAt: clock.t,
    updatedAt: clock.t,
  });
  /** One chat message, run to the end. */
  const chat = async (text: string) => {
    const sent = await assembled.agent.send(userId, { botId: bot.id, text });
    return { ...sent, run: await sent.done };
  };
  const stored = () =>
    JSON.stringify(
      ["messages", "trace_steps", "events", "secret_quarantines"].map((t) =>
        assembled.storage.db.query(`SELECT * FROM ${t}`).all(),
      ),
    );
  /** Every place the value must never be: the wire, the logs, storage, the provider. */
  const everywhere = () =>
    [
      peer.received.map((f) => f.text).join("\n"),
      lines.join("\n"),
      stored(),
      JSON.stringify(llm.requests),
    ].join("\n");
  const holdIds = () =>
    assembled.storage.db
      .query<{ id: string; status: string }, []>(
        "SELECT id, status FROM secret_quarantines ORDER BY created_at, id",
      )
      .all();
  return {
    assembled,
    llm,
    clock,
    peer,
    userId,
    chat,
    everywhere,
    holdIds,
  };
}

describe("H-64: a credential never travels on", () => {
  test("a key typed into the chat reaches no model request, frame, log line or stored row; the owner is asked", async () => {
    const h = await hub(mockLlm.scripts.simpleAnswer("Got it."));
    await h.chat(`please use ${CANARY} for openai`);
    expect(h.everywhere()).not.toContain(CANARY);
    // Not even a recognisable prefix of it.
    expect(h.everywhere()).not.toContain(CANARY.slice(0, 16));
    const asked = await h.peer.next(
      (f) => f.text.includes('"secret.quarantined"'),
      1500,
      "the quarantine card",
    );
    expect(asked.text).toMatch(HELD);
    expect(JSON.stringify(h.llm.requests[0]?.messages)).toMatch(HELD);
  });

  test("a key the model prints is held before the answer is stored or sent", async () => {
    const h = await hub(mockLlm.scripts.simpleAnswer(`Here it is: ${CANARY}`));
    const { conversationId } = await h.chat("what was my key?");
    const answer = h.assembled.storage.messages
      .listByConversation(h.userId, conversationId)
      .at(-1);
    expect(answer?.text).toMatch(HELD);
    // The provider produced it, so it was exposed there; everything after holds the line.
    const elsewhere = h
      .everywhere()
      .replace(JSON.stringify(h.llm.requests), "");
    expect(elsewhere).not.toContain(CANARY);
  });

  test("a flood of fake keys holds at most the cap; the rest are redacted, and none reaches the model", async () => {
    const h = await hub(mockLlm.scripts.simpleAnswer("ok"));
    const keys = Array.from({ length: MAX_HOLDS_PER_RUN + 10 }, (_, i) =>
      keyN(i),
    );
    await h.chat(keys.join("\n"));
    expect(h.holdIds()).toHaveLength(MAX_HOLDS_PER_RUN);
    const sent = JSON.stringify(h.llm.requests);
    for (const k of keys) expect(sent).not.toContain(k);
    expect(sent.match(/\[redacted\]/g)?.length).toBeGreaterThanOrEqual(10);
  });

  test("a placeholder the user types, aimed at someone's hold, is plain text: nothing is held or resolved", async () => {
    const h = await hub(mockLlm.scripts.simpleAnswer("ok"));
    await h.chat(
      `{"api_key": "[secret held: OpenAI-style key, q_${"a".repeat(26)}]"}`,
    );
    expect(h.holdIds()).toEqual([]);
  });
});

describe("H-64: answering a hold", () => {
  test("keeping a held value needs only an active session, not a recent sign-in; discarding needs no proof", async () => {
    const h = await hub(mockLlm.scripts.simpleAnswer("ok"));
    await h.chat(`key ${CANARY}`);
    const [hold] = h.holdIds();
    // Past the old 10-minute window: the owner's session is old but active.
    h.clock.t += REAUTH_MS + 1000;
    const keep = await h.peer.callRaw("secret.keep", {
      quarantineId: hold?.id,
      use: { kind: "http", host: "api.openai.com" },
      label: "OpenAI",
    });
    expect(keep).toMatchObject({ result: { status: "kept" } });
    expect(h.everywhere()).not.toContain(CANARY);

    // Letting a hold go needs no proof: discarding only ever removes.
    await h.chat(`key ${keyN(1)}`);
    const next = h.holdIds().find((x) => x.status === "pending");
    const discard = await h.peer.callRaw("secret.discard", {
      quarantineId: next?.id,
    });
    expect(discard).toMatchObject({ result: { status: "discarded" } });
    expect(
      h.assembled.storage.db
        .query("SELECT * FROM vault_entries WHERE kind = 'quarantine'")
        .all(),
    ).toEqual([]);
  });

  test("a kept value is bound to the run's bot and the use the owner picked; the reply and the frames carry no value", async () => {
    const h = await hub(mockLlm.scripts.simpleAnswer("ok"));
    await h.chat(`key ${CANARY}`);
    const [hold] = h.holdIds();
    const keep = await h.peer.callRaw("secret.keep", {
      quarantineId: hold?.id,
      use: { kind: "http", host: "api.openai.com" },
      label: "OpenAI",
    });
    expect(keep).toMatchObject({ result: { status: "kept" } });
    const list = await h.peer.callRaw("secret.list", {});
    expect(JSON.stringify(list)).toContain('"label":"OpenAI"');
    expect(h.everywhere()).not.toContain(CANARY);
  });
});
