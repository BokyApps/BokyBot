import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { ErrorCode, newId, RpcError, type UserId } from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import { captureLogs } from "../../testing/testing.ts";
import type { ClientConnection } from "../connection.ts";
import { createProfileMemory } from "../memory/profile.ts";
import { createEventStream } from "../stream/index.ts";
import { openVault } from "../vault/index.ts";
import {
  createQuarantine,
  createStoredSweep,
  MAX_HOLDS_PER_USER,
} from "./index.ts";
import { SWEEP_STORES } from "./sweep.ts";

/** A distinct OpenAI-style key per `n`. */
const keyN = (n: number) => `sk-${String(n).padStart(4, "0")}${"x".repeat(36)}`;
const PEM = `-----BEGIN RSA PRIVATE KEY-----\n${"B".repeat(40)}\n-----END RSA PRIVATE KEY-----`;
const BEARER = `Bearer ${"c1D2".repeat(8)}`;

function setup(batchSize = 2) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const { logger, lines } = captureLogs();
  const stream = createEventStream({ storage, logger });
  const vault = openVault({
    db: storage.db,
    dataDir: join("/nonexistent", "data"),
    key: {
      secretFile: join("/nonexistent", "secret"),
      secretFileRequired: false,
      envSecret: randomBytes(32).toString("base64"),
    },
    logger,
  });
  const quarantine = createQuarantine({
    db: storage.db,
    vault,
    stream,
    logger,
    now: () => T0,
  });
  const sweepOf = () =>
    createStoredSweep({
      db: storage.db,
      hold: quarantine.hold,
      logger,
      isOwner: (userId) => userId === alice.user.id,
      batchSize,
    });
  const drain = (sweep: ReturnType<typeof sweepOf>) => {
    for (let i = 0; i < 1000 && sweep.tick(); i++);
  };
  const holds = () =>
    storage.db
      .query<
        {
          user_id: string;
          bot_id: string | null;
          run_id: string | null;
          vault_ref: string;
          exposed: number;
          source: string;
        },
        []
      >("SELECT * FROM secret_quarantines ORDER BY created_at, id")
      .all();
  /** Every stored text the sweep covers, as one string, for "is the value anywhere" checks. */
  const everything = () =>
    storage.db
      .query<{ t: string }, []>(
        `SELECT group_concat(t, '\n') AS t FROM (
           SELECT text AS t FROM messages
           UNION ALL SELECT reply_to FROM messages WHERE reply_to IS NOT NULL
           UNION ALL SELECT data FROM trace_steps
           UNION ALL SELECT content FROM memories UNION ALL SELECT text FROM memory_pending
           UNION ALL SELECT entry_text FROM memory_pending UNION ALL SELECT detail FROM audit_log
           UNION ALL SELECT data FROM events)`,
      )
      .get()?.t ?? "";
  return {
    storage,
    alice,
    bob,
    vault,
    stream,
    logger,
    quarantine,
    lines,
    sweepOf,
    drain,
    holds,
    everything,
  };
}

/** One credential in every store the sweep covers. */
function seedEverywhere(h: ReturnType<typeof setup>) {
  const { storage, alice, bob, stream } = h;
  storage.messages.create(alice.user.id, {
    id: newId("message"),
    conversationId: alice.conversation.id,
    role: "assistant",
    text: `the key is ${keyN(1)} ok`,
    final: true,
    createdAt: T0,
  });
  storage.messages.create(bob.user.id, {
    id: newId("message"),
    conversationId: bob.conversation.id,
    role: "user",
    text: `mine: ${keyN(2)}`,
    final: true,
    createdAt: T0,
  });
  storage.memories.write(alice.user.id, {
    scope: "user",
    key: "notes",
    content: PEM,
    source: "user",
  });
  storage.memories.write(bob.user.id, {
    scope: "bot_user",
    botId: bob.bot.id,
    key: "deploy",
    content: `DB_PASSWORD=Hunter2isMyPass`,
    source: "user",
  });
  storage.traceSteps.put(alice.user.id, {
    runId: alice.run.id,
    conversationId: alice.conversation.id,
    id: newId("traceStep"),
    index: 9,
    kind: "tool_result",
    callId: newId("toolCall"),
    status: "ok",
    output: `curl -H "Authorization: ${BEARER}"`,
    startedAt: T0,
    endedAt: T0 + 1,
  });
  // A closed row: the trigger lets only its detail change, and only to a placeholder.
  const auditId = storage.audit.open({
    userId: alice.user.id,
    ts: T0,
    kind: "llm.proxy",
    detail: { note: `token ${keyN(3)}` },
  });
  storage.audit.close(alice.user.id, auditId, {
    status: "ok",
    closedAt: T0 + 1,
  });
  // The event log replays a message to a client that subscribes from the start.
  stream.publish(alice.user.id, {
    type: "message.created",
    data: {
      message: {
        id: newId("message"),
        userId: alice.user.id,
        conversationId: alice.conversation.id,
        role: "assistant",
        text: `again ${keyN(4)}`,
        final: true,
        createdAt: T0,
      },
    },
  });
  return { auditId };
}

const VALUES = [
  keyN(1),
  keyN(2),
  keyN(3),
  keyN(4),
  "Hunter2isMyPass",
  "B".repeat(40),
  "c1D2".repeat(8),
];

describe("H-65: the stored-secrets sweep", () => {
  test("a credential in any stored message, trace step, memory note, audit detail or event is replaced and held as already exposed", () => {
    const h = setup();
    seedEverywhere(h);
    for (const v of VALUES) expect(h.everything()).toContain(v);

    const sweep = h.sweepOf();
    h.drain(sweep);

    const after = h.everything();
    for (const v of VALUES) expect(after).not.toContain(v);
    expect(after).toContain("[secret held: OpenAI-style key (sk-••••), q_");
    expect(after).toContain("[secret held: PEM private key, q_");
    expect(after).toContain("[secret held: DB password, q_");
    // Stored JSON is still JSON, with the placeholder inside the string it replaced.
    const detail = h.storage.db
      .query<{ detail: string }, []>("SELECT detail FROM audit_log")
      .get()?.detail;
    expect(JSON.parse(detail ?? "")).toEqual({
      note: expect.stringMatching(/^token \[secret held: [^\]]+, q_\w+\]$/),
    });

    const holds = h.holds();
    expect(holds.length).toBe(VALUES.length);
    for (const row of holds) {
      expect(row.exposed).toBe(1);
      expect(row.run_id).toBeNull();
    }
    expect(sweep.status().done).toBe(true);
  });

  test("each hold is the row's user's, bound to the stored conversation's or note's bot, and opens for nobody else", () => {
    const h = setup();
    seedEverywhere(h);
    h.drain(h.sweepOf());
    const holds = h.holds();
    const of = (userId: UserId) => holds.filter((r) => r.user_id === userId);

    // Bob's message and his bot-scoped note: his, bound to his bot.
    expect(of(h.bob.user.id).map((r) => r.bot_id)).toEqual([
      h.bob.bot.id,
      h.bob.bot.id,
    ]);
    // Alice: her message and trace step carry her conversation's bot; the user-wide note
    // and the audit detail have none (discard-only). The event's value was already held
    // from nowhere else, so it is held without a bot too.
    expect(
      of(h.alice.user.id)
        .map((r) => r.bot_id)
        .sort(),
    ).toEqual([h.alice.bot.id, h.alice.bot.id, null, null, null].sort());

    for (const row of holds) {
      const owner = row.user_id as UserId;
      const other = owner === h.alice.user.id ? h.bob.user.id : h.alice.user.id;
      expect(h.vault.get(owner, row.vault_ref)).not.toBeNull();
      expect(h.vault.get(other, row.vault_ref)).toBeNull();
    }
    // A memory note's hold names the tool that writes notes; the rest a message.
    const sources = holds.map((r) => JSON.parse(r.source).kind).sort();
    expect(sources.filter((k) => k === "tool").length).toBe(2);
  });

  test("a value held from its message is not held again from its event copy", () => {
    const h = setup();
    const message = h.storage.messages.create(h.alice.user.id, {
      id: newId("message"),
      conversationId: h.alice.conversation.id,
      role: "assistant",
      text: `here: ${keyN(7)}`,
      final: true,
      createdAt: T0,
    });
    h.stream.publish(h.alice.user.id, {
      type: "message.created",
      data: { message },
    });
    h.drain(h.sweepOf());
    expect(h.holds().length).toBe(1);
    expect(h.everything()).not.toContain(keyN(7));
    expect(h.everything()).toContain("[redacted]");
  });

  test("redacts secrets stored inside messages.reply_to JSON while staying within MAX_REPLY_TEXT", () => {
    const h = setup(10);
    const secret = keyN(88);
    // Construct a 240-char reply_to excerpt containing a secret so holding it expands past 240 chars.
    const padded = `${"a".repeat(240 - secret.length - 1)} ${secret}`;
    expect(padded.length).toBe(240);
    const msg = h.storage.messages.create(h.alice.user.id, {
      id: newId("message"),
      conversationId: h.alice.conversation.id,
      role: "user",
      text: "clean follow-up",
      final: true,
      createdAt: T0,
      replyToMessageId: h.alice.message.id,
      replyTo: {
        messageId: h.alice.message.id,
        role: "assistant",
        text: padded,
      },
    });
    expect(h.everything()).toContain(secret);

    h.drain(h.sweepOf());

    expect(h.everything()).not.toContain(secret);
    const reloaded = h.storage.messages.get(h.alice.user.id, msg.id);
    expect(reloaded).not.toBeNull();
    expect(reloaded?.replyTo?.text.length).toBeLessThanOrEqual(240);
    expect(reloaded?.replyTo?.text).not.toContain(secret);
    expect(reloaded?.replyTo?.text).toContain("[secret held:");
    const holds = h.holds();
    expect(holds).toHaveLength(1);
    expect(holds[0]?.bot_id).toBe(h.alice.bot.id);
    expect(holds[0]?.exposed).toBe(1);
  });

  test("it resumes from its saved cursor after a restart and a second pass holds nothing new", () => {
    const h = setup(1);
    seedEverywhere(h);
    const first = h.sweepOf();
    first.tick();
    first.tick();
    first.close();
    const progress = first.status();
    expect(progress.done).toBe(false);

    // A new Hub process: the cursor comes from the database, not from memory.
    const second = h.sweepOf();
    expect(second.status()).toEqual(progress);
    h.drain(second);
    expect(h.holds().length).toBe(VALUES.length);
    const swept = h.everything();

    // "Scan again" from the first row: placeholders are not found again.
    const conn = { identity: { userId: h.alice.user.id } } as ClientConnection;
    const scan = second.handler.client.methods?.["secret.scan"] as (
      c: ClientConnection,
      p: { restart: boolean },
    ) => { done: boolean };
    expect(scan(conn, { restart: true }).done).toBe(false);
    second.close();
    h.drain(second);
    expect(h.holds().length).toBe(VALUES.length);
    expect(h.everything()).toBe(swept);
  });

  test("past the owner's cap a stored value is still removed, as [redacted]", () => {
    const h = setup(10);
    const n = MAX_HOLDS_PER_USER + 5;
    for (let i = 0; i < n; i++) {
      h.storage.messages.create(h.alice.user.id, {
        id: newId("message"),
        conversationId: h.alice.conversation.id,
        role: "user",
        text: `k ${keyN(100 + i)}`,
        final: true,
        createdAt: T0,
      });
    }
    h.drain(h.sweepOf());
    expect(h.holds().length).toBe(MAX_HOLDS_PER_USER);
    const text = h.everything();
    for (let i = 0; i < n; i++) expect(text).not.toContain(keyN(100 + i));
    expect(text.split("[redacted]").length - 1).toBe(5);
  });

  test("a member's scan is refused before anything runs, and the owner's answer is counts only", () => {
    const h = setup();
    seedEverywhere(h);
    const sweep = h.sweepOf();
    const scan = sweep.handler.client.methods?.["secret.scan"] as (
      c: ClientConnection,
      p: { restart: boolean },
    ) => unknown;
    const connOf = (userId: UserId) =>
      ({ identity: { userId } }) as ClientConnection;

    let refused: unknown;
    try {
      scan(connOf(h.bob.user.id), { restart: true });
    } catch (e) {
      refused = e;
    }
    expect(refused).toBeInstanceOf(RpcError);
    expect((refused as RpcError).code).toBe(ErrorCode.Forbidden);
    expect(sweep.status().stores.every((s) => s.scanned === 0)).toBe(true);
    expect(h.everything()).toContain(keyN(2));

    const result = scan(connOf(h.alice.user.id), { restart: false });
    sweep.close();
    expect(result).toEqual({
      stores: SWEEP_STORES.map((store) => ({
        store,
        scanned: 0,
        redacted: 0,
        failed: 0,
        done: false,
      })),
      done: false,
    });

    h.drain(sweep);
    for (const line of h.lines) {
      for (const v of VALUES) expect(line).not.toContain(v.slice(0, 12));
    }
    expect(h.lines.some((l) => l.includes("finished a store"))).toBe(true);
  });

  test("a row it cannot rewrite is counted failed and the sweep goes on", () => {
    const h = setup();
    seedEverywhere(h);
    // Some other writer froze messages: every rewrite there is refused.
    h.storage.db.run(
      "CREATE TRIGGER frozen BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT, 'frozen'); END",
    );
    const sweep = h.sweepOf();
    h.drain(sweep);
    const messages = sweep.status().stores.find((s) => s.store === "messages");
    expect(messages?.failed).toBe(2);
    expect(sweep.status().done).toBe(true);
    expect(h.everything()).not.toContain("Hunter2isMyPass");
  });

  test("a note staged before the detector is swept, so approving it can't write the value into memory", () => {
    const h = setup();
    // A pending write as it was staged before H-64: its text is still plain here.
    const staged = h.storage.memories.stage(h.alice.user.id, {
      botId: h.alice.bot.id,
      target: "bot",
      scope: "bot_user",
      holder: h.alice.user.id,
      action: "add",
      text: `remember ${keyN(9)}`,
      reason: "tainted",
      taintSources: ["web"],
    });
    expect(h.everything()).toContain(keyN(9));

    h.drain(h.sweepOf());

    // The pending text the client would list carries a placeholder, never the value.
    const pending = h.storage.db
      .query<{ text: string | null }, []>("SELECT text FROM memory_pending")
      .get();
    expect(pending?.text).not.toContain(keyN(9));
    expect(
      JSON.stringify(h.storage.memories.pending(h.alice.user.id, 50)),
    ).not.toContain(keyN(9));

    // Approving it lands the placeholder in `memories`, never the value.
    const memory = createProfileMemory(h.storage, { nameOf: () => "Alice" });
    const approve = memory.handler.client?.methods?.["memory.approve"] as (
      c: ClientConnection,
      p: { id: string },
    ) => unknown;
    approve(
      {
        identity: { role: "client", userId: h.alice.user.id },
      } as ClientConnection,
      { id: staged.id },
    );
    expect(h.storage.memories.pending(h.alice.user.id, 50)).toHaveLength(0);
    expect(h.everything()).not.toContain(keyN(9));
  });

  test("a staged replace's pinned target text is redacted too, not just the new note", () => {
    const h = setup();
    h.storage.memories.write(h.alice.user.id, {
      scope: "bot_user",
      botId: h.alice.bot.id,
      key: "note:00000001",
      content: `old ${keyN(11)}`,
      source: "user",
    });
    const staged = h.storage.memories.stage(h.alice.user.id, {
      botId: h.alice.bot.id,
      target: "bot",
      scope: "bot_user",
      holder: h.alice.user.id,
      action: "replace",
      text: "a clean replacement",
      entryKey: "note:00000001",
      current: `old ${keyN(11)}`,
      reason: "tainted",
      taintSources: ["web"],
    });
    expect(h.everything()).toContain(keyN(11));

    h.drain(h.sweepOf());

    const row = h.storage.db
      .query<{ entry_text: string | null }, []>(
        "SELECT entry_text FROM memory_pending",
      )
      .get();
    expect(row?.entry_text).not.toContain(keyN(11));
    // The value `memory.pending` would list (`current`) carries a placeholder, never the value.
    expect(
      JSON.stringify(h.storage.memories.pending(h.alice.user.id, 50)),
    ).not.toContain(keyN(11));
    expect(h.everything()).not.toContain(keyN(11));

    // The pinned `current` and the note it targets were redacted separately, so approve's
    // compare-and-set can never match: the card is reject-only, not a value that lands.
    const memory = createProfileMemory(h.storage, { nameOf: () => "Alice" });
    const approve = memory.handler.client?.methods?.["memory.approve"] as (
      c: ClientConnection,
      p: { id: string },
    ) => unknown;
    const reject = memory.handler.client?.methods?.["memory.reject"] as (
      c: ClientConnection,
      p: { id: string },
    ) => { rejected: boolean };
    const conn = {
      identity: { role: "client", userId: h.alice.user.id },
    } as ClientConnection;
    let conflict: unknown;
    try {
      approve(conn, { id: staged.id });
    } catch (e) {
      conflict = e;
    }
    expect(conflict).toBeInstanceOf(RpcError);
    expect((conflict as RpcError).code).toBe(ErrorCode.Conflict);
    // Rejecting still works, so the user isn't stuck with a card they can't act on.
    expect(reject(conn, { id: staged.id })).toEqual({ rejected: true });
    expect(h.storage.memories.pending(h.alice.user.id, 50)).toHaveLength(0);
  });

  test("a row that changed under the sweep is counted failed, not done", () => {
    const h = setup();
    const message = h.storage.messages.create(h.alice.user.id, {
      id: newId("message"),
      conversationId: h.alice.conversation.id,
      role: "assistant",
      text: `keep ${keyN(5)}`,
      final: true,
      createdAt: T0,
    });
    // A live writer touches the row after the batch is read, before the sweep's rewrite:
    // the compare-and-set is refused and the status must say so, not `done`.
    let mutated = false;
    const sweep = createStoredSweep({
      db: h.storage.db,
      hold: (text, ctx) => {
        if (!mutated) {
          mutated = true;
          h.storage.db
            .query("UPDATE messages SET text = text || ' (live)' WHERE id = ?")
            .run(message.id);
        }
        return h.quarantine.hold(text, ctx);
      },
      logger: h.logger,
      isOwner: (userId) => userId === h.alice.user.id,
      batchSize: 10,
    });
    h.drain(sweep);
    const messages = sweep.status().stores.find((s) => s.store === "messages");
    expect(messages?.failed).toBe(1);
    expect(messages?.redacted).toBe(0);
    expect(sweep.status().done).toBe(true);
    // The value was held before the rewrite was refused; the plaintext stays for a later scan.
    expect(h.holds()).toHaveLength(1);
    expect(h.everything()).toContain(keyN(5));
  });

  test("a JSON value under a credential's key is held, and the key is kept", () => {
    const h = setup();
    // Recognisable only from the key beside it: scanned on its own the value matches no rule,
    // so a sweep that dropped the key context would leave the password in place. The second
    // row carries the same value, so it is held once and reads `[redacted]`.
    const password = "Zq8vK2mN4pR7tW1x";
    const args = `{"args":{"password":"${password}"}}`;
    const put = (stepIndex: number) =>
      h.storage.db
        .query(
          `INSERT INTO trace_steps
             (id, user_id, run_id, conversation_id, step_index, kind, started_at, data)
           VALUES (?, ?, ?, ?, ?, 'tool_result', ?, ?)`,
        )
        .run(
          newId("traceStep"),
          h.alice.user.id,
          h.alice.run.id,
          h.alice.conversation.id,
          stepIndex,
          T0,
          args,
        );
    put(77);
    put(78);

    h.drain(h.sweepOf());

    const data = h.storage.db
      .query<{ t: string }, []>(
        "SELECT data AS t FROM trace_steps WHERE step_index = 77",
      )
      .get()?.t;
    expect(data).not.toContain(password);
    // The keys survive; only the value beside the credential key is replaced.
    expect(JSON.parse(data ?? "")).toEqual({
      args: {
        password: expect.stringMatching(/^\[secret held: password, q_\w+\]$/),
      },
    });
    const second = h.storage.db
      .query<{ t: string }, []>(
        "SELECT data AS t FROM trace_steps WHERE step_index = 78",
      )
      .get()?.t;
    expect(second).not.toContain(password);
    // Held once: the second copy of the value is known and reads `[redacted]`.
    expect(JSON.parse(second ?? "")).toEqual({
      args: { password: "[redacted]" },
    });
    expect(h.holds()).toHaveLength(1);
    expect(h.everything()).not.toContain(password);
  });

  test("a PEM under an object key is held with its real newlines, not the JSON escape", () => {
    const h = setup();
    // Stored JSON escapes a newline inside a string, but `JSON.parse` hands the value back
    // with real newlines. Wrapping it with `JSON.stringify` to borrow the key's context would
    // hold (and `secret.keep`) the escaped form, a broken key: the raw scan runs first.
    h.storage.db
      .query(
        `INSERT INTO trace_steps
           (id, user_id, run_id, conversation_id, step_index, kind, started_at, data)
         VALUES (?, ?, ?, ?, 55, 'tool_result', ?, ?)`,
      )
      .run(
        newId("traceStep"),
        h.alice.user.id,
        h.alice.run.id,
        h.alice.conversation.id,
        T0,
        JSON.stringify({ output: PEM }),
      );

    h.drain(h.sweepOf());

    const held = h.holds();
    expect(held).toHaveLength(1);
    expect(h.vault.get(h.alice.user.id, held[0]?.vault_ref ?? "")).toBe(PEM);
    const data = h.storage.db
      .query<{ t: string }, []>(
        "SELECT data AS t FROM trace_steps WHERE step_index = 55",
      )
      .get()?.t;
    expect(data).not.toContain("B".repeat(40));
  });

  test("a user-wide staged note's hold carries no bot, like the memory row it becomes", () => {
    const h = setup();
    // `scope = 'user'` is a note for the user's own document: the bot that staged it is not
    // the bot the approved row belongs to (`bot_id` is NULL there), so the hold has none.
    h.storage.memories.stage(h.alice.user.id, {
      botId: h.alice.bot.id,
      target: "user",
      scope: "user",
      holder: h.alice.user.id,
      action: "add",
      text: `remember ${keyN(13)}`,
      reason: "tainted",
      taintSources: ["web"],
    });
    expect(h.everything()).toContain(keyN(13));

    h.drain(h.sweepOf());

    const holds = h.holds();
    expect(holds).toHaveLength(1);
    expect(holds[0]?.bot_id).toBeNull();
    expect(h.everything()).not.toContain(keyN(13));
  });

  test("a JSON row with no credential is left byte-for-byte alone, not rewritten for nothing", () => {
    const h = setup();
    // Non-canonical stored JSON: a parse-and-restringify round-trip would rewrite it and, for
    // a closed audit row, the trigger would refuse the rewrite and report a spurious failed.
    const stepId = newId("traceStep");
    h.storage.db
      .query(
        `INSERT INTO trace_steps
           (id, user_id, run_id, conversation_id, step_index, kind, started_at, data)
         VALUES (?, ?, ?, ?, 99, 'tool_result', ?, ?)`,
      )
      .run(
        stepId,
        h.alice.user.id,
        h.alice.run.id,
        h.alice.conversation.id,
        T0,
        `{ "note" : "hello" }`,
      );
    h.storage.db
      .query(
        `INSERT INTO audit_log (user_id, ts, kind, status, closed_at, detail)
         VALUES (?, ?, 'llm.proxy', 'ok', ?, '{ "note" : "hi" }')`,
      )
      .run(h.alice.user.id, T0, T0 + 1);

    const sweep = h.sweepOf();
    h.drain(sweep);

    expect(
      h.storage.db
        .query<{ t: string }, []>(
          "SELECT data AS t FROM trace_steps WHERE step_index = 99",
        )
        .get()?.t,
    ).toBe(`{ "note" : "hello" }`);
    expect(
      h.storage.db
        .query<{ t: string }, []>("SELECT detail AS t FROM audit_log")
        .get()?.t,
    ).toBe(`{ "note" : "hi" }`);
    for (const store of ["trace_steps", "audit"]) {
      const s = sweep.status().stores.find((x) => x.store === store);
      expect(s?.failed).toBe(0);
      expect(s?.redacted).toBe(0);
    }
  });

  /** One trace step with `data`, read back by its step index. */
  const putStep = (
    h: ReturnType<typeof setup>,
    stepIndex: number,
    data: string,
  ) => {
    h.storage.db
      .query(
        `INSERT INTO trace_steps
           (id, user_id, run_id, conversation_id, step_index, kind, started_at, data)
         VALUES (?, ?, ?, ?, ?, 'tool_result', ?, ?)`,
      )
      .run(
        newId("traceStep"),
        h.alice.user.id,
        h.alice.run.id,
        h.alice.conversation.id,
        stepIndex,
        T0,
        data,
      );
    return () =>
      h.storage.db
        .query<{ t: string }, [number]>(
          "SELECT data AS t FROM trace_steps WHERE step_index = ?",
        )
        .get(stepIndex)?.t ?? "";
  };

  test("a keyed value is held only as itself: one JSON would escape or cut is removed, never kept wrong", () => {
    // The keyed wrap escapes `\`, `"` and control characters, and the assignment rule stops
    // at a quote: holding what it matched would let `secret.keep` keep a wrong credential.
    const cases: [string, string, "held" | "removed"][] = [
      ["plain", "Zq8vK2mN4pR7tW1x", "held"],
      ["backslash", "Zq8vK2mN\\4pR7tW1x", "removed"],
      ["quote", 'Zq8vK2mN"4pR7tW1x', "removed"],
      ["tab", "Zq8vK2mN\t4pR7tW1x", "removed"],
      ["control", "Zq8vK2mN\u00014pR7tW1x", "removed"],
    ];
    for (const [name, password, outcome] of cases) {
      const h = setup();
      const data = putStep(h, 60, JSON.stringify({ password }));

      h.drain(h.sweepOf());

      expect(data(), name).not.toContain("Zq8vK2mN");
      const held = h.holds();
      if (outcome === "held") {
        expect(held, name).toHaveLength(1);
        expect(
          h.vault.get(h.alice.user.id, held[0]?.vault_ref ?? ""),
          name,
        ).toBe(password);
      } else {
        expect(held, name).toHaveLength(0);
        expect(JSON.parse(data()), name).toEqual({ password: "[redacted]" });
      }
    }
  });

  test("a credential used as a JSON key is held and the key replaced, not left in a row counted redacted", () => {
    const h = setup();
    const data = putStep(h, 61, JSON.stringify({ env: { [keyN(21)]: "on" } }));

    const sweep = h.sweepOf();
    h.drain(sweep);

    expect(data()).not.toContain(keyN(21));
    expect(h.everything()).not.toContain(keyN(21));
    const held = h.holds();
    expect(held).toHaveLength(1);
    expect(h.vault.get(h.alice.user.id, held[0]?.vault_ref ?? "")).toBe(
      keyN(21),
    );
    // The value beside it is untouched: only the key was the credential.
    expect(Object.values(JSON.parse(data()).env)).toEqual(["on"]);
    const steps = sweep.status().stores.find((s) => s.store === "trace_steps");
    expect(steps?.redacted).toBe(1);
  });

  test("two credential keys that both come back [redacted] keep both entries, numbered, instead of one silently replacing the other", () => {
    // Both values are held from a message first, so in the trace step they read `[redacted]`
    // (already known to the vault): the same key twice in one object.
    const h = setup();
    h.storage.messages.create(h.alice.user.id, {
      id: newId("message"),
      conversationId: h.alice.conversation.id,
      role: "user",
      text: `a ${keyN(23)} b ${keyN(24)}`,
      final: true,
      createdAt: T0,
    });
    const data = putStep(
      h,
      62,
      JSON.stringify({ env: { [keyN(23)]: "x", [keyN(24)]: "y" } }),
    );

    const sweep = h.sweepOf();
    h.drain(sweep);

    expect(h.everything()).not.toContain(keyN(23));
    expect(h.everything()).not.toContain(keyN(24));
    expect(JSON.parse(data()).env).toEqual({
      "[redacted]": "x",
      "[redacted]#2": "y",
    });
    expect(h.holds()).toHaveLength(2);
    const steps = sweep.status().stores.find((s) => s.store === "trace_steps");
    expect(steps?.redacted).toBe(1);
  });

  test("numbering a redacted credential key skips an ordinary key that already reads [redacted]#2, so that key is never renamed", () => {
    const h = setup();
    h.storage.messages.create(h.alice.user.id, {
      id: newId("message"),
      conversationId: h.alice.conversation.id,
      role: "user",
      text: `a ${keyN(25)} b ${keyN(26)}`,
      final: true,
      createdAt: T0,
    });
    const data = putStep(
      h,
      63,
      JSON.stringify({
        env: { [keyN(25)]: "x", [keyN(26)]: "y", "[redacted]#2": "z" },
      }),
    );

    const sweep = h.sweepOf();
    h.drain(sweep);

    expect(h.everything()).not.toContain(keyN(25));
    expect(h.everything()).not.toContain(keyN(26));
    expect(JSON.parse(data()).env).toEqual({
      "[redacted]": "x",
      "[redacted]#3": "y",
      "[redacted]#2": "z",
    });
    const steps = sweep.status().stores.find((s) => s.store === "trace_steps");
    expect(steps?.redacted).toBe(1);
  });

  test("a credential used as a key in a closed audit row's detail is replaced, the trigger allows it, and every other key and value stays as it was", () => {
    // The 2026-10-14 H-65 decisions row says the sweep replaces a credential key, not only a
    // value; this pins that for the one store whose closed rows the trigger guards.
    const h = setup();
    h.storage.db
      .query(
        `INSERT INTO audit_log (user_id, ts, kind, status, closed_at, detail)
         VALUES (?, ?, 'llm.proxy', 'ok', ?, ?)`,
      )
      .run(
        h.alice.user.id,
        T0,
        T0 + 1,
        JSON.stringify({ note: "hi", env: { [keyN(22)]: "on" } }),
      );

    const sweep = h.sweepOf();
    h.drain(sweep);

    expect(h.everything()).not.toContain(keyN(22));
    const detail = JSON.parse(
      h.storage.db
        .query<{ t: string }, []>("SELECT detail AS t FROM audit_log")
        .get()?.t ?? "{}",
    );
    expect(detail.note).toBe("hi");
    expect(Object.values(detail.env)).toEqual(["on"]);
    const held = h.holds();
    expect(held).toHaveLength(1);
    expect(h.vault.get(h.alice.user.id, held[0]?.vault_ref ?? "")).toBe(
      keyN(22),
    );
    const audit = sweep.status().stores.find((s) => s.store === "audit");
    expect(audit?.failed).toBe(0);
    expect(audit?.redacted).toBe(1);
  });
});

describe("H-65: the audit trigger's one carve-out (migration 34)", () => {
  const closedRow = () => {
    const h = setup();
    const id = h.storage.audit.open({
      userId: h.alice.user.id,
      ts: T0,
      kind: "llm.proxy",
      detail: { note: "x" },
    });
    h.storage.audit.close(h.alice.user.id, id, {
      status: "ok",
      closedAt: T0 + 1,
    });
    const run = (sql: string) => h.storage.db.query(sql).run(id);
    return { run };
  };

  test("a closed row's detail may only change to text carrying a placeholder", () => {
    const { run } = closedRow();
    expect(() =>
      run(`UPDATE audit_log SET detail = '{"note":"rewritten"}' WHERE id = ?`),
    ).toThrow(/append-only/);
    expect(() =>
      run(`UPDATE audit_log SET detail = NULL WHERE id = ?`),
    ).toThrow(/append-only/);
    run(
      `UPDATE audit_log SET detail = '{"note":"[secret held: token, q_x]"}' WHERE id = ?`,
    );
  });

  test("nothing else about a closed row changes, even alongside a placeholder", () => {
    const { run } = closedRow();
    for (const set of [
      "status = 'error'",
      "closed_at = closed_at + 1",
      "decision = 'approved'",
      "approver_user_id = 'usr_x'",
      "user_verified = 1",
      "approval_id = 'apr_x'",
      "tool = 'shell'",
    ]) {
      expect(() =>
        run(
          `UPDATE audit_log SET ${set}, detail = '{"n":"[redacted]"}' WHERE id = ?`,
        ),
      ).toThrow(/append-only/);
    }
  });
});
