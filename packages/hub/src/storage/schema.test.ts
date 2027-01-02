import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { newId } from "@bokybot/protocol";
import {
  ARGS_HASH,
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import { isConstraintError } from "./errors.ts";
import { MIGRATIONS } from "./migrations.ts";

const OWN_TABLES = [
  "users",
  "devices",
  "device_shares",
  "providers",
  "model_presets",
  "bots",
  "conversations",
  "conversation_participant_bots",
  "messages",
  "runs",
  "trace_steps",
  "approvals",
  "bot_permission_grants",
  "event_seq",
  "events",
  "audit_log",
  "memories",
  "vault_entries",
  "vault_items",
  "tasks",
];

interface Col {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
}
interface Fk {
  id: number;
  table: string;
  from: string;
  to: string;
  on_delete: string;
}

const tableNames = (db: Database): string[] =>
  (
    db
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[]
  ).map((r) => r.name);

const columns = (db: Database, table: string): Col[] =>
  db.query(`SELECT * FROM pragma_table_info('${table}')`).all() as Col[];

/** Foreign keys of a table, grouped: one entry per constraint with its column lists. */
function fks(db: Database, table: string) {
  const rows = db
    .query(`SELECT * FROM pragma_foreign_key_list('${table}') ORDER BY id, seq`)
    .all() as Fk[];
  const byId = new Map<
    number,
    { table: string; from: string[]; to: string[]; onDelete: string }
  >();
  for (const r of rows) {
    const e = byId.get(r.id) ?? {
      table: r.table,
      from: [],
      to: [],
      onDelete: r.on_delete,
    };
    e.from.push(r.from);
    e.to.push(r.to);
    byId.set(r.id, e);
  }
  return [...byId.values()];
}

/** Column lists of every index on a table (including primary key and unique indexes). */
function indexes(db: Database, table: string): string[][] {
  const list = db
    .query(`SELECT name FROM pragma_index_list('${table}')`)
    .all() as { name: string }[];
  return list.map((i) =>
    (
      db
        .query(`SELECT name FROM pragma_index_info('${i.name}') ORDER BY seqno`)
        .all() as { name: string }[]
    ).map((c) => c.name),
  );
}

const run = (
  db: Database,
  sql: string,
  ...params: (string | number | null)[]
) => db.query(sql).run(...params);

describe("tables", () => {
  test("the migrations create every table the Hub owns (P-02 entities, the event log, the audit log, memory, the vault)", () => {
    const { db } = memoryStorage();
    const names = tableNames(db);
    for (const t of [...OWN_TABLES, "schema_migrations"]) {
      expect(names).toContain(t);
    }
  });

  test("the schema is internally consistent (foreign_key_check and integrity_check)", () => {
    const s = memoryStorage();
    seedTenant(s, "alice", "owner");
    seedTenant(s, "bob");
    expect(s.db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(s.db.query("PRAGMA integrity_check").get()).toEqual({
      integrity_check: "ok",
    });
  });

  test("conversations has no was_group column: owner-read has no group-based hiding (owner decision 2026-10-14)", () => {
    const { db } = memoryStorage();
    expect(columns(db, "conversations").map((c) => c.name)).not.toContain(
      "was_group",
    );
    // rvapi 90 #5: v32 never adds it, so main has no add-then-drop pair to carry.
    expect(MIGRATIONS.some((m) => m.sql.includes("was_group"))).toBe(false);
  });
});

describe("every user-owned table", () => {
  const { db } = memoryStorage();
  const owned = tableNames(db).filter((t) =>
    columns(db, t).some((c) => c.name === "user_id"),
  );

  test("includes all the entity tables", () => {
    for (const t of OWN_TABLES.filter((t) => t !== "users")) {
      expect(owned).toContain(t);
    }
  });

  for (const table of owned) {
    describe(table, () => {
      test("has user_id NOT NULL", () => {
        const col = columns(db, table).find((c) => c.name === "user_id");
        expect(col?.notnull ?? 0).toBe(1);
      });

      test("has a foreign key from user_id to users(id)", () => {
        const direct = fks(db, table).find(
          (f) =>
            f.table === "users" &&
            f.from.length === 1 &&
            f.from[0] === "user_id" &&
            f.to[0] === "id",
        );
        expect(direct).toBeDefined();
      });

      test("has an index that starts with user_id", () => {
        expect(indexes(db, table).some((cols) => cols[0] === "user_id")).toBe(
          true,
        );
      });
    });
  }
});

describe("child rows are tied to their parent's user by composite foreign keys (PR-30)", () => {
  const { db } = memoryStorage();
  const composite: [string, string[], string][] = [
    ["device_shares", ["device_id", "user_id"], "devices"],
    ["device_pending_updates", ["device_id", "user_id"], "devices"],
    ["messages", ["conversation_id", "user_id"], "conversations"],
    [
      "conversation_participant_bots",
      ["conversation_id", "user_id"],
      "conversations",
    ],
    ["runs", ["conversation_id", "user_id"], "conversations"],
    ["trace_steps", ["run_id", "conversation_id", "user_id"], "runs"],
    ["approvals", ["run_id", "conversation_id", "user_id"], "runs"],
    ["bot_permission_grants", ["conversation_id", "user_id"], "conversations"],
    ["tasks", ["conversation_id", "user_id"], "conversations"],
  ];
  for (const [table, from, parent] of composite) {
    test(`${table} -> ${parent}`, () => {
      const fk = fks(db, table).find((f) => f.table === parent);
      expect([...(fk?.from ?? [])].sort()).toEqual([...from].sort());
      expect(fk?.onDelete).toBe("CASCADE");
    });
  }
});

describe("the event log", () => {
  test("is indexed by (user_id, seq), uniquely", () => {
    const { db } = memoryStorage();
    expect(indexes(db, "events")).toContainEqual(["user_id", "seq"]);
    const s = memoryStorage();
    const t = seedTenant(s, "alice");
    expect(() =>
      run(
        s.db,
        "INSERT INTO events (user_id, seq, ts, type, data) VALUES (?, ?, ?, 'x', '{}')",
        t.user.id,
        t.event.seq,
        T0,
      ),
    ).toThrow(/UNIQUE|PRIMARY KEY/);
  });

  test("seq must be positive", () => {
    const s = memoryStorage();
    const t = seedTenant(s, "alice");
    expect(() =>
      run(
        s.db,
        "INSERT INTO events (user_id, seq, ts, type, data) VALUES (?, 0, ?, 'x', '{}')",
        t.user.id,
        T0,
      ),
    ).toThrow(/CHECK/);
  });
});

describe("no secrets in the schema", () => {
  const SECRETISH =
    /secret|token|password|passwd|passphrase|api_?key|private_?key|credential|cookie|bearer|session_?id/i;
  // The one legitimate reference. Raw secrets belong in the vault (H-15): its table,
  // `vault_entries`, holds only nonces and ciphertext, so it needs no entry here.
  const ALLOWED = new Set([
    "providers.secret_ref",
    // H-18: counts of model tokens. STRICT INTEGER columns, which can't hold a string.
    "llm_usage.input_tokens",
    "llm_usage.output_tokens",
    "llm_budgets.daily_tokens",
    // Shared brains: a recipient's model token counts, STRICT INTEGER too.
    "brain_spend_ledger.input_tokens",
    "brain_spend_ledger.output_tokens",
    "brain_spend_ledger.cached_input_tokens",
    // SV-02: 0/1 flags saying an item HAS a username, password or MFA. The values are in
    // `vault_entries`; a STRICT INTEGER 0/1 column can't hold one.
    "vault_items.has_password",
    // CN-01b: the OAuth token *endpoint* is a URL, not a token. The tokens themselves are
    // in `vault_entries` under the connector's `oauth_ref`; these are TEXT URLs the
    // discovery read and every request is checked against.
    "mcp_connectors.oauth_token_endpoint",
    "mcp_oauth_pending.token_endpoint",
    // Static confidential OAuth client secret vault references (`vlt_…`). The secret itself
    // is AES-256-GCM encrypted in `vault_entries`, never stored in plaintext.
    "mcp_connectors.oauth_client_secret_ref",
    "mcp_oauth_pending.client_secret_ref",
    "user_google_oauth_clients.client_secret_ref",
    // External Bot Bridge: the bearer token's SHA-256 digest and its first characters for
    // display (neither authenticates), and a vault ref to the sealed webhook secret.
    "external_apps.token_hash",
    "external_apps.token_prefix",
    "external_apps.webhook_secret_enc",
    // Boolean 0/1 flag enforcing password change on first sign-in; never stores a password.
    "accounts.must_change_password",
    // Nullable 0/1 subscription mode flag for Vercel AI Gateway Token Pass; never stores a token.
    "providers.token_pass",
  ]);

  test("no column of any table can hold a raw secret", () => {
    const { db } = memoryStorage();
    const offenders: string[] = [];
    for (const table of tableNames(db)) {
      for (const col of columns(db, table)) {
        const id = `${table}.${col.name}`;
        if (SECRETISH.test(col.name) && !ALLOWED.has(id)) offenders.push(id);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("providers store only a secretRef", () => {
    const { db } = memoryStorage();
    expect(columns(db, "providers").map((c) => c.name)).toEqual([
      "id",
      "user_id",
      "kind",
      "name",
      "base_url",
      "auth",
      "secret_ref",
      "models",
      "enabled",
      "created_at",
      "private_host",
      // H-17: which subscription the tokens behind secret_ref belong to; not a secret.
      "subscription",
      "model_filter",
      "token_pass",
    ]);
  });

  test("a raw key smuggled into a provider is dropped, not stored", () => {
    const s = memoryStorage();
    const t = seedTenant(s, "alice");
    const canary = "sk-CANARY-do-not-store-0123456789";
    const input = {
      id: newId("provider"),
      scope: "user",
      kind: "openai-compatible",
      name: "p",
      auth: "api_key",
      secretRef: "vault:p",
      apiKey: canary,
      token: canary,
      models: [],
      enabled: true,
      createdAt: T0,
    };
    s.providers.create(t.user.id, input as never);
    const dump = Buffer.from(s.db.serialize());
    expect(dump.includes(canary)).toBe(false);
    expect(dump.includes("vault:p")).toBe(true);
  });
});

describe("secure defaults come from the protocol, not the database", () => {
  test("no table in this schema declares a column DEFAULT", () => {
    const { db } = memoryStorage();
    const withDefaults: string[] = [];
    for (const table of OWN_TABLES) {
      for (const col of columns(db, table)) {
        if (col.dflt_value !== null) withDefaults.push(`${table}.${col.name}`);
      }
    }
    expect(withDefaults).toEqual([]);
  });

  test("a raw insert can't rely on a database default for policy, visibility or taint", () => {
    const s = memoryStorage();
    const t = seedTenant(s, "alice");
    expect(() =>
      run(
        s.db,
        "INSERT INTO devices (id, user_id, name, kind, status, created_at) VALUES (?, ?, 'd', 'server', 'offline', 1)",
        newId("device"),
        t.user.id,
      ),
    ).toThrow(/NOT NULL.*policy/);
    expect(() =>
      run(
        s.db,
        "INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, created_at, updated_at) VALUES (?, ?, 'b', 'a', 'i', '[]', '[]', '\"all\"', 1, 1)",
        newId("bot"),
        t.user.id,
      ),
    ).toThrow(/NOT NULL.*visibility/);
    expect(() =>
      run(
        s.db,
        "INSERT INTO runs (id, user_id, conversation_id, bot_id, status, trigger_kind, started_at) VALUES (?, ?, ?, ?, 'running', 'user', 1)",
        newId("run"),
        t.user.id,
        t.conversation.id,
        t.bot.id,
      ),
    ).toThrow(/NOT NULL.*tainted/);
  });
});

describe("integrity checks in the schema", () => {
  test("JSON columns must hold valid JSON", () => {
    const s = memoryStorage();
    const t = seedTenant(s, "alice");
    expect(() =>
      run(
        s.db,
        "UPDATE devices SET policy = '{oops' WHERE id = ?",
        t.device.id,
      ),
    ).toThrow(/CHECK/);
    expect(() =>
      run(s.db, "UPDATE bots SET tools = 'nope' WHERE id = ?", t.bot.id),
    ).toThrow(/CHECK/);
  });

  test("tables are STRICT: a wrongly typed value is refused", () => {
    const s = memoryStorage();
    const t = seedTenant(s, "alice");
    expect(() =>
      run(
        s.db,
        "UPDATE conversations SET updated_at = 'yesterday' WHERE id = ?",
        t.conversation.id,
      ),
    ).toThrow(/cannot store TEXT value in INTEGER column/);
  });

  test("booleans are 0 or 1", () => {
    const s = memoryStorage();
    const t = seedTenant(s, "alice");
    expect(() =>
      run(s.db, "UPDATE runs SET tainted = 2 WHERE id = ?", t.run.id),
    ).toThrow(/CHECK/);
  });

  test("a named model's temperature and thinking budget stay in range", () => {
    const s = memoryStorage();
    const t = seedTenant(s, "alice");
    const insert = (temperature: number | null, budget: number | null) =>
      run(
        s.db,
        `INSERT INTO model_presets
           (id, user_id, scope, name, provider_id, model, temperature, thinking_budget, created_at)
         VALUES (?, ?, 'user', 'p', ?, 'm1', ?, ?, ?)`,
        newId("modelPreset"),
        t.user.id,
        t.provider.id,
        temperature,
        budget,
        T0,
      );
    expect(() => insert(3, null)).toThrow(/CHECK/);
    expect(() => insert(-1, null)).toThrow(/CHECK/);
    expect(() => insert(null, 0)).toThrow(/CHECK/);
    expect(() => insert(null, 100_001)).toThrow(/CHECK/);
    expect(() => insert(0, 100_000)).not.toThrow();
  });
});

describe("foreign keys are enforced", () => {
  const ids = () => {
    const s = memoryStorage();
    return { s, a: seedTenant(s, "alice", "owner"), b: seedTenant(s, "bob") };
  };
  const msg = (
    s: ReturnType<typeof memoryStorage>,
    user: string,
    conv: string,
  ) =>
    run(
      s.db,
      "INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, created_at) VALUES (?, ?, ?, 'user', 'hi', 1, 1)",
      newId("message"),
      user,
      conv,
    );

  test("a row for a user who doesn't exist is refused", () => {
    const { s, a } = ids();
    expect(() => msg(s, newId("user"), a.conversation.id)).toThrow(
      /FOREIGN KEY/,
    );
    expect(() =>
      run(
        s.db,
        "INSERT INTO devices (id, user_id, name, kind, status, policy, created_at) VALUES (?, ?, 'd', 'server', 'offline', '{}', 1)",
        newId("device"),
        newId("user"),
      ),
    ).toThrow(/FOREIGN KEY/);
  });

  test("a message for a conversation that doesn't exist is refused", () => {
    const { s, a } = ids();
    expect(() => msg(s, a.user.id, newId("conversation"))).toThrow(
      /FOREIGN KEY/,
    );
  });

  test("a message in another user's conversation is refused, even with a real user id", () => {
    const { s, a, b } = ids();
    expect(() => msg(s, a.user.id, b.conversation.id)).toThrow(/FOREIGN KEY/);
    expect(() => msg(s, b.user.id, b.conversation.id)).not.toThrow();
  });

  test("runs, steps and approvals can't attach to another user's parent", () => {
    const { s, a, b } = ids();
    expect(() =>
      run(
        s.db,
        "INSERT INTO runs (id, user_id, conversation_id, bot_id, status, trigger_kind, tainted, taint_sources, started_at) VALUES (?, ?, ?, ?, 'running', 'user', 0, '[]', 1)",
        newId("run"),
        a.user.id,
        b.conversation.id,
        a.bot.id,
      ),
    ).toThrow(/FOREIGN KEY/);
    expect(() =>
      run(
        s.db,
        "INSERT INTO trace_steps (id, user_id, run_id, conversation_id, step_index, kind, started_at, data) VALUES (?, ?, ?, ?, 0, 'note', 1, '{}')",
        newId("traceStep"),
        a.user.id,
        b.run.id,
        b.conversation.id,
      ),
    ).toThrow(/FOREIGN KEY/);
    // Right user, but a conversation that isn't the run's own.
    expect(() =>
      run(
        s.db,
        "INSERT INTO trace_steps (id, user_id, run_id, conversation_id, step_index, kind, started_at, data) VALUES (?, ?, ?, ?, 0, 'note', 1, '{}')",
        newId("traceStep"),
        b.user.id,
        b.run.id,
        a.conversation.id,
      ),
    ).toThrow(/FOREIGN KEY/);
    expect(() =>
      run(
        s.db,
        `INSERT INTO approvals (id, user_id, run_id, conversation_id, call_id, tool, risk, summary, args, args_hash, reason, status, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, 't', 'read', 's', '{}', ?, 'policy', 'pending', 1, 2)`,
        newId("approval"),
        a.user.id,
        b.run.id,
        b.conversation.id,
        newId("toolCall"),
        ARGS_HASH,
      ),
    ).toThrow(/FOREIGN KEY/);
  });

  test("a device share must name a real user and match the device's owner", () => {
    const { s, a, b } = ids();
    const share = (owner: string, device: string, other: string) =>
      run(
        s.db,
        "INSERT INTO device_shares (user_id, device_id, shared_with_user_id) VALUES (?, ?, ?)",
        owner,
        device,
        other,
      );
    expect(() => share(a.user.id, a.device.id, newId("user"))).toThrow(
      /FOREIGN KEY/,
    );
    expect(() => share(b.user.id, a.device.id, b.user.id)).toThrow(
      /CHECK|FOREIGN KEY/,
    );
    expect(() => share(b.user.id, a.device.id, a.user.id)).toThrow(
      /FOREIGN KEY/,
    );
    expect(() => share(a.user.id, a.device.id, a.user.id)).toThrow(/CHECK/);
    expect(() => share(a.user.id, a.device.id, b.user.id)).not.toThrow();
  });

  test("a conversation or run can't use another user's personal bot", () => {
    const { s, a, b } = ids();
    const conv = (user: string, bot: string) =>
      run(
        s.db,
        "INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at) VALUES (?, ?, ?, 't', 1, 1)",
        newId("conversation"),
        user,
        bot,
      );
    expect(() => conv(a.user.id, b.bot.id)).toThrow(/not visible/);
    expect(() => conv(a.user.id, newId("bot"))).toThrow(
      /not visible|FOREIGN KEY/,
    );
    expect(() =>
      run(
        s.db,
        "INSERT INTO runs (id, user_id, conversation_id, bot_id, status, trigger_kind, tainted, taint_sources, started_at) VALUES (?, ?, ?, ?, 'running', 'user', 0, '[]', 1)",
        newId("run"),
        a.user.id,
        a.conversation.id,
        b.bot.id,
      ),
    ).toThrow(/not visible/);

    // Once the bot is shared, it works.
    s.bots.update(b.user.id, b.bot.id, {
      visibility: "shared",
      sharedWith: [a.user.id],
    });
    expect(() => conv(a.user.id, b.bot.id)).not.toThrow();
  });

  test("deleting a user removes everything they own", () => {
    const { s, a, b } = ids();
    run(s.db, "DELETE FROM users WHERE id = ?", b.user.id);
    for (const table of OWN_TABLES.filter(
      (t) => t !== "users" && t !== "audit_log",
    )) {
      const left = s.db
        .query(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`)
        .get(b.user.id);
      expect([table, left]).toEqual([table, { n: 0 }]);
    }
    // Alice is untouched.
    expect(s.conversations.get(a.user.id, a.conversation.id)).not.toBeNull();
  });

  test("deleting a conversation removes its messages, runs, steps and approvals", () => {
    const { s, a } = ids();
    run(s.db, "DELETE FROM conversations WHERE id = ?", a.conversation.id);
    for (const table of ["messages", "runs", "trace_steps", "approvals"]) {
      expect([
        table,
        s.db
          .query(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`)
          .get(a.user.id),
      ]).toEqual([table, { n: 0 }]);
    }
    expect(s.bots.get(a.user.id, a.bot.id)).not.toBeNull();
  });

  test("deleting a device or a user removes the shares that mention them", () => {
    const { s, a, b } = ids();
    s.devices.update(a.user.id, a.device.id, { sharedWith: [b.user.id] });
    expect(s.devices.get(a.user.id, a.device.id)?.sharedWith).toEqual([
      b.user.id,
    ]);
    s.users.delete(b.user.id);
    expect(s.devices.get(a.user.id, a.device.id)?.sharedWith).toEqual([]);

    const c = seedTenant(s, "carol");
    s.devices.update(a.user.id, a.device.id, { sharedWith: [c.user.id] });
    s.devices.delete(a.user.id, a.device.id);
    expect(s.db.query("SELECT COUNT(*) AS n FROM device_shares").get()).toEqual(
      { n: 0 },
    );
  });

  test("a user whose shared bot is in use by someone else can't be deleted out from under them", () => {
    const { s, a, b } = ids();
    s.bots.update(b.user.id, b.bot.id, {
      visibility: "shared",
      sharedWith: [a.user.id],
    });
    s.conversations.create(a.user.id, {
      id: newId("conversation"),
      botId: b.bot.id,
      title: "uses bob's bot",
      createdAt: T0,
      updatedAt: T0,
    });
    let error: unknown;
    try {
      s.users.delete(b.user.id);
    } catch (e) {
      error = e;
    }
    expect(isConstraintError(error)).toBe(true);
    // The failed delete changed nothing.
    expect(s.users.get(b.user.id)).not.toBeNull();
    expect(s.conversations.get(b.user.id, b.conversation.id)).not.toBeNull();
  });

  test("a bot that has conversations can't be deleted (archive it instead)", () => {
    const { s, a } = ids();
    let error: unknown;
    try {
      s.bots.delete(a.user.id, a.bot.id);
    } catch (e) {
      error = e;
    }
    expect(isConstraintError(error)).toBe(true);
    expect(s.bots.get(a.user.id, a.bot.id)).not.toBeNull();
  });

  test("v137 bot_gateways rows cascade on gateway/user deletion and enforce STRICT & CHECK constraints", () => {
    const { s, a, b } = ids();
    const gwId = newId("botGateway");
    run(
      s.db,
      `INSERT INTO bot_gateways
         (id, user_id, bot_id, platform, label, enabled, vault_ref, auth_hint, config_json,
          chat_mode, group_trigger_mode, allowed_senders_json, approver_senders_json,
          allowed_groups_json, read_scopes_json, forward_owner_replies, allow_private_host,
          cursor_text, account_label, last_connected_at, last_message_at, last_error,
          created_at, updated_at)
       VALUES (?, ?, ?, 'telegram', 'Ops', 1, NULL, NULL, '{"platform":"telegram"}',
               'dm_only', 'mention_or_reply', '[]', '[]', '[]', '[]', 0, 0,
               NULL, NULL, NULL, NULL, NULL, ?, ?)`,
      gwId,
      b.user.id,
      b.bot.id,
      T0,
      T0,
    );
    run(
      s.db,
      `INSERT INTO bot_gateway_threads
         (user_id, gateway_id, bot_id, external_chat_id, external_thread_id, chat_kind, chat_title, conversation_id, created_at, updated_at)
       VALUES (?, ?, ?, 'chat_1', '', 'dm', 'Alice', ?, ?, ?)`,
      b.user.id,
      gwId,
      b.bot.id,
      b.conversation.id,
      T0,
      T0,
    );
    run(
      s.db,
      `INSERT INTO bot_gateway_blocked
         (id, user_id, gateway_id, sender_id, sender_label, external_chat_id, chat_label, chat_kind, reason, attempt_count, last_seen_at)
       VALUES ('blk_1', ?, ?, 'stranger', NULL, 'chat_2', NULL, 'dm', 'sender_not_allowed', 1, ?)`,
      b.user.id,
      gwId,
      T0,
    );
    // Deleting the gateway cascades child tables while preserving the conversation.
    run(s.db, "DELETE FROM bot_gateways WHERE id = ?", gwId);
    expect(
      s.db
        .query(
          "SELECT COUNT(*) AS n FROM bot_gateway_threads WHERE gateway_id = ?",
        )
        .get(gwId),
    ).toEqual({ n: 0 });
    expect(
      s.db
        .query(
          "SELECT COUNT(*) AS n FROM bot_gateway_blocked WHERE gateway_id = ?",
        )
        .get(gwId),
    ).toEqual({ n: 0 });
    expect(s.conversations.get(b.user.id, b.conversation.id)).not.toBeNull();
    // Alice is untouched.
    expect(s.conversations.get(a.user.id, a.conversation.id)).not.toBeNull();
  });
});

describe("audit_log is append-only (INV-20)", () => {
  const open = () => {
    const s = memoryStorage();
    const a = seedTenant(s, "alice", "owner");
    const insert = () =>
      run(
        s.db,
        `INSERT INTO audit_log (user_id, ts, kind, bot_id, run_id, call_id, device_id, tool, args_hash, decision, status)
         VALUES (?, ?, 'tool_call', ?, ?, ?, ?, 'files_write', ?, 'auto', 'open')`,
        a.user.id,
        T0,
        a.bot.id,
        a.run.id,
        newId("toolCall"),
        a.device.id,
        ARGS_HASH,
      ).lastInsertRowid as number;
    return { s, a, insert };
  };

  test("an open row's outcome can be filled in, once", () => {
    const { s, insert } = open();
    const id = insert();
    run(
      s.db,
      "UPDATE audit_log SET status = 'ok', decision = 'approved', approver_user_id = 'usr_x', user_verified = 1, closed_at = ?, detail = '{}' WHERE id = ?",
      T0 + 5,
      id,
    );
    expect(
      s.db
        .query("SELECT status, closed_at FROM audit_log WHERE id = ?")
        .get(id),
    ).toEqual({ status: "ok", closed_at: T0 + 5 });
    // Closed rows are frozen.
    expect(() =>
      run(s.db, "UPDATE audit_log SET status = 'error' WHERE id = ?", id),
    ).toThrow(/append-only/);
  });

  test("what was requested can never be rewritten", () => {
    const { s, insert } = open();
    const id = insert();
    for (const col of [
      "user_id",
      "ts",
      "kind",
      "bot_id",
      "run_id",
      "call_id",
      "device_id",
      "tool",
      "args_hash",
    ]) {
      expect(() =>
        run(s.db, `UPDATE audit_log SET ${col} = NULL WHERE id = ?`, id),
      ).toThrow(/append-only|NOT NULL/);
    }
    expect(() =>
      run(
        s.db,
        "UPDATE audit_log SET tool = 'something_else' WHERE id = ?",
        id,
      ),
    ).toThrow(/append-only/);
    expect(() =>
      run(s.db, "UPDATE audit_log SET ts = ts + 1 WHERE id = ?", id),
    ).toThrow(/append-only/);
  });

  test("rows can't be deleted, open or closed", () => {
    const { s, insert } = open();
    const id = insert();
    expect(() => run(s.db, "DELETE FROM audit_log WHERE id = ?", id)).toThrow(
      /append-only/,
    );
    run(
      s.db,
      "UPDATE audit_log SET closed_at = ?, status = 'ok' WHERE id = ?",
      T0,
      id,
    );
    expect(() => run(s.db, "DELETE FROM audit_log")).toThrow(/append-only/);
  });

  test("a user with audit history can't be deleted (disable them instead)", () => {
    const { s, a, insert } = open();
    insert();
    let error: unknown;
    try {
      s.users.delete(a.user.id);
    } catch (e) {
      error = e;
    }
    expect(isConstraintError(error)).toBe(true);
    expect(s.users.get(a.user.id)).not.toBeNull();
    expect(s.users.update(a.user.id, { disabled: true })?.disabled).toBe(true);

    // ...while a user without any can be.
    const b = seedTenant(s, "bob");
    expect(s.users.delete(b.user.id)).toBe(true);
  });
});

describe("SQL is never built from strings", () => {
  /**
   * Every module that owns SQL, not just this directory: the rule is about the code, and a new
   * data module elsewhere would otherwise be outside it by accident. `memory/` is the first.
   */
  const dirs = [
    import.meta.dir,
    join(import.meta.dir, "..", "memory"),
    join(import.meta.dir, "..", "projects"),
    join(import.meta.dir, "..", "bridge"),
    join(import.meta.dir, "..", "gateways"),
  ];
  const files = dirs.flatMap((dir) =>
    readdirSync(dir)
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
      .map((f) => ({ dir, file: f })),
  );
  const CALL =
    /\.(?:query|prepare|exec|run)(?:<[^>]*>)?\(\s*(`[^`]*`|"[^"\n]*"|'[^'\n]*')\s*(\+)?/g;

  test("no statement interpolates or concatenates values", () => {
    let seen = 0;
    const bad: string[] = [];
    for (const { dir, file } of files) {
      const f = file;
      const src = readFileSync(join(dir, file), "utf8");
      for (const m of src.matchAll(CALL)) {
        seen++;
        if ((m[1] ?? "").includes("${") || m[2] === "+")
          bad.push(`${f}: ${m[0].slice(0, 60)}`);
      }
      // A call whose argument isn't a plain literal (a variable, a call, ...) must be the
      // runner executing a migration's static SQL, and nothing else.
      for (const m of src.matchAll(
        /\.(?:query|prepare)(?:<[^>]*>)?\(\s*[^`"'\s)]/g,
      )) {
        bad.push(`${f}: non-literal SQL at ${m[0]}`);
      }
    }
    expect(seen).toBeGreaterThan(40);
    expect(bad).toEqual([]);
  });
});
