import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  type BotId,
  type DeviceId,
  ErrorCode,
  type Event,
  LIMITS,
  newId,
  RpcError,
  type RunId,
  type SecretQuarantine,
  type UserId,
} from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import { captureLogs } from "../../testing/testing.ts";
import type { ClientConnection } from "../connection.ts";
import { USER_SECRET_KIND } from "../secrets/index.ts";
import { createEventStream } from "../stream/index.ts";
import { openVault } from "../vault/index.ts";
import {
  createQuarantine,
  type HoldContext,
  isTestOrExamplePath,
  MAX_HOLDS_PER_RUN,
  MAX_HOLDS_PER_USER,
  MAX_SOURCES_PER_RUN,
  QUARANTINE_KIND,
  QUARANTINE_TTL_MS,
  safeCommandHint,
} from "./index.ts";

const KEY = `sk-${"A1b2C3d4".repeat(5)}`;
/** A distinct OpenAI-style key per `n`. */
const keyN = (n: number) => `sk-${String(n).padStart(4, "0")}${"x".repeat(36)}`;
const HELD = /\[secret held: OpenAI-style key \(sk-••••\), (q_[0-9a-z]+)\]/;

function setup() {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const { logger, lines } = captureLogs();
  const events: { userId: UserId; event: Event }[] = [];
  const stream = createEventStream({
    storage,
    logger,
    onEvents: (userId, es) => {
      for (const event of es) events.push({ userId, event });
    },
  });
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
  let at = T0;
  const q = createQuarantine({
    db: storage.db,
    vault,
    stream,
    logger,
    now: () => at,
  });
  const runId = newId("run") as RunId;
  const found = (more: Partial<HoldContext> = {}): HoldContext => ({
    ownerId: alice.user.id,
    runId,
    botId: alice.bot.id,
    source: { kind: "message" },
    ...more,
  });
  const conn = (userId: UserId) =>
    ({ identity: { userId } }) as unknown as ClientConnection;
  const methods = q.handler.client.methods as Record<
    string,
    (conn: ClientConnection, params: unknown) => unknown
  >;
  const call = (userId: UserId, method: string, params: unknown) => {
    const handle = methods[method];
    if (!handle) throw new Error(`no ${method}`);
    return handle(conn(userId), params) as {
      status?: string;
      discarded?: number;
    };
  };
  const quarantined = (type = "secret.quarantined") =>
    events
      .filter((e) => e.event.type === type)
      .map((e) => ({
        userId: e.userId,
        q: (e.event.data as { quarantine: SecretQuarantine }).quarantine,
      }));
  const rows = () =>
    storage.db
      .query<
        {
          id: string;
          user_id: string;
          vault_ref: string;
          status: string;
          exposed: number;
        },
        []
      >("SELECT * FROM secret_quarantines ORDER BY created_at, id")
      .all();
  return {
    storage,
    stream,
    alice,
    bob,
    vault,
    logger,
    lines,
    events,
    q,
    runId,
    found,
    call,
    quarantined,
    rows,
    advance: (ms: number) => {
      at += ms;
    },
  };
}

describe("H-64 a found credential is held in the vault and replaced by a placeholder", () => {
  test("the text gets the placeholder, the vault gets the value, the owner gets an event without it", () => {
    const h = setup();
    const out = h.q.hold(`export OPENAI_API_KEY ${KEY} done`, h.found());
    expect(out).not.toContain(KEY);
    const id = out.match(HELD)?.[1];
    expect(id).toBeDefined();
    const [row] = h.rows();
    expect(row?.id).toBe(id as string);
    expect(h.vault.get(h.alice.user.id, row?.vault_ref ?? "")).toBe(KEY);
    const kinds = h.storage.db
      .query<{ kind: string }, []>("SELECT kind FROM vault_entries")
      .all();
    expect(kinds).toEqual([{ kind: QUARANTINE_KIND }]);
    const [event] = h.quarantined();
    expect(event?.userId).toBe(h.alice.user.id);
    expect(event?.q).toMatchObject({
      id,
      kind: "api_key",
      label: "OpenAI-style key (sk-••••)",
      botId: h.alice.bot.id,
      status: "pending",
      expiresAt: T0 + QUARANTINE_TTL_MS,
    });
    // The run that found it stays in the row, for the per-run cap; the event never names
    // it, so a device's owner can't learn the member's run (INV-04).
    expect(event?.q.runId).toBeUndefined();
    expect(
      h.storage.db
        .query<{ run_id: string }, []>("SELECT run_id FROM secret_quarantines")
        .get()?.run_id,
    ).toBe(h.runId);
    // Nothing derived from the value is anywhere it leaves: not the event, not a log line.
    expect(JSON.stringify(h.events)).not.toContain(KEY.slice(0, 12));
    expect(h.lines.join("\n")).not.toContain(KEY.slice(0, 12));
  });

  test("one value twice is one hold, and a value the vault already has keeps [redacted]", () => {
    const h = setup();
    const out = h.q.hold(`${KEY} and again ${KEY}`, h.found());
    const ids = [...out.matchAll(new RegExp(HELD, "g"))].map((m) => m[1]);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(1);
    // Seen later, it is a value the vault holds: redacted, not a second hold.
    expect(h.q.hold(`still ${KEY}`, h.found())).toBe("still [redacted]");
    expect(h.rows()).toHaveLength(1);
  });

  test("a placeholder scanned again is not held again", () => {
    const h = setup();
    const once = h.q.hold(`{"api_key": "${KEY}"}`, h.found());
    expect(h.q.hold(once, h.found())).toBe(once);
    expect(h.rows()).toHaveLength(1);
  });

  test("text with nothing to hold comes back unchanged and holds nothing", () => {
    const h = setup();
    const text = `commit ${"a1".repeat(20)} uuid 550e8400-e29b-41d4-a716-446655440000`;
    expect(h.q.hold(text, h.found())).toBe(text);
    expect(h.rows()).toEqual([]);
    expect(h.events).toEqual([]);
  });

  test("found after the model, it is recorded and logged as already exposed", () => {
    const h = setup();
    h.q.hold(KEY, h.found({ exposed: true }));
    expect(h.rows()[0]?.exposed).toBe(1);
    expect(h.lines.some((l) => l.includes('"exposed":true'))).toBe(true);
  });
});

describe("H-64 caps: a page of fake keys can't flood the vault or the owner", () => {
  test(`one run holds at most ${MAX_HOLDS_PER_RUN}; the rest are redacted, never shown`, () => {
    const h = setup();
    const keys = Array.from({ length: MAX_HOLDS_PER_RUN + 5 }, (_, i) =>
      keyN(i),
    );
    const out = h.q.hold(keys.join("\n"), h.found());
    expect(h.rows()).toHaveLength(MAX_HOLDS_PER_RUN);
    expect(out.match(/\[redacted\]/g)).toHaveLength(5);
    for (const k of keys) expect(out).not.toContain(k);
  });

  test(`one owner has at most ${MAX_HOLDS_PER_USER} pending, across runs; resolving one frees a slot`, () => {
    const h = setup();
    for (let i = 0; i < MAX_HOLDS_PER_USER; i++) {
      h.q.hold(keyN(i), h.found({ runId: newId("run") as RunId }));
    }
    const late = h.q.hold(keyN(99), h.found({ runId: newId("run") as RunId }));
    expect(late).toBe("[redacted]");
    const first = h.rows()[0]?.id as string;
    h.call(h.alice.user.id, "secret.discard", { quarantineId: first });
    expect(
      h.q.hold(keyN(100), h.found({ runId: newId("run") as RunId })),
    ).toMatch(HELD);
  });
});

describe("H-64 a source is scrubbed before it is stored or sent (INV-07)", () => {
  const sourceOf = (h: ReturnType<typeof setup>) =>
    h.quarantined().at(-1)?.q.source;

  test("a file path holding a key keeps the path, not the key", () => {
    const h = setup();
    h.q.hold(
      keyN(1),
      h.found({
        source: {
          kind: "file",
          deviceId: h.alice.device.id,
          path: `/home/a/${keyN(2)}.txt`,
        },
      }),
    );
    expect(sourceOf(h)).toEqual({
      kind: "file",
      deviceId: h.alice.device.id,
      path: "/home/a/[redacted].txt",
    });
  });

  test("a URL loses userinfo, query and fragment; a token in its path cuts it to the origin", () => {
    const h = setup();
    h.q.hold(
      keyN(1),
      h.found({
        source: { kind: "url", url: "https://u:p@example.com/a/b?key=1#x" },
      }),
    );
    expect(sourceOf(h)).toEqual({
      kind: "url",
      url: "https://example.com/a/b",
    });
    h.q.hold(
      keyN(2),
      h.found({
        source: {
          kind: "url",
          url: `https://api.example.com/hook/${keyN(3)}/x`,
        },
      }),
    );
    expect(sourceOf(h)).toEqual({
      kind: "url",
      url: "https://api.example.com/",
    });
  });
});

describe("H-64 secret.keep and secret.discard", () => {
  const holdOne = (
    h: ReturnType<typeof setup>,
    more: Partial<HoldContext> = {},
  ) => {
    const out = h.q.hold(KEY, h.found(more));
    return out.match(HELD)?.[1] as string;
  };
  const use = { kind: "http", host: "api.openai.com" };

  test("keep moves the value into the owner's secrets, bound to the hold's bot and the use picked", () => {
    const h = setup();
    const id = holdOne(h);
    const ref = h.rows()[0]?.vault_ref as string;
    expect(
      h.call(h.alice.user.id, "secret.keep", {
        quarantineId: id,
        use,
        label: "work key",
      }),
    ).toEqual({ status: "kept" });
    expect(h.vault.get(h.alice.user.id, ref)).toBeNull();
    const kept = h.storage.db
      .query<
        { id: string; bot_id: string; label: string; binding: string },
        []
      >("SELECT id, bot_id, label, binding FROM user_secrets")
      .all();
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({
      bot_id: h.alice.bot.id,
      label: "work key",
    });
    expect(JSON.parse(kept[0]?.binding ?? "")).toEqual(use);
    const kinds = h.storage.db
      .query<{ kind: string }, []>("SELECT kind FROM vault_entries")
      .all();
    expect(kinds).toEqual([{ kind: USER_SECRET_KIND }]);
    expect(h.vault.get(h.alice.user.id, kept[0]?.id ?? "")).toBe(KEY);
    const [resolved] = h.quarantined("secret.quarantineResolved");
    expect(resolved?.q.status).toBe("kept");
    // A second answer changes nothing.
    expect(
      h.call(h.alice.user.id, "secret.discard", { quarantineId: id }),
    ).toEqual({
      status: "kept",
    });
  });

  test("a hold with no bot can't be kept (Conflict), only discarded", () => {
    const h = setup();
    const id = holdOne(h, { botId: undefined });
    expect(() =>
      h.call(h.alice.user.id, "secret.keep", { quarantineId: id, use }),
    ).toThrow(expect.objectContaining({ code: ErrorCode.Conflict }));
    expect(
      h.call(h.alice.user.id, "secret.discard", { quarantineId: id }),
    ).toEqual({
      status: "discarded",
    });
  });

  test("discard deletes the value; the placeholder in the text stays", () => {
    const h = setup();
    const id = holdOne(h);
    const ref = h.rows()[0]?.vault_ref as string;
    expect(
      h.call(h.alice.user.id, "secret.discard", { quarantineId: id }),
    ).toEqual({
      status: "discarded",
    });
    expect(h.vault.get(h.alice.user.id, ref)).toBeNull();
    expect(h.rows()[0]?.status).toBe("discarded");
  });

  test("someone else's hold reads as missing, and stays held", () => {
    const h = setup();
    const id = holdOne(h);
    for (const method of ["secret.keep", "secret.discard"]) {
      let err: unknown;
      try {
        h.call(h.bob.user.id, method, { quarantineId: id, use });
      } catch (e) {
        err = e;
      }
      expect(err instanceof RpcError && err.code).toBe(ErrorCode.NotFound);
    }
    expect(h.rows()[0]?.status).toBe("pending");
  });

  test("the hold is the device owner's when they own the source: only they may answer", () => {
    const h = setup();
    const id = holdOne(h, {
      ownerId: h.bob.user.id,
      botId: h.alice.bot.id as BotId,
    });
    expect(h.quarantined()[0]?.userId).toBe(h.bob.user.id);
    expect(() =>
      h.call(h.alice.user.id, "secret.discard", { quarantineId: id }),
    ).toThrow();
    expect(
      h.call(h.bob.user.id, "secret.discard", { quarantineId: id }),
    ).toEqual({
      status: "discarded",
    });
  });
});

describe("H-64 expiry: an unanswered hold leaves the vault", () => {
  test("the sweep deletes the value, marks it expired and tells the owner", () => {
    const h = setup();
    h.q.hold(KEY, h.found());
    const ref = h.rows()[0]?.vault_ref as string;
    h.advance(QUARANTINE_TTL_MS - 1);
    expect(h.q.sweep()).toBe(0);
    h.advance(1);
    expect(h.q.sweep()).toBe(1);
    expect(h.vault.get(h.alice.user.id, ref)).toBeNull();
    expect(h.rows()[0]?.status).toBe("expired");
    expect(h.quarantined("secret.quarantineResolved")[0]?.q.status).toBe(
      "expired",
    );
  });

  test("keeping a hold past its expiry answers expired and keeps nothing", () => {
    const h = setup();
    const id = h.q.hold(KEY, h.found()).match(HELD)?.[1];
    h.advance(QUARANTINE_TTL_MS);
    expect(
      h.call(h.alice.user.id, "secret.keep", {
        quarantineId: id,
        use: { kind: "http", host: "api.openai.com" },
      }),
    ).toEqual({ status: "expired" });
    expect(h.storage.db.query("SELECT 1 FROM user_secrets").all()).toEqual([]);
  });
});

describe("H-66 a find records its place, under the find's owner", () => {
  const read = (deviceId: DeviceId, path = "~/.env") => ({
    kind: "file" as const,
    deviceId,
    path,
  });

  test("a value the vault already has still marks the place; a place found again keeps one row, newer date", () => {
    const h = setup();
    const source = read(h.alice.device.id);
    h.q.hold(KEY, h.found({ source }));
    h.advance(1000);
    // Held above, so now `[redacted]` by the known-secret scrub, not held twice.
    expect(h.q.hold(KEY, h.found({ source }))).toBe("[redacted]");
    const listed = h.call(h.alice.user.id, "secret.sources", {}) as unknown as {
      sources: { source: unknown; foundAt: number }[];
    };
    expect(listed.sources).toEqual([
      expect.objectContaining({ source, foundAt: T0 + 1000 }),
    ]);
  });

  test("on a shared device the owner's record makes the member's call match; another user's own finds don't", () => {
    const h = setup();
    const bobsPc = h.bob.device;
    h.q.hold(KEY, h.found({ ownerId: h.bob.user.id, source: read(bobsPc.id) }));
    const reach = (userId: UserId, device: typeof bobsPc) =>
      h.q.recordedAt(
        {
          userId,
          tool: { name: "files_read" },
          args: { path: "./.env" },
          deviceId: device.id,
        },
        device,
      );
    expect(reach(h.alice.user.id, bobsPc)).toBe(T0);
    expect(reach(h.bob.user.id, bobsPc)).toBe(T0);

    // A page Alice's own run read is hers: Bob fetching it on the Hub matches nothing.
    const url = "https://a.example/keys";
    h.q.hold(keyN(1), h.found({ source: { kind: "url", url } }));
    const fetch = (userId: UserId) =>
      h.q.recordedAt(
        {
          userId,
          tool: { name: "web_fetch" },
          args: { url },
          deviceId: undefined,
        },
        null,
      );
    expect(fetch(h.alice.user.id)).toBe(T0);
    expect(fetch(h.bob.user.id)).toBeNull();
  });

  test(`one run adds at most ${MAX_SOURCES_PER_RUN} new URL places; the rest are not recorded`, () => {
    const h = setup();
    const total = MAX_SOURCES_PER_RUN + 5;
    for (let n = 0; n < total; n++) {
      h.advance(1000);
      h.q.hold(
        keyN(n),
        h.found({ source: { kind: "url", url: `https://a.example/${n}` } }),
      );
    }
    const kept = h.storage.db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM secret_sources")
      .get()?.n;
    expect(kept).toBe(MAX_SOURCES_PER_RUN);
    const listed = h.call(h.alice.user.id, "secret.sources", {}) as unknown as {
      sources: { source: { url: string } }[];
    };
    expect(listed.sources).toHaveLength(MAX_SOURCES_PER_RUN);
    // The run's first places stay; the ones past the cap are never recorded.
    expect(listed.sources[0]?.source.url).toBe(
      `https://a.example/${MAX_SOURCES_PER_RUN - 1}`,
    );
    expect(JSON.stringify(listed.sources)).not.toContain(
      `https://a.example/${MAX_SOURCES_PER_RUN}`,
    );
  });

  test("a place once recorded is not evicted by later runs (H-66 review 1)", () => {
    const h = setup();
    const file = read(h.alice.device.id, "~/.aws/credentials");
    h.q.hold(KEY, h.found({ source: file }));
    // More than LIMITS.list fake pages, in runs of MAX_SOURCES_PER_RUN each.
    for (let n = 0; n < LIMITS.list + 10; n++) {
      h.q.hold(keyN(n), {
        ownerId: h.alice.user.id,
        runId: newId("run") as RunId,
        botId: h.alice.bot.id,
        source: { kind: "url", url: `https://a.example/${n}` },
      });
    }
    const reach = h.q.recordedAt(
      {
        userId: h.alice.user.id,
        tool: { name: "files_read" },
        args: { path: "~/.aws/credentials" },
        deviceId: h.alice.device.id,
      },
      h.alice.device,
    );
    expect(reach).toBe(T0);
  });

  test("the same file spelled `~`, `./` or an absolute path is one row", () => {
    const h = setup();
    h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
      info: {
        os: "linux",
        arch: "x64",
        hostname: "pc",
        username: "alice",
        homeDir: "/home/alice",
        shells: [],
        tools: [],
        nodeVersion: "1",
      },
    });
    for (const [n, path] of [
      "~/.env",
      "./.env",
      ".env",
      "/home/alice/.env",
    ].entries()) {
      h.advance(1000);
      h.q.hold(
        keyN(n),
        h.found({
          source: { kind: "file", deviceId: h.alice.device.id, path },
        }),
      );
    }
    expect(
      h.storage.db
        .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM secret_sources")
        .get()?.n,
    ).toBe(1);
  });
});

describe("deduplication and bulk discardAll", () => {
  test("repeating an already-pending value across a fresh logger reuses the existing hold instead of spamming duplicates", () => {
    const h = setup();
    const first = h.q.hold("DB_PASSWORD=hunter2hunter2", h.found());
    const id = first.match(
      /\[secret held: DB password, (q_[A-Za-z0-9]+)\]/,
    )?.[1];
    expect(id).toBeDefined();
    expect(h.rows()).toHaveLength(1);

    // Simulate a Hub restart where the in-memory logger does not yet know the quarantined value.
    const freshLogger = captureLogs().logger;
    const restarted = createQuarantine({
      db: h.storage.db,
      vault: h.vault,
      stream: h.stream,
      logger: freshLogger,
      now: () => T0 + 1000,
    });
    const second = restarted.hold("DB_PASSWORD=hunter2hunter2", h.found());
    expect(second).toBe(first);
    expect(h.rows()).toHaveLength(1);
    expect(h.quarantined("secret.quarantined")).toHaveLength(1);
  });

  test("secret.discardAll clears all pending holds of the caller, emits resolved events, and leaves other users alone", () => {
    const h = setup();
    h.q.hold(`${keyN(1)} and ${keyN(2)}`, h.found());
    h.q.hold(
      keyN(3),
      h.found({
        ownerId: h.bob.user.id,
        botId: h.bob.bot.id,
        runId: h.bob.run.id,
      }),
    );
    expect(
      h
        .rows()
        .filter((r) => r.user_id === h.alice.user.id && r.status === "pending"),
    ).toHaveLength(2);

    const res = h.call(h.alice.user.id, "secret.discardAll", {});
    expect(res).toEqual({ discarded: 2 });
    expect(
      h
        .rows()
        .filter((r) => r.user_id === h.alice.user.id && r.status === "pending"),
    ).toHaveLength(0);
    expect(
      h
        .rows()
        .filter((r) => r.user_id === h.bob.user.id && r.status === "pending"),
    ).toHaveLength(1);
    expect(
      h
        .quarantined("secret.quarantineResolved")
        .filter(
          (e) => e.userId === h.alice.user.id && e.q.status === "discarded",
        ),
    ).toHaveLength(2);
  });

  test("already-saved Vault secrets (including 8–15 char passwords after simulated restart) redact with 0 duplicate holds", () => {
    const h = setup();
    const shortPw = "S3cur3Pass99"; // 12 chars (8-15 char password)
    const savedApiKey = `sk-${"Z9y8X7w6".repeat(5)}`;
    const savedUserSecret = "usrSec_9876543210abc";
    const savedProviderKey = `gsk_${"P9q8R7s6".repeat(5)}`;

    // Seed saved secrets directly in the owner's vault across all three saved kinds.
    h.vault.put(
      h.alice.user.id,
      "vault_item",
      JSON.stringify({
        type: "login",
        username: "alice",
        password: shortPw,
      }),
    );
    h.vault.put(
      h.alice.user.id,
      "vault_item",
      JSON.stringify({ type: "api_key", key: savedApiKey }),
    );
    h.vault.put(h.alice.user.id, USER_SECRET_KIND, savedUserSecret);
    h.vault.put(h.alice.user.id, "provider_api_key", savedProviderKey);

    // Simulate a Hub restart with a brand-new logger that has not cached these values in memory.
    const freshLogger = captureLogs().logger;
    const restarted = createQuarantine({
      db: h.storage.db,
      vault: h.vault,
      stream: h.stream,
      logger: freshLogger,
      now: () => T0 + 2000,
    });

    const out1 = restarted.hold(`DB_PASSWORD=${shortPw}`, h.found());
    const out2 = restarted.hold(`key=${savedApiKey}`, h.found());
    const out3 = restarted.hold(`SERVICE_TOKEN=${savedUserSecret}`, h.found());
    const out4 = restarted.hold(`GROQ=${savedProviderKey}`, h.found());

    expect(out1).toBe("DB_PASSWORD=[redacted]");
    expect(out2).toBe("key=[redacted]");
    expect(out3).toBe("SERVICE_TOKEN=[redacted]");
    expect(out4).toBe("GROQ=[redacted]");
    expect(h.rows()).toHaveLength(0);
    expect(h.quarantined("secret.quarantined")).toHaveLength(0);

    // Another user's vault must NOT deduplicate against Alice's saved secrets (tenant isolation).
    const bobOut = restarted.hold(
      `DB_PASSWORD=${shortPw}`,
      h.found({
        ownerId: h.bob.user.id,
        botId: h.bob.bot.id,
        runId: h.bob.run.id,
      }),
    );
    expect(bobOut).toMatch(/^DB_PASSWORD=\[secret held: DB password, q_/);
    expect(h.rows()).toHaveLength(1);
    expect(h.rows()[0]?.user_id).toBe(h.bob.user.id);
  });

  test("MEDIUM 5: vault dedupe inspects only exact secret fields (never usernames/notes/trimmed variants) and scales past 100 entries", () => {
    const h = setup();
    // Seed 115 vault items; the 115th holds the target password so any LIMIT 100 would miss it.
    for (let i = 0; i < 114; i++) {
      h.vault.put(
        h.alice.user.id,
        "vault_item",
        JSON.stringify({
          type: "api_key",
          key: `k_filler_${String(i).padStart(4, "0")}_xyz`,
        }),
      );
    }
    const targetPw = "PastLimit100Pw!";
    h.vault.put(
      h.alice.user.id,
      "vault_item",
      JSON.stringify({
        type: "login",
        username: "alice_login_9999",
        password: targetPw,
        note: "note_secret_value_8888",
      }),
    );
    // Saved password with trailing space must NOT suppress a distinct trimmed value.
    h.vault.put(
      h.alice.user.id,
      "vault_item",
      JSON.stringify({
        type: "login",
        username: "padded_user",
        password: "TrimCheck9999 ",
      }),
    );

    const freshLogger = captureLogs().logger;
    const restarted = createQuarantine({
      db: h.storage.db,
      vault: h.vault,
      stream: h.stream,
      logger: freshLogger,
      now: () => T0 + 3000,
    });

    // Entry #115 is still deduped (no LIMIT 100 cutoff).
    expect(restarted.hold(`DB_PASSWORD=${targetPw}`, h.found())).toBe(
      "DB_PASSWORD=[redacted]",
    );
    expect(h.rows()).toHaveLength(0);

    // Non-secret fields (`username`, `note`) must NEVER suppress holding a credential.
    const userOut = restarted.hold("DB_PASSWORD=alice_login_9999", h.found());
    expect(userOut).toMatch(/^DB_PASSWORD=\[secret held: DB password, q_/);
    const noteOut = restarted.hold(
      "DB_PASSWORD=note_secret_value_8888",
      h.found(),
    );
    expect(noteOut).toMatch(/^DB_PASSWORD=\[secret held: DB password, q_/);

    // Trimmed variant must NOT match a saved untrimmed password (`"TrimCheck9999 "`).
    const trimOut = restarted.hold("DB_PASSWORD=TrimCheck9999", h.found());
    expect(trimOut).toMatch(/^DB_PASSWORD=\[secret held: DB password, q_/);
    expect(h.rows()).toHaveLength(3);
  });
});

describe("defensive redaction vs user-facing Held Secrets & enriched context", () => {
  test("test/fixture/example files still redact every secret without creating Held Secret cards or recording secret sources", () => {
    const h = setup();
    const paths = [
      "/home/sarel/BokyBot/packages/hub/src/wire/client-bootstrap.test.ts",
      "/repo/src/auth.spec.tsx",
      "/repo/__tests__/vault.ts",
      "/repo/.env.example",
    ];
    for (const path of paths) {
      expect(isTestOrExamplePath(path)).toBe(true);
      const out = h.q.hold(
        `authorization: "Bearer ${"aB3dE5fG7hI9jK1lM3nO5pQ7rS"}"; key=${KEY}`,
        h.found({
          source: { kind: "file", deviceId: h.alice.device.id, path },
        }),
      );
      expect(out).not.toContain(KEY);
      expect(out).not.toContain("aB3dE5fG7hI9jK1lM3nO5pQ7rS");
      expect(out).toContain("[redacted]");
    }
    expect(h.rows()).toHaveLength(0);
    expect(h.quarantined("secret.quarantined")).toHaveLength(0);
    const sources = h.call(
      h.alice.user.id,
      "secret.sources",
      {},
    ) as unknown as {
      sources: unknown[];
    };
    expect(sources.sources).toHaveLength(0);
  });

  test("grep lines from test files, unit-test assertions, generic code snippets, and runtime_other JSON blobs redact-only", () => {
    const h = setup();
    const grepLine = `packages/hub/src/vault-items/service.test.ts:837:    h.quarantine.hold("found ${KEY} in a page", {`;
    const outGrep = h.q.hold(
      grepLine,
      h.found({
        source: { kind: "tool", tool: "shell", deviceId: h.alice.device.id },
      }),
    );
    expect(outGrep).not.toContain(KEY);
    expect(outGrep).toContain("[redacted]");

    const codeSnippet =
      'JSON.stringify({ apiKey: "mock_key_value_99887766" }), expect(res).toBe(200);';
    const outCode = h.q.hold(
      codeSnippet,
      h.found({
        source: { kind: "tool", tool: "shell", deviceId: h.alice.device.id },
      }),
    );
    expect(outCode).not.toContain("mock_key_value_99887766");
    expect(outCode).toContain("[redacted]");

    const runtimeGeneric = "CUSTOM_SECRET=untrusted_runtime_val_9988";
    const outRuntimeGeneric = h.q.hold(
      runtimeGeneric,
      h.found({
        source: { kind: "tool", tool: "runtime_other" },
        exposed: true,
      }),
    );
    expect(outRuntimeGeneric).toBe("CUSTOM_SECRET=[redacted]");

    const runtimeBlob = JSON.stringify({
      status: "ok",
      output: `line1\nkey ${KEY}`,
    });
    const outRuntimeBlob = h.q.hold(
      runtimeBlob,
      h.found({
        source: { kind: "tool", tool: "runtime_other" },
        exposed: true,
      }),
    );
    expect(outRuntimeBlob).not.toContain(KEY);
    expect(outRuntimeBlob).toContain("[redacted]");

    expect(h.rows()).toHaveLength(0);
    expect(h.quarantined("secret.quarantined")).toHaveLength(0);
  });

  test("dismissing a held secret suppresses re-holding the same value while still redacting it", () => {
    const h = setup();
    const first = h.q.hold(`OPENAI_API_KEY=${KEY}`, h.found());
    const id = first.match(HELD)?.[1];
    expect(id).toBeDefined();
    expect(h.rows()).toHaveLength(1);

    h.call(h.alice.user.id, "secret.discard", { quarantineId: id });
    const again = h.q.hold(`OPENAI_API_KEY=${KEY}`, h.found());
    expect(again).toBe("OPENAI_API_KEY=[redacted]");
    expect(h.rows()).toHaveLength(1);
    expect(h.quarantined("secret.quarantined")).toHaveLength(1);
  });

  test("enriches owner holds with scrubbed conversationId, contextTitle, and sourceDetail while omitting them for other tenants", () => {
    const h = setup();
    h.storage.conversations.update(h.alice.user.id, h.alice.conversation.id, {
      title: `Stripe setup with ${KEY}`,
    });
    const out = h.q.hold(
      `STRIPE_KEY=${KEY}`,
      h.found({
        conversationId: h.alice.conversation.id,
        sourceDetail: `cat ~/.env ${KEY}`,
        source: { kind: "tool", tool: "shell", deviceId: h.alice.device.id },
      }),
    );
    expect(out).toMatch(HELD);
    const ev = h.quarantined("secret.quarantined").at(-1)?.q;
    expect(ev?.conversationId).toBe(h.alice.conversation.id);
    expect(ev?.contextTitle).toBe("Stripe setup with [redacted]");
    expect(ev?.sourceDetail).toBe("cat ~/.env [redacted]");
    expect(JSON.stringify(ev)).not.toContain(KEY);
  });

  test("safeCommandHint extracts only safe executable/subcommand heads without flags or secrets", () => {
    expect(safeCommandHint("cat ~/.env | grep KEY")).toBe("cat ~/.env");
    expect(safeCommandHint("FOO=secret123456 /usr/bin/git grep foo")).toBe(
      "git grep",
    );
    expect(
      safeCommandHint("curl -H 'Authorization: Bearer secret' https://x"),
    ).toBe("curl");
    expect(safeCommandHint("tool sk-AbCdEfGhIjKlMnOpQrStUvWxYz012345")).toBe(
      "tool",
    );
  });
});
