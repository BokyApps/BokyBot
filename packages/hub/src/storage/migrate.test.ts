import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import {
  type BotId,
  type DeviceId,
  newId,
  type ProviderId,
  type UserId,
} from "@bokybot/protocol";
import { botDeviceApprovalModesRepo } from "./bot-device-approval-modes.ts";
import { MigrationError } from "./errors.ts";
import { eventsRepo } from "./events.ts";
import { hubConfigSettingsRepo } from "./hub-config-settings.ts";
import { hubSettingsRepo } from "./hub-settings.ts";
import { messagesRepo } from "./messages.ts";
import {
  checksum,
  migrate,
  schemaVersion,
  verifyMigrations,
} from "./migrate.ts";
import {
  LEGACY_MIGRATIONS,
  MIGRATIONS,
  type Migration,
  V100_PLUS_MIGRATIONS,
} from "./migrations.ts";
import { runtimeSettingsRepo } from "./runtime-settings.ts";

/** OB-89: version 102 drops `default_brain`; the tests of its history stop just before. */
const BEFORE_V102 = MIGRATIONS.filter((m) => m.version < 102);

const m1: Migration = {
  version: 1,
  name: "create_a",
  sql: "CREATE TABLE a (id INTEGER PRIMARY KEY) STRICT;",
};
const m2: Migration = {
  version: 2,
  name: "create_b",
  sql: "CREATE TABLE b (id INTEGER PRIMARY KEY) STRICT;",
};
const m3: Migration = {
  version: 3,
  name: "create_c",
  sql: "CREATE TABLE c (id INTEGER PRIMARY KEY) STRICT;",
};

let db: Database;
beforeEach(() => {
  db = new Database(":memory:", { strict: true });
  db.exec("PRAGMA foreign_keys = ON");
});

/** The stored Hub default brain as the pre-OB-89 repo read it: its JSON, or null. */
const storedDefault = (): unknown => {
  const row = db
    .query<{ brain: string }, []>(
      "SELECT brain FROM default_brain WHERE singleton = 1",
    )
    .get();
  return row ? JSON.parse(row.brain) : null;
};
const setStoredDefault = (brain: unknown): void => {
  db.exec("DELETE FROM default_brain");
  if (brain !== null)
    db.query("INSERT INTO default_brain (singleton, brain) VALUES (1, ?)").run(
      JSON.stringify(brain),
    );
};

const tables = () =>
  (
    db
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[]
  ).map((r) => r.name);

const history = () =>
  db
    .query(
      "SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version",
    )
    .all() as {
    version: number;
    name: string;
    checksum: string;
    applied_at: number;
  }[];

describe("applying", () => {
  test("applies the Hub's migrations to a fresh database and records them", () => {
    const result = migrate(db);
    expect(result.applied).toEqual(MIGRATIONS.map((m) => m.version));
    expect(result.version).toBe(MIGRATIONS.length);
    expect(schemaVersion(db)).toBe(MIGRATIONS.length);
    expect(history().map((h) => h.name)).toEqual(MIGRATIONS.map((m) => m.name));
    for (const [i, row] of history().entries()) {
      expect(row.checksum).toMatch(/^[0-9a-f]{64}$/);
      expect(row.checksum).toBe(checksum(MIGRATIONS[i] as Migration));
    }
  });

  test("migrations are numbered 1..N and non-empty", () => {
    MIGRATIONS.forEach((m, i) => {
      expect(m.version).toBe(i + 1);
      expect(m.name).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(m.sql.trim().length).toBeGreaterThan(0);
    });
  });

  test("re-running is a no-op: nothing applied, history untouched", () => {
    let t = 1000;
    migrate(db, [m1, m2], () => t++);
    const before = history();
    const again = migrate(db, [m1, m2], () => t++);
    expect(again).toEqual({ applied: [], version: 2 });
    expect(history()).toEqual(before);
  });

  test("applies only what is pending, in order", () => {
    migrate(db, [m1]);
    expect(migrate(db, [m1, m2, m3]).applied).toEqual([2, 3]);
    expect(tables()).toEqual(["a", "b", "c", "schema_migrations"]);
  });

  test("an empty database reports version 0", () => {
    expect(schemaVersion(db)).toBe(0);
  });
});

describe("transactions", () => {
  test("a failing migration is rolled back completely; earlier ones stay applied", () => {
    const broken: Migration = {
      version: 2,
      name: "half_done",
      sql: "CREATE TABLE b (id INTEGER PRIMARY KEY) STRICT; INSERT INTO nope VALUES (1);",
    };
    expect(() => migrate(db, [m1, broken])).toThrow(MigrationError);
    expect(() => migrate(db, [m1, broken])).toThrow(
      /migration 2 \(half_done\) failed/,
    );
    expect(tables()).toEqual(["a", "schema_migrations"]); // b was rolled back
    expect(history().map((h) => h.version)).toEqual([1]);

    // Fixing it forward works.
    expect(migrate(db, [m1, m2]).applied).toEqual([2]);
  });

  test("a failed run leaves no open transaction", () => {
    const broken: Migration = { version: 1, name: "bad", sql: "NOT SQL" };
    expect(() => migrate(db, [broken])).toThrow(MigrationError);
    expect(db.inTransaction).toBe(false);
  });
});

describe("refusals (all before anything changes)", () => {
  test("a database newer than the code is refused with a clear error", () => {
    migrate(db, [m1, m2, m3]);
    const before = history();
    const run = () => migrate(db, [m1, m2]);
    expect(run).toThrow(MigrationError);
    expect(run).toThrow(/version 3.*up to 2.*Upgrade/);
    expect(history()).toEqual(before);
    expect(tables()).toContain("c");
  });

  test("an edited, already-applied migration fails loudly", () => {
    migrate(db, [m1, m2]);
    const edited = {
      ...m1,
      sql: `${m1.sql}\nCREATE TABLE sneaky (x INTEGER);`,
    };
    const run = () => migrate(db, [edited, m2]);
    expect(run).toThrow(MigrationError);
    expect(run).toThrow(/migration 1 \(create_a\).*checksum/);
    expect(tables()).not.toContain("sneaky");
  });

  test("even a whitespace edit is detected", () => {
    migrate(db, [m1]);
    expect(() => migrate(db, [{ ...m1, sql: `${m1.sql} ` }])).toThrow(
      /checksum/,
    );
  });

  test("a tampered stored checksum is detected", () => {
    migrate(db, [m1, m2]);
    db.query("UPDATE schema_migrations SET checksum = ? WHERE version = 2").run(
      "0".repeat(64),
    );
    expect(() => migrate(db, [m1, m2])).toThrow(/migration 2.*checksum/);
  });

  test("a hole in the history is detected", () => {
    migrate(db, [m1, m2]);
    db.query("DELETE FROM schema_migrations WHERE version = 1").run();
    expect(() => migrate(db, [m1, m2])).toThrow(/gap/);
  });

  test("a bad migration list is refused", () => {
    expect(() => migrate(db, [m2])).toThrow(/numbered 1\.\.N/);
    expect(() => migrate(db, [m1, m3])).toThrow(/numbered 1\.\.N/);
    expect(() => migrate(db, [{ ...m1, sql: "  " }])).toThrow(/name and SQL/);
    expect(tables()).toEqual([]);
  });

  test("a branch migration collision reports both DB and build migration names", () => {
    migrate(db, [m1, m2]);
    const colliding: Migration = {
      version: 2,
      name: "provider_free_models",
      sql: "CREATE TABLE free_models (id INTEGER PRIMARY KEY) STRICT;",
    };
    const run = () => migrate(db, [m1, colliding]);
    expect(run).toThrow(MigrationError);
    expect(run).toThrow(
      /migration 2 collision: database applied "create_b", but this build has "provider_free_models" \(checksum mismatch\)/,
    );
  });
});

describe("verifyMigrations (read-only preflight)", () => {
  test("reports pending migrations on a fresh database without creating schema_migrations", () => {
    const res = verifyMigrations(db, [m1, m2]);
    expect(res).toEqual({
      currentVersion: 0,
      targetVersion: 2,
      pending: [
        { version: 1, name: "create_a" },
        { version: 2, name: "create_b" },
      ],
    });
    expect(tables()).toEqual([]);
  });

  test("reports pending migrations on an existing database without applying them", () => {
    migrate(db, [m1]);
    const res = verifyMigrations(db, [m1, m2, m3]);
    expect(res).toEqual({
      currentVersion: 1,
      targetVersion: 3,
      pending: [
        { version: 2, name: "create_b" },
        { version: 3, name: "create_c" },
      ],
    });
    expect(tables()).toEqual(["a", "schema_migrations"]);
    expect(schemaVersion(db)).toBe(1);
  });

  test("refuses schema downgrade and branch migration collisions before cutover", () => {
    migrate(db, [m1, m2]);
    expect(() => verifyMigrations(db, [m1])).toThrow(MigrationError);
    expect(() => verifyMigrations(db, [m1])).toThrow(
      /version 2.*up to 1.*Upgrade/,
    );
    const colliding: Migration = {
      version: 2,
      name: "different_branch_migration",
      sql: "CREATE TABLE other (id INTEGER PRIMARY KEY) STRICT;",
    };
    expect(() => verifyMigrations(db, [m1, colliding])).toThrow(MigrationError);
    expect(() => verifyMigrations(db, [m1, colliding])).toThrow(
      /migration 2 collision: database applied "create_b", but this build has "different_branch_migration"/,
    );
  });
});

describe("memory_provenance (SEC-25)", () => {
  test("an old one-document profile is split into one note per line, blanks dropped, provenance unknown", () => {
    const before = MIGRATIONS.slice(
      0,
      MIGRATIONS.findIndex((m) => m.name === "memory_provenance"),
    );
    migrate(db, before);
    db.exec(
      "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('usr_a', 'A', 'owner', 1, 0)",
    );
    db.exec(
      `INSERT INTO memories (user_id, scope, entry_key, content, source, created_at, updated_at)
       VALUES ('usr_a', 'user', 'profile', '  Prefers tea.' || char(10) || char(10) || 'Lives in Phnom Penh.', 'model', 5, 6)`,
    );
    migrate(db, MIGRATIONS);
    expect(
      db
        .query(
          "SELECT entry_key, content, created_at, run_id, approved_at FROM memories ORDER BY entry_key",
        )
        .all(),
    ).toEqual([
      {
        entry_key: "note:00000001",
        content: "Prefers tea.",
        created_at: 5,
        run_id: null,
        approved_at: null,
      },
      {
        entry_key: "note:00000003",
        content: "Lives in Phnom Penh.",
        created_at: 5,
        run_id: null,
        approved_at: null,
      },
    ]);
  });
});

describe("bot_sandbox (SB-02)", () => {
  test("every bot that existed before the column was added becomes sandboxed, never host, and is flagged for its owner", () => {
    const before = MIGRATIONS.slice(
      0,
      MIGRATIONS.findIndex((m) => m.name === "bot_sandbox"),
    );
    migrate(db, before);
    db.exec(
      "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('usr_a', 'A', 'owner', 1, 0)",
    );
    db.exec(
      `INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at)
       VALUES ('bot_a', 'usr_a', 'Boss', 'preset:boss', '', '[]', '[]', '"all"', 'personal', 5, 6)`,
    );
    migrate(db, MIGRATIONS);
    expect(
      db
        .query("SELECT sandbox, sandbox_migrated FROM bots WHERE id = 'bot_a'")
        .get(),
    ).toEqual({ sandbox: '{"mode":"sandboxed"}', sandbox_migrated: 1 });
  });
});

describe("secret_sources (H-66)", () => {
  test("a Hub already on main's card_approvals schema gains secret_sources on upgrade, without its checksums changing", () => {
    // H-66 merged after main took 30..36; renumbering those would make a deployed Hub refuse
    // its own history (a checksum mismatch) or skip the table, so H-66 appends instead.
    const before = MIGRATIONS.slice(
      0,
      MIGRATIONS.findIndex((m) => m.name === "card_approvals") + 1,
    );
    migrate(db, before);
    expect(tables()).not.toContain("secret_sources");
    migrate(db, MIGRATIONS);
    expect(tables()).toContain("secret_sources");
    // Pinned by version, not "last": later migrations (H-71's review_failures) append after it.
    expect(MIGRATIONS.find((m) => m.name === "secret_sources")?.version).toBe(
      37,
    );
  });
});

describe("card_held (H-74)", () => {
  const columns = (table: string): string[] =>
    (
      db.query(`SELECT name FROM pragma_table_info('${table}')`).all() as {
        name: string;
      }[]
    ).map((c) => c.name);

  test("a Hub already on main's model_trust schema gains card_held on upgrade, without its checksums changing", () => {
    // Main took 41 (`card_runs`) and 42 (`model_trust`) after H-74 was cut, so H-74's column
    // takes 43. Taking 41 would make every deployed Hub refuse its own history (a checksum
    // mismatch on the migration it already applied), so the new one appends.
    const before = MIGRATIONS.slice(
      0,
      MIGRATIONS.findIndex((m) => m.name === "model_trust") + 1,
    );
    migrate(db, before);
    expect(columns("cards")).not.toContain("held");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 108),
    );
    expect(columns("cards")).toContain("held");
    // Pinned by version, not "last": later migrations append after it.
    expect(MIGRATIONS.find((m) => m.name === "card_held")?.version).toBe(43);
  });
});

describe("card_review (H-75)", () => {
  const columns = (table: string): string[] =>
    (
      db.query(`SELECT name FROM pragma_table_info('${table}')`).all() as {
        name: string;
      }[]
    ).map((c) => c.name);

  test("a Hub already on main's card_outcomes schema gains card_review on upgrade, without its checksums changing", () => {
    // Main took 43 (`card_held`), 44 (`audit_summary`) and 45 (`card_outcomes`) after H-75
    // was cut, so H-75's column takes 46. Taking an earlier number would make every deployed
    // Hub refuse its own history (a checksum mismatch on a migration it already applied).
    const before = MIGRATIONS.slice(
      0,
      MIGRATIONS.findIndex((m) => m.name === "card_outcomes") + 1,
    );
    migrate(db, before);
    expect(columns("cards")).not.toContain("review");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 108),
    );
    expect(columns("cards")).toContain("review");
    // Pinned by version, not "last": later migrations append after it.
    expect(MIGRATIONS.find((m) => m.name === "card_review")?.version).toBe(46);
  });
});

describe("bot_primary (D-03)", () => {
  test("Boss becomes a flag per user: the receipt's bot through a rename, else the oldest live 'Boss', else the oldest live bot; never an archived one", () => {
    const before = MIGRATIONS.slice(
      0,
      MIGRATIONS.findIndex((m) => m.name === "bot_primary"),
    );
    migrate(db, before);
    const user = (id: string, at: number) =>
      db.exec(
        `INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('${id}', '${id}', 'member', ${at}, 0)`,
      );
    const bot = (
      id: string,
      userId: string,
      name: string,
      at: number,
      archivedAt: number | null = null,
    ) =>
      db
        .query(
          `INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at, archived_at)
           VALUES (?, ?, ?, 'preset:boss', '', '[]', '[]', '"all"', 'personal', ?, ?, ?)`,
        )
        .run(id, userId, name, at, at, archivedAt);
    // Renamed Boss: setup made it primary (the receipt), then the owner called it Chief, and a
    // newer bot took the name "Boss".
    user("usr_renamed", 1);
    bot("bot_chief", "usr_renamed", "Chief", 10);
    bot("bot_coder", "usr_renamed", "Coder", 11);
    bot("bot_late_boss", "usr_renamed", "Boss", 12);
    db.exec(
      `INSERT INTO starter_bots (user_id, result) VALUES ('usr_renamed', '{"bots":[],"primaryBotId":"bot_chief"}')`,
    );
    // No Boss at all, from before receipts: the oldest live bot, not the archived carrier.
    user("usr_noboss", 2);
    bot("bot_carrier", "usr_noboss", "Project Mode", 5, 5);
    bot("bot_helper", "usr_noboss", "Helper", 20);
    bot("bot_writer", "usr_noboss", "Writer", 21);
    // Two named "Boss" (one with stray case and spaces), and an older archived one.
    user("usr_twoboss", 3);
    bot("bot_old_boss", "usr_twoboss", "Boss", 30, 31);
    bot("bot_misc", "usr_twoboss", "Misc", 32);
    bot("bot_boss_a", "usr_twoboss", " boss ", 33);
    bot("bot_boss_b", "usr_twoboss", "Boss", 34);
    // Every bot archived: no Boss to give.
    user("usr_gone", 4);
    bot("bot_gone", "usr_gone", "Boss", 40, 41);

    migrate(db, MIGRATIONS);
    const primaries = db
      .query(
        "SELECT user_id, id FROM bots WHERE is_primary = 1 ORDER BY user_id",
      )
      .all();
    expect(primaries).toEqual([
      { user_id: "usr_noboss", id: "bot_helper" },
      { user_id: "usr_renamed", id: "bot_chief" },
      { user_id: "usr_twoboss", id: "bot_boss_a" },
    ]);
    // One Boss per user, held by the schema itself.
    expect(() =>
      db.exec("UPDATE bots SET is_primary = 1 WHERE id = 'bot_boss_b'"),
    ).toThrow();
    expect(MIGRATIONS.find((m) => m.name === "bot_primary")?.version).toBe(57);
  });
});

describe("D-06 bot sharing", () => {
  test("an existing Hub loses provider sharing without losing credentials or chats, and bot grants name only current members", () => {
    migrate(db, MIGRATIONS.slice(0, 57));
    db.exec(`INSERT INTO users (id, display_name, role, created_at, disabled) VALUES
      ('usr_owner', 'Owner', 'owner', 1, 0), ('usr_member', 'Member', 'member', 1, 0),
      ('usr_disabled', 'Disabled', 'member', 1, 1);
      INSERT INTO providers (id, user_id, scope, kind, name, auth, secret_ref, models, enabled, created_at)
      VALUES ('prv_owner', 'usr_owner', 'hub', 'openai-compatible', 'Provider', 'api_key', 'vault:kept', '["m1"]', 1, 1);
      INSERT INTO bots (id, user_id, name, avatar, instructions, model, tools, skills, allowed_devices, visibility, created_at, updated_at)
      VALUES ('bot_family', 'usr_owner', 'Family', 'preset:home', 'kept', '{"providerId":"prv_owner","model":"m1"}', '[]', '[]', '[]', 'shared', 1, 1);
      INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at)
      VALUES ('cnv_member', 'usr_member', 'bot_family', 'Kept history', 2, 2);`);
    expect(migrate(db).applied).toEqual(
      MIGRATIONS.filter((m) => m.version > 57).map((m) => m.version),
    );
    expect(db.query("SELECT secret_ref FROM providers").get()).toEqual({
      secret_ref: "vault:kept",
    });
    expect(
      db
        .query("PRAGMA table_info(providers)")
        .all()
        .some((r) => (r as { name: string }).name === "scope"),
    ).toBe(false);
    expect(
      db.query("SELECT shared_with, instructions, model FROM bots").get(),
    ).toEqual({
      shared_with: '["usr_member"]',
      instructions: "kept",
      model: '{"providerId":"prv_owner","model":"m1"}',
    });
    // OB-61: the member's chat survives as their main chat with the shared bot, keeping its
    // title, messages and bot link.
    expect(
      db.query("SELECT title, kind, bot_id FROM conversations").get(),
    ).toEqual({ title: "Kept history", kind: "main", bot_id: "bot_family" });
    expect(
      db
        .query(
          "SELECT kind, detail FROM audit_log WHERE kind = 'provider.unshared'",
        )
        .all(),
    ).toEqual([
      { kind: "provider.unshared", detail: '{"providerId":"prv_owner"}' },
    ]);
    expect(migrate(db).applied).toEqual([]);
    expect(
      db
        .query(
          "SELECT count(*) AS n FROM audit_log WHERE kind = 'provider.unshared'",
        )
        .get(),
    ).toEqual({ n: 1 });
    db.exec(
      "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('usr_later', 'Later', 'member', 3, 0)",
    );
    expect(() =>
      db.exec(
        "INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at) VALUES ('cnv_probe', 'usr_later', 'bot_family', 'No grant', 3, 3)",
      ),
    ).toThrow("bot is not visible");
  });
});

test("D-09 adds nullable effort defaults without changing existing bots, providers or chats", () => {
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version < 59),
  );
  db.exec(`INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('usr_fixture', 'Owner', 'owner', 1, 0);
    INSERT INTO providers (id, user_id, kind, name, base_url, auth, secret_ref, models, enabled, created_at)
      VALUES ('prv_fixture', 'usr_fixture', 'openai-compatible', 'My provider', 'https://api.openai.com/v1', 'api_key', 'vault:fixture', '["gpt-5.2"]', 1, 1);
    INSERT INTO bots (id, user_id, name, avatar, instructions, model, tools, skills, allowed_devices, visibility, created_at, updated_at, is_primary)
      VALUES ('bot_fixture', 'usr_fixture', 'Renamed primary', 'preset:boss', 'Keep my instructions', '{"providerId":"prv_fixture","model":"gpt-5.2"}', '["shell"]', '[]', '"all"', 'personal', 1, 2, 1);
    INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at, archived_at)
      VALUES ('bot_archived', 'usr_fixture', 'Old bot', 'preset:default', 'Keep this too', '[]', '[]', '[]', 'personal', 1, 2, 3);
    INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at)
      VALUES ('con_fixture', 'usr_fixture', 'bot_fixture', 'Existing chat', 1, 2);
    INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, created_at)
      VALUES ('msg_fixture', 'usr_fixture', 'con_fixture', 'user', 'Keep my message', 1, 2);`);
  const read = (table: string) =>
    db
      .query<Record<string, unknown>, []>(`SELECT * FROM ${table} ORDER BY id`)
      .all();
  const before = [
    "users",
    "providers",
    "bots",
    "conversations",
    "messages",
  ].map(read);
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version <= 63),
  );
  for (const [i, table] of [
    "users",
    "providers",
    "bots",
    "conversations",
    "messages",
  ].entries()) {
    expect(
      read(table).map(
        ({ reasoning_effort: _effort, requested_by: _requestedBy, ...rest }) =>
          rest,
      ),
    ).toEqual(before[i] ?? []);
  }
  expect(read("bots").map((row) => row.reasoning_effort)).toEqual([null, null]);
  expect(db.query("SELECT * FROM reasoning_default").all()).toEqual([]);
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 63),
    ).applied,
  ).toEqual([]);
});

test("DF-17 upgrades preset Coder bots through migration 62 without changing custom tool lists or instructions", () => {
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version < 62),
  );
  // Presets as they were before migration 62 (16 tools, no project_propose, no wiki tools).
  const oldTools = [
    "files_read",
    "files_list",
    "files_stat",
    "files_glob",
    "files_grep",
    "files_write",
    "files_edit",
    "shell",
    "sandbox",
    "subagent",
    "handoff",
    "think",
    "todo",
    "skill_read",
    "memory_update",
    "memory_search",
  ];
  const oldInstructions = [
    "You are Coder, the user's programming assistant.",
    "Read the code before you change it: find the project's own conventions, build and test commands, and follow them.",
    "Keep changes small and focused on what was asked. After an edit, run the project's own checks and tests, and report what passed and what failed, with the error.",
    "Use git carefully: never force-push, rewrite shared history or discard someone's uncommitted work. Run untrusted or throwaway code in the sandbox, not on the user's machine.",
  ].join("\n");
  const v62Instructions = [
    "You are Coder, the user's programming assistant.",
    "When the user asks to create a project, use project_propose to show a Start project card. The user starts it and approves its plan; the dev team builds it in the project sandbox, on Hub (this server) by default.",
    "Read the code before you change it: find the project's own conventions, build and test commands, and follow them.",
    "Keep changes small and focused on what was asked. After an edit, run the project's own checks and tests, and report what passed and what failed, with the error.",
    "Use git carefully: never force-push, rewrite shared history or discard someone's uncommitted work. Run untrusted or throwaway code in the sandbox, not on the user's machine.",
  ].join("\n");
  db.exec(
    "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('usr_owner', 'Owner', 'owner', 1, 0)",
  );
  const insert =
    db.query(`INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at)
    VALUES (?, 'usr_owner', 'Renamed Coder', ?, ?, ?, '[]', '"all"', 'personal', 1, 1)`);
  insert.run(
    "bot_preset",
    "preset:coder",
    oldInstructions,
    JSON.stringify(oldTools),
  );
  insert.run(
    "bot_instructions",
    "preset:coder",
    "Keep my instructions",
    JSON.stringify(oldTools),
  );
  insert.run("bot_custom", "preset:coder", oldInstructions, '["shell"]');
  insert.run(
    "bot_other",
    "preset:default",
    oldInstructions,
    JSON.stringify(oldTools),
  );
  const rows = () =>
    db
      .query<{ id: string; tools: string; instructions: string }, []>(
        "SELECT id, tools, instructions FROM bots ORDER BY id",
      )
      .all();
  const filteredTools = oldTools.filter((t) => t !== "memory_search");
  insert.run(
    "bot_filtered",
    "preset:px1-a",
    oldInstructions,
    JSON.stringify(filteredTools),
  );
  db.query(
    "INSERT INTO starter_bots (user_id, result) VALUES ('usr_owner', ?)",
  ).run(
    JSON.stringify({
      bots: [
        { id: "bot_filtered", name: "Coder", tools: filteredTools },
        { id: "bot_custom", name: "Coder", tools: oldTools },
      ],
    }),
  );
  const before = rows();
  expect(
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 63),
    ).applied,
  ).toEqual([62, 63]);
  const after = rows();
  for (const id of ["bot_custom", "bot_other"]) {
    expect(after.find((b) => b.id === id)).toEqual(
      before.find((b) => b.id === id),
    );
  }
  for (const id of ["bot_preset", "bot_instructions"]) {
    const bot = after.find((b) => b.id === id);
    expect(JSON.parse(bot?.tools ?? "[]")).toEqual([
      ...oldTools,
      "project_propose",
    ]);
    expect(bot?.instructions).toBe(
      id === "bot_preset" ? v62Instructions : "Keep my instructions",
    );
  }
  expect(
    JSON.parse(after.find((b) => b.id === "bot_filtered")?.tools ?? "[]"),
  ).toEqual([...filteredTools, "project_propose"]);
  expect(
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 63),
    ).applied,
  ).toEqual([]);
  expect(rows()).toEqual(after);
});

test("DF-12 upgrades version 60 without changing bots, messages or runs, and refuses an unknown effort", () => {
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version <= 60),
  );
  db.exec(`INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('usr_fixture', 'Owner', 'owner', 1, 0);
    INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at, is_primary)
      VALUES ('bot_fixture', 'usr_fixture', 'Boss', 'preset:boss', '', '[]', '[]', '"all"', 'personal', 1, 2, 1);
    INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at)
      VALUES ('con_fixture', 'usr_fixture', 'bot_fixture', 'Existing chat', 1, 2);
    INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, created_at, requested_by)
      VALUES ('msg_fixture', 'usr_fixture', 'con_fixture', 'assistant', 'Keep my message', 1, 2, '{"botId":"bot_fixture","name":"Boss"}');
    INSERT INTO runs (id, user_id, conversation_id, bot_id, status, trigger_kind, tainted, taint_sources, usage, started_at, finished_at)
      VALUES ('run_fixture', 'usr_fixture', 'con_fixture', 'bot_fixture', 'succeeded', 'user', 1, '["shell"]', '{"inputTokens":3,"outputTokens":2}', 1, 2);`);
  const read = () =>
    db.query<Record<string, unknown>, []>("SELECT * FROM runs").all();
  const before = read();
  const botsBefore = db.query("SELECT * FROM bots").all();
  const messagesBefore = db.query("SELECT * FROM messages").all();
  expect(schemaVersion(db)).toBe(60);
  expect(
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 63),
    ),
  ).toEqual({ applied: [61, 62, 63], version: 63 });
  expect(db.query("SELECT * FROM bots").all()).toEqual(botsBefore);
  expect(db.query("SELECT * FROM messages").all()).toEqual(messagesBefore);
  expect(read().map(({ reasoning_effort: _effort, ...rest }) => rest)).toEqual(
    before,
  );
  expect(read()[0]?.reasoning_effort).toBeNull();
  expect(() => db.exec("UPDATE runs SET reasoning_effort = 'turbo'")).toThrow();
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 63),
    ),
  ).toEqual({ applied: [], version: 63 });
});

test("DF-15: a Hub already at 59 gains messages.requested_by on upgrade, and its messages keep their text", () => {
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version <= 59),
  );
  expect(schemaVersion(db)).toBe(59);
  db.exec(`INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('usr_fixture', 'Owner', 'owner', 1, 0);
    INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at)
      VALUES ('bot_fixture', 'usr_fixture', 'Boss', 'preset:boss', 'x', '[]', '[]', '"all"', 'personal', 1, 2);
    INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at)
      VALUES ('con_fixture', 'usr_fixture', 'bot_fixture', 'Existing chat', 1, 2);
    INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, created_at)
      VALUES ('msg_fixture', 'usr_fixture', 'con_fixture', 'user', 'Keep my message', 1, 2);`);
  const result = migrate(db);
  expect(result.applied).toContain(
    MIGRATIONS.find((m) => m.name === "message_requested_by")?.version ?? -1,
  );
  const cols = (
    db.query("PRAGMA table_info(messages)").all() as { name: string }[]
  ).map((c) => c.name);
  expect(cols).toContain("requested_by");
  expect(db.query("SELECT text, requested_by FROM messages").all()).toEqual([
    { text: "Keep my message", requested_by: null },
  ]);
  // Pinned by version: main shipped 54 to 59 before DF-15.
  expect(
    MIGRATIONS.find((m) => m.name === "message_requested_by")?.version,
  ).toBe(60);
});

test("DF-21 keepdata normalizes off on bots, runs and the Hub default, permits every canonical effort and preserves other columns", () => {
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version <= 62),
  );
  db.exec(`INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('usr_owner', 'Owner', 'owner', 1, 0);
    INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at, reasoning_effort)
      VALUES ('bot_old', 'usr_owner', 'Custom', 'preset:boss', 'Keep me', '[]', '[]', '"all"', 'personal', 1, 2, 'off');
    INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at) VALUES ('con_old', 'usr_owner', 'bot_old', 'Old chat', 1, 2);
    INSERT INTO runs (id, user_id, conversation_id, bot_id, status, trigger_kind, tainted, taint_sources, started_at, reasoning_effort)
      VALUES ('run_old', 'usr_owner', 'con_old', 'bot_old', 'succeeded', 'user', 0, '[]', 1, 'off');
    INSERT INTO reasoning_default (singleton, effort) VALUES (1, 'off');`);
  const before = (table: string) =>
    db.query<Record<string, unknown>, []>(`SELECT * FROM ${table}`).get();
  const oldBot = before("bots");
  const oldRun = before("runs");
  expect(
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 63),
    ).applied,
  ).toEqual([63]);
  expect(before("bots")).toEqual({ ...oldBot, reasoning_effort: "none" });
  expect(before("runs")).toEqual({ ...oldRun, reasoning_effort: "none" });
  expect(before("reasoning_default")?.effort).toBe("none");
  for (const effort of [
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]) {
    db.query("UPDATE bots SET reasoning_effort = ?").run(effort);
    db.query("UPDATE runs SET reasoning_effort = ?").run(effort);
    db.query("UPDATE reasoning_default SET effort = ?").run(effort);
    expect(before("bots")?.reasoning_effort).toBe(effort);
    expect(before("runs")?.reasoning_effort).toBe(effort);
    expect(before("reasoning_default")?.effort).toBe(effort);
  }
  expect(() => db.exec("UPDATE bots SET reasoning_effort = 'turbo'")).toThrow();
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 63),
    ).applied,
  ).toEqual([]);
});

test("DF-25 preserves existing bots and attachments while adding unconfigured capability slots and bounded media types", () => {
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version < 65),
  );
  db.exec(`INSERT INTO users (id, display_name, role, created_at, disabled, avatar) VALUES ('usr_owner', 'Owner', 'owner', 1, 0, 'preset:coder');
    INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at)
      VALUES ('bot_old', 'usr_owner', 'Custom', 'preset:boss', 'Keep me', '["shell"]', '[]', '"all"', 'personal', 1, 2);
    INSERT INTO attachments (id, user_id, call_id, media_type, size, name, created_at)
      VALUES ('att_old', 'usr_owner', 'call_old', 'image/png', 16, 'keep.png', 3);`);
  const beforeHistory = history();
  const beforeUsers = db.query("SELECT * FROM users").all();
  const beforeBot = db
    .query<Record<string, unknown>, []>("SELECT * FROM bots")
    .get();
  const beforeAttachment = db.query("SELECT * FROM attachments").get();
  expect(MIGRATIONS.find((m) => m.name === "capabilities")?.version).toBe(65);
  expect(migrate(db).applied).toEqual([
    65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83,
    84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101,
    102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116,
    117, 118, 119, 120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131,
    132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146,
    147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161,
    162, 163,
  ]);
  expect(history().slice(0, 64)).toEqual(beforeHistory);
  expect(db.query("SELECT * FROM users").all()).toEqual(
    (beforeUsers as Record<string, unknown>[]).map((u) => ({
      ...u,
      deleted_at: null,
    })),
  );
  expect(db.query("SELECT * FROM bots").get()).toEqual({
    ...beforeBot,
    capabilities: null,
    brain: '{"kind":"api"}',
    // OB-41: the columns exist with no value, so an old row reads as absent.
    personality: null,
    backup_brain: null,
    description: null,
    specialties_json: null,
    project_role: null,
    repos: null,
    proactive: null,
    shared_devices: null,
    allow_subtask_models: null,
    allow_other_brains: null,
    // SV-02 (version 83) offers `vault_list` to every bot, as 78 did the wiki tools.
    tools: '["shell","vault_list"]',
  });
  expect(db.query("SELECT * FROM attachments").get()).toEqual({
    ...(beforeAttachment as Record<string, unknown>),
    // OB-47: every existing attachment was attached when it was created.
    claimed_at: 3,
  });
  expect(db.query("SELECT * FROM capability_settings").all()).toEqual([]);
  for (const media of [
    "audio/mpeg",
    "audio/wav",
    "audio/ogg",
    "audio/webm",
    "video/mp4",
    "video/webm",
  ]) {
    db.query("UPDATE attachments SET media_type = ?").run(media);
    expect(
      db
        .query<{ media_type: string }, []>("SELECT media_type FROM attachments")
        .get()?.media_type,
    ).toBe(media);
  }
  expect(() =>
    db.exec("UPDATE attachments SET media_type = 'text/html'"),
  ).toThrow();
  // OB-31 (version 80) raised the cap from 5 MiB to `LIMITS.fileBytes` for sent files.
  expect(() => db.exec("UPDATE attachments SET size = 1073741825")).toThrow();
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(migrate(db).applied).toEqual([]);
});

test("DF-24 adds optional avatars without changing existing users and keeps them on migration reruns", () => {
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version < 64),
  );
  db.exec(`INSERT INTO users (id, display_name, role, created_at, disabled, approval_mode)
    VALUES ('usr_owner', 'Owner', 'owner', 1, 0, 'manual'),
    ('usr_member', 'Member', 'member', 2, 1, NULL);`);
  const before = db
    .query<Record<string, unknown>, []>("SELECT * FROM users ORDER BY id")
    .all();
  expect(MIGRATIONS.find((m) => m.name === "user_avatar")?.version).toBe(64);
  expect(
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 64),
    ).applied,
  ).toEqual([64]);
  expect(db.query("SELECT * FROM users ORDER BY id").all()).toEqual(
    before.map((user) => ({ ...user, avatar: null })),
  );
  db.query("UPDATE users SET avatar = ? WHERE id = ?").run(
    "preset:coder",
    "usr_owner",
  );
  expect(migrate(db).applied).toEqual([
    65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83,
    84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101,
    102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116,
    117, 118, 119, 120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131,
    132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146,
    147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161,
    162, 163,
  ]);
  expect(migrate(db).applied).toEqual([]);
  expect(
    db.query("SELECT avatar FROM users WHERE id = 'usr_owner'").get(),
  ).toEqual({ avatar: "preset:coder" });
});

test("DF-29 keeps existing providers and their bot selections enabled through a keepdata upgrade", () => {
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version < 66),
  );
  db.exec(`INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('u', 'Owner', 'owner', 1, 0);
    INSERT INTO providers (id, user_id, kind, name, auth, models, enabled, created_at)
      VALUES ('p', 'u', 'openai-compatible', 'Gateway', 'none', '["used","other"]', 1, 1);
    INSERT INTO bots (id, user_id, name, avatar, instructions, model, tools, skills, allowed_devices, visibility, created_at, updated_at)
      VALUES ('b', 'u', 'Boss', 'preset:boss', '', '{"providerId":"p","model":"used"}', '[]', '[]', '"all"', 'personal', 1, 1);`);
  migrate(db);
  expect(
    db.query("SELECT models, model_filter FROM providers WHERE id = 'p'").get(),
  ).toEqual({
    models: '["used","other"]',
    model_filter: '{"mode":"all_except","ids":[]}',
  });
  expect(db.query("SELECT model FROM bots WHERE id = 'b'").get()).toEqual({
    model: '{"providerId":"p","model":"used"}',
  });
});

test("DF-32 gives every existing bot an api brain with its own model and effort, and changes nothing else", () => {
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version < 68),
  );
  db.exec(`INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('u', 'Owner', 'owner', 1, 0);
    INSERT INTO bots (id, user_id, name, avatar, instructions, model, tools, skills, allowed_devices, visibility, created_at, updated_at, reasoning_effort)
      VALUES ('b_full', 'u', 'Boss', 'preset:boss', 'Keep me', '{"providerId":"prv_a","model":"gpt-5"}', '["shell"]', '[]', '"all"', 'personal', 1, 2, 'high'),
             ('b_model', 'u', 'Coder', 'preset:coder', '', '{"providerId":"prv_a","model":"m2"}', '[]', '[]', '"all"', 'personal', 1, 2, NULL),
             ('b_bare', 'u', 'Helper', 'preset:boss', '', NULL, '[]', '[]', '"all"', 'personal', 1, 2, NULL);
    UPDATE bots SET archived_at = 3 WHERE id = 'b_bare';`);
  const bots = () =>
    db
      .query<Record<string, unknown>, []>("SELECT * FROM bots ORDER BY id")
      .all();
  const before = bots();
  expect(MIGRATIONS.find((m) => m.name === "runtime_brains")?.version).toBe(68);
  // Through 89: OB-66's purge (version 90) deletes the archived bot this test keeps.
  const through89 = MIGRATIONS.filter((m) => m.version < 90);
  expect(migrate(db, through89).applied).toEqual([
    68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86,
    87, 88, 89,
  ]);
  const brains: Record<string, unknown> = {
    b_bare: { kind: "api" },
    b_full: {
      kind: "api",
      providerId: "prv_a",
      model: "gpt-5",
      reasoning: "high",
    },
    b_model: { kind: "api", providerId: "prv_a", model: "m2" },
  };
  expect(bots()).toEqual(
    before.map((b) => ({
      ...b,
      brain: expect.any(String),
      personality: null,
      backup_brain: null,
      // SV-02 (version 83) offers `vault_list` to every bot that doesn't have it yet.
      tools: JSON.stringify([
        ...(JSON.parse(b.tools as string) as string[]),
        "vault_list",
      ]),
    })),
  );
  for (const b of bots()) {
    expect(JSON.parse(b.brain as string)).toEqual(brains[b.id as string]);
  }
  expect(db.query("SELECT * FROM runtime_sessions").all()).toEqual([]);
  expect(() => db.exec("UPDATE bots SET brain = 'not json'")).toThrow();
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(migrate(db, through89).applied).toEqual([]);
});

test("DF-49 upgrades every Hub with Claude Code off, even one with Claude Code bots, and stores only known runtimes", () => {
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version < 69),
  );
  db.exec(`INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('u', 'Owner', 'owner', 1, 0);
    INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at, brain)
      VALUES ('b', 'u', 'Coder', 'preset:coder', '', '[]', '[]', '"all"', 'personal', 1, 2, '{"kind":"runtime","runtimeId":"claude-code"}');`);
  expect(MIGRATIONS.find((m) => m.name === "runtime_settings")?.version).toBe(
    69,
  );
  expect(migrate(db).applied).toEqual([
    69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87,
    88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101, 102, 103, 104,
    105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118, 119,
    120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132, 133, 134,
    135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148, 149,
    150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163,
  ]);
  const settings = runtimeSettingsRepo(db);
  expect(settings.enabled("claude-code")).toBe(false);
  settings.setEnabled("claude-code", true);
  expect(settings.enabled("claude-code")).toBe(true);
  settings.setEnabled("claude-code", false);
  expect(settings.enabled("claude-code")).toBe(false);
  expect(() =>
    db.exec(
      "INSERT INTO runtime_settings (runtime_id, enabled) VALUES ('acp:custom', 1)",
    ),
  ).toThrow();
  expect(migrate(db).applied).toEqual([]);
});

test("OB-11 lets Grok have accounts and an owner switch, keeps every runtime row, and still refuses unknown runtimes", () => {
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version < 76),
  );
  db.exec(`INSERT INTO runtime_settings (runtime_id, enabled) VALUES ('codex', 1), ('claude-code', 0);
    INSERT INTO runtime_accounts (id, runtime_id, label, email, created_at)
      VALUES ('default', 'codex', '', 'a@example.com', 1), ('work', 'claude-code', 'Work', NULL, 2);`);
  const settingsBefore = db
    .query("SELECT * FROM runtime_settings ORDER BY runtime_id")
    .all();
  const accountsBefore = db
    .query(
      "SELECT id, runtime_id, label, email, created_at FROM runtime_accounts ORDER BY runtime_id, id",
    )
    .all();
  expect(MIGRATIONS.find((m) => m.name === "runtime_grok")?.version).toBe(76);
  expect(migrate(db).applied).toEqual([
    76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94,
    95, 96, 97, 98, 99, 100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110,
    111, 112, 113, 114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125,
    126, 127, 128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140,
    141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155,
    156, 157, 158, 159, 160, 161, 162, 163,
  ]);
  expect(
    db.query("SELECT * FROM runtime_settings ORDER BY runtime_id").all(),
  ).toEqual(settingsBefore);
  expect(
    db
      .query(
        "SELECT id, runtime_id, label, email, created_at FROM runtime_accounts ORDER BY runtime_id, id",
      )
      .all(),
  ).toEqual(accountsBefore);
  db.exec(`INSERT INTO runtime_settings (runtime_id, enabled) VALUES ('grok', 1);
    INSERT INTO runtime_accounts (id, runtime_id, created_at) VALUES ('default', 'grok', 3);`);
  for (const sql of [
    "INSERT INTO runtime_settings (runtime_id, enabled) VALUES ('acp:custom', 1)",
    "INSERT INTO runtime_accounts (id, runtime_id, created_at) VALUES ('x', 'gemini', 1)",
  ])
    expect(() => db.exec(sql)).toThrow();
});

test("OB-21 gives the wiki tools to every bot that keeps memory, once, and leaves the rest alone", () => {
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version < 78),
  );
  db.exec(
    "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('usr_owner', 'Owner', 'owner', 1, 0)",
  );
  const insert =
    db.query(`INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at)
    VALUES (?, 'usr_owner', ?, 'preset:default', '', ?, '[]', '"all"', 'personal', 1, 1)`);
  insert.run("bot_memory", "Boss", '["shell","memory_search"]');
  insert.run("bot_plain", "Plain", '["shell"]');
  insert.run("bot_wiki", "Picked", '["memory_search","wiki_read"]');
  expect(MIGRATIONS.find((m) => m.name === "wiki_tools")?.version).toBe(78);
  expect(
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 78),
    ).applied,
  ).toEqual([78]);
  const tools = (id: string) =>
    JSON.parse(
      db
        .query<{ tools: string }, [string]>(
          "SELECT tools FROM bots WHERE id = ?",
        )
        .get(id)?.tools ?? "null",
    );
  expect(tools("bot_memory")).toEqual([
    "shell",
    "memory_search",
    "wiki_search",
    "wiki_read",
    "wiki_write",
    "wiki_ingest",
  ]);
  expect(tools("bot_plain")).toEqual(["shell"]);
  expect(tools("bot_wiki")).toEqual(["memory_search", "wiki_read"]);
});

test("OB-59 creates the profile-migration ledger and takes memory_update out of every bot's tools, once", () => {
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version < 86),
  );
  db.exec(
    "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('usr_owner', 'Owner', 'owner', 1, 0)",
  );
  const insert =
    db.query(`INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at)
    VALUES (?, 'usr_owner', ?, 'preset:default', '', ?, '[]', '"all"', 'personal', 1, 1)`);
  insert.run(
    "bot_with",
    "With",
    '["shell","memory_update","memory_search","wiki_write"]',
  );
  insert.run("bot_only", "Only", '["memory_update"]');
  insert.run("bot_without", "Without", '["shell","memory_search"]');
  expect(migrate(db).applied).toEqual([
    86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101, 102, 103,
    104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118,
    119, 120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132, 133,
    134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148,
    149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163,
  ]);
  const tools = (id: string) =>
    JSON.parse(
      db
        .query<{ tools: string }, [string]>(
          "SELECT tools FROM bots WHERE id = ?",
        )
        .get(id)?.tools ?? "null",
    );
  // OB-97 (v105) adds wiki_delete to a bot that can write the wiki.
  expect(tools("bot_with")).toEqual(["shell", "wiki_write", "wiki_delete"]);
  expect(tools("bot_only")).toEqual([]);
  expect(tools("bot_without")).toEqual(["shell"]);
  // The ledger exists and is empty until a Hub start moves a user's notes.
  expect(db.query("SELECT * FROM profile_migrations").all()).toEqual([]);
  expect(migrate(db).applied).toEqual([]);
});

test("OB-12 lets OpenCode have accounts and an owner switch and keeps every runtime row", () => {
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version < 77),
  );
  db.exec(`INSERT INTO runtime_settings (runtime_id, enabled) VALUES ('grok', 1), ('codex', 0);
    INSERT INTO runtime_accounts (id, runtime_id, label, email, created_at) VALUES ('default', 'grok', '', NULL, 1);`);
  const before = [
    db.query("SELECT * FROM runtime_settings ORDER BY runtime_id").all(),
    db
      .query(
        "SELECT id, runtime_id, label, email, created_at FROM runtime_accounts ORDER BY runtime_id, id",
      )
      .all(),
  ];
  expect(MIGRATIONS.find((m) => m.name === "runtime_opencode")?.version).toBe(
    77,
  );
  expect(migrate(db).applied).toEqual([
    77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95,
    96, 97, 98, 99, 100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111,
    112, 113, 114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126,
    127, 128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141,
    142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156,
    157, 158, 159, 160, 161, 162, 163,
  ]);
  expect([
    db.query("SELECT * FROM runtime_settings ORDER BY runtime_id").all(),
    db
      .query(
        "SELECT id, runtime_id, label, email, created_at FROM runtime_accounts ORDER BY runtime_id, id",
      )
      .all(),
  ]).toEqual(before);
  db.exec(`INSERT INTO runtime_settings (runtime_id, enabled) VALUES ('opencode', 1);
    INSERT INTO runtime_accounts (id, runtime_id, created_at) VALUES ('default', 'opencode', 2);`);
  expect(() =>
    db.exec(
      "INSERT INTO runtime_settings (runtime_id, enabled) VALUES ('gemini', 1)",
    ),
  ).toThrow();
});

test("OB-29 lets Command Code have accounts and an owner switch and keeps every runtime row", () => {
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version < 79),
  );
  db.exec(`INSERT INTO runtime_settings (runtime_id, enabled) VALUES ('opencode', 1), ('codex', 0);
    INSERT INTO runtime_accounts (id, runtime_id, label, email, created_at) VALUES ('default', 'opencode', 'Go', NULL, 1);`);
  const before = [
    db.query("SELECT * FROM runtime_settings ORDER BY runtime_id").all(),
    db
      .query(
        "SELECT id, runtime_id, label, email, created_at FROM runtime_accounts ORDER BY runtime_id, id",
      )
      .all(),
  ];
  // The switch Settings flips: before version 79 this failed the CHECK.
  expect(() =>
    db.exec(
      "INSERT INTO runtime_settings (runtime_id, enabled) VALUES ('commandcode', 1)",
    ),
  ).toThrow();
  expect(
    MIGRATIONS.find((m) => m.name === "runtime_commandcode")?.version,
  ).toBe(79);
  expect(migrate(db).applied).toEqual([
    79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97,
    98, 99, 100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112,
    113, 114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126, 127,
    128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142,
    143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157,
    158, 159, 160, 161, 162, 163,
  ]);
  expect([
    db.query("SELECT * FROM runtime_settings ORDER BY runtime_id").all(),
    db
      .query(
        "SELECT id, runtime_id, label, email, created_at FROM runtime_accounts ORDER BY runtime_id, id",
      )
      .all(),
  ]).toEqual(before);
  const settings = runtimeSettingsRepo(db);
  settings.setEnabled("commandcode", true);
  expect(settings.enabled("commandcode")).toBe(true);
  db.exec(
    "INSERT INTO runtime_accounts (id, runtime_id, created_at) VALUES ('default', 'commandcode', 2)",
  );
  expect(() =>
    db.exec(
      "INSERT INTO runtime_settings (runtime_id, enabled) VALUES ('gemini', 1)",
    ),
  ).toThrow();
});

test("OB-31 lets attachments be sent files up to 1 GiB, keeps every row, and gives send_file to every bot that keeps memory, once", () => {
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version < 80),
  );
  db.exec(
    "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('usr_owner', 'Owner', 'owner', 1, 0)",
  );
  db.exec(`INSERT INTO attachments (id, user_id, call_id, media_type, size, name, created_at)
    VALUES ('att_old', 'usr_owner', 'call_1', 'image/png', 10, 'a.png', 1)`);
  const insert =
    db.query(`INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at)
    VALUES (?, 'usr_owner', ?, 'preset:default', '', ?, '[]', '"all"', 'personal', 1, 1)`);
  insert.run("bot_memory", "Boss", '["shell","memory_search"]');
  insert.run("bot_plain", "Plain", '["shell"]');
  insert.run("bot_has", "Has", '["memory_search","send_file"]');
  const before = db
    .query(
      "SELECT id, user_id, call_id, media_type, size, name, created_at FROM attachments",
    )
    .all();
  // Before 80, a zip was refused.
  expect(() =>
    db.exec(
      "INSERT INTO attachments VALUES ('att_zip', 'usr_owner', 'c', 'application/zip', 100, 'a.zip', 2)",
    ),
  ).toThrow();
  expect(MIGRATIONS.find((m) => m.name === "attachment_files")?.version).toBe(
    80,
  );
  expect(migrate(db).applied).toEqual([
    80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98,
    99, 100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113,
    114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126, 127, 128,
    129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143,
    144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158,
    159, 160, 161, 162, 163,
  ]);
  expect(
    db
      .query(
        "SELECT id, user_id, call_id, media_type, size, name, created_at FROM attachments",
      )
      .all(),
  ).toEqual(before);
  // OB-47: the new text types are accepted; an HTML label is still refused.
  expect(() =>
    db.exec(
      `INSERT INTO attachments (id, user_id, call_id, media_type, size, name, created_at, claimed_at)
       VALUES ('att_text', 'usr_owner', 'upload', 'text/plain', 5, 'a.txt', 5, NULL),
              ('att_json', 'usr_owner', 'upload', 'application/json', 5, 'a.json', 5, NULL)`,
    ),
  ).not.toThrow();
  expect(() =>
    db.exec(
      "INSERT INTO attachments (id, user_id, call_id, media_type, size, name, created_at, claimed_at) VALUES ('att_html', 'usr_owner', 'upload', 'text/html', 5, 'x.html', 5, NULL)",
    ),
  ).toThrow();
  db.exec(`INSERT INTO attachments VALUES ('att_zip', 'usr_owner', 'c', 'application/zip', 1073741824, 'a.zip', 2, 2),
    ('att_any', 'usr_owner', 'c', 'application/octet-stream', 5, 'page.html', 3, 3),
    ('att_pdf', 'usr_owner', 'c', 'application/pdf', 5, 'r.pdf', 4, 4)`);
  // HTML is never its own type: it is stored as a plain file.
  expect(() =>
    db.exec(
      "INSERT INTO attachments VALUES ('att_html', 'usr_owner', 'c', 'text/html', 5, 'x.html', 5)",
    ),
  ).toThrow();
  const tools = (id: string) =>
    JSON.parse(
      db
        .query<{ tools: string }, [string]>(
          "SELECT tools FROM bots WHERE id = ?",
        )
        .get(id)?.tools ?? "null",
    );
  expect(tools("bot_memory")).toEqual(["shell", "send_file", "vault_list"]);
  expect(tools("bot_plain")).toEqual(["shell", "vault_list"]);
  expect(tools("bot_has")).toEqual(["send_file", "vault_list"]);
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
});

test("DF-50 starts every Hub with no default brain, keeps one chosen, clears it, and stores only known runtimes", () => {
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version < 70),
  );
  expect(MIGRATIONS.find((m) => m.name === "default_brain")?.version).toBe(70);
  expect(migrate(db, BEFORE_V102).applied).toEqual([
    70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88,
    89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101,
  ]);
  expect(storedDefault()).toBeNull();
  const claude = {
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "default",
  } as const;
  setStoredDefault(claude);
  setStoredDefault(claude);
  expect(storedDefault()).toEqual(claude);
  expect(db.query("SELECT COUNT(*) AS n FROM default_brain").get()).toEqual({
    n: 1,
  });
  setStoredDefault(null);
  expect(storedDefault()).toBeNull();
  // DF-57: the row is a JSON brain now; it is still one row, and still checked.
  expect(() =>
    db.exec("INSERT INTO default_brain (singleton, brain) VALUES (1, 'nope')"),
  ).toThrow();
  expect(() =>
    db.exec(
      `INSERT INTO default_brain (singleton, brain) VALUES (2, '{"kind":"api"}')`,
    ),
  ).toThrow();
  expect(migrate(db, BEFORE_V102).applied).toEqual([]);
});

describe("DF-57 default brain and harness bots", () => {
  const PRV = "prv_p6egyxc9yz9q85d0xharde65pm" as ProviderId;
  /** A Hub at version 71, as Sarel's is: a Claude Code default, harness bots, a default model. */
  const seed = (withDefaultBrain: boolean) => {
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 72),
    );
    db.exec(`INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('u', 'Owner', 'owner', 1, 0);
      INSERT INTO providers (id, user_id, kind, name, auth, models, enabled, created_at)
        VALUES ('prv_p6egyxc9yz9q85d0xharde65pm', 'u', 'openai-compatible', 'DeepSeek', 'none', '["deepseek-chat"]', 1, 1);
      INSERT INTO default_model (singleton, provider_id, model) VALUES (1, 'prv_p6egyxc9yz9q85d0xharde65pm', 'deepseek-chat');
      INSERT INTO runtime_settings (runtime_id, enabled) VALUES ('claude-code', 1);
      INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at, brain, is_primary)
        VALUES ('b_boss', 'u', 'Boss', 'preset:boss', '', '["shell"]', '[]', '"all"', 'personal', 1, 2, '{"kind":"runtime","runtimeId":"claude-code"}', 1),
               ('b_coder', 'u', 'Coder', 'preset:coder', '', '[]', '[]', '"all"', 'personal', 1, 2, '{"kind":"runtime","runtimeId":"codex","model":"gpt-5.5","reasoning":"high"}', NULL);
      INSERT INTO bots (id, user_id, name, avatar, instructions, model, tools, skills, allowed_devices, visibility, created_at, updated_at, brain)
        VALUES ('b_api', 'u', 'Writer', 'preset:writer', '', '{"providerId":"prv_p6egyxc9yz9q85d0xharde65pm","model":"deepseek-chat"}', '[]', '[]', '"all"', 'personal', 1, 2, '{"kind":"api","providerId":"prv_p6egyxc9yz9q85d0xharde65pm","model":"deepseek-chat"}');`);
    if (withDefaultBrain)
      db.exec(
        "INSERT INTO default_brain (singleton, runtime_id) VALUES (1, 'claude-code')",
      );
  };
  const bots = () =>
    db
      .query<Record<string, unknown>, []>("SELECT * FROM bots ORDER BY id")
      .all();

  test("harness bots stay on their harness as its default account, a Claude Code default stays the default, and nothing else changes", () => {
    seed(true);
    const before = bots();
    expect(
      MIGRATIONS.find((m) => m.name === "default_brain_json")?.version,
    ).toBe(72);
    expect(migrate(db, BEFORE_V102).applied).toEqual([
      72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89,
      90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101,
    ]);
    const brains: Record<string, unknown> = {
      b_api: { kind: "api", providerId: PRV, model: "deepseek-chat" },
      b_boss: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
      },
      b_coder: {
        kind: "harness",
        runtimeId: "codex",
        model: "gpt-5.5",
        reasoning: "high",
        accountId: "default",
      },
    };
    // The brain column moved, and version 83 (SV-02) offers `vault_list` to every bot.
    expect(bots()).toEqual(
      before.map((b) => ({
        ...b,
        brain: expect.any(String),
        personality: null,
        backup_brain: null,
        tools: JSON.stringify([
          ...(JSON.parse(b.tools as string) as string[]),
          "vault_list",
        ]),
      })),
    );
    for (const b of bots())
      expect(JSON.parse(b.brain as string)).toEqual(brains[b.id as string]);
    const settings = runtimeSettingsRepo(db);
    expect(storedDefault()).toEqual({
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "default",
    });
    expect(settings.enabled("claude-code")).toBe(true);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(migrate(db, BEFORE_V102).applied).toEqual([]);
  });

  test("with no default brain, the default model becomes an API default brain", () => {
    seed(false);
    migrate(db, BEFORE_V102);
    expect(storedDefault()).toEqual({
      kind: "api",
      providerId: PRV,
      model: "deepseek-chat",
    });
  });

  test("a Hub with neither keeps no default", () => {
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 72),
    );
    migrate(db, BEFORE_V102);
    expect(storedDefault()).toBeNull();
  });
});

describe("DF-60 drops default_model and names every harness brain's account", () => {
  const PRV = "prv_p6egyxc9yz9q85d0xharde65pm" as ProviderId;
  const tableNames = () =>
    db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all()
      .map((t) => t.name);
  /** Every row of every table but `skip`, so a test sees any other row that changed. */
  // BE-01's seven tables are new in version 95 and empty in these pre-95 fixtures.
  const BE01_TABLES = new Set([
    "agentmail_accounts",
    "agentmail_inboxes",
    "agentmail_messages",
    "agentmail_owner_addresses",
    "agentmail_seen",
    "agentmail_sends",
    "agentmail_threads",
  ]);
  const snapshot = (skip: string[]) =>
    Object.fromEntries(
      tableNames()
        .filter((t) => !skip.includes(t) && !BE01_TABLES.has(t))
        .map((t) => {
          const rows = db
            .query(`SELECT * FROM "${t}" ORDER BY 1`)
            .all() as Record<string, unknown>[];
          return [
            t,
            t === "bots"
              ? rows.map(
                  ({ personality: _p, backup_brain: _b, ...rest }) => rest,
                )
              : // OB-62: a fixture made before version 88 has neither divider column.
                t === "messages"
                ? rows.map(
                    ({
                      boundary: _b,
                      boundary_kind: _k,
                      email: _email,
                      ...rest
                    }) => rest,
                  )
                : rows,
          ];
        }),
    );
  const count = (t: string) =>
    (db.query(`SELECT COUNT(*) AS n FROM "${t}"`).get() as { n: number }).n;
  const COUNTED = [
    "users",
    "bots",
    "sessions",
    "runtime_sessions",
    "conversations",
    "messages",
    "runs",
  ];
  const counts = () => Object.fromEntries(COUNTED.map((t) => [t, count(t)]));
  const brains = () =>
    Object.fromEntries(
      db
        .query<{ id: string; brain: string | null }, []>(
          "SELECT id, brain FROM bots ORDER BY id",
        )
        .all()
        .map((b) => [b.id, b.brain === null ? null : JSON.parse(b.brain)]),
    );
  const botData = () =>
    db
      .query("SELECT * FROM bots ORDER BY id")
      .all()
      .map((row) => {
        const {
          brain: _brain,
          personality: _personality,
          backup_brain: _backup,
          ...rest
        } = row as Record<string, unknown>;
        return rest;
      });
  const bot = (id: string, brain: string, model = "NULL") =>
    `INSERT INTO bots (id, user_id, name, avatar, instructions, model, tools, skills, allowed_devices, visibility, created_at, updated_at, brain)
      VALUES ('${id}', 'u', '${id}', 'preset:boss', '', ${model}, '["vault_list"]', '[]', '"all"', 'personal', 1, 2, '${brain}');`;
  /** A user, a session, a provider, and a chat with a run on the Boss bot. */
  const seedChat = () =>
    db.exec(`INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('u', 'Owner', 'owner', 1, 0),
        ('m', 'Member', 'member', 1, 0);
      INSERT INTO sessions (digest, user_id, created_at, last_seen_at, expires_at) VALUES ('d1', 'u', 1, 2, 3), ('d2', 'm', 1, 2, 3);
      INSERT INTO providers (id, user_id, kind, name, auth, models, enabled, created_at)
        VALUES ('${PRV}', 'u', 'openai-compatible', 'DeepSeek', 'none', '["deepseek-chat","deepseek-reasoner"]', 1, 1);
      ${bot("b_api", `{"kind":"api","providerId":"${PRV}","model":"deepseek-chat"}`, `'{"providerId":"${PRV}","model":"deepseek-chat"}'`)}
      ${bot("b_boss", '{"kind":"runtime","runtimeId":"claude-code"}')}
      ${bot("b_codex", '{"kind":"runtime","runtimeId":"codex","model":"gpt-5.5","reasoning":"high"}')}
      INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at) VALUES ('c1', 'u', 'b_boss', 'Hi', 1, 2);
      INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, created_at)
        VALUES ('msg1', 'u', 'c1', 'user', 'Hi', 1, 1), ('msg2', 'u', 'c1', 'assistant', 'Hello', 1, 2);
      INSERT INTO runs (id, user_id, conversation_id, bot_id, status, trigger_kind, tainted, taint_sources, started_at)
        VALUES ('r1', 'u', 'c1', 'b_boss', 'finished', 'message', 0, '[]', 1);
      INSERT INTO runtime_sessions (user_id, conversation_id, runtime_id, resume_id) VALUES ('u', 'c1', 'claude-code:b_boss', 'resume-1');`);
  const HARNESS = (runtimeId: string, accountId = "default") => ({
    kind: "harness" as const,
    runtimeId,
    accountId,
  });

  test("a pre-DF-57 Hub (version 71) keeps its default model as the default brain, every bot's brain and every row, and loses the table", () => {
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 72),
    );
    seedChat();
    db.exec(
      `INSERT INTO default_model (singleton, provider_id, model) VALUES (1, '${PRV}', 'deepseek-reasoner');`,
    );
    const before = counts();
    const beforeBots = botData();
    const others = snapshot([
      "bots",
      // OB-61 rewrites conversations (kind, expiry, a main chat's title).
      "conversations",
      "default_brain",
      "default_model",
      "connector_connections",
      "schema_migrations",
      // Version 73 names the Boss's session's account (DF-58).
      "runtime_sessions",
    ]);
    expect(MIGRATIONS.find((m) => m.version === 74)).toMatchObject({
      version: 74,
      name: "drop_default_model",
    });
    expect(migrate(db, BEFORE_V102).applied).toEqual([
      72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89,
      90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101,
    ]);
    expect(tableNames()).not.toContain("default_model");
    expect(storedDefault()).toEqual({
      kind: "api",
      providerId: PRV,
      model: "deepseek-reasoner",
    });
    expect(brains()).toEqual({
      b_api: { kind: "api", providerId: PRV, model: "deepseek-chat" },
      b_boss: HARNESS("claude-code"),
      b_codex: {
        ...HARNESS("codex"),
        model: "gpt-5.5",
        reasoning: "high",
      },
    });
    expect(counts()).toEqual(before);
    expect(botData()).toEqual(beforeBots);
    expect(counts()).toEqual({
      users: 2,
      bots: 3,
      sessions: 2,
      runtime_sessions: 1,
      conversations: 1,
      messages: 2,
      runs: 1,
    });
    expect(
      snapshot([
        "bots",
        // OB-61 rewrites conversations (kind, expiry, a main chat's title).
        "conversations",
        "default_brain",
        "connector_connections",
        "schema_migrations",
        "runtime_sessions",
        // New in version 73, and empty.
        "runtime_accounts",
        // New in version 75 (DF-65), and empty.
        "hub_settings",
        // New in version 83 (SV-02), and empty.
        "vault_items",
        // New in version 86 (OB-59), and empty.
        "profile_migrations",
        // New in version 91 (OB-64), and empty.
        "wiki_pending",
        // New in version 93 (OB-78c), and empty.
        "recipes",
        "recipe_versions",
        // New in version 94 (CN-09), and empty.
        "composio_accounts",
        "composio_links",
        "composio_tool_risk",
        // New in version 96 (CN-01a), and empty.
        "mcp_connectors",
        "mcp_connector_tool_risk",
        // New in version 97 (OB-86), and empty.
        "bot_order",
        // New in version 98 (CN-01b), and empty.
        "mcp_oauth_pending",
        // New in version 100 (RF-14), and empty.
        "hub_config_settings",
        // New in version 101 (Approval Brain), and empty.
        "approval_brain",
      ]),
    ).toEqual(others);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(migrate(db, BEFORE_V102).applied).toEqual([]);
  });

  test("a post-DF-59 Hub (version 73) keeps its default and named accounts, backfills a harness brain with no account to the default one, and changes no other row", () => {
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 74),
    );
    seedChat();
    // A brain no RPC writes any more, but a hand edit or an old build could have left.
    db.exec(`${bot("b_bare", '{"kind":"harness","runtimeId":"codex"}')}
      ${bot("b_work", '{"kind":"harness","runtimeId":"codex","accountId":"work","model":"gpt-5.5"}')}
      ${bot("b_legacy", '{"kind":"runtime","runtimeId":"codex","accountId":"work"}')}
      INSERT INTO runtime_accounts (id, runtime_id, label, created_at) VALUES ('work', 'codex', 'Work', 1);
      INSERT INTO default_brain (singleton, brain) VALUES (1, '{"kind":"harness","runtimeId":"codex","accountId":"work","model":"gpt-5.5"}');
      INSERT INTO default_model (singleton, provider_id, model) VALUES (1, '${PRV}', 'deepseek-chat');`);
    const before = counts();
    const beforeBots = botData();
    const others = snapshot([
      "bots",
      // OB-61 rewrites conversations (kind, expiry, a main chat's title).
      "conversations",
      "default_model",
      "connector_connections",
      "schema_migrations",
    ]);
    expect(migrate(db, BEFORE_V102).applied).toEqual([
      74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91,
      92, 93, 94, 95, 96, 97, 98, 99, 100, 101,
    ]);
    expect(tableNames()).not.toContain("default_model");
    // The default the owner chose wins over the leftover default model.
    expect(storedDefault()).toEqual({
      ...HARNESS("codex", "work"),
      model: "gpt-5.5",
    });
    expect(brains()).toEqual({
      b_api: { kind: "api", providerId: PRV, model: "deepseek-chat" },
      b_bare: HARNESS("codex"),
      b_boss: HARNESS("claude-code"),
      b_codex: {
        ...HARNESS("codex"),
        model: "gpt-5.5",
        reasoning: "high",
      },
      b_legacy: HARNESS("codex", "work"),
      b_work: { ...HARNESS("codex", "work"), model: "gpt-5.5" },
    });
    expect(counts()).toEqual(before);
    expect(botData()).toEqual(beforeBots);
    // `hub_settings` is new in version 75 (DF-65), and empty.
    expect(
      snapshot([
        "bots",
        "connector_connections",
        "schema_migrations",
        "hub_settings",
        "vault_items",
        "profile_migrations",
        // New in version 91 (OB-64), and empty.
        "wiki_pending",
        // New in version 93 (OB-78c), and empty.
        "recipes",
        "recipe_versions",
        // New in version 94 (CN-09), and empty.
        "composio_accounts",
        "composio_links",
        "composio_tool_risk",
        // New in version 96 (CN-01a), and empty.
        "mcp_connectors",
        "mcp_connector_tool_risk",
        // New in version 97 (OB-86), and empty.
        "bot_order",
        // New in version 98 (CN-01b), and empty.
        "mcp_oauth_pending",
        // New in version 100 (RF-14), and empty.
        "hub_config_settings",
        // New in version 101 (Approval Brain), and empty.
        "approval_brain",
        // OB-61 rewrites conversations (kind, expiry, a main chat's title).
        "conversations",
      ]),
    ).toEqual(others);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(migrate(db, BEFORE_V102).applied).toEqual([]);
  });

  test("an API default migrated to version 73 and explicitly cleared stays cleared when the old table is dropped", () => {
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 72),
    );
    seedChat();
    db.exec(
      `INSERT INTO default_model (singleton, provider_id, model) VALUES (1, '${PRV}', 'deepseek-chat');`,
    );
    expect(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version < 74),
      ).applied,
    ).toEqual([72, 73]);
    expect(storedDefault()).toEqual({
      kind: "api",
      providerId: PRV,
      model: "deepseek-chat",
    });
    // brain.default.set({ brain: null }) clears only the authoritative brain row.
    setStoredDefault(null);
    expect(storedDefault()).toBeNull();
    expect(count("default_model")).toBe(1);
    const before = snapshot([
      "default_model",
      "connector_connections",
      "schema_migrations",
      // OB-61 rewrites conversations (kind, expiry, a main chat's title).
      "conversations",
    ]);
    expect(migrate(db, BEFORE_V102).applied).toEqual([
      74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91,
      92, 93, 94, 95, 96, 97, 98, 99, 100, 101,
    ]);
    expect(storedDefault()).toBeNull();
    expect(count("default_brain")).toBe(0);
    expect(tableNames()).not.toContain("default_model");
    expect(
      snapshot([
        "connector_connections",
        "schema_migrations",
        "hub_settings",
        "vault_items",
        "profile_migrations",
        // New in version 91 (OB-64), and empty.
        "wiki_pending",
        // New in version 93 (OB-78c), and empty.
        "recipes",
        "recipe_versions",
        // New in version 94 (CN-09), and empty.
        "composio_accounts",
        "composio_links",
        "composio_tool_risk",
        // New in version 96 (CN-01a), and empty.
        "mcp_connectors",
        "mcp_connector_tool_risk",
        // New in version 97 (OB-86), and empty.
        "bot_order",
        // New in version 98 (CN-01b), and empty.
        "mcp_oauth_pending",
        // New in version 100 (RF-14), and empty.
        "hub_config_settings",
        // New in version 101 (Approval Brain), and empty.
        "approval_brain",
        "conversations",
      ]),
    ).toEqual(before);
    expect(migrate(db, BEFORE_V102).applied).toEqual([]);
  });

  test("a stored DF-32 runtime default with no account becomes its harness's default account", () => {
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 74),
    );
    db.exec(
      `INSERT INTO default_brain (singleton, brain) VALUES (1, '{"kind":"runtime","runtimeId":"claude-code","model":"opus"}');`,
    );
    migrate(db, BEFORE_V102);
    const stored = db
      .query<{ brain: string }, []>("SELECT brain FROM default_brain")
      .get();
    expect(stored && JSON.parse(stored.brain)).toEqual({
      ...HARNESS("claude-code"),
      model: "opus",
    });
    expect(storedDefault()).toEqual({
      ...HARNESS("claude-code"),
      model: "opus",
    });
  });
});

test("DF-65 adds the owner's switches as a new table, with every feature off and the runtime sandbox on, and changes no existing row", () => {
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version < 75),
  );
  db.exec(
    "INSERT INTO runtime_settings (runtime_id, enabled) VALUES ('codex', 1);",
  );
  const dump = (name: string) =>
    db.query(`SELECT * FROM ${name} ORDER BY rowid`).all();
  const before = Object.fromEntries(tables().map((t) => [t, dump(t)]));
  expect(MIGRATIONS.find((m) => m.name === "hub_settings")?.version).toBe(75);
  expect(migrate(db).applied).toEqual([
    75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93,
    94, 95, 96, 97, 98, 99, 100, 101, 102, 103, 104, 105, 106, 107, 108, 109,
    110, 111, 112, 113, 114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124,
    125, 126, 127, 128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139,
    140, 141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154,
    155, 156, 157, 158, 159, 160, 161, 162, 163,
  ]);
  for (const [name, rows] of Object.entries(before)) {
    // Version 102 (OB-89) drops the default brain's table, 104 (OB-96) drops the
    // trusted-model list, 109 drops legacy card tables, and 110 drops `projects`; all empty here.
    if (
      name === "schema_migrations" ||
      name === "default_brain" ||
      name === "model_trust" ||
      name === "projects" ||
      name === "cards" ||
      name === "card_notes" ||
      name === "card_outcomes" ||
      name === "card_runs" ||
      name === "dev_teams" ||
      name === "project_lessons"
    )
      continue;
    expect(dump(name)).toEqual(rows);
  }
  expect(hubSettingsRepo(db).all()).toEqual({
    features: {
      sharing: false,
      routines: true,
      projects: true,
      devices: true,
    },
    runtimeSandbox: true,
  });
  hubSettingsRepo(db).set("runtimeSandbox", false);
  hubSettingsRepo(db).set("routines", false);
  expect(hubSettingsRepo(db).get("runtimeSandbox")).toBe(false);
  expect(hubSettingsRepo(db).get("routines")).toBe(false);
  hubSettingsRepo(db).set("routines", true);
  expect(hubSettingsRepo(db).get("routines")).toBe(true);
  // Only the five known keys and 0/1 are stored.
  expect(() =>
    db.exec("INSERT INTO hub_settings (key, value) VALUES ('sandbox', 0)"),
  ).toThrow();
  expect(() =>
    db.exec("INSERT INTO hub_settings (key, value) VALUES ('devices', 2)"),
  ).toThrow();
});

test("AA-03 adds a subscription's content mode, existing rows read as content-free", () => {
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version < 82),
  );
  db.exec(`INSERT INTO users (id, display_name, role, created_at, disabled)
    VALUES ('usr_owner', 'Owner', 'owner', 1, 0);
    INSERT INTO push_subscriptions
      (id, user_id, session, endpoint, p256dh, auth, failures, created_at)
    VALUES ('psh_old', 'usr_owner', 's1', 'https://push.example/old', 'B', 'A', 0, 1);`);
  expect(MIGRATIONS.find((m) => m.version === 82)?.name).toBe(
    "push_subscription_content",
  );
  expect(migrate(db).applied).toEqual([
    82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100,
    101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115,
    116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 130,
    131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145,
    146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160,
    161, 162, 163,
  ]);
  expect(
    db
      .query("SELECT content FROM push_subscriptions WHERE id = 'psh_old'")
      .get(),
  ).toEqual({ content: "none" });
  // Only the two modes are storable.
  expect(() =>
    db.exec(
      "UPDATE push_subscriptions SET content = 'everything' WHERE id = 'psh_old'",
    ),
  ).toThrow(/CHECK/);
  expect(() =>
    db.exec(
      "UPDATE push_subscriptions SET content = 'preview' WHERE id = 'psh_old'",
    ),
  ).not.toThrow();
});

test("OB-61 makes the newest live one-bot chat per bot the main chat, and every other a never-expiring topic", () => {
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version < 89),
  );
  db.exec(`INSERT INTO users (id, display_name, role, created_at, disabled)
    VALUES ('usr_a', 'Alice', 'owner', 1, 0), ('usr_b', 'Bob', 'member', 1, 0);
    INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at)
    VALUES ('bot_one', 'usr_a', 'Boss', 'preset:boss', '', '[]', '[]', '"all"', 'personal', 1, 1),
      ('bot_two', 'usr_a', 'Coder', 'preset:coder', '', '[]', '[]', '"all"', 'personal', 1, 1),
      ('bot_shared', 'usr_a', 'Family', 'preset:home', '', '[]', '[]', '"all"', 'shared', 1, 1);
    UPDATE bots SET shared_with = '["usr_b"]' WHERE id = 'bot_shared';
    INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at, archived_at)
    VALUES ('cnv_old', 'usr_a', 'bot_one', 'Old question', 1, 10, NULL),
      ('cnv_new', 'usr_a', 'bot_one', 'Newest question', 2, 20, NULL),
      ('cnv_gone', 'usr_a', 'bot_one', 'Archived question', 3, 30, 30),
      ('cnv_group', 'usr_a', 'bot_one', 'With Coder', 4, 40, NULL),
      ('cnv_other', 'usr_b', 'bot_shared', 'Member history', 5, 50, NULL);
    INSERT INTO conversation_participant_bots (user_id, conversation_id, bot_id, position, added_at)
    VALUES ('usr_a', 'cnv_old', 'bot_one', 0, 1), ('usr_a', 'cnv_new', 'bot_one', 0, 2),
      ('usr_a', 'cnv_gone', 'bot_one', 0, 3), ('usr_a', 'cnv_group', 'bot_one', 0, 4),
      ('usr_a', 'cnv_group', 'bot_two', 1, 4), ('usr_b', 'cnv_other', 'bot_shared', 0, 5);
    INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, created_at)
    VALUES ('msg_old', 'usr_a', 'cnv_old', 'user', 'keep me', 1, 10);`);
  expect(MIGRATIONS.find((m) => m.version === 89)?.name).toBe("topical_chats");
  // Only 89 here: OB-66's purge (90) is its own test and would take cnv_gone.
  const through89 = MIGRATIONS.filter((m) => m.version <= 89);
  expect(migrate(db, through89).applied).toEqual([89]);
  const rows = db
    .query<
      { id: string; kind: string; expiry_days: number | null; title: string },
      []
    >("SELECT id, kind, expiry_days, title FROM conversations ORDER BY id")
    .all();
  expect(rows).toEqual([
    {
      id: "cnv_gone",
      kind: "topic",
      expiry_days: null,
      title: "Archived question",
    },
    { id: "cnv_group", kind: "topic", expiry_days: null, title: "With Coder" },
    {
      id: "cnv_new",
      kind: "main",
      expiry_days: null,
      title: "Newest question",
    },
    { id: "cnv_old", kind: "topic", expiry_days: null, title: "Old question" },
    {
      id: "cnv_other",
      kind: "main",
      expiry_days: null,
      title: "Member history",
    },
  ]);
  // Nothing a user had disappears: the old topic keeps its message.
  expect(
    db.query("SELECT text FROM messages WHERE id = 'msg_old'").get(),
  ).toEqual({ text: "keep me" });
  // The database itself keeps one main chat per user and bot.
  expect(() =>
    db.exec(
      `INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at, kind)
       VALUES ('cnv_second', 'usr_a', 'bot_one', 'Boss', 60, 60, 'main')`,
    ),
  ).toThrow(/UNIQUE/);
  // Idempotent: a rerun applies nothing and leaves every conversation as it is.
  expect(
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 89),
    ).applied,
  ).toEqual([]);
  expect(
    db
      .query(
        "SELECT id, kind, expiry_days, title FROM conversations ORDER BY id",
      )
      .all(),
  ).toEqual(rows);
});

test("OB-66 keeps a card run's record when the Project Mode bot it ran under is a live one the user made (Sol, #483)", () => {
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version < 90),
  );
  db.exec(`INSERT INTO users (id, display_name, role, created_at, disabled)
    VALUES ('usr_a', 'Alice', 'owner', 1, 0);
    INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at, archived_at)
    VALUES ('bot_pm', 'usr_a', 'Project Mode', 'preset:default', '', '[]', '[]', '"all"', 'personal', 1, 1, NULL);
    INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at, archived_at, kind, expiry_days)
    VALUES ('cnv_card', 'usr_a', 'bot_pm', 'Card run', 1, 40, 40, 'topic', NULL),
      ('cnv_old', 'usr_a', 'bot_pm', 'An archived chat', 1, 50, 50, 'topic', NULL);
    INSERT INTO runs (id, user_id, conversation_id, bot_id, status, trigger_kind, tainted, taint_sources, started_at)
    VALUES ('run_card', 'usr_a', 'cnv_card', 'bot_pm', 'succeeded', 'user', 1, '[]', 40);`);
  // The outcome row is the card's own provenance; its project and card rows don't matter here.
  db.exec("PRAGMA foreign_keys = OFF");
  db.exec(`INSERT INTO card_outcomes (run_id, user_id, project_id, card_id, kind, created_at)
    VALUES ('run_card', 'usr_a', 'prj_x', 'crd_x', 'done', 41)`);
  db.exec("PRAGMA foreign_keys = ON");
  expect(migrate(db).applied).toEqual([
    90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101, 102, 103, 104, 105, 106,
    107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118, 119, 120, 121,
    122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132, 133, 134, 135, 136,
    137, 138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151,
    152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163,
  ]);
  expect(
    db.query("SELECT id, run_record FROM conversations ORDER BY id").all(),
  ).toEqual([{ id: "cnv_card", run_record: 1 }]);
  expect(db.query("SELECT id FROM runs").all()).toEqual([{ id: "run_card" }]);
  expect(db.query("SELECT id FROM bots").all()).toEqual([{ id: "bot_pm" }]);
});

test("OB-66 purges archived chats and archived bots once, and keeps a card run's record", () => {
  migrate(
    db,
    MIGRATIONS.filter((m) => m.version < 90),
  );
  db.exec(`INSERT INTO users (id, display_name, role, created_at, disabled)
    VALUES ('usr_a', 'Alice', 'owner', 1, 0), ('usr_b', 'Bob', 'member', 1, 0);
    INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at, archived_at)
    VALUES ('bot_live', 'usr_a', 'Boss', 'preset:boss', '', '[]', '[]', '"all"', 'personal', 1, 1, NULL),
      ('bot_gone', 'usr_a', 'Old bot', 'preset:default', '', '[]', '[]', '"all"', 'shared', 1, 1, NULL),
      ('bot_carrier', 'usr_a', 'Project Mode', 'preset:default', '', '[]', '[]', '"all"', 'personal', 1, 1, 5);
    UPDATE bots SET shared_with = '["usr_b"]' WHERE id = 'bot_gone';
    INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at, archived_at, kind, expiry_days)
    VALUES ('cnv_archived', 'usr_a', 'bot_live', 'Old chat', 1, 10, 10, 'topic', NULL),
      ('cnv_live', 'usr_a', 'bot_live', 'Live chat', 1, 20, NULL, 'main', NULL),
      ('cnv_gone', 'usr_b', 'bot_gone', 'Chat with an archived bot', 1, 30, NULL, 'main', NULL),
      ('cnv_card', 'usr_a', 'bot_carrier', 'Card run', 1, 40, 40, 'topic', NULL);
    INSERT INTO conversation_participant_bots (user_id, conversation_id, bot_id, position, added_at)
    VALUES ('usr_a', 'cnv_archived', 'bot_live', 0, 1),
      ('usr_a', 'cnv_live', 'bot_live', 0, 1),
      ('usr_b', 'cnv_gone', 'bot_gone', 0, 1),
      ('usr_a', 'cnv_card', 'bot_carrier', 0, 1);
    INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, created_at)
    VALUES ('msg_archived', 'usr_a', 'cnv_archived', 'user', 'gone', 1, 10),
      ('msg_live', 'usr_a', 'cnv_live', 'user', 'kept', 1, 20),
      ('msg_card', 'usr_a', 'cnv_card', 'user', 'the card text', 1, 40);
    INSERT INTO runs (id, user_id, conversation_id, bot_id, status, trigger_kind, tainted, taint_sources, started_at)
    VALUES ('run_gone', 'usr_b', 'cnv_gone', 'bot_gone', 'succeeded', 'user', 1, '[]', 30),
      ('run_elsewhere', 'usr_a', 'cnv_live', 'bot_gone', 'succeeded', 'user', 1, '[]', 21);
    INSERT INTO routines (id, user_id, bot_id, conversation_id, title, prompt, cron, timezone, enabled, next_run_at, created_at, updated_at)
    VALUES ('rtn_gone', 'usr_b', 'bot_gone', 'cnv_gone', 'Cook', 'cook', '0 18 * * *', 'UTC', 1, 99, 1, 1);
    INSERT INTO memories (user_id, scope, entry_key, bot_id, device_id, content, source, created_at, updated_at)
    VALUES ('usr_b', 'bot_user', 'note', 'bot_gone', NULL, 'likes tea', 'user', 1, 1);
    INSERT INTO audit_log (user_id, ts, kind, bot_id, status)
    VALUES ('usr_a', 5, 'bot.deleted', 'bot_gone', 'done');
    INSERT INTO events (user_id, seq, ts, type, conversation_id, data)
    VALUES ('usr_a', 1, 10, 'message.created', 'cnv_archived', '{}'),
      ('usr_a', 2, 40, 'message.created', 'cnv_card', '{}'),
      ('usr_b', 1, 30, 'message.created', 'cnv_gone', '{}');
    -- The bot is archived after the member's chat exists, as the old bot.delete did.
    UPDATE bots SET archived_at = 5 WHERE id = 'bot_gone';`);
  expect(MIGRATIONS.find((m) => m.version === 90)?.name).toBe(
    "delete_outright",
  );
  expect(migrate(db).applied).toEqual([
    90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101, 102, 103, 104, 105, 106,
    107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118, 119, 120, 121,
    122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132, 133, 134, 135, 136,
    137, 138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151,
    152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163,
  ]);
  // Archived chats are gone with their messages and events; live ones stay.
  expect(
    db
      .query("SELECT id FROM conversations ORDER BY id")
      .all()
      .map((r) => (r as { id: string }).id),
  ).toEqual(["cnv_card", "cnv_live"]);
  expect(db.query("SELECT id FROM messages ORDER BY id").all()).toEqual([
    { id: "msg_card" },
    { id: "msg_live" },
  ]);
  // The archived bot is gone with its chat and its run, routine and memory rows; a member's
  // run of it in a live chat goes too. The Project Mode carrier stays for its card run.
  expect(
    db
      .query("SELECT id FROM bots ORDER BY id")
      .all()
      .map((r) => (r as { id: string }).id),
  ).toEqual(["bot_carrier", "bot_live"]);
  expect(db.query("SELECT id FROM runs ORDER BY id").all()).toEqual([]);
  expect(db.query("SELECT id FROM routines").all()).toEqual([]);
  expect(db.query("SELECT user_id FROM memories").all()).toEqual([]);
  expect(
    db
      .query(
        "SELECT conversation_id, bot_id FROM conversation_participant_bots",
      )
      .all(),
  ).toEqual([
    { conversation_id: "cnv_card", bot_id: "bot_carrier" },
    { conversation_id: "cnv_live", bot_id: "bot_live" },
  ]);
  // The card run's record stays, marked, with its message and event.
  expect(
    db
      .query("SELECT run_record FROM conversations WHERE id = 'cnv_card'")
      .get(),
  ).toEqual({ run_record: 1 });
  expect(
    db
      .query("SELECT type FROM events WHERE conversation_id = 'cnv_card'")
      .all(),
  ).toEqual([{ type: "message.created" }]);
  expect(
    db
      .query("SELECT type FROM events WHERE conversation_id = 'cnv_archived'")
      .all(),
  ).toEqual([]);
  // Audit rows survive (INV-20).
  expect(db.query("SELECT kind, bot_id FROM audit_log").all()).toEqual([
    { kind: "bot.deleted", bot_id: "bot_gone" },
  ]);
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  // One-time: a rerun applies nothing and deletes nothing more.
  expect(migrate(db).applied).toEqual([]);
  expect(
    db
      .query("SELECT id FROM conversations ORDER BY id")
      .all()
      .map((r) => (r as { id: string }).id),
  ).toEqual(["cnv_card", "cnv_live"]);
});

describe("RF-13: the frozen legacy block (v1..v99)", () => {
  test("the legacy block is exactly v1..v99, and its pinned digest proves not one byte of its SQL drifted in the move", () => {
    expect(LEGACY_MIGRATIONS.length).toBe(99);
    expect(LEGACY_MIGRATIONS.map((m) => m.version)).toEqual(
      Array.from({ length: 99 }, (_, i) => i + 1),
    );
    // sha256 over (version, name, checksum) of every legacy migration, in order — the
    // same three fields a live Hub pins in schema_migrations. Pinned to the digest of
    // the verbatim v1..v99 on main before the split into legacy-v0-v99.ts (RF-13), so
    // any edit to a shipped migration fails here instead of at a deployed Hub's
    // startup checksum check.
    const digest = createHash("sha256");
    for (const m of LEGACY_MIGRATIONS) {
      digest.update(`${m.version}\n${m.name}\n${checksum(m)}\n`);
    }
    expect(digest.digest("hex")).toBe(
      "89d1b8f3a1cf97f5ff6dd992e4aa6327a633c5ef27661d64d2339847a4592ae6",
    );
  });

  test("the registry is the frozen block followed by the per-file v100+ list, and nothing else", () => {
    expect(MIGRATIONS.slice(0, LEGACY_MIGRATIONS.length)).toEqual([
      ...LEGACY_MIGRATIONS,
    ]);
    expect(MIGRATIONS.slice(LEGACY_MIGRATIONS.length)).toEqual([
      ...V100_PLUS_MIGRATIONS,
    ]);
    expect(V100_PLUS_MIGRATIONS.every((m) => m.version >= 100)).toBe(true);
  });
});

describe("RF-13: the per-file v100+ convention", () => {
  /** The one file a v100+ migration may live in: vNNN_<name>.ts, zero-padded to 3 digits. */
  const fileName = (m: Pick<Migration, "version" | "name">) =>
    `v${String(m.version).padStart(3, "0")}_${m.name}.ts`;
  const STRICT_FILE = /^v[0-9]{3,}_[a-z][a-z0-9_]*\.ts$/;
  const INFRASTRUCTURE = new Set(["index.ts", "legacy-v0-v99.ts"]);

  /** Convention violations, empty when the registry and the migrations/ directory agree. */
  const violations = (
    migrations: readonly Migration[],
    files: readonly string[],
  ): string[] => {
    const found: string[] = [];
    const registered = new Set(
      migrations.filter((m) => m.version >= 100).map(fileName),
    );
    for (const m of migrations) {
      if (m.version >= 100) {
        const expected = fileName(m);
        if (!STRICT_FILE.test(expected)) {
          found.push(
            `migration ${m.version} (${m.name}) has invalid filename ${expected}`,
          );
        } else if (!files.includes(expected)) {
          found.push(
            `migration ${m.version} (${m.name}) has no file ${expected}`,
          );
        }
      }
    }
    for (const f of files) {
      if (INFRASTRUCTURE.has(f)) continue;
      if (!STRICT_FILE.test(f)) {
        found.push(`${f} is not a vNNN_<name>.ts migration file`);
      } else if (!registered.has(f)) {
        found.push(`${f} is not registered in V100_PLUS_MIGRATIONS`);
      }
    }
    return found;
  };

  test("the checker itself rejects missing, stray, mismatched, and any malformed non-infrastructure filenames", () => {
    const v100: Migration = { version: 100, name: "widgets", sql: "SELECT 1;" };
    // Registered, but its file was never created.
    expect(violations([v100], ["index.ts"])).toEqual([
      "migration 100 (widgets) has no file v100_widgets.ts",
    ]);
    // A file sits in migrations/ that no migration registered.
    expect(
      violations([v100], ["index.ts", "v100_widgets.ts", "v101_gadgets.ts"]),
    ).toEqual(["v101_gadgets.ts is not registered in V100_PLUS_MIGRATIONS"]);
    // A migration renamed without its file: both halves of the mismatch show.
    expect(
      violations([{ ...v100, name: "gadgets" }], ["v100_widgets.ts"]),
    ).toEqual([
      "migration 100 (gadgets) has no file v100_gadgets.ts",
      "v100_widgets.ts is not registered in V100_PLUS_MIGRATIONS",
    ]);
    // Malformed / non-convention source modules — wrong padding, missing digits,
    // uppercase prefix, or arbitrary helper module names — are all rejected.
    expect(
      violations(
        [v100],
        [
          "index.ts",
          "legacy-v0-v99.ts",
          "v100_widgets.ts",
          "v10_widgets.ts",
          "v_bad.ts",
          "widgets.ts",
          "V100_widgets.ts",
        ],
      ),
    ).toEqual([
      "v10_widgets.ts is not a vNNN_<name>.ts migration file",
      "v_bad.ts is not a vNNN_<name>.ts migration file",
      "widgets.ts is not a vNNN_<name>.ts migration file",
      "V100_widgets.ts is not a vNNN_<name>.ts migration file",
    ]);
  });

  test("every v100+ migration has its file, and no stray or malformed file sits in migrations/", () => {
    const files = readdirSync(join(import.meta.dir, "migrations")).filter(
      (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
    );
    expect(files).toContain("index.ts");
    expect(files).toContain("legacy-v0-v99.ts");
    expect(violations(MIGRATIONS, files)).toEqual([]);
  });
});

describe("RF-13: upgrade chains from older checkpoints", () => {
  /**
   * sqlite_master's tables, indexes and triggers with their CREATE text, ignoring
   * SQLite's own bookkeeping (autoindexes, the AUTOINCREMENT sequence table).
   */
  const schemaDump = (database: Database) =>
    database
      .query(
        `SELECT type, name, sql FROM sqlite_master
         WHERE name NOT LIKE 'sqlite_autoindex_%'
           AND name <> 'sqlite_sequence'
         ORDER BY type, name`,
      )
      .all();

  const expectHealthy = (database: Database) => {
    expect(database.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(database.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
  };

  const freshDatabase = () => {
    const fresh = new Database(":memory:", { strict: true });
    fresh.exec("PRAGMA foreign_keys = ON");
    migrate(fresh);
    return fresh;
  };

  test("checkpoint A (v65): a Hub seeded before the later rebuilds upgrades to the same schema as a fresh Hub, keeping its rows", () => {
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 65),
    );
    db.exec(`INSERT INTO users (id, display_name, role, created_at, disabled, avatar) VALUES
      ('usr_owner', 'Owner', 'owner', 1, 0, 'preset:coder'),
      ('usr_member', 'Member', 'member', 1, 0, NULL);
      INSERT INTO devices (id, user_id, name, kind, status, policy, created_at)
        VALUES ('dev_laptop', 'usr_owner', 'Laptop', 'desktop', 'paired', '{}', 1);
      INSERT INTO providers (id, user_id, kind, name, auth, secret_ref, models, enabled, created_at)
        VALUES ('prv_a', 'usr_owner', 'openai-compatible', 'Kept provider', 'api_key', 'vault:kept', '["m1"]', 1, 1);
      INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at)
        VALUES ('bot_boss', 'usr_owner', 'Boss', 'preset:boss', 'Keep me', '["shell"]', '[]', '"all"', 'personal', 1, 2);
      INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at)
        VALUES ('cnv_main', 'usr_owner', 'bot_boss', 'Kept title', 1, 2);
      INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, created_at)
        VALUES ('msg_1', 'usr_owner', 'cnv_main', 'user', 'keep me', 1, 2);
      INSERT INTO attachments (id, user_id, call_id, media_type, size, name, created_at)
        VALUES ('att_1', 'usr_owner', 'call_1', 'image/png', 16, 'keep.png', 3);
      INSERT INTO memories (user_id, scope, entry_key, bot_id, device_id, content, source, created_at, updated_at)
        VALUES ('usr_owner', 'user', 'note:00000001', NULL, NULL, 'likes tea', 'user', 1, 2);`);
    expect(schemaVersion(db)).toBe(65);
    expect(migrate(db).applied).toEqual(
      MIGRATIONS.filter((m) => m.version > 65).map((m) => m.version),
    );
    expectHealthy(db);
    const fresh = freshDatabase();
    expectHealthy(fresh);
    expect(schemaDump(db)).toEqual(schemaDump(fresh));
    fresh.close();
    // Every seeded row is still there, carrying what later migrations did to it.
    expect(
      db.query("SELECT id, display_name, avatar FROM users ORDER BY id").all(),
    ).toEqual([
      { id: "usr_member", display_name: "Member", avatar: null },
      { id: "usr_owner", display_name: "Owner", avatar: "preset:coder" },
    ]);
    expect(db.query("SELECT name FROM devices").get()).toEqual({
      name: "Laptop",
    });
    expect(db.query("SELECT secret_ref FROM providers").get()).toEqual({
      secret_ref: "vault:kept",
    });
    expect(
      db.query("SELECT instructions, tools, brain, sandbox FROM bots").get(),
    ).toEqual({
      instructions: "Keep me",
      // SV-02 (version 83) offers vault_list to every bot that doesn't have it yet.
      tools: '["shell","vault_list"]',
      // DF-32 (version 68): no model of its own, so a bare api brain.
      brain: '{"kind":"api"}',
      // NULL reads as sandboxed through the protocol default (SB-02); no migration
      // after the seed touches the column.
      sandbox: null,
    });
    expect(db.query("SELECT title, kind FROM conversations").get()).toEqual({
      // OB-61 (version 89): the one live chat with that bot becomes the main chat.
      title: "Kept title",
      kind: "main",
    });
    expect(db.query("SELECT text FROM messages").get()).toEqual({
      text: "keep me",
    });
    expect(
      db.query("SELECT created_at, claimed_at FROM attachments").get(),
    ).toEqual({
      created_at: 3,
      // OB-47 (version 84): every existing attachment was attached when created.
      claimed_at: 3,
    });
    expect(db.query("SELECT content FROM memories").get()).toEqual({
      content: "likes tea",
    });
  });

  test("checkpoint B (v98): mcp_connectors rows seeded before the v99 OAuth rebuild survive it with their values and NULL OAuth state", () => {
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 98),
    );
    db.exec(`INSERT INTO users (id, display_name, role, created_at, disabled)
      VALUES ('usr_owner', 'Owner', 'owner', 1, 0);
      INSERT INTO mcp_connectors (id, user_id, catalogue_id, name, url, host, vault_ref, tools, tool_count, status, last_error, created_at, updated_at, last_used_at) VALUES
        ('mc_bokydo', 'usr_owner', 'bokydo', 'BokyDo', 'https://mcp.example/bokydo', 'mcp.example', NULL, '["fetch"]', 1, 'connected', NULL, 1, 2, 3),
        ('mc_custom', 'usr_owner', 'custom', 'Custom', 'https://mcp.example/c', 'mcp.example', 'vault:kept', '[]', 0, 'error', 'boom', 1, 2, NULL);
      INSERT INTO mcp_connector_tool_risk (user_id, server_id, tool, risk, updated_at)
        VALUES ('usr_owner', 'mc_custom', 'fetch', 'read', 5);`);
    expect(schemaVersion(db)).toBe(98);
    expect(migrate(db).applied).toEqual(
      MIGRATIONS.filter((m) => m.version > 98).map((m) => m.version),
    );
    expectHealthy(db);
    const fresh = freshDatabase();
    expect(schemaDump(db)).toEqual(schemaDump(fresh));
    fresh.close();
    // The rebuild kept every column the connector had, and the OAuth half reads as
    // "no grant" for a row that predates it (CN-01b's backfill is NULL, not a default).
    expect(
      db
        .query(
          `SELECT id, name, url, host, vault_ref, tools, tool_count, status,
             last_error, created_at, updated_at, last_used_at,
             oauth_ref, oauth_client_id, oauth_token_endpoint,
             oauth_authorization_server, oauth_scopes, oauth_expires_at
           FROM mcp_connectors ORDER BY id`,
        )
        .all(),
    ).toEqual([
      {
        id: "mc_bokydo",
        name: "BokyDo",
        url: "https://mcp.example/bokydo",
        host: "mcp.example",
        vault_ref: null,
        tools: '["fetch"]',
        tool_count: 1,
        status: "connected",
        last_error: null,
        created_at: 1,
        updated_at: 2,
        last_used_at: 3,
        oauth_ref: null,
        oauth_client_id: null,
        oauth_token_endpoint: null,
        oauth_authorization_server: null,
        oauth_scopes: null,
        oauth_expires_at: null,
      },
      {
        id: "mc_custom",
        name: "Custom",
        url: "https://mcp.example/c",
        host: "mcp.example",
        vault_ref: "vault:kept",
        tools: "[]",
        tool_count: 0,
        status: "error",
        last_error: "boom",
        created_at: 1,
        updated_at: 2,
        last_used_at: null,
        oauth_ref: null,
        oauth_client_id: null,
        oauth_token_endpoint: null,
        oauth_authorization_server: null,
        oauth_scopes: null,
        oauth_expires_at: null,
      },
    ]);
    // The risk table was never rebuilt, so its row is exactly as seeded.
    expect(db.query("SELECT * FROM mcp_connector_tool_risk").all()).toEqual([
      {
        user_id: "usr_owner",
        server_id: "mc_custom",
        tool: "fetch",
        risk: "read",
        updated_at: 5,
      },
    ]);
    expect(
      db.query("SELECT COUNT(*) AS n FROM mcp_oauth_pending").get(),
    ).toEqual({ n: 0 });
  });
});

describe("RF-14: v100_hub_config_settings", () => {
  test("upgrades cleanly from v99, enforces runtime-only CHECK + JSON constraints, and persists via hubConfigSettingsRepo", () => {
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 99),
    );
    expect(schemaVersion(db)).toBe(99);
    expect(migrate(db).applied).toEqual([
      100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114,
      115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126, 127, 128, 129,
      130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144,
      145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159,
      160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);
    expect(migrate(db).applied).toEqual([]);

    const repo = hubConfigSettingsRepo(db, () => 1_700_000_000_000);
    expect(repo.list()).toEqual([]);
    expect(repo.all()).toEqual({});

    const owner = newId("user");
    repo.set("projectMaxWorkers", 4, owner, 100);
    repo.set("memoryWriteApproval", true, owner, 200);
    expect(repo.get("projectMaxWorkers")).toEqual({
      key: "projectMaxWorkers",
      value: 4,
      updatedAt: 100,
      updatedBy: owner,
    });
    expect(repo.all()).toEqual({
      memoryWriteApproval: true,
      projectMaxWorkers: 4,
    });

    // Update overwrites value, updatedAt, updatedBy in place.
    repo.set("projectMaxWorkers", 6, owner, 300);
    expect(repo.get("projectMaxWorkers")?.value).toBe(6);
    expect(repo.get("projectMaxWorkers")?.updatedAt).toBe(300);
    expect(repo.delete("projectMaxWorkers")).toBe(true);
    expect(repo.get("projectMaxWorkers")).toBeNull();

    // Direct SQLite tampering with Layer 1 bootstrap keys or invalid JSON fails closed.
    for (const badKey of [
      "token",
      "BOKY_TOKEN",
      "vaultKey",
      "allowedOrigins",
      "hindsightUrl",
      "BOKY_HINDSIGHT_URL",
      "webSearch",
      "BOKY_WEB_SEARCH",
      "host",
      "dataDir",
      "unknownKey",
    ]) {
      expect(() =>
        db
          .query(
            "INSERT INTO hub_config_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)",
          )
          .run(badKey, '"tampered"', 1, owner),
      ).toThrow();
    }
    expect(() =>
      db
        .query(
          "INSERT INTO hub_config_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)",
        )
        .run("logLevel", "not-json{", 1, owner),
    ).toThrow();
  });
});

describe("v101_approval_brain", () => {
  test("upgrades cleanly from v100, enforces singleton + JSON constraints, and persists via runtimeSettingsRepo", () => {
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 100),
    );
    expect(schemaVersion(db)).toBe(100);
    expect(migrate(db).applied).toEqual([
      101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115,
      116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 130,
      131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145,
      146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160,
      161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);
    expect(migrate(db).applied).toEqual([]);
    const settings = runtimeSettingsRepo(db);
    expect(settings.approvalBrainRef()).toBeNull();

    settings.setApprovalBrain({
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "default",
      model: "sonnet",
    });
    expect(settings.approvalBrainRef()).toEqual({
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "default",
      model: "sonnet",
    });

    settings.setApprovalBrain(null);
    expect(settings.approvalBrainRef()).toBeNull();

    // Singleton and JSON constraints fail closed on direct SQLite writes.
    expect(() =>
      db
        .query("INSERT INTO approval_brain (singleton, brain) VALUES (2, '{}')")
        .run(),
    ).toThrow();
    expect(() =>
      db
        .query(
          "INSERT INTO approval_brain (singleton, brain) VALUES (1, 'not-json{')",
        )
        .run(),
    ).toThrow();
  });
});

describe("v102_drop_default_brain (OB-89)", () => {
  const PRV = "prv_p6egyxc9yz9q85d0xharde65pm";
  const GONE = "prv_0000000000000000000000gone";
  /** A version-101 Hub: an owner, a provider, and bots with and without a brain of their own. */
  const seed = (dflt: string | null) => {
    migrate(db, BEFORE_V102);
    db.exec(`INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('u', 'Owner', 'owner', 1, 0);
      INSERT INTO providers (id, user_id, kind, name, auth, models, enabled, created_at)
        VALUES ('${PRV}', 'u', 'openai-compatible', 'DeepSeek', 'none', '["deepseek-chat"]', 1, 1);
      INSERT INTO model_presets (id, user_id, scope, name, provider_id, model, created_at)
        VALUES ('mpr_p6egyxc9yz9q85d0xharde65pm', 'u', 'hub', 'Fast', '${PRV}', 'deepseek-chat', 1);
      INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at, brain)
        VALUES ('b_bare', 'u', 'Bare', 'preset:default', '', '[]', '[]', '"all"', 'personal', 1, 1, '{"kind":"api"}'),
               ('b_null', 'u', 'Null', 'preset:default', '', '[]', '[]', '"all"', 'personal', 1, 1, NULL),
               ('b_harness', 'u', 'Coder', 'preset:coder', '', '[]', '[]', '"all"', 'personal', 1, 1, '{"kind":"harness","runtimeId":"codex","accountId":"work"}');
      INSERT INTO bots (id, user_id, name, avatar, instructions, model, tools, skills, allowed_devices, visibility, created_at, updated_at, brain, reasoning_effort)
        VALUES ('b_model', 'u', 'Writer', 'preset:writer', '', '{"providerId":"${PRV}","model":"deepseek-chat"}', '[]', '[]', '"all"', 'personal', 1, 1, '{"kind":"api","providerId":"${PRV}","model":"deepseek-chat"}', 'low'),
               ('b_effort', 'u', 'Effort', 'preset:default', '', NULL, '[]', '[]', '"all"', 'personal', 1, 1, '{"kind":"api"}', 'low');
      INSERT INTO bots (id, user_id, name, avatar, instructions, model_preset_id, tools, skills, allowed_devices, visibility, created_at, updated_at, brain)
        VALUES ('b_preset', 'u', 'Preset', 'preset:default', '', 'mpr_p6egyxc9yz9q85d0xharde65pm', '[]', '[]', '"all"', 'personal', 1, 1, '{"kind":"api"}');`);
    if (dflt !== null)
      db.query(
        "INSERT INTO default_brain (singleton, brain) VALUES (1, ?)",
      ).run(dflt);
  };
  const rows = () =>
    Object.fromEntries(
      db
        .query<
          {
            id: string;
            brain: string | null;
            model: string | null;
            model_preset_id: string | null;
            reasoning_effort: string | null;
          },
          []
        >(
          "SELECT id, brain, model, model_preset_id, reasoning_effort FROM bots ORDER BY id",
        )
        .all()
        .map((r) => [
          r.id,
          {
            brain: r.brain === null ? null : JSON.parse(r.brain),
            model: r.model === null ? null : JSON.parse(r.model),
            preset: r.model_preset_id,
            effort: r.reasoning_effort,
          },
        ]),
    );
  const own = ["b_harness", "b_model", "b_preset"] as const;
  const tableGone = () =>
    expect(
      db
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'default_brain'",
        )
        .all(),
    ).toEqual([]);

  test("is the next migration, in its own file", () => {
    expect(MIGRATIONS.find((m) => m.version === 102)?.name).toBe(
      "drop_default_brain",
    );
  });

  test("a harness default becomes the brain of every bot with nothing of its own, leaves every bot with its own brain, model or preset untouched, and the table goes", () => {
    const harness = {
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "default",
      model: "opus",
      reasoning: "high",
    };
    seed(JSON.stringify(harness));
    const before = rows();
    expect(migrate(db).applied).toEqual([
      102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116,
      117, 118, 119, 120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131,
      132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146,
      147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161,
      162, 163,
    ]);
    const after = rows();
    for (const id of ["b_bare", "b_null", "b_effort"])
      expect(after[id]?.brain).toEqual(harness);
    expect(after.b_bare?.model).toBeNull();
    // A bot's own effort column is kept as it was; the harness brain carries its own.
    expect(after.b_effort?.effort).toBe("low");
    for (const id of own) expect(after[id]).toEqual(before[id]);
    tableGone();
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(migrate(db).applied).toEqual([]);
  });

  test("an API default becomes each brainless bot's model and API brain, with the default's effort only where the bot had none", () => {
    seed(
      JSON.stringify({
        kind: "api",
        providerId: PRV,
        model: "deepseek-chat",
        reasoning: "high",
      }),
    );
    const before = rows();
    migrate(db);
    const after = rows();
    const model = { providerId: PRV, model: "deepseek-chat" };
    for (const id of ["b_bare", "b_null"])
      expect(after[id]).toEqual({
        brain: { kind: "api", ...model, reasoning: "high" },
        model,
        preset: null,
        effort: "high",
      });
    expect(after.b_effort).toEqual({
      brain: { kind: "api", ...model, reasoning: "low" },
      model,
      preset: null,
      effort: "low",
    });
    for (const id of own) expect(after[id]).toEqual(before[id]);
    tableGone();
  });

  test("with no default, no bot changes and the table still goes", () => {
    seed(null);
    const before = rows();
    migrate(db);
    expect(rows()).toEqual(before);
    tableGone();
  });

  test("an API default whose provider the owner turned off before upgrading writes nothing", () => {
    seed(
      JSON.stringify({ kind: "api", providerId: PRV, model: "deepseek-chat" }),
    );
    db.exec(`UPDATE providers SET enabled = 0 WHERE id = '${PRV}'`);
    const before = rows();
    migrate(db);
    expect(rows()).toEqual(before);
    tableGone();
  });

  test("an API default goes only to bots whose owner owns its provider, never to another user's brainless bot", () => {
    const model = { providerId: PRV, model: "deepseek-chat" };
    seed(JSON.stringify({ kind: "api", ...model }));
    db.exec(`INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('m', 'Member', 'member', 1, 0);
      INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at, brain)
        VALUES ('b_member', 'm', 'Mine', 'preset:default', '', '[]', '[]', '"all"', 'personal', 1, 1, NULL);`);
    migrate(db);
    const after = rows();
    expect(after.b_bare?.model).toEqual(model);
    expect(after.b_member).toEqual({
      brain: null,
      model: null,
      preset: null,
      effort: null,
    });
    tableGone();
  });

  for (const [what, accountId, row, copied] of [
    ["an account with no row", "gone", false, false],
    ["an account with its row", "work", true, true],
    ["the special pool account, with no row", "pool", false, true],
    ["the special default account, with no row", "default", false, true],
  ] as const)
    test(`a harness default on ${what} ${copied ? "is" : "is not"} copied to brainless bots`, () => {
      const harness = { kind: "harness", runtimeId: "codex", accountId };
      seed(JSON.stringify(harness));
      if (row)
        db.exec(
          `INSERT INTO runtime_accounts (runtime_id, id, created_at) VALUES ('codex', '${accountId}', 1)`,
        );
      const before = rows();
      migrate(db);
      const after = rows();
      for (const id of ["b_bare", "b_null", "b_effort"])
        expect(after[id]).toEqual(
          copied
            ? ({ ...before[id], brain: harness } as (typeof before)[string])
            : before[id],
        );
      for (const id of own) expect(after[id]).toEqual(before[id]);
      tableGone();
    });

  test("an API default whose provider row is gone writes nothing", () => {
    seed(
      JSON.stringify({ kind: "api", providerId: GONE, model: "deepseek-chat" }),
    );
    const before = rows();
    migrate(db);
    expect(rows()).toEqual(before);
    tableGone();
  });
});

describe("v103_secret_delivery (OB-92)", () => {
  test("adds a nullable delivery column that takes only the four delivery states", () => {
    const db = new Database(":memory:");
    migrate(db);
    const cols = db
      .query<{ name: string; notnull: number }, []>(
        "PRAGMA table_info(secret_requests)",
      )
      .all();
    expect(cols.find((c) => c.name === "delivery")).toMatchObject({
      notnull: 0,
    });
    const sql = db
      .query<{ sql: string }, []>(
        "SELECT sql FROM sqlite_master WHERE name = 'secret_requests'",
      )
      .get()?.sql;
    expect(sql).toContain("'submitting', 'entered', 'not_entered', 'unknown'");
  });
});

describe("v104_drop_model_trust (OB-96)", () => {
  test("drops the trusted-model list and clears every bot's untrusted-model tick, leaving the bot", () => {
    const db = new Database(":memory:");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 104),
    );
    db.exec(`INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('u', 'Owner', 'owner', 1, 0);
      INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at, untrusted_model_ack)
        VALUES ('b', 'u', 'SysAdmin', 'preset:boss', '', '[]', '[]', '"all"', 'personal', 1, 2, 'x:free');`);
    expect(migrate(db).applied).toEqual([
      104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118,
      119, 120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132, 133,
      134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148,
      149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163,
    ]);
    expect(
      db
        .query<{ n: number }, []>(
          "SELECT count(*) AS n FROM sqlite_master WHERE name = 'model_trust'",
        )
        .get()?.n,
    ).toBe(0);
    expect(
      db
        .query<{ name: string; ack: string | null }, []>(
          "SELECT name, untrusted_model_ack AS ack FROM bots WHERE id = 'b'",
        )
        .get(),
    ).toEqual({ name: "SysAdmin", ack: null });
    expect(migrate(db).applied).toEqual([]);
  });
});

describe("v105_wiki_delete_tool (OB-97)", () => {
  test("gives wiki_delete to every bot that can write the wiki, once, and to no other bot", () => {
    const db = new Database(":memory:");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 105),
    );
    db.exec(
      `INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('u', 'Owner', 'owner', 1, 0);`,
    );
    const insert = db.query(
      `INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at)
        VALUES (?, 'u', ?, 'preset:boss', '', ?, '[]', '"all"', 'personal', 1, 2)`,
    );
    insert.run("b_wiki", "Wiki", '["wiki_read","wiki_write"]');
    insert.run("b_has", "Has", '["wiki_write","wiki_delete"]');
    insert.run("b_none", "None", '["wiki_read","shell"]');
    expect(migrate(db).applied).toEqual([
      105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118, 119,
      120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132, 133, 134,
      135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148, 149,
      150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163,
    ]);
    const tools = (id: string) =>
      JSON.parse(
        db
          .query<{ tools: string }, [string]>(
            "SELECT tools FROM bots WHERE id = ?",
          )
          .get(id)?.tools ?? "null",
      );
    expect(tools("b_wiki")).toEqual(["wiki_read", "wiki_write", "wiki_delete"]);
    expect(tools("b_has")).toEqual(["wiki_write", "wiki_delete"]);
    expect(tools("b_none")).toEqual(["wiki_read", "shell"]);
    expect(migrate(db).applied).toEqual([]);
  });
});

describe("v106_runtime_antigravity (OB-99)", () => {
  test("lets Antigravity hold a settings row and an account, keeps every existing row, and still refuses an unknown runtime", () => {
    const db = new Database(":memory:");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 106),
    );
    db.exec(`INSERT INTO runtime_settings (runtime_id, enabled) VALUES ('codex', 1);
      INSERT INTO runtime_accounts (id, runtime_id, label, email, created_at) VALUES ('default', 'codex', 'Mine', 'a@b.c', 7);`);
    expect(() =>
      db.exec(
        "INSERT INTO runtime_settings (runtime_id, enabled) VALUES ('antigravity', 1)",
      ),
    ).toThrow();
    expect(migrate(db).applied).toEqual([
      106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118, 119, 120,
      121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132, 133, 134, 135,
      136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148, 149, 150,
      151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163,
    ]);
    db.exec(`INSERT INTO runtime_settings (runtime_id, enabled) VALUES ('antigravity', 1);
      INSERT INTO runtime_accounts (id, runtime_id, label, created_at) VALUES ('default', 'antigravity', '', 8);`);
    expect(
      db
        .query<{ id: string; enabled: number }, []>(
          "SELECT runtime_id AS id, enabled FROM runtime_settings ORDER BY runtime_id",
        )
        .all(),
    ).toEqual([
      { id: "antigravity", enabled: 1 },
      { id: "codex", enabled: 1 },
    ]);
    expect(
      db
        .query<{ label: string; email: string | null }, []>(
          "SELECT label, email FROM runtime_accounts WHERE runtime_id = 'codex'",
        )
        .get(),
    ).toEqual({ label: "Mine", email: "a@b.c" });
    expect(() =>
      db.exec(
        "INSERT INTO runtime_settings (runtime_id, enabled) VALUES ('gemini', 1)",
      ),
    ).toThrow();
    expect(migrate(db).applied).toEqual([]);
  });
});

describe("v107_vault_sudo (SV-12)", () => {
  test("lets the Vault hold a sudo item, keeps every existing item and index, and still refuses an unknown type", () => {
    const db = new Database(":memory:");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 107),
    );
    db.exec(
      "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('usr_0123456789abcdefghjkmnpqrs', 'Ann', 'owner', 1, 0)",
    );
    const row = (id: string, type: string) =>
      `INSERT INTO vault_items (id, user_id, type, name, fields, bots, status, source, bot_id, has_username, has_password, has_totp, has_note, rp_id, brand, last4, expires_at, created_at, updated_at, last_used_at) VALUES ('${id}', 'usr_0123456789abcdefghjkmnpqrs', '${type}', 'n', '{}', '"all"', 'active', 'settings', NULL, 0, 1, 0, 0, NULL, 'visa', '4242', 99, 2, 3, 4)`;
    db.exec(row("vlt_0000000000000000000000000a", "card"));
    expect(() =>
      db.exec(row("vlt_0000000000000000000000000b", "sudo")),
    ).toThrow();
    const before = db.query("SELECT * FROM vault_items").all();
    expect(migrate(db).applied).toEqual([
      107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118, 119, 120, 121,
      122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132, 133, 134, 135, 136,
      137, 138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151,
      152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163,
    ]);
    expect(db.query("SELECT * FROM vault_items").all()).toEqual(before);
    db.exec(row("vlt_0000000000000000000000000b", "sudo"));
    expect(() =>
      db.exec(row("vlt_0000000000000000000000000c", "ssh")),
    ).toThrow();
    expect(
      db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'vault_items' AND name LIKE 'idx_%' ORDER BY name",
        )
        .all()
        .map((r) => r.name),
    ).toEqual(["idx_vault_items_expires", "idx_vault_items_user"]);
  });
});

describe("v108_bot_kanban_projects", () => {
  test("upgrades cleanly from v107, adds bot/project/card columns and card_notes table, and enforces CHECK constraints", () => {
    const db = new Database(":memory:");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 108),
    );
    expect(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version <= 108),
      ).applied,
    ).toEqual([108]);
    expect(schemaVersion(db)).toBe(108);
    expect(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version <= 108),
      ).applied,
    ).toEqual([]);
    const tables = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'card_notes'",
      )
      .all();
    expect(tables.map((t) => t.name)).toEqual(["card_notes"]);
    db.exec(
      "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('usr_0123456789abcdefghjkmnpqrs', 'Ann', 'owner', 1, 0)",
    );
    expect(() =>
      db.exec(
        "INSERT INTO bots (id, user_id, name, avatar, instructions, personality, tools, skills, allowed_devices, visibility, shared_with, created_at, updated_at, sandbox, project_role) VALUES ('bot_0123456789abcdefghjkmnpqrs', 'usr_0123456789abcdefghjkmnpqrs', 'B', 'preset:default', '', '', '[]', '[]', '[]', 'personal', '[]', 1, 1, '{\"mode\":\"sandboxed\"}', 'invalid_role')",
      ),
    ).toThrow();
  });
});

describe("v109_project_room_notes", () => {
  test("upgrades cleanly from v108, preserves existing card notes, and allows project-level notes with NULL card_id", () => {
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 108),
    );
    db.exec(`
      INSERT INTO users (id, display_name, role, created_at, disabled)
        VALUES ('usr_owner01', 'Owner', 'owner', 1, 0);
      INSERT INTO projects (id, user_id, goal, status, team, limits, workspace, created_at, updated_at, mode)
        VALUES ('prj_1', 'usr_owner01', 'Build todo app', 'running', 'null', '{"concurrency":2,"maxTurns":100,"maxAttempts":10}', '{"kind":"board"}', 1, 1, 'bots');
      INSERT INTO cards (id, project_id, user_id, title, description, done_when, deps, tier, tags, board_column, attempts, created_at, updated_at)
        VALUES ('crd_1', 'prj_1', 'usr_owner01', 'Init', 'Setup', 'Ready', '[]', 'low', '[]', 'ready', 0, 1, 1);
      INSERT INTO card_notes (id, project_id, card_id, user_id, author, bot_id, model, text, reason, created_at)
        VALUES ('cnt_1', 'prj_1', 'crd_1', 'usr_owner01', 'orchestrator', NULL, NULL, 'Worker matched', 'best match', 10);
    `);
    expect(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version <= 112),
      ).applied,
    ).toEqual([109, 110, 111, 112]);
    expect(schemaVersion(db)).toBe(112);
    db.exec(`
      INSERT INTO card_notes (id, project_id, card_id, user_id, author, bot_id, model, text, reason, created_at)
        VALUES ('cnt_room', 'prj_1', NULL, 'usr_owner01', 'owner', NULL, NULL, 'Keep UI minimal', 'Room message', 20);
    `);
    const rows = db
      .query<{ id: string; card_id: string | null; text: string }, []>(
        "SELECT id, card_id, text FROM card_notes ORDER BY created_at",
      )
      .all();
    expect(rows).toEqual([
      { id: "cnt_1", card_id: "crd_1", text: "Worker matched" },
      { id: "cnt_room", card_id: null, text: "Keep UI minimal" },
    ]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(
      db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'card_notes' AND name LIKE 'idx_%' ORDER BY name",
        )
        .all()
        .map((r) => r.name),
    ).toEqual(["idx_card_notes_card", "idx_card_notes_project"]);
  });
});

describe("v110_git_repos", () => {
  test("upgrades cleanly from v109, creates git_accounts table, and adds valid bots.repos column", () => {
    const db = new Database(":memory:");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 109),
    );
    expect(migrate(db).applied).toEqual([
      110, 111, 112, 113, 114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124,
      125, 126, 127, 128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139,
      140, 141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154,
      155, 156, 157, 158, 159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);
    expect(migrate(db).applied).toEqual([]);
    const tables = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'git_accounts'",
      )
      .all();
    expect(tables.map((t) => t.name)).toEqual(["git_accounts"]);
    db.exec(
      "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('usr_0123456789abcdefghjkmnpqrs', 'Ann', 'owner', 1, 0)",
    );
    expect(() =>
      db.exec(
        "INSERT INTO git_accounts (id, user_id, provider, label, base_url, vault_ref, status, created_at, updated_at) VALUES ('git_bad', 'usr_0123456789abcdefghjkmnpqrs', 'bitbucket', 'Bad', 'https://bitbucket.org', 'vlt_1', 'connected', 1, 1)",
      ),
    ).toThrow();
    expect(() =>
      db.exec(
        "INSERT INTO bots (id, user_id, name, avatar, instructions, personality, tools, skills, allowed_devices, visibility, shared_with, created_at, updated_at, sandbox, repos) VALUES ('bot_0123456789abcdefghjkmnpqrs', 'usr_0123456789abcdefghjkmnpqrs', 'B', 'preset:default', '', '', '[]', '[]', '[]', 'personal', '[]', 1, 1, '{\"mode\":\"sandboxed\"}', 'not-json')",
      ),
    ).toThrow();
    db.exec(
      "INSERT INTO git_accounts (id, user_id, provider, label, base_url, username, email, vault_ref, status, created_at, updated_at) VALUES ('git_0123456789abcdefghjkmnpqrs', 'usr_0123456789abcdefghjkmnpqrs', 'forgejo', 'Work', 'https://git.example.com', 'alice', 'alice@example.com', 'vlt_1', 'connected', 1, 1)",
    );
    db.exec(
      'INSERT INTO bots (id, user_id, name, avatar, instructions, personality, tools, skills, allowed_devices, visibility, shared_with, created_at, updated_at, sandbox, repos) VALUES (\'bot_0123456789abcdefghjkmnpqrs\', \'usr_0123456789abcdefghjkmnpqrs\', \'B\', \'preset:default\', \'\', \'\', \'[]\', \'[]\', \'[]\', \'personal\', \'[]\', 1, 1, \'{"mode":"sandboxed"}\', \'[{"accountId":"git_0123456789abcdefghjkmnpqrs","provider":"forgejo","baseUrl":"https://git.example.com","owner":"acme","name":"web-app","permission":"branch_pr"}]\')',
    );
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("v111_vault_ssh_key", () => {
  test("upgrades cleanly from v110, preserves existing rows, and accepts ssh_key type only in known set", () => {
    const db = new Database(":memory:");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 110),
    );
    db.exec(
      "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('usr_0123456789abcdefghjkmnpqrs', 'Ann', 'owner', 1, 0)",
    );
    const row = (id: string, type: string) =>
      `INSERT INTO vault_items (id, user_id, type, name, fields, bots, status, source, bot_id, has_username, has_password, has_totp, has_note, rp_id, brand, last4, expires_at, created_at, updated_at, last_used_at) VALUES ('${id}', 'usr_0123456789abcdefghjkmnpqrs', '${type}', 'n', '{}', '"all"', 'active', 'settings', NULL, 0, 0, 0, 0, NULL, NULL, NULL, NULL, 2, 3, NULL)`;
    db.exec(row("vlt_0000000000000000000000000a", "sudo"));
    expect(() =>
      db.exec(row("vlt_0000000000000000000000000b", "ssh_key")),
    ).toThrow();
    const before = db.query("SELECT * FROM vault_items").all();
    expect(migrate(db).applied).toEqual([
      111, 112, 113, 114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125,
      126, 127, 128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140,
      141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155,
      156, 157, 158, 159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);
    expect(migrate(db).applied).toEqual([]);
    expect(db.query("SELECT * FROM vault_items").all()).toEqual(before);
    db.exec(row("vlt_0000000000000000000000000b", "ssh_key"));
    expect(() =>
      db.exec(row("vlt_0000000000000000000000000c", "gpg")),
    ).toThrow();
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(
      db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'vault_items' AND name LIKE 'idx_%' ORDER BY name",
        )
        .all()
        .map((r) => r.name),
    ).toEqual(["idx_vault_items_expires", "idx_vault_items_user"]);
  });
});

describe("v112_git_account_unverified", () => {
  test("upgrades cleanly from v111, preserves existing rows, and accepts unverified status only in known set", () => {
    const db = new Database(":memory:");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 111),
    );
    db.exec(
      "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('usr_0123456789abcdefghjkmnpqrs', 'Ann', 'owner', 1, 0)",
    );
    const insertAccount = (id: string, status: string) =>
      `INSERT INTO git_accounts (id, user_id, provider, label, base_url, username, email, vault_ref, status, created_at, updated_at) VALUES ('${id}', 'usr_0123456789abcdefghjkmnpqrs', 'forgejo', 'Work', 'https://git.example.com', 'alice', NULL, 'vlt_1', '${status}', 1, 1)`;
    db.exec(insertAccount("git_0000000000000000000000000a", "connected"));
    expect(() =>
      db.exec(insertAccount("git_0000000000000000000000000b", "unverified")),
    ).toThrow();
    const before = db.query("SELECT * FROM git_accounts").all();
    expect(migrate(db).applied).toEqual([
      112, 113, 114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126,
      127, 128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141,
      142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156,
      157, 158, 159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);
    expect(migrate(db).applied).toEqual([]);
    expect(db.query("SELECT * FROM git_accounts").all()).toEqual(before);
    db.exec(insertAccount("git_0000000000000000000000000b", "unverified"));
    expect(() =>
      db.exec(insertAccount("git_0000000000000000000000000c", "bogus")),
    ).toThrow();
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(
      db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'git_accounts' AND name LIKE 'idx_%' ORDER BY name",
        )
        .all()
        .map((r) => r.name),
    ).toEqual(["idx_git_accounts_user"]);
  });
});

describe("v113_agent_projects", () => {
  test("upgrades cleanly from v112, drops legacy project/card/dev_team tables, creates new todo tables, and enforces constraints", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    const upTo113 = MIGRATIONS.filter((m) => m.version <= 113);
    migrate(
      db,
      upTo113.filter((m) => m.version <= 112),
    );
    expect(schemaVersion(db)).toBe(112);

    expect(migrate(db, upTo113).applied).toEqual([113]);
    expect(schemaVersion(db)).toBe(113);
    expect(migrate(db, upTo113).applied).toEqual([]);

    const names = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      )
      .all()
      .map((r) => r.name);

    for (const legacy of [
      "cards",
      "card_notes",
      "card_outcomes",
      "card_runs",
      "dev_teams",
      "project_lessons",
    ]) {
      expect(names).not.toContain(legacy);
    }
    for (const next of [
      "projects",
      "tasks",
      "task_blockers",
      "task_comments",
    ]) {
      expect(names).toContain(next);
    }

    db.exec(
      "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('usr_1', 'Owner', 'owner', 1, 0)",
    );
    db.exec(
      "INSERT INTO projects (id, user_id, name, description, status, created_by_kind, created_by_bot_id, created_at, updated_at) VALUES ('prj_1', 'usr_1', 'Todo', NULL, 'active', 'user', NULL, 1, 1)",
    );
    // Reject mismatched created_by_kind / created_by_bot_id.
    expect(() =>
      db.exec(
        "INSERT INTO projects (id, user_id, name, description, status, created_by_kind, created_by_bot_id, created_at, updated_at) VALUES ('prj_bad', 'usr_1', 'Bad', NULL, 'active', 'bot', NULL, 1, 1)",
      ),
    ).toThrow();
    // Reject self-parent task.
    expect(() =>
      db.exec(
        "INSERT INTO tasks (id, project_id, user_id, parent_task_id, title, description, status, priority, assignee_bot_id, assigned_by_kind, assigned_by_bot_id, position, created_by_kind, created_by_bot_id, created_at, updated_at) VALUES ('tsk_self', 'prj_1', 'usr_1', 'tsk_self', 'Bad', NULL, 'todo', 'medium', NULL, NULL, NULL, 0, 'user', NULL, 1, 1)",
      ),
    ).toThrow();

    db.exec(
      "INSERT INTO tasks (id, project_id, user_id, parent_task_id, title, description, status, priority, assignee_bot_id, assigned_by_kind, assigned_by_bot_id, position, created_by_kind, created_by_bot_id, created_at, updated_at) VALUES ('tsk_root', 'prj_1', 'usr_1', NULL, 'Root', NULL, 'todo', 'high', 'bot_1', 'bot', 'bot_2', 0, 'bot', 'bot_2', 1, 1)",
    );
    // Reject self-blocker.
    expect(() =>
      db.exec(
        "INSERT INTO task_blockers (project_id, user_id, task_id, blocker_task_id, created_at) VALUES ('prj_1', 'usr_1', 'tsk_root', 'tsk_root', 1)",
      ),
    ).toThrow();

    // Cascade delete from project removes child tasks.
    db.exec("DELETE FROM projects WHERE id = 'prj_1'");
    expect(db.query("SELECT COUNT(*) AS n FROM tasks").get()).toEqual({ n: 0 });
  });
});

describe("v114_tasks_and_brain_swarm", () => {
  test("upgrades cleanly from v113, replaces project tables with tasks + brain_settings, preserves git_accounts/ssh_key/repos, and migrates bot tools", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 113),
    );
    expect(schemaVersion(db)).toBe(113);

    db.exec(
      "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('usr_1', 'Owner', 'owner', 1, 0)",
    );
    db.exec(
      "INSERT INTO git_accounts (id, user_id, provider, label, base_url, username, email, vault_ref, status, created_at, updated_at) VALUES ('git_1', 'usr_1', 'github', 'Work', 'https://api.github.com', 'alice', NULL, 'vlt_1', 'unverified', 1, 1)",
    );
    db.exec(
      `INSERT INTO vault_items (id, user_id, type, name, fields, bots, status, source, bot_id, has_username, has_password, has_totp, has_note, rp_id, brand, last4, expires_at, created_at, updated_at, last_used_at)
       VALUES ('vlt_ssh1', 'usr_1', 'ssh_key', 'Prod SSH', '{}', '"all"', 'active', 'settings', NULL, 0, 0, 0, 0, NULL, NULL, NULL, NULL, 1, 1, NULL)`,
    );
    const insertBot = db.query(
      `INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at, archived_at, repos)
       VALUES (?, 'usr_1', ?, 'preset:boss', '', ?, '[]', '"all"', 'personal', 1, 1, ?, ?)`,
    );
    insertBot.run(
      "bot_live",
      "Boss",
      '["shell","think","project_list","project_manage","task_list","task_get","task_manage","task_comment"]',
      null,
      '[{"accountId":"git_1","provider":"github","baseUrl":"https://api.github.com","owner":"org","name":"repo","permission":"read"}]',
    );
    insertBot.run("bot_plain", "Plain", '["shell"]', null, null);
    insertBot.run("bot_arch", "Archived", '["think","project_list"]', 5, null);

    expect(migrate(db).applied).toEqual([
      114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126, 127, 128,
      129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143,
      144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158,
      159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);
    expect(migrate(db).applied).toEqual([]);

    expect(db.query("SELECT id, status FROM git_accounts").all()).toEqual([
      { id: "git_1", status: "unverified" },
    ]);
    expect(db.query("SELECT id, type FROM vault_items").all()).toEqual([
      { id: "vlt_ssh1", type: "ssh_key" },
    ]);
    expect(
      db.query("SELECT repos FROM bots WHERE id = 'bot_live'").get(),
    ).toEqual({
      repos:
        '[{"accountId":"git_1","provider":"github","baseUrl":"https://api.github.com","owner":"org","name":"repo","permission":"read"}]',
    });

    const names = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      )
      .all()
      .map((r) => r.name);
    for (const removed of ["projects", "task_blockers", "task_comments"]) {
      expect(names).not.toContain(removed);
    }
    expect(names).toContain("tasks");
    expect(names).toContain("brain_settings");

    const tools = (id: string) =>
      JSON.parse(
        db
          .query<{ tools: string }, [string]>(
            "SELECT tools FROM bots WHERE id = ?",
          )
          .get(id)?.tools ?? "null",
      );
    expect(tools("bot_live")).toEqual([
      "shell",
      "think",
      "task_list",
      "task_spawn",
      "task_handoff",
      "task_settle",
      "task_checkin",
      "task_cancel",
    ]);
    expect(tools("bot_plain")).toEqual(["shell"]);
    expect(tools("bot_arch")).toEqual(["think"]);

    // Verify brain_settings repo methods + tasks constraints
    const settings = runtimeSettingsRepo(db);
    expect(settings.allowSwarm("api:prv_1")).toBe(false);
    settings.setAllowSwarm("api:prv_1", true, 100);
    expect(settings.allowSwarm("api:prv_1")).toBe(true);
    settings.setAllowSwarm("api:prv_1", false, 200);
    expect(settings.allowSwarm("api:prv_1")).toBe(false);
    settings.deleteBrainSettings("api:prv_1");
    expect(settings.allowSwarm("api:prv_1")).toBe(false);

    db.exec(
      "INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at, kind, expiry_days) VALUES ('cnv_1', 'usr_1', 'bot_live', 'Task', 1, 1, 'topic', NULL)",
    );
    db.exec(
      "INSERT INTO tasks (id, user_id, bot_id, conversation_id, title, prompt, state, created_by_kind, created_by_bot_id, created_at, updated_at) VALUES ('tsk_1', 'usr_1', 'bot_live', 'cnv_1', 'Configure', 'Run checks', 'working', 'user', NULL, 1, 1)",
    );
    // Settled task must have settled_at.
    expect(() =>
      db.exec(
        "INSERT INTO tasks (id, user_id, bot_id, conversation_id, title, prompt, state, created_by_kind, created_by_bot_id, created_at, updated_at, settled_at) VALUES ('tsk_bad', 'usr_1', 'bot_live', 'cnv_1', 'Bad', 'Run', 'settled', 'user', NULL, 1, 1, NULL)",
      ),
    ).toThrow();
    // Cascade delete from conversation removes task.
    db.exec("DELETE FROM conversations WHERE id = 'cnv_1'");
    expect(db.query("SELECT COUNT(*) AS n FROM tasks").get()).toEqual({ n: 0 });
  });
});

describe("v115_purge_legacy_project_events", () => {
  test("purges removed project/card/janitor and v113 task events while keeping v114 task and conversation events and leaving event_seq untouched", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 114),
    );
    expect(schemaVersion(db)).toBe(114);

    const userId = newId("user");
    const botId = newId("bot");
    const convId = newId("conversation");
    const taskId = newId("task");
    const deletedTaskId = newId("task");

    db.query(
      "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES (?, 'Owner', 'owner', 1, 0)",
    ).run(userId);
    db.query(
      "INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at) VALUES (?, ?, 'Boss', 'preset:boss', '', '[]', '[]', '\"all\"', 'personal', 1, 1)",
    ).run(botId, userId);
    db.query(
      "INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at, kind, expiry_days) VALUES (?, ?, ?, 'Task thread', 1, 1, 'topic', NULL)",
    ).run(convId, userId, botId);

    const insertRawEvent = db.query(
      "INSERT INTO events (user_id, seq, ts, type, conversation_id, data) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const insertSeq = db.query(
      "INSERT INTO event_seq (user_id, last_seq) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET last_seq = excluded.last_seq",
    );

    const legacyTypes = [
      "project.proposed",
      "project.updated",
      "project.deleted",
      "card.updated",
      "card.deleted",
      "card.note",
      "task.comment.created",
      "task.comment.deleted",
      "janitor.alert",
    ] as const;

    let seq = 0;
    for (const type of legacyTypes) {
      seq++;
      insertRawEvent.run(userId, seq, 100 + seq, type, null, "{}");
    }
    // Legacy v113 task.updated and task.deleted carried projectId / task.projectId.
    seq++;
    insertRawEvent.run(
      userId,
      seq,
      100 + seq,
      "task.updated",
      null,
      JSON.stringify({ task: { id: "tsk_legacy", projectId: "prj_1" } }),
    );
    seq++;
    insertRawEvent.run(
      userId,
      seq,
      100 + seq,
      "task.deleted",
      null,
      JSON.stringify({ taskId: "tsk_legacy", projectId: "prj_1", userId }),
    );

    // Valid events matching current v114 protocol schemas.
    seq++;
    const convSeq = seq;
    insertRawEvent.run(
      userId,
      convSeq,
      200,
      "conversation.created",
      convId,
      JSON.stringify({
        conversation: {
          id: convId,
          userId,
          botId,
          title: "Task thread",
          createdAt: 1,
          updatedAt: 1,
          kind: "topic",
          expiryDays: null,
        },
      }),
    );
    seq++;
    const taskUpdSeq = seq;
    insertRawEvent.run(
      userId,
      taskUpdSeq,
      201,
      "task.updated",
      null,
      JSON.stringify({
        task: {
          id: taskId,
          userId,
          botId,
          conversationId: convId,
          title: "Configure",
          prompt: "Check service",
          state: "working",
          createdBy: { kind: "user" },
          createdAt: 1,
          updatedAt: 1,
        },
      }),
    );
    seq++;
    const taskDelSeq = seq;
    insertRawEvent.run(
      userId,
      taskDelSeq,
      202,
      "task.deleted",
      null,
      JSON.stringify({ taskId: deletedTaskId, userId }),
    );
    insertSeq.run(userId, seq);

    expect(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version <= 115),
      ).applied,
    ).toEqual([115]);
    expect(schemaVersion(db)).toBe(115);
    expect(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version <= 115),
      ).applied,
    ).toEqual([]);

    const surviving = db
      .query<{ seq: number; type: string }, [string]>(
        "SELECT seq, type FROM events WHERE user_id = ? ORDER BY seq",
      )
      .all(userId);
    expect(surviving).toEqual([
      { seq: convSeq, type: "conversation.created" },
      { seq: taskUpdSeq, type: "task.updated" },
      { seq: taskDelSeq, type: "task.deleted" },
    ]);

    const repo = eventsRepo(db);
    expect(repo.headSeq(userId)).toBe(seq);
    expect(repo.list(userId, { after: 0 }).map((e) => e.type)).toEqual([
      "conversation.created",
      "task.updated",
      "task.deleted",
    ]);
  });
});

describe("v116_task_checkins", () => {
  test("adds task check-in/recovery columns, due-checkin index, and grants task_checkin to active task-enabled bots", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 115),
    );
    expect(schemaVersion(db)).toBe(115);

    const userId = newId("user");
    const taskBotId = newId("bot");
    const archivedBotId = newId("bot");
    const bareBotId = newId("bot");
    db.query(
      "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES (?, 'Owner', 'owner', 1, 0)",
    ).run(userId);
    db.query(
      "INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at) VALUES (?, ?, 'Boss', 'preset:boss', '', '[\"task_spawn\",\"task_settle\"]', '[]', '\"all\"', 'personal', 1, 1)",
    ).run(taskBotId, userId);
    db.query(
      "INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at, archived_at) VALUES (?, ?, 'Old', 'preset:boss', '', '[\"task_spawn\"]', '[]', '\"all\"', 'personal', 1, 1, 2)",
    ).run(archivedBotId, userId);
    db.query(
      "INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at) VALUES (?, ?, 'Bare', 'preset:boss', '', '[\"think\"]', '[]', '\"all\"', 'personal', 1, 1)",
    ).run(bareBotId, userId);

    expect(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version <= 116),
      ).applied,
    ).toEqual([116]);
    expect(schemaVersion(db)).toBe(116);

    const taskCols = (
      db.query("PRAGMA table_info(tasks)").all() as { name: string }[]
    ).map((c) => c.name);
    expect(taskCols).toEqual(
      expect.arrayContaining([
        "checkin_at",
        "checkin_prompt",
        "checkin_count",
        "stall_recoveries",
      ]),
    );
    const indexes = (
      db
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tasks'",
        )
        .all() as { name: string }[]
    ).map((i) => i.name);
    expect(indexes).toContain("idx_tasks_checkin_due");

    const toolsOf = (id: string) =>
      JSON.parse(
        (
          db.query("SELECT tools FROM bots WHERE id = ?").get(id) as {
            tools: string;
          }
        ).tools,
      ) as string[];
    expect(toolsOf(taskBotId)).toEqual([
      "task_spawn",
      "task_settle",
      "task_checkin",
    ]);
    expect(toolsOf(archivedBotId)).toEqual(["task_spawn"]);
    expect(toolsOf(bareBotId)).toEqual(["think"]);
  });
});

describe("v117_push_subscription_summary", () => {
  test("upgrades cleanly from v116, preserves existing rows and indexes, accepts summary, and rejects unknown modes", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 116),
    );
    expect(schemaVersion(db)).toBe(116);

    db.exec(`INSERT INTO users (id, display_name, role, created_at, disabled)
      VALUES ('usr_owner', 'Owner', 'owner', 1, 0);
      INSERT INTO push_subscriptions
        (id, user_id, session, endpoint, p256dh, auth, content, failures, created_at)
      VALUES
        ('psh_none', 'usr_owner', 's1', 'https://push.example/none', 'B', 'A', 'none', 0, 1),
        ('psh_prev', 'usr_owner', 's1', 'https://push.example/prev', 'B', 'A', 'preview', 2, 2);`);

    expect(() =>
      db.exec(
        "UPDATE push_subscriptions SET content = 'summary' WHERE id = 'psh_none'",
      ),
    ).toThrow(/CHECK/);

    expect(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version <= 117),
      ).applied,
    ).toEqual([117]);
    expect(schemaVersion(db)).toBe(117);
    expect(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version <= 117),
      ).applied,
    ).toEqual([]);

    expect(
      db
        .query(
          "SELECT id, content, failures FROM push_subscriptions ORDER BY id",
        )
        .all(),
    ).toEqual([
      { id: "psh_none", content: "none", failures: 0 },
      { id: "psh_prev", content: "preview", failures: 2 },
    ]);

    expect(() =>
      db.exec(
        "UPDATE push_subscriptions SET content = 'summary' WHERE id = 'psh_none'",
      ),
    ).not.toThrow();
    expect(() =>
      db.exec(
        "UPDATE push_subscriptions SET content = 'everything' WHERE id = 'psh_none'",
      ),
    ).toThrow(/CHECK/);

    expect(
      db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'push_subscriptions' AND name LIKE 'idx_%' ORDER BY name",
        )
        .all()
        .map((r) => r.name),
    ).toEqual([
      "idx_push_subscriptions_session",
      "idx_push_subscriptions_user",
    ]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("v118_purelymail_bot_email", () => {
  test("upgrades cleanly from v117, preserves agentmail rows, creates purelymail tables, and enforces constraints", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 117),
    );
    expect(schemaVersion(db)).toBe(117);

    const userId = newId("user");
    const botA = newId("bot");
    const botB = newId("bot");
    db.query(
      "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES (?, 'Owner', 'owner', 1, 0)",
    ).run(userId);
    const insertBot = db.query(
      "INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at) VALUES (?, ?, ?, 'preset:boss', '', '[]', '[]', '\"all\"', 'personal', 1, 1)",
    );
    insertBot.run(botA, userId, "Alpha");
    insertBot.run(botB, userId, "Beta");
    db.query(
      "INSERT INTO agentmail_accounts (user_id, vault_ref, status, created_at, updated_at) VALUES (?, 'vlt_am1', 'connected', 1, 1)",
    ).run(userId);
    db.query(
      "INSERT INTO agentmail_inboxes (bot_id, user_id, inbox_id, address, display_name, status, created_at, updated_at) VALUES (?, ?, 'am_inb_1', 'alpha@agentmail.to', 'Alpha', 'connected', 1, 1)",
    ).run(botA, userId);

    expect(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version <= 118),
      ).applied,
    ).toEqual([118]);
    expect(schemaVersion(db)).toBe(118);
    expect(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version <= 118),
      ).applied,
    ).toEqual([]);

    expect(
      db.query("SELECT bot_id, address FROM agentmail_inboxes").all(),
    ).toEqual([{ bot_id: botA, address: "alpha@agentmail.to" }]);

    const tables = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'purelymail_%' ORDER BY name",
      )
      .all()
      .map((r) => r.name);
    expect(tables).toEqual([
      "purelymail_inboxes",
      "purelymail_messages",
      "purelymail_seen",
      "purelymail_threads",
    ]);

    db.query(
      `INSERT INTO purelymail_inboxes
         (bot_id, user_id, address, display_name, username, vault_ref, protocol, delete_after_fetch,
          imap_folder, poll_interval_sec, smtp_host, smtp_port, inbound_host, inbound_port,
          status, created_at, updated_at)
       VALUES (?, ?, 'beta@example.com', 'Beta', 'beta@example.com', 'vlt_pm1', 'pop3', 1,
               'INBOX', 60, 'smtp.purelymail.com', 465, 'pop3.purelymail.com', 995, 'connected', 1, 1)`,
    ).run(botB, userId);

    // Invalid protocol, poll interval out of bounds, and duplicate address for same user fail closed.
    expect(() =>
      db
        .query(
          `INSERT INTO purelymail_inboxes
             (bot_id, user_id, address, display_name, username, vault_ref, protocol, delete_after_fetch,
              poll_interval_sec, status, created_at, updated_at)
           VALUES (?, ?, 'bad@example.com', 'Bad', 'bad@example.com', 'vlt_pm2', 'nntp', 1, 60, 'connected', 1, 1)`,
        )
        .run(botA, userId),
    ).toThrow();
    expect(() =>
      db
        .query(
          `INSERT INTO purelymail_inboxes
             (bot_id, user_id, address, display_name, username, vault_ref, protocol, delete_after_fetch,
              poll_interval_sec, status, created_at, updated_at)
           VALUES (?, ?, 'bad2@example.com', 'Bad2', 'bad2@example.com', 'vlt_pm2', 'pop3', 1, 10, 'connected', 1, 1)`,
        )
        .run(botA, userId),
    ).toThrow();
    expect(() =>
      db
        .query(
          `INSERT INTO purelymail_inboxes
             (bot_id, user_id, address, display_name, username, vault_ref, protocol, delete_after_fetch,
              poll_interval_sec, status, created_at, updated_at)
           VALUES (?, ?, 'beta@example.com', 'Dup', 'beta@example.com', 'vlt_pm2', 'pop3', 1, 60, 'connected', 1, 1)`,
        )
        .run(botA, userId),
    ).toThrow();

    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("v119_notification_preferences", () => {
  test("upgrades cleanly from v118, defaults tasks to 0 and others to 1, enforces CHECK constraints and ON DELETE CASCADE", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 118),
    );
    expect(schemaVersion(db)).toBe(118);

    const userId = newId("user");
    db.query(
      "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES (?, 'Owner', 'owner', 1, 0)",
    ).run(userId);

    expect(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version <= 119),
      ).applied,
    ).toEqual([119]);
    expect(schemaVersion(db)).toBe(119);
    expect(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version <= 119),
      ).applied,
    ).toEqual([]);

    db.query(
      "INSERT INTO user_notification_preferences (user_id, updated_at) VALUES (?, ?)",
    ).run(userId, 100);
    expect(
      db
        .query(
          "SELECT user_id, messages, approvals, errors, routines, tasks, updated_at FROM user_notification_preferences WHERE user_id = ?",
        )
        .get(userId),
    ).toEqual({
      user_id: userId,
      messages: 1,
      approvals: 1,
      errors: 1,
      routines: 1,
      tasks: 0,
      updated_at: 100,
    });

    for (const col of [
      "messages",
      "approvals",
      "errors",
      "routines",
      "tasks",
    ]) {
      expect(() =>
        db
          .query(
            `UPDATE user_notification_preferences SET ${col} = 2 WHERE user_id = ?`,
          )
          .run(userId),
      ).toThrow(/CHECK/);
      expect(() =>
        db
          .query(
            `UPDATE user_notification_preferences SET ${col} = -1 WHERE user_id = ?`,
          )
          .run(userId),
      ).toThrow(/CHECK/);
    }

    db.query("DELETE FROM users WHERE id = ?").run(userId);
    expect(
      db
        .query("SELECT * FROM user_notification_preferences WHERE user_id = ?")
        .get(userId),
    ).toBeNull();
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("v120_composio_link_accounts", () => {
  test("upgrades cleanly from v119, preserves existing composio_links rows with accounts defaulting to '[]', and accepts JSON arrays", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 119),
    );
    expect(schemaVersion(db)).toBe(119);

    const userId = newId("user");
    db.query(
      "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES (?, 'Owner', 'owner', 1, 0)",
    ).run(userId);
    db.query(
      `INSERT INTO composio_links
         (id, user_id, toolkit_slug, toolkit_name, connected_account_id, status, tools, last_error, created_at, updated_at)
       VALUES (?, ?, 'gmail', 'Gmail', 'ca_legacy_1', 'connected', '[]', NULL, 10, 20)`,
    ).run(newId("connector"), userId);

    expect(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version <= 120),
      ).applied,
    ).toEqual([120]);
    expect(schemaVersion(db)).toBe(120);
    expect(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version <= 120),
      ).applied,
    ).toEqual([]);

    const rows = db
      .query(
        "SELECT toolkit_slug, connected_account_id, status, accounts FROM composio_links WHERE user_id = ?",
      )
      .all(userId);
    expect(rows).toEqual([
      {
        toolkit_slug: "gmail",
        connected_account_id: "ca_legacy_1",
        status: "connected",
        accounts: "[]",
      },
    ]);

    const nextAccounts = JSON.stringify([
      { accountId: "ca_legacy_1", status: "connected", alias: "Personal" },
      { accountId: "ca_second_2", status: "pending", alias: "School" },
    ]);
    db.query(
      "UPDATE composio_links SET accounts = ? WHERE user_id = ? AND toolkit_slug = 'gmail'",
    ).run(nextAccounts, userId);

    expect(
      db
        .query(
          "SELECT accounts FROM composio_links WHERE user_id = ? AND toolkit_slug = 'gmail'",
        )
        .get(userId),
    ).toEqual({ accounts: nextAccounts });
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("v121_conversation_context_handoff", () => {
  test("widens messages.boundary_kind to permit handoff, preserves message rows & rowid order, and creates context/handoff tables with FKs", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 120),
    );
    expect(schemaVersion(db)).toBe(120);

    const userId = newId("user");
    const botId = newId("bot");
    const convId = newId("conversation");
    const msg1 = newId("message");
    const msg2 = newId("message");
    db.query(
      "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES (?, 'Owner', 'owner', 1, 0)",
    ).run(userId);
    db.query(
      "INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at) VALUES (?, ?, 'Boss', 'preset:boss', '', '[]', '[]', '\"all\"', 'personal', 1, 1)",
    ).run(botId, userId);
    db.query(
      "INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at, kind) VALUES (?, ?, ?, 'Main', 1, 1, 'main')",
    ).run(convId, userId, botId);
    db.query(
      "INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, created_at) VALUES (?, ?, ?, 'user', 'first', 1, 10)",
    ).run(msg1, userId, convId);
    db.query(
      "INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, created_at) VALUES (?, ?, ?, 'assistant', 'second', 1, 10)",
    ).run(msg2, userId, convId);

    const beforeRowids = db
      .query<{ id: string; rid: number }, [string]>(
        "SELECT id, rowid AS rid FROM messages WHERE conversation_id = ? ORDER BY rowid",
      )
      .all(convId);

    expect(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version <= 121),
      ).applied,
    ).toEqual([121]);
    expect(schemaVersion(db)).toBe(121);
    expect(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version <= 121),
      ).applied,
    ).toEqual([]);

    const afterRowids = db
      .query<{ id: string; rid: number }, [string]>(
        "SELECT id, rowid AS rid FROM messages WHERE conversation_id = ? ORDER BY rowid",
      )
      .all(convId);
    expect(afterRowids).toEqual(beforeRowids);

    const handoffBoundaryId = newId("message");
    db.query(
      "INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, boundary, boundary_kind, created_at) VALUES (?, ?, ?, 'system', '', 1, ?, 'handoff', 20)",
    ).run(
      handoffBoundaryId,
      userId,
      convId,
      JSON.stringify({
        kind: "handoff",
        label: "Context refreshed via handoff",
      }),
    );
    expect(() =>
      db
        .query(
          "INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, boundary_kind, created_at) VALUES (?, ?, ?, 'system', '', 1, 'bogus', 21)",
        )
        .run(newId("message"), userId, convId),
    ).toThrow(/CHECK/);

    const handoffId = "hnd_01j9a000000000000000000001";
    db.query(
      "INSERT INTO conversation_handoffs (id, user_id, conversation_id, bot_id, summary_text, source_tokens, tainted, taint_sources, trigger_kind, created_at, boundary_message_id) VALUES (?, ?, ?, ?, '## Active Goal\nShip', 410000, 1, '[\"web\"]', 'threshold', 20, ?)",
    ).run(handoffId, userId, convId, botId, handoffBoundaryId);
    db.query(
      "INSERT INTO conversation_context_state (conversation_id, user_id, used_tokens, window_tokens, threshold_tokens, strategy, last_turn_input_tokens, last_turn_cached_tokens, last_turn_output_tokens, last_activity_at, last_compacted_at, last_compaction_kind, handoff_id, updated_at) VALUES (?, ?, 0, 512000, 409600, 'handoff_rotate', 0, 0, 0, 20, 20, 'threshold', ?, 20)",
    ).run(convId, userId, handoffId);

    db.query("DELETE FROM conversations WHERE id = ?").run(convId);
    expect(
      db
        .query(
          "SELECT * FROM conversation_context_state WHERE conversation_id = ?",
        )
        .get(convId),
    ).toBeNull();
    expect(
      db
        .query("SELECT * FROM conversation_handoffs WHERE conversation_id = ?")
        .get(convId),
    ).toBeNull();
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("v122_remove_conversation_context_handoff", () => {
  test("losslessly rebuilds messages preserving rowids, restores CHECK constraint, drops context/handoff tables, purges events without touching event_seq, and replays cleanly", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 121),
    );
    expect(schemaVersion(db)).toBe(121);

    const userId = newId("user");
    const botId = newId("bot");
    const convId = newId("conversation");
    const msg1 = newId("message");
    const restartMsg = newId("message");
    const handoffMsg = newId("message");
    const handoffJsonOnlyMsg = newId("message");
    const brainMsg = newId("message");
    const msg2 = newId("message");

    db.query(
      "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES (?, 'Owner', 'owner', 1, 0)",
    ).run(userId);
    db.query(
      "INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at) VALUES (?, ?, 'Boss', 'preset:boss', '', '[]', '[]', '\"all\"', 'personal', 1, 1)",
    ).run(botId, userId);
    db.query(
      "INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at, kind) VALUES (?, ?, ?, 'Main', 1, 1, 'main')",
    ).run(convId, userId, botId);

    db.query(
      "INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, created_at) VALUES (?, ?, ?, 'user', 'hello', 1, 10)",
    ).run(msg1, userId, convId);
    db.query(
      "INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, boundary, boundary_kind, created_at) VALUES (?, ?, ?, 'system', '', 1, ?, 'restart', 15)",
    ).run(
      restartMsg,
      userId,
      convId,
      JSON.stringify({ kind: "restart", label: "Boss restarted" }),
    );
    db.query(
      "INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, boundary, boundary_kind, created_at) VALUES (?, ?, ?, 'system', '', 1, ?, 'handoff', 20)",
    ).run(
      handoffMsg,
      userId,
      convId,
      JSON.stringify({
        kind: "handoff",
        label: "Context refreshed via handoff",
      }),
    );
    db.query(
      "INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, boundary, boundary_kind, created_at) VALUES (?, ?, ?, 'system', '', 1, ?, NULL, 22)",
    ).run(
      handoffJsonOnlyMsg,
      userId,
      convId,
      JSON.stringify({ kind: "handoff", label: "Legacy handoff" }),
    );
    db.query(
      "INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, boundary, boundary_kind, created_at) VALUES (?, ?, ?, 'system', '', 1, ?, 'brain', 25)",
    ).run(
      brainMsg,
      userId,
      convId,
      JSON.stringify({ kind: "brain", label: "Boss now uses gpt-5" }),
    );
    db.query(
      "INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, created_at) VALUES (?, ?, ?, 'assistant', 'world', 1, 30)",
    ).run(msg2, userId, convId);

    const expectedKeptRowids = db
      .query<{ id: string; rid: number }, [string, string, string]>(
        "SELECT id, rowid AS rid FROM messages WHERE conversation_id = ? AND id NOT IN (?, ?) ORDER BY rowid",
      )
      .all(convId, handoffMsg, handoffJsonOnlyMsg);
    expect(expectedKeptRowids.map((r) => r.id)).toEqual([
      msg1,
      restartMsg,
      brainMsg,
      msg2,
    ]);

    const handoffId = "hnd_01j9a000000000000000000001";
    db.query(
      "INSERT INTO conversation_handoffs (id, user_id, conversation_id, bot_id, summary_text, source_tokens, tainted, taint_sources, trigger_kind, created_at, boundary_message_id) VALUES (?, ?, ?, ?, 'summary', 410000, 0, '[]', 'manual', 20, ?)",
    ).run(handoffId, userId, convId, botId, handoffMsg);
    db.query(
      "INSERT INTO conversation_context_state (conversation_id, user_id, used_tokens, window_tokens, threshold_tokens, strategy, last_turn_input_tokens, last_turn_cached_tokens, last_turn_output_tokens, last_activity_at, last_compacted_at, last_compaction_kind, handoff_id, updated_at) VALUES (?, ?, 42000, 512000, 409600, 'handoff_rotate', 42000, 0, 1000, 20, 20, 'manual', ?, 20)",
    ).run(convId, userId, handoffId);

    const insertRawEvent = db.query(
      "INSERT INTO events (user_id, seq, ts, type, conversation_id, data) VALUES (?, ?, ?, ?, ?, ?)",
    );
    insertRawEvent.run(
      userId,
      1,
      10,
      "message.created",
      convId,
      JSON.stringify({
        message: {
          id: msg1,
          userId,
          conversationId: convId,
          role: "user",
          text: "hello",
          final: true,
          createdAt: 10,
        },
      }),
    );
    insertRawEvent.run(
      userId,
      2,
      15,
      "message.created",
      convId,
      JSON.stringify({
        message: {
          id: restartMsg,
          userId,
          conversationId: convId,
          role: "system",
          text: "",
          final: true,
          boundary: { kind: "restart", label: "Boss restarted" },
          createdAt: 15,
        },
      }),
    );
    insertRawEvent.run(
      userId,
      3,
      20,
      "message.created",
      convId,
      JSON.stringify({
        message: {
          id: handoffMsg,
          userId,
          conversationId: convId,
          role: "system",
          text: "",
          final: true,
          boundary: { kind: "handoff", label: "Context refreshed via handoff" },
          createdAt: 20,
        },
      }),
    );
    insertRawEvent.run(
      userId,
      4,
      21,
      "message.updated",
      convId,
      JSON.stringify({
        message: {
          id: handoffMsg,
          userId,
          conversationId: convId,
          role: "system",
          text: "",
          final: true,
          boundary: { kind: "handoff", label: "Updated handoff" },
          createdAt: 20,
        },
      }),
    );
    insertRawEvent.run(
      userId,
      5,
      22,
      "conversation.context.updated",
      convId,
      JSON.stringify({
        conversationId: convId,
        context: { usedTokens: 42000 },
      }),
    );
    insertRawEvent.run(
      userId,
      6,
      30,
      "message.created",
      convId,
      JSON.stringify({
        message: {
          id: msg2,
          userId,
          conversationId: convId,
          role: "assistant",
          text: "world",
          final: true,
          createdAt: 30,
        },
      }),
    );
    db.query(
      "INSERT INTO event_seq (user_id, last_seq) VALUES (?, 6) ON CONFLICT (user_id) DO UPDATE SET last_seq = excluded.last_seq",
    ).run(userId);

    expect(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version <= 122),
      ).applied,
    ).toEqual([122]);
    expect(schemaVersion(db)).toBe(122);
    expect(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version <= 122),
      ).applied,
    ).toEqual([]);

    // Non-handoff messages preserved with exact original rowids.
    const afterRowids = db
      .query<{ id: string; rid: number }, [string]>(
        "SELECT id, rowid AS rid FROM messages WHERE conversation_id = ? ORDER BY rowid",
      )
      .all(convId);
    expect(afterRowids).toEqual(expectedKeptRowids);

    // Restored CHECK constraint rejects 'handoff' while permitting 'restart' and 'brain'.
    expect(() =>
      db
        .query(
          "INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, boundary_kind, created_at) VALUES (?, ?, ?, 'system', '', 1, 'handoff', 40)",
        )
        .run(newId("message"), userId, convId),
    ).toThrow(/CHECK/);

    // Compaction tables dropped.
    const droppedTables = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('conversation_context_state', 'conversation_handoffs')",
      )
      .all();
    expect(droppedTables).toEqual([]);

    // Indexes recreated on messages.
    const msgIndexes = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'messages' AND name IN ('idx_messages_user_conversation', 'idx_messages_boundary') ORDER BY name",
      )
      .all()
      .map((r) => r.name);
    expect(msgIndexes).toEqual([
      "idx_messages_boundary",
      "idx_messages_user_conversation",
    ]);

    // Events purged without touching event_seq, and eventsRepo(db).list(userId) replays cleanly.
    const lastSeq = db
      .query<{ last_seq: number }, [string]>(
        "SELECT last_seq FROM event_seq WHERE user_id = ?",
      )
      .get(userId);
    expect(lastSeq).toEqual({ last_seq: 6 });

    const replayed = eventsRepo(db).list(userId);
    expect(replayed.map((e) => ({ seq: e.seq, type: e.type }))).toEqual([
      { seq: 1, type: "message.created" },
      { seq: 2, type: "message.created" },
      { seq: 6, type: "message.created" },
    ]);

    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
  });
});

describe("v123_bot_proactive", () => {
  test("adds bots.proactive, bot_followups, and bot_proactive_state cleanly from v122", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 122),
    );
    expect(schemaVersion(db)).toBe(122);

    const userId = newId("user");
    const botId = newId("bot");
    const convId = newId("conversation");
    db.query(
      "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES (?, 'Owner', 'owner', 1, 0)",
    ).run(userId);
    db.query(
      "INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at) VALUES (?, ?, 'Boss', 'preset:boss', '', '[]', '[]', '\"all\"', 'personal', 1, 1)",
    ).run(botId, userId);
    db.query(
      "INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at, kind) VALUES (?, ?, ?, 'Boss', 1, 1, 'main')",
    ).run(convId, userId, botId);

    expect(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version <= 123),
      ).applied,
    ).toEqual([123]);
    expect(schemaVersion(db)).toBe(123);
    expect(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version <= 123),
      ).applied,
    ).toEqual([]);

    const followupId = newId("followup");
    db.query(
      "INSERT INTO bot_followups (id, user_id, bot_id, conversation_id, title, prompt, run_at, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'Check build', 'Check if build passed', 5000, 'pending', 1000, 1000)",
    ).run(followupId, userId, botId, convId);
    db.query(
      "INSERT INTO bot_proactive_state (bot_id, user_id, last_checkin_at, last_sent_at, sent_timestamps, updated_at) VALUES (?, ?, 2000, 2000, '[2000]', 2000)",
    ).run(botId, userId);

    expect(() =>
      db
        .query(
          "INSERT INTO bot_followups (id, user_id, bot_id, conversation_id, title, prompt, run_at, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'Bad', 'Bad', 5000, 'bogus', 1000, 1000)",
        )
        .run(newId("followup"), userId, botId, convId),
    ).toThrow(/CHECK/);

    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
  });
});

describe("v124_external_apps", () => {
  test("adds the external app tables from v123, with cascades, uniqueness and checks", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 123),
    );
    expect(schemaVersion(db)).toBe(123);

    const userId = newId("user");
    const botId = newId("bot");
    const convId = newId("conversation");
    db.query(
      "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES (?, 'Owner', 'owner', 1, 0)",
    ).run(userId);
    db.query(
      "INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at) VALUES (?, ?, 'Alfred', 'preset:boss', '', '[]', '[]', '\"all\"', 'personal', 1, 1)",
    ).run(botId, userId);
    db.query(
      "INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at, kind) VALUES (?, ?, ?, 'Hermes', 1, 1, 'topic')",
    ).run(convId, userId, botId);

    expect(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version <= 124),
      ).applied,
    ).toEqual([124]);
    expect(schemaVersion(db)).toBe(124);
    expect(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version <= 124),
      ).applied,
    ).toEqual([]);

    const appId = newId("externalApp");
    const insertApp = db.query(
      "INSERT INTO external_apps (id, user_id, name, slug, token_hash, token_prefix, enabled, webhook_url, webhook_secret_enc, allow_private_webhook, created_at, updated_at, last_seen_at) VALUES (?, ?, 'Hermes', ?, ?, 'boky_ext_AbCd', ?, NULL, NULL, 0, 1, 1, NULL)",
    );
    insertApp.run(appId, userId, "hermes", "a".repeat(64), 1);
    // One slug per user, one row per token hash, booleans are 0/1.
    expect(() =>
      insertApp.run(newId("externalApp"), userId, "hermes", "b".repeat(64), 1),
    ).toThrow(/UNIQUE/);
    expect(() =>
      insertApp.run(newId("externalApp"), userId, "other", "a".repeat(64), 1),
    ).toThrow(/UNIQUE/);
    expect(() =>
      insertApp.run(newId("externalApp"), userId, "third", "c".repeat(64), 2),
    ).toThrow(/CHECK/);

    db.query(
      "INSERT INTO external_app_bots (app_id, bot_id) VALUES (?, ?)",
    ).run(appId, botId);
    db.query(
      "INSERT INTO external_app_threads (app_id, bot_id, conversation_id) VALUES (?, ?, ?)",
    ).run(appId, botId, convId);
    const insertOutbox = db.query(
      "INSERT INTO external_app_outbox (id, app_id, bot_id, conversation_id, message_id, direction, text, metadata_json, created_at, delivered_at, acked_at, delivery_attempts, last_error) VALUES (?, ?, ?, ?, NULL, ?, 'hi', ?, 1, NULL, NULL, 0, NULL)",
    );
    insertOutbox.run(
      newId("externalBridgeMessage"),
      appId,
      botId,
      convId,
      "outbound",
      null,
    );
    expect(() =>
      insertOutbox.run(
        newId("externalBridgeMessage"),
        appId,
        botId,
        convId,
        "sideways",
        null,
      ),
    ).toThrow(/CHECK/);
    expect(() =>
      insertOutbox.run(
        newId("externalBridgeMessage"),
        appId,
        botId,
        convId,
        "reply",
        "{oops",
      ),
    ).toThrow(/CHECK/);

    // A run's reply is queued at most once per app (the dedupe the service relies on).
    const insertReply = db.query(
      "INSERT INTO external_app_outbox (id, app_id, bot_id, conversation_id, message_id, run_id, direction, text, metadata_json, created_at, delivered_at, acked_at, delivery_attempts, last_error) VALUES (?, ?, ?, ?, NULL, ?, 'reply', 'done', NULL, 2, NULL, NULL, 0, NULL)",
    );
    const runId = newId("run");
    insertReply.run(
      newId("externalBridgeMessage"),
      appId,
      botId,
      convId,
      runId,
    );
    expect(() =>
      insertReply.run(
        newId("externalBridgeMessage"),
        appId,
        botId,
        convId,
        runId,
      ),
    ).toThrow(/UNIQUE/);

    // B7: a message's external-app provenance is its own row, kept when the app goes.
    const messageId = newId("message");
    db.query(
      "INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, created_at) VALUES (?, ?, ?, 'user', 'from the app', 1, 3)",
    ).run(messageId, userId, convId);
    db.query(
      "INSERT INTO external_app_messages (message_id, user_id, app_id, app_name, app_slug, created_at) VALUES (?, ?, ?, 'Hermes', 'hermes', 3)",
    ).run(messageId, userId, appId);
    db.query("DELETE FROM external_apps WHERE id = ?").run(appId);
    expect(
      db
        .query(
          "SELECT app_id, app_name, app_slug FROM external_app_messages WHERE message_id = ?",
        )
        .get(messageId),
    ).toEqual({ app_id: appId, app_name: "Hermes", app_slug: "hermes" });
    insertApp.run(appId, userId, "hermes", "a".repeat(64), 1);
    db.query(
      "INSERT INTO external_app_bots (app_id, bot_id) VALUES (?, ?)",
    ).run(appId, botId);

    // Deleting the thread's conversation drops the thread link, not the app (and its
    // messages' provenance goes with the messages).
    db.query("DELETE FROM conversations WHERE id = ?").run(convId);
    expect(
      db.query("SELECT COUNT(*) AS n FROM external_app_messages").get(),
    ).toEqual({ n: 0 });
    expect(
      db.query("SELECT COUNT(*) AS n FROM external_app_threads").get(),
    ).toEqual({ n: 0 });
    // Deleting the app cascades to its allowlist and outbox.
    db.query("DELETE FROM external_apps WHERE id = ?").run(appId);
    expect(
      db.query("SELECT COUNT(*) AS n FROM external_app_bots").get(),
    ).toEqual({ n: 0 });
    expect(
      db.query("SELECT COUNT(*) AS n FROM external_app_outbox").get(),
    ).toEqual({ n: 0 });

    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
  });
});

describe("v125_reliability_security", () => {
  test("adds task taint columns, outbox retry timestamp/index, external app scopes/forwarding, and audio/mp4 attachment support", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 124),
    );
    expect(schemaVersion(db)).toBe(124);

    const userId = newId("user");
    const botId = newId("bot");
    const convId = newId("conversation");
    const taskId = newId("task");
    const appId = newId("externalApp");
    const outboxId = newId("externalBridgeMessage");
    const attId = newId("attachment");

    db.query(
      "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES (?, 'Owner', 'owner', 1, 0)",
    ).run(userId);
    db.query(
      "INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at) VALUES (?, ?, 'Alfred', 'preset:boss', '', '[]', '[]', '\"all\"', 'personal', 1, 1)",
    ).run(botId, userId);
    db.query(
      "INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at, kind) VALUES (?, ?, ?, 'Task thread', 1, 1, 'topic')",
    ).run(convId, userId, botId);
    db.query(
      "INSERT INTO tasks (id, user_id, bot_id, conversation_id, title, prompt, state, created_by_kind, created_at, updated_at) VALUES (?, ?, ?, ?, 'T1', 'Run check', 'working', 'user', 1, 1)",
    ).run(taskId, userId, botId, convId);
    db.query(
      "INSERT INTO external_apps (id, user_id, name, slug, token_hash, token_prefix, enabled, webhook_url, webhook_secret_enc, allow_private_webhook, created_at, updated_at, last_seen_at) VALUES (?, ?, 'Hermes', 'hermes', ?, 'boky_ext_AbCd', 1, NULL, NULL, 0, 1, 1, NULL)",
    ).run(appId, userId, "d".repeat(64));
    db.query(
      "INSERT INTO external_app_outbox (id, app_id, bot_id, conversation_id, direction, text, created_at, delivery_attempts) VALUES (?, ?, ?, ?, 'outbound', 'hello', 1, 0)",
    ).run(outboxId, appId, botId, convId);
    db.query(
      "INSERT INTO attachments (id, user_id, call_id, media_type, size, name, created_at, claimed_at) VALUES (?, ?, 'upload', 'audio/webm', 42, 'clip.webm', 1, 1)",
    ).run(attId, userId);

    expect(migrate(db).applied).toEqual([
      125, 126, 127, 128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139,
      140, 141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154,
      155, 156, 157, 158, 159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);
    expect(migrate(db).applied).toEqual([]);

    expect(
      db
        .query("SELECT tainted, taint_sources FROM tasks WHERE id = ?")
        .get(taskId),
    ).toEqual({ tainted: 0, taint_sources: null });
    db.query(
      "UPDATE tasks SET tainted = 1, taint_sources = '[\"web\"]' WHERE id = ?",
    ).run(taskId);
    expect(() =>
      db.query("UPDATE tasks SET tainted = 2 WHERE id = ?").run(taskId),
    ).toThrow(/CHECK/);
    expect(() =>
      db
        .query("UPDATE tasks SET taint_sources = '{bad' WHERE id = ?")
        .run(taskId),
    ).toThrow(/CHECK/);

    expect(
      db
        .query(
          "SELECT read_scopes, forward_owner_replies FROM external_apps WHERE id = ?",
        )
        .get(appId),
    ).toEqual({ read_scopes: null, forward_owner_replies: 0 });
    db.query(
      "UPDATE external_apps SET read_scopes = '[\"memory\"]', forward_owner_replies = 1 WHERE id = ?",
    ).run(appId);
    expect(() =>
      db
        .query("UPDATE external_apps SET read_scopes = 'nope' WHERE id = ?")
        .run(appId),
    ).toThrow(/CHECK/);
    expect(() =>
      db
        .query(
          "UPDATE external_apps SET forward_owner_replies = 2 WHERE id = ?",
        )
        .run(appId),
    ).toThrow(/CHECK/);

    expect(
      db
        .query("SELECT next_attempt_at FROM external_app_outbox WHERE id = ?")
        .get(outboxId),
    ).toEqual({ next_attempt_at: null });
    db.query(
      "UPDATE external_app_outbox SET next_attempt_at = '2026-12-15T10:00:00.000Z' WHERE id = ?",
    ).run(outboxId);

    // Preserved attachment row and audio/mp4 check support.
    expect(
      db
        .query("SELECT media_type, size FROM attachments WHERE id = ?")
        .get(attId),
    ).toEqual({ media_type: "audio/webm", size: 42 });
    db.query(
      "INSERT INTO attachments (id, user_id, call_id, media_type, size, name, created_at, claimed_at) VALUES (?, ?, 'upload', 'audio/mp4', 128, 'voice.m4a', 2, NULL)",
    ).run(newId("attachment"), userId);

    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
  });
});

describe("v126_three_mode_approvals", () => {
  test("maps every legacy approval mode to paranoid / auto / yolo, keeps every user, and adds approvals.boss_reason", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 125),
    );
    expect(schemaVersion(db)).toBe(125);
    expect(MIGRATIONS.find((m) => m.version === 126)?.name).toBe(
      "three_mode_approvals",
    );

    const insert = db.query(
      "INSERT INTO users (id, display_name, role, created_at, disabled, approval_mode) VALUES (?, ?, ?, ?, 0, ?)",
    );
    const users: [string, string | null][] = [
      ["usr_manual", "manual"],
      ["usr_smart", "smart"],
      ["usr_yolo", "yolo"],
      ["usr_none", null],
    ];
    users.forEach(([id, mode], i) => {
      insert.run(id, id, i === 0 ? "owner" : "member", i + 1, mode);
    });
    const botId = newId("bot");
    db.query(
      "INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at, safety_preset) VALUES (?, 'usr_manual', 'Boss', 'preset:boss', '', '[]', '[]', '\"all\"', 'personal', 1, 1, 'cautious')",
    ).run(botId);

    expect(migrate(db).applied).toEqual([
      126, 127, 128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140,
      141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155,
      156, 157, 158, 159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);
    expect(
      db
        .query<{ id: string; approval_mode: string | null }, []>(
          "SELECT id, approval_mode FROM users ORDER BY created_at",
        )
        .all(),
    ).toEqual([
      { id: "usr_manual", approval_mode: "paranoid" },
      { id: "usr_smart", approval_mode: "auto" },
      { id: "usr_yolo", approval_mode: "yolo" },
      { id: "usr_none", approval_mode: null },
    ]);
    // The bot (and its FK to the user) survived: the column was rebuilt, not the table.
    expect(
      db.query("SELECT safety_preset FROM bots WHERE id = ?").get(botId),
    ).toEqual({ safety_preset: "cautious" });
    // The new CHECK takes only the canonical names.
    db.exec("UPDATE users SET approval_mode = 'auto' WHERE id = 'usr_none'");
    for (const legacy of ["manual", "smart", "bogus"]) {
      expect(() =>
        db
          .query("UPDATE users SET approval_mode = ? WHERE id = 'usr_none'")
          .run(legacy),
      ).toThrow(/CHECK/);
    }

    const columns = db
      .query<{ name: string }, []>("PRAGMA table_info(approvals)")
      .all()
      .map((c) => c.name);
    expect(columns).toContain("boss_reason");
    expect(
      db
        .query<{ name: string }, []>("PRAGMA table_info(users)")
        .all()
        .filter((c) => c.name.startsWith("approval_mode"))
        .map((c) => c.name),
    ).toEqual(["approval_mode"]);

    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    expect(migrate(db).applied).toEqual([]);
  });

  test("the legacy aliases cautious / ask / off / bypass map too, case-insensitively", () => {
    const db = new Database(":memory:", { strict: true });
    // Rows from a hand-edited database or an older fork: the old CHECK is dropped to plant them.
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 125),
    );
    db.exec("ALTER TABLE users DROP COLUMN approval_mode");
    db.exec("ALTER TABLE users ADD COLUMN approval_mode TEXT");
    const insert = db.query(
      "INSERT INTO users (id, display_name, role, created_at, disabled, approval_mode) VALUES (?, ?, 'member', ?, 0, ?)",
    );
    const cases: [string, string, string | null][] = [
      ["usr_a", "Cautious", "paranoid"],
      ["usr_b", "ask", "paranoid"],
      ["usr_c", " OFF ", "yolo"],
      ["usr_d", "bypass", "yolo"],
      ["usr_e", "auto", "auto"],
      ["usr_f", "paranoid", "paranoid"],
      ["usr_g", "weird", null],
    ];
    cases.forEach(([id, mode], i) => {
      insert.run(id, id, i + 1, mode);
    });
    expect(migrate(db).applied).toEqual([
      126, 127, 128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140,
      141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155,
      156, 157, 158, 159, 160, 161, 162, 163,
    ]);
    expect(
      db
        .query<{ approval_mode: string | null }, []>(
          "SELECT approval_mode FROM users ORDER BY created_at",
        )
        .all()
        .map((r) => r.approval_mode),
    ).toEqual(cases.map(([, , want]) => want));
  });
});

describe("v127_bot_device_approval_modes", () => {
  test("adds per-bot, per-device approval modes that are checked, upserted, listed per user and cascade with their user, bot and device", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 126),
    );
    expect(schemaVersion(db)).toBe(126);
    expect(MIGRATIONS.find((m) => m.version === 127)?.name).toBe(
      "bot_device_approval_modes",
    );
    expect(migrate(db).applied).toEqual([
      127, 128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141,
      142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156,
      157, 158, 159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);

    db.exec(`
      INSERT INTO users (id, display_name, role, created_at, disabled) VALUES
        ('usr_a', 'A', 'owner', 1, 0), ('usr_b', 'B', 'member', 2, 0);
      INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at)
        VALUES ('bot_terry', 'usr_a', 'Terry', 'preset:boss', '', '[]', '[]', '"all"', 'personal', 1, 1),
               ('bot_chuck', 'usr_a', 'Chuck', 'preset:boss', '', '[]', '[]', '"all"', 'personal', 1, 1);
      INSERT INTO devices (id, user_id, name, kind, status, policy, created_at)
        VALUES ('dev_devbox', 'usr_a', 'Devbox', 'server', 'online', '{}', 1),
               ('dev_hilda', 'usr_a', 'Hilda', 'desktop', 'online', '{}', 1);
    `);
    const repo = botDeviceApprovalModesRepo(db, () => 42);
    const a = "usr_a" as UserId;
    const terry = "bot_terry" as BotId;
    const chuck = "bot_chuck" as BotId;
    const devbox = "dev_devbox" as DeviceId;
    const hilda = "dev_hilda" as DeviceId;
    expect(repo.get(a, terry, devbox)).toBeNull();
    repo.set(a, terry, devbox, "yolo");
    repo.set(a, terry, hilda, "auto");
    repo.set(a, chuck, hilda, "yolo");
    // An upsert, not a second row.
    repo.set(a, terry, hilda, "paranoid");
    expect(repo.get(a, terry, hilda)).toBe("paranoid");
    expect(repo.list(a)).toEqual([
      { botId: chuck, deviceId: hilda, mode: "yolo", updatedAt: 42 },
      { botId: terry, deviceId: devbox, mode: "yolo", updatedAt: 42 },
      { botId: terry, deviceId: hilda, mode: "paranoid", updatedAt: 42 },
    ]);
    // Scoped to the user on every read.
    expect(repo.list("usr_b" as UserId)).toEqual([]);
    expect(repo.get("usr_b" as UserId, terry, devbox)).toBeNull();
    expect(repo.clear(a, terry, hilda)).toBe(true);
    expect(repo.clear(a, terry, hilda)).toBe(false);
    expect(repo.get(a, terry, hilda)).toBeNull();

    // The CHECK takes only the three canonical modes.
    for (const mode of ["custom", "smart", "manual", ""]) {
      expect(() =>
        db
          .query(
            "INSERT INTO bot_device_approval_modes (user_id, bot_id, device_id, mode, updated_at) VALUES ('usr_a', 'bot_chuck', 'dev_devbox', ?, 1)",
          )
          .run(mode),
      ).toThrow(/CHECK/);
    }
    // Every row needs a real user, bot and device.
    expect(() =>
      db.exec(
        "INSERT INTO bot_device_approval_modes (user_id, bot_id, device_id, mode, updated_at) VALUES ('usr_a', 'bot_gone', 'dev_devbox', 'yolo', 1)",
      ),
    ).toThrow(/FOREIGN KEY/);

    // Each row goes with its device, its bot, and its user.
    db.exec("DELETE FROM devices WHERE id = 'dev_devbox'");
    expect(repo.list(a).map((o) => o.deviceId)).toEqual([hilda]);
    db.exec("DELETE FROM bots WHERE id = 'bot_chuck'");
    expect(repo.list(a)).toEqual([]);
    repo.set(a, terry, hilda, "yolo");
    db.exec("DELETE FROM users WHERE id = 'usr_a'");
    expect(
      db.query("SELECT COUNT(*) AS n FROM bot_device_approval_modes").get(),
    ).toEqual({ n: 0 });

    expect(
      db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'bot_device_approval_modes' AND name NOT LIKE 'sqlite_%'",
        )
        .all(),
    ).toEqual([{ name: "idx_bot_device_approval_modes_user" }]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    expect(migrate(db).applied).toEqual([]);
  });
});

describe("v128_user_ui_preferences", () => {
  test("adds per-user UI preferences table with closed scheme/mode CHECK constraints and user cascade", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 127),
    );
    expect(schemaVersion(db)).toBe(127);

    expect(MIGRATIONS.find((m) => m.version === 128)?.name).toBe(
      "user_ui_preferences",
    );
    expect(migrate(db).applied).toEqual([
      128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142,
      143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157,
      158, 159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);

    db.exec(
      "INSERT INTO users (id, display_name, role, disabled, created_at) VALUES ('usr_theme1', 'Theme User', 'owner', 0, 1)",
    );
    db.exec(
      "INSERT INTO user_ui_preferences (user_id, theme_scheme, theme_mode, updated_at) VALUES ('usr_theme1', 'catppuccin', 'dark', 100)",
    );
    expect(
      db
        .query(
          "SELECT user_id, theme_scheme, theme_mode, updated_at FROM user_ui_preferences WHERE user_id = 'usr_theme1'",
        )
        .get(),
    ).toEqual({
      user_id: "usr_theme1",
      theme_scheme: "catppuccin",
      theme_mode: "dark",
      updated_at: 100,
    });

    expect(() =>
      db.exec(
        "UPDATE user_ui_preferences SET theme_scheme = 'bogus' WHERE user_id = 'usr_theme1'",
      ),
    ).toThrow(/CHECK/);
    expect(() =>
      db.exec(
        "UPDATE user_ui_preferences SET theme_mode = 'sepia' WHERE user_id = 'usr_theme1'",
      ),
    ).toThrow(/CHECK/);

    db.exec("DELETE FROM users WHERE id = 'usr_theme1'");
    expect(
      db.query("SELECT COUNT(*) AS n FROM user_ui_preferences").get(),
    ).toEqual({ n: 0 });
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    expect(migrate(db).applied).toEqual([]);
  });
});

describe("v129_device_default_name", () => {
  test("adds nullable devices.default_name while preserving existing devices", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 128),
    );
    expect(schemaVersion(db)).toBe(128);

    db.exec(
      `INSERT INTO users (id, display_name, role, disabled, created_at) VALUES ('usr_devren1', 'Sarel', 'owner', 0, 1);
       INSERT INTO devices (id, user_id, name, kind, status, policy, created_at)
       VALUES ('dev_devren1', 'usr_devren1', 's39212.dartnode.com', 'desktop', 'online', '{"read":"auto","write":"ask","exec":"ask","destructive":"ask","autoWhenTainted":[]}', 1);`,
    );

    expect(MIGRATIONS.find((m) => m.version === 129)?.name).toBe(
      "device_default_name",
    );
    expect(migrate(db).applied).toEqual([
      129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143,
      144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158,
      159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);

    expect(
      db
        .query(
          "SELECT id, name, default_name FROM devices WHERE id = 'dev_devren1'",
        )
        .get(),
    ).toEqual({
      id: "dev_devren1",
      name: "s39212.dartnode.com",
      default_name: null,
    });

    db.exec(
      "UPDATE devices SET name = 'Devbox', default_name = 's39212.dartnode.com' WHERE id = 'dev_devren1'",
    );
    expect(
      db
        .query(
          "SELECT id, name, default_name FROM devices WHERE id = 'dev_devren1'",
        )
        .get(),
    ).toEqual({
      id: "dev_devren1",
      name: "Devbox",
      default_name: "s39212.dartnode.com",
    });

    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    expect(migrate(db).applied).toEqual([]);
  });
});

describe("v130_user_dictation_preferences", () => {
  test("adds dictation columns with safe defaults, keeps existing theme rows, and enforces CHECKs", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 129),
    );
    expect(schemaVersion(db)).toBe(129);
    db.exec(
      "INSERT INTO users (id, display_name, role, disabled, created_at) VALUES ('usr_dict1', 'Dictation User', 'owner', 0, 1)",
    );
    db.exec(
      "INSERT INTO user_ui_preferences (user_id, theme_scheme, theme_mode, updated_at) VALUES ('usr_dict1', 'nord', 'dark', 100)",
    );

    expect(MIGRATIONS.find((m) => m.version === 130)?.name).toBe(
      "user_dictation_preferences",
    );
    expect(migrate(db).applied).toEqual([
      130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144,
      145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159,
      160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);

    expect(
      db
        .query(
          "SELECT user_id, theme_scheme, theme_mode, dictation_auto_send, dictation_language, dictation_vocabulary, dictation_shortcut, updated_at FROM user_ui_preferences",
        )
        .all(),
    ).toEqual([
      {
        user_id: "usr_dict1",
        theme_scheme: "nord",
        theme_mode: "dark",
        dictation_auto_send: 0,
        dictation_language: "auto",
        dictation_vocabulary: "",
        dictation_shortcut: "Ctrl+Shift+Space",
        updated_at: 100,
      },
    ]);

    for (const bad of [
      "dictation_auto_send = 2",
      "dictation_language = ''",
      "dictation_language = 'english'",
      "dictation_language = 'E1'",
      `dictation_vocabulary = '${"v".repeat(501)}'`,
      `dictation_shortcut = '${"k".repeat(41)}'`,
    ]) {
      expect(() =>
        db.exec(
          `UPDATE user_ui_preferences SET ${bad} WHERE user_id = 'usr_dict1'`,
        ),
      ).toThrow(/CHECK/);
    }
    db.exec("DELETE FROM users WHERE id = 'usr_dict1'");
    expect(
      db.query("SELECT COUNT(*) AS n FROM user_ui_preferences").get(),
    ).toEqual({ n: 0 });
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    expect(migrate(db).applied).toEqual([]);
  });
});

describe("v131_task_cancel_tool", () => {
  test("grants task_cancel once to active task spawners and settlers only", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 130),
    );
    expect(schemaVersion(db)).toBe(130);
    db.exec(`INSERT INTO users (id, display_name, role, created_at, disabled)
      VALUES ('usr_a', 'Owner', 'owner', 1, 0)`);
    const insert = db.query(`INSERT INTO bots
      (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at, archived_at)
      VALUES (?, 'usr_a', ?, 'preset:boss', '', ?, '[]', '"all"', 'personal', 1, 1, ?)`);
    const cases = [
      ["spawn", ["task_spawn"], null, true],
      ["settle", ["task_settle"], null, true],
      ["both", ["task_spawn", "task_settle"], null, true],
      ["already", ["task_cancel", "task_settle"], null, false],
      ["archived", ["task_spawn"], 2, false],
      ["read", ["task_list", "task_checkin"], null, false],
      ["bare", [], null, false],
    ] as const;
    for (const [id, tools, archived] of cases) {
      insert.run(id, id, JSON.stringify(tools), archived);
    }
    expect(MIGRATIONS.find((m) => m.version === 131)?.name).toBe(
      "task_cancel_tool",
    );
    expect(migrate(db).applied).toEqual([
      131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145,
      146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160,
      161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);
    expect(migrate(db).applied).toEqual([]);
    const read = db.query<{ tools: string }, [string]>(
      "SELECT tools FROM bots WHERE id = ?",
    );
    for (const [id, tools, , grant] of cases) {
      expect(read.get(id)?.tools).toBe(
        JSON.stringify(grant ? [...tools, "task_cancel"] : tools),
      );
    }
    db.close();
  });
});

describe("v132_message_replies", () => {
  test("adds nullable quote columns with json_valid CHECK to a v131 transcript", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 131),
    );
    expect(schemaVersion(db)).toBe(131);
    expect(MIGRATIONS.find((m) => m.version === 132)?.name).toBe(
      "message_replies",
    );
    expect(migrate(db).applied).toEqual([
      132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146,
      147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161,
      162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);
    expect(
      db
        .query(
          "SELECT name, type, [notnull], dflt_value FROM pragma_table_info('messages') WHERE name LIKE 'reply_to%' ORDER BY name",
        )
        .all(),
    ).toEqual(
      ["reply_to", "reply_to_message_id"].map((name) => ({
        name,
        type: "TEXT",
        notnull: 0,
        dflt_value: null,
      })),
    );
    expect(migrate(db).applied).toEqual([]);
    db.close();
  });
});

describe("v133_mcp_oauth_static_client_and_google_presets", () => {
  test("preserves existing mcp_connectors and mcp_oauth_pending rows, adds secret ref columns, and allows Google Workspace presets", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 132),
    );
    expect(schemaVersion(db)).toBe(132);
    db.exec(
      "INSERT INTO users (id, display_name, role, disabled, created_at) VALUES ('usr_g1', 'Google User', 'owner', 0, 1)",
    );
    db.exec(
      `INSERT INTO mcp_connectors
         (id, user_id, catalogue_id, name, url, host, vault_ref, oauth_ref,
          oauth_client_id, oauth_token_endpoint, oauth_authorization_server,
          oauth_scopes, oauth_expires_at, tools, tool_count, status, last_error,
          created_at, updated_at, last_used_at)
       VALUES
         ('con_bokydo', 'usr_g1', 'bokydo', 'BokyDo', 'https://todo.example.com/mcp',
          'todo.example.com', NULL, 'vlt_tok1', 'bkdc_1',
          'https://todo.example.com/oauth/token', 'https://todo.example.com',
          'tasks:read', 9999, '[]', 0, 'connected', NULL, 10, 20, 30)`,
    );
    db.exec(
      `INSERT INTO mcp_oauth_pending
         (state_hash, user_id, catalogue_id, connector_id, name, url, host,
          client_id, token_endpoint, authorization_server, scopes, redirect_uri,
          verifier_ref, created_at, expires_at)
       VALUES
         ('hash1', 'usr_g1', 'custom', NULL, 'mcp.example.com',
          'https://mcp.example.com/mcp', 'mcp.example.com', 'cid_1',
          'https://mcp.example.com/token', 'https://mcp.example.com',
          'read', 'https://hub.example.com/oauth/callback', 'vlt_ver1', 10, 100)`,
    );

    expect(MIGRATIONS.find((m) => m.version === 133)?.name).toBe(
      "mcp_oauth_static_client_and_google_presets",
    );
    expect(migrate(db).applied).toEqual([
      133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146, 147,
      148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162,
      163,
    ]);
    expect(schemaVersion(db)).toBe(163);

    expect(
      db
        .query(
          "SELECT id, catalogue_id, oauth_client_id, oauth_client_secret_ref FROM mcp_connectors WHERE id = 'con_bokydo'",
        )
        .get(),
    ).toEqual({
      id: "con_bokydo",
      catalogue_id: "bokydo",
      oauth_client_id: "bkdc_1",
      oauth_client_secret_ref: null,
    });
    expect(
      db
        .query(
          "SELECT state_hash, client_id, client_secret_ref FROM mcp_oauth_pending WHERE state_hash = 'hash1'",
        )
        .get(),
    ).toEqual({
      state_hash: "hash1",
      client_id: "cid_1",
      client_secret_ref: null,
    });

    for (const preset of [
      "google_gmail",
      "google_calendar",
      "google_drive",
      "google_docs",
      "google_sheets",
      "google_tasks",
    ]) {
      db.query(
        `INSERT INTO mcp_connectors
           (id, user_id, catalogue_id, name, url, host, oauth_client_id,
            oauth_client_secret_ref, tools, tool_count, status, created_at, updated_at)
         VALUES (?, 'usr_g1', ?, ?, ?, 'gmailmcp.googleapis.com', 'g_cid', 'vlt_sec', '[]', 0, 'connected', 1, 1)`,
      ).run(
        `con_${preset}`,
        preset,
        preset,
        `https://${preset}.googleapis.com/mcp/v1`,
      );
    }

    // Singleton preset uniqueness is enforced for Google presets too.
    expect(() =>
      db.exec(
        `INSERT INTO mcp_connectors
           (id, user_id, catalogue_id, name, url, host, tools, tool_count, status, created_at, updated_at)
         VALUES ('con_dup', 'usr_g1', 'google_gmail', 'Gmail 2', 'https://other.googleapis.com/mcp/v1',
                 'other.googleapis.com', '[]', 0, 'connected', 1, 1)`,
      ),
    ).toThrow(/UNIQUE/);

    // Invalid catalogue_id is still refused by CHECK.
    expect(() =>
      db.exec(
        `INSERT INTO mcp_connectors
           (id, user_id, catalogue_id, name, url, host, tools, tool_count, status, created_at, updated_at)
         VALUES ('con_bad', 'usr_g1', 'unknown', 'Bad', 'https://bad.example.com/mcp',
                 'bad.example.com', '[]', 0, 'connected', 1, 1)`,
      ),
    ).toThrow(/CHECK/);

    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    expect(migrate(db).applied).toEqual([]);
  });
});

describe("v134_quarantine_context", () => {
  test("adds optional conversation_id, context_title, and source_detail columns to secret_quarantines", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 133),
    );
    expect(schemaVersion(db)).toBe(133);
    expect(MIGRATIONS.find((m) => m.version === 134)?.name).toBe(
      "quarantine_context",
    );
    expect(migrate(db).applied).toEqual([
      134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148,
      149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);

    const cols = db
      .query<{ name: string }, []>("PRAGMA table_info(secret_quarantines)")
      .all()
      .map((c) => c.name);
    expect(cols).toContain("conversation_id");
    expect(cols).toContain("context_title");
    expect(cols).toContain("source_detail");
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    expect(migrate(db).applied).toEqual([]);
  });
});

describe("v135_message_desktops", () => {
  test("adds nullable messages.desktops column with json_valid CHECK to a v134 database", () => {
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 135),
    );
    db.exec(`
      INSERT INTO users (id, display_name, role, created_at, disabled)
        VALUES ('usr_d1', 'Owner', 'owner', 1, 0);
      INSERT INTO bots (id, user_id, name, avatar, instructions, model, tools, skills, allowed_devices, visibility, created_at, updated_at, is_primary)
        VALUES ('bot_d1', 'usr_d1', 'Alfred', 'preset:boss', '', '{}', '[]', '[]', '"all"', 'personal', 1, 1, 1);
      INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at)
        VALUES ('cnv_d1', 'usr_d1', 'bot_d1', 'Main', 1, 1);
      INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, created_at)
        VALUES ('msg_d1', 'usr_d1', 'cnv_d1', 'assistant', 'Existing reply', 1, 2);
    `);

    expect(MIGRATIONS.find((m) => m.version === 135)?.name).toBe(
      "message_desktops",
    );
    expect(migrate(db).applied).toEqual([
      135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148, 149,
      150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);

    expect(
      db.query("SELECT id, desktops FROM messages WHERE id = 'msg_d1'").get(),
    ).toEqual({ id: "msg_d1", desktops: null });

    db.exec(`
      UPDATE messages
      SET desktops = '[{"deviceId":"dev_0000000000000000000001","boxId":"dsb_hilda0001","deviceName":"Hilda"}]'
      WHERE id = 'msg_d1';
    `);
    expect(() =>
      db.exec("UPDATE messages SET desktops = 'not-json' WHERE id = 'msg_d1'"),
    ).toThrow(/CHECK/);
    expect(migrate(db).applied).toEqual([]);
  });
});

describe("v136_boss_desktop_tool", () => {
  test("enables desktop tool on active owner primary bots without duplicating or touching non-primary, archived, or non-owner bots", () => {
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 136),
    );
    db.exec(`
      INSERT INTO users (id, display_name, role, created_at, disabled)
        VALUES
          ('usr_owner1', 'Owner', 'owner', 1, 0),
          ('usr_owner2', 'Owner2', 'owner', 1, 0),
          ('usr_member1', 'Member', 'member', 1, 0);
      INSERT INTO bots (id, user_id, name, avatar, instructions, model, tools, skills, allowed_devices, visibility, created_at, updated_at, is_primary, archived_at)
        VALUES
          ('bot_boss_old', 'usr_owner1', 'Boss', 'preset:boss', '', '{}', '["files_read","shell"]', '[]', '"all"', 'personal', 1, 1, 1, NULL),
          ('bot_boss_has', 'usr_owner2', 'Boss', 'preset:boss', '', '{}', '["shell","desktop"]', '[]', '"all"', 'personal', 1, 1, 1, NULL),
          ('bot_coder', 'usr_owner1', 'Coder', 'preset:coder', '', '{}', '["files_read","shell"]', '[]', '"all"', 'personal', 1, 1, NULL, NULL),
          ('bot_boss_arch', 'usr_owner1', 'OldBoss', 'preset:boss', '', '{}', '["shell"]', '[]', '"all"', 'personal', 1, 1, NULL, 100),
          ('bot_member_pri', 'usr_member1', 'MemberBot', 'preset:boss', '', '{}', '["shell"]', '[]', '"all"', 'personal', 1, 1, 1, NULL);
    `);

    expect(MIGRATIONS.find((m) => m.version === 136)?.name).toBe(
      "boss_desktop_tool",
    );
    expect(migrate(db).applied).toEqual([
      136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148, 149, 150,
      151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);

    const toolsOf = (id: string): string[] => {
      const row = db
        .query<{ tools: string }, [string]>(
          "SELECT tools FROM bots WHERE id = ?",
        )
        .get(id);
      return JSON.parse(row?.tools ?? "[]") as string[];
    };

    expect(toolsOf("bot_boss_old")).toEqual(["files_read", "shell", "desktop"]);
    expect(toolsOf("bot_boss_has")).toEqual(["shell", "desktop"]);
    expect(toolsOf("bot_coder")).toEqual(["files_read", "shell"]);
    expect(toolsOf("bot_boss_arch")).toEqual(["shell"]);
    expect(toolsOf("bot_member_pri")).toEqual(["shell"]);

    // Idempotent and does not duplicate when re-run or when desktop was already present.
    expect(migrate(db).applied).toEqual([]);
    expect(toolsOf("bot_boss_old").filter((t) => t === "desktop")).toHaveLength(
      1,
    );
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
  });
});

describe("v138_task_queue_lanes", () => {
  test("adds nullable lane and durable queue columns with CHECK constraints and partial queue index from v137", () => {
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 138),
    );
    db.exec(`
      INSERT INTO users (id, display_name, role, created_at, disabled)
        VALUES ('usr_q1', 'Owner', 'owner', 1, 0);
      INSERT INTO bots (id, user_id, name, avatar, instructions, model, tools, skills, allowed_devices, visibility, created_at, updated_at, is_primary)
        VALUES ('bot_q1', 'usr_q1', 'Coder', 'preset:coder', '', '{}', '[]', '[]', '"all"', 'personal', 1, 1, 1);
      INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at)
        VALUES ('cnv_q1', 'usr_q1', 'bot_q1', 'Task thread', 1, 1);
      INSERT INTO tasks (id, user_id, bot_id, conversation_id, title, prompt, state, created_by_kind, created_at, updated_at)
        VALUES ('tsk_q1', 'usr_q1', 'bot_q1', 'cnv_q1', 'Existing task', 'Work', 'working', 'user', 1, 1);
    `);

    expect(MIGRATIONS.find((m) => m.version === 138)?.name).toBe(
      "task_queue_lanes",
    );
    expect(migrate(db).applied).toEqual([
      138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152,
      153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);

    expect(
      db
        .query(
          "SELECT id, lane, queued_at, queued_prompt, queued_kind, queued_note, queued_meta FROM tasks WHERE id = 'tsk_q1'",
        )
        .get(),
    ).toEqual({
      id: "tsk_q1",
      lane: null,
      queued_at: null,
      queued_prompt: null,
      queued_kind: null,
      queued_note: null,
      queued_meta: null,
    });

    db.exec(`
      UPDATE tasks
      SET lane = 'quick', queued_at = 100, queued_prompt = 'Check health', queued_kind = 'initial', queued_meta = '{"tainted":true}'
      WHERE id = 'tsk_q1';
    `);
    expect(() =>
      db.exec("UPDATE tasks SET lane = 'turbo' WHERE id = 'tsk_q1'"),
    ).toThrow(/CHECK/);
    expect(() =>
      db.exec("UPDATE tasks SET queued_kind = 'bogus' WHERE id = 'tsk_q1'"),
    ).toThrow(/CHECK/);
    expect(() =>
      db.exec("UPDATE tasks SET queued_meta = 'not-json' WHERE id = 'tsk_q1'"),
    ).toThrow(/CHECK/);
    expect(migrate(db).applied).toEqual([]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
  });
});

describe("v139_bot_permission_grants", () => {
  test("adds approvals.permission_grant and bot_permission_grants with STRICT and CHECK constraints", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 139),
    );
    expect(schemaVersion(db)).toBe(138);
    expect(MIGRATIONS.find((m) => m.version === 139)?.name).toBe(
      "bot_permission_grants",
    );
    expect(migrate(db).applied).toEqual([
      139, 140, 141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153,
      154, 155, 156, 157, 158, 159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);

    const approvalCols = db
      .query<{ name: string }, []>("PRAGMA table_info(approvals)")
      .all()
      .map((c) => c.name);
    expect(approvalCols).toContain("permission_grant");
    const tables = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      )
      .all()
      .map((t) => t.name);
    expect(tables).toContain("bot_permission_grants");
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    expect(migrate(db).applied).toEqual([]);
    db.close();
  });
});

describe("v140_task_outcome", () => {
  test("adds nullable tasks.outcome with CHECK constraint and preserves existing settled rows", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 140),
    );
    expect(schemaVersion(db)).toBe(139);
    db.exec(`
      INSERT INTO users (id, display_name, role, created_at, disabled)
        VALUES ('usr_o1', 'Owner', 'owner', 1, 0);
      INSERT INTO bots (id, user_id, name, avatar, instructions, model, tools, skills, allowed_devices, visibility, created_at, updated_at, is_primary)
        VALUES ('bot_o1', 'usr_o1', 'Chuck', 'preset:worker', 'Work', '{}', '[]', '[]', '"all"', 'personal', 1, 1, NULL);
      INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at)
        VALUES ('cnv_o1', 'usr_o1', 'bot_o1', 'Task', 1, 1);
      INSERT INTO tasks (id, user_id, bot_id, conversation_id, title, prompt, state, created_by_kind, created_at, updated_at, settled_at)
        VALUES ('tsk_o1', 'usr_o1', 'bot_o1', 'cnv_o1', 'Existing settled task', 'Work', 'settled', 'user', 1, 1, 1);
    `);

    expect(MIGRATIONS.find((m) => m.version === 140)?.name).toBe(
      "task_outcome",
    );
    expect(migrate(db).applied).toEqual([
      140, 141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154,
      155, 156, 157, 158, 159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);

    expect(
      db.query("SELECT id, outcome FROM tasks WHERE id = 'tsk_o1'").get(),
    ).toEqual({ id: "tsk_o1", outcome: null });

    db.exec("UPDATE tasks SET outcome = 'not_completed' WHERE id = 'tsk_o1'");
    db.exec("UPDATE tasks SET outcome = 'completed' WHERE id = 'tsk_o1'");
    expect(() =>
      db.exec("UPDATE tasks SET outcome = 'bogus' WHERE id = 'tsk_o1'"),
    ).toThrow(/CHECK/);

    expect(migrate(db).applied).toEqual([]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });
});

describe("v141_computer_use_brain", () => {
  test("creates STRICT singleton computer_use_brain table and round-trips via runtimeSettingsRepo", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 141),
    );
    expect(schemaVersion(db)).toBe(140);
    expect(MIGRATIONS.find((m) => m.version === 141)?.name).toBe(
      "computer_use_brain",
    );
    expect(migrate(db).applied).toEqual([
      141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155,
      156, 157, 158, 159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);

    const settings = runtimeSettingsRepo(db);
    expect(settings.computerUseBrainRef()).toBeNull();
    settings.setComputerUseBrain({
      kind: "api",
      providerId: "prv_openrouter" as ProviderId,
      model: "~typesafe/jev-latest",
    });
    expect(settings.computerUseBrainRef()).toEqual({
      kind: "api",
      providerId: "prv_openrouter" as ProviderId,
      model: "~typesafe/jev-latest",
    });
    expect(() =>
      db.exec(
        "INSERT INTO computer_use_brain (singleton, brain) VALUES (2, '{}')",
      ),
    ).toThrow(/CHECK/);
    expect(() =>
      db.exec(
        "INSERT INTO computer_use_brain (singleton, brain) VALUES (1, 'not-json') ON CONFLICT(singleton) DO UPDATE SET brain = excluded.brain",
      ),
    ).toThrow(/CHECK/);
    settings.setComputerUseBrain(null);
    expect(settings.computerUseBrainRef()).toBeNull();
    expect(migrate(db).applied).toEqual([]);
    db.close();
  });
});

describe("v142_error_recovery_and_backup_brain", () => {
  test("creates STRICT singleton backup_brain table and task recovery columns", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 142),
    );
    expect(schemaVersion(db)).toBe(141);
    expect(MIGRATIONS.find((m) => m.version === 142)?.name).toBe(
      "error_recovery_and_backup_brain",
    );
    expect(migrate(db).applied).toEqual([
      142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156,
      157, 158, 159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);

    const settings = runtimeSettingsRepo(db);
    expect(settings.backupBrainRef()).toBeNull();
    settings.setBackupBrain({
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "default",
    });
    expect(settings.backupBrainRef()).toEqual({
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "default",
    });
    expect(() =>
      db.exec("INSERT INTO backup_brain (singleton, brain) VALUES (2, '{}')"),
    ).toThrow(/CHECK/);
    expect(() =>
      db.exec(
        "INSERT INTO backup_brain (singleton, brain) VALUES (1, 'not-json') ON CONFLICT(singleton) DO UPDATE SET brain = excluded.brain",
      ),
    ).toThrow(/CHECK/);
    settings.setBackupBrain(null);
    expect(settings.backupBrainRef()).toBeNull();
    expect(migrate(db).applied).toEqual([]);
    db.close();
  });
});

describe("v143_task_brain_override", () => {
  test("adds nullable tasks.brain_override column with json_valid CHECK constraint", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 143),
    );
    expect(schemaVersion(db)).toBe(142);
    db.exec(`
      INSERT INTO users (id, display_name, role, created_at, disabled)
        VALUES ('usr_bo1', 'Owner', 'owner', 1, 0);
      INSERT INTO bots (id, user_id, name, avatar, instructions, model, tools, skills, allowed_devices, visibility, created_at, updated_at, is_primary)
        VALUES ('bot_bo1', 'usr_bo1', 'Coder', 'preset:coder', 'Work', '{}', '[]', '[]', '"all"', 'personal', 1, 1, NULL);
      INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at)
        VALUES ('cnv_bo1', 'usr_bo1', 'bot_bo1', 'Task', 1, 1);
      INSERT INTO tasks (id, user_id, bot_id, conversation_id, title, prompt, state, created_by_kind, created_at, updated_at)
        VALUES ('tsk_bo1', 'usr_bo1', 'bot_bo1', 'cnv_bo1', 'Existing task', 'Work', 'working', 'user', 1, 1);
    `);

    expect(MIGRATIONS.find((m) => m.version === 143)?.name).toBe(
      "task_brain_override",
    );
    expect(migrate(db).applied).toEqual([
      143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157,
      158, 159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);

    expect(
      db
        .query("SELECT id, brain_override FROM tasks WHERE id = 'tsk_bo1'")
        .get(),
    ).toEqual({ id: "tsk_bo1", brain_override: null });

    db.query("UPDATE tasks SET brain_override = ? WHERE id = 'tsk_bo1'").run(
      JSON.stringify({
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
        model: "gemini-4-helium",
        reasoning: "low",
      }),
    );
    expect(() =>
      db
        .query(
          "UPDATE tasks SET brain_override = 'not-json' WHERE id = 'tsk_bo1'",
        )
        .run(),
    ).toThrow(/CHECK/);

    expect(migrate(db).applied).toEqual([]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });

  test("v144_brain_subtask_guardrails adds nullable boolean guardrail columns to brain_settings", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 144),
    );
    expect(schemaVersion(db)).toBe(143);

    db.query(
      "INSERT INTO brain_settings (brain_id, allow_swarm, updated_at) VALUES (?, ?, ?)",
    ).run("harness:antigravity:default", 1, 1_000);

    expect(migrate(db).applied).toEqual([
      144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158,
      159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);

    expect(
      db
        .query(
          "SELECT brain_id, allow_swarm, allow_subtask_models, allow_other_brains FROM brain_settings WHERE brain_id = 'harness:antigravity:default'",
        )
        .get(),
    ).toEqual({
      brain_id: "harness:antigravity:default",
      allow_swarm: 1,
      allow_subtask_models: null,
      allow_other_brains: null,
    });

    db.query(
      "UPDATE brain_settings SET allow_subtask_models = 1, allow_other_brains = 0 WHERE brain_id = 'harness:antigravity:default'",
    ).run();

    expect(() =>
      db
        .query(
          "UPDATE brain_settings SET allow_subtask_models = 2 WHERE brain_id = 'harness:antigravity:default'",
        )
        .run(),
    ).toThrow(/CHECK/);
    expect(() =>
      db
        .query(
          "UPDATE brain_settings SET allow_other_brains = -1 WHERE brain_id = 'harness:antigravity:default'",
        )
        .run(),
    ).toThrow(/CHECK/);

    expect(migrate(db).applied).toEqual([]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });
});

describe("v145_memory_overhaul", () => {
  test("creates messages_fts with sync triggers, backfills existing messages, cleans legacy config/recall_entries, and preserves memories", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 145),
    );
    expect(schemaVersion(db)).toBe(144);

    // Seed pre-v142 messages, memories, legacy bots.tools / grants, hub_config_settings, and recall_entries.
    db.exec(`
      INSERT INTO users (id, display_name, role, created_at, disabled)
        VALUES ('usr_m1', 'Owner', 'owner', 1, 0);
      INSERT INTO bots (id, user_id, name, avatar, instructions, model, tools, skills, allowed_devices, visibility, created_at, updated_at, is_primary)
        VALUES
          ('bot_m1', 'usr_m1', 'Boss', 'preset:boss', 'Help', '{}', '["wiki_read","memory_search","shell"]', '[]', '"all"', 'personal', 1, 1, 1),
          ('bot_m2', 'usr_m1', 'Legacy', 'preset:worker', 'Help', '{}', '["memory_search"]', '[]', '"all"', 'personal', 2, 2, NULL);
      INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at)
        VALUES ('cnv_m1', 'usr_m1', 'bot_m1', 'Deploy Notes', 1, 10);
      INSERT INTO bot_permission_grants (id, user_id, bot_id, conversation_id, run_id, kind, target_key, payload, approval_id, created_at)
        VALUES
          ('bpg_1', 'usr_m1', 'bot_m1', 'cnv_m1', 'run_m1', 'tool', 'memory_search', '{"kind":"tool","tool":"memory_search"}', 'apr_m1', 10),
          ('bpg_2', 'usr_m1', 'bot_m1', 'cnv_m1', 'run_m1', 'tool', 'shell', '{"kind":"tool","tool":"shell"}', 'apr_m2', 11);
      INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, created_at)
        VALUES
          ('msg_m1', 'usr_m1', 'cnv_m1', 'user', 'Remember the kubernetes canary rollback checklist', 1, 100),
          ('msg_m2', 'usr_m1', 'cnv_m1', 'assistant', 'Saved the canary rollback steps for production.', 1, 101);
      INSERT INTO memories (user_id, scope, entry_key, content, source, created_at, updated_at)
        VALUES ('usr_m1', 'user', 'device_fact:laptop', 'Runs Linux on ThinkPad', 'user', 50, 50);
      INSERT INTO hub_config_settings (key, value, updated_at, updated_by)
        VALUES
          ('memoryProvider', '"hindsight"', 10, 'usr_m1'),
          ('hindsightLlmProvider', '"openai"', 10, 'usr_m1'),
          ('hindsightLlmModel', '"gpt-5"', 10, 'usr_m1'),
          ('logLevel', '"info"', 10, 'usr_m1');
      CREATE TABLE recall_entries (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        content TEXT NOT NULL
      ) STRICT;
      INSERT INTO recall_entries (id, user_id, content)
        VALUES ('rec_1', 'usr_m1', 'legacy recall entry');
    `);

    expect(MIGRATIONS.find((m) => m.version === 145)?.name).toBe(
      "memory_overhaul",
    );
    expect(migrate(db).applied).toEqual([
      145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159,
      160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);

    // Legacy "memory_search" is stripped from bots.tools and bot_permission_grants.
    expect(db.query("SELECT id, tools FROM bots ORDER BY id").all()).toEqual([
      { id: "bot_m1", tools: '["wiki_read","shell"]' },
      { id: "bot_m2", tools: "[]" },
    ]);
    expect(
      db
        .query("SELECT kind, target_key FROM bot_permission_grants ORDER BY id")
        .all(),
    ).toEqual([{ kind: "tool", target_key: "shell" }]);

    // All three FTS5 sync triggers exist at latest version.
    const triggers = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'messages' ORDER BY name",
      )
      .all()
      .map((r) => r.name);
    expect(triggers).toEqual(
      expect.arrayContaining([
        "messages_fts_ad",
        "messages_fts_ai",
        "messages_fts_au",
      ]),
    );

    // Legacy recall_entries table is dropped; memories table is completely untouched.
    const tableNames = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      )
      .all()
      .map((r) => r.name);
    expect(tableNames).toContain("messages_fts");
    expect(tableNames).toContain("memories");
    expect(tableNames).not.toContain("recall_entries");
    expect(db.query("SELECT entry_key, content FROM memories").all()).toEqual([
      { entry_key: "device_fact:laptop", content: "Runs Linux on ThinkPad" },
    ]);

    // Deprecated hub_config_settings keys removed; active settings preserved.
    const configKeys = db
      .query<{ key: string }, []>(
        "SELECT key FROM hub_config_settings ORDER BY key",
      )
      .all()
      .map((r) => r.key);
    expect(configKeys).toEqual(["logLevel"]);

    // Backfilled rows are immediately searchable through FTS5 (AND hit ranked first, OR fallback second).
    const repo = messagesRepo(db);
    const backfilled = repo.searchHistory(
      "usr_m1" as UserId,
      "kubernetes canary",
    );
    expect(backfilled.map((h) => String(h.messageId))).toEqual([
      "msg_m1",
      "msg_m2",
    ]);

    // Sync triggers keep messages_fts up to date on INSERT, UPDATE OF text, and DELETE.
    db.exec(`
      INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, created_at)
        VALUES ('msg_m3', 'usr_m1', 'cnv_m1', 'user', 'Post-migration terraform plan output', 1, 102);
    `);
    expect(
      repo
        .searchHistory("usr_m1" as UserId, "terraform")
        .map((h) => String(h.messageId)),
    ).toEqual(["msg_m3"]);

    // No-op text update triggers WHEN guard cleanly without corrupting FTS5.
    db.exec("UPDATE messages SET text = text WHERE id = 'msg_m3'");

    db.exec(
      "UPDATE messages SET text = 'Updated ansible playbook notes' WHERE id = 'msg_m3'",
    );
    expect(repo.searchHistory("usr_m1" as UserId, "terraform")).toEqual([]);
    expect(
      repo
        .searchHistory("usr_m1" as UserId, "ansible")
        .map((h) => String(h.messageId)),
    ).toEqual(["msg_m3"]);

    db.exec("DELETE FROM messages WHERE id = 'msg_m3'");
    expect(repo.searchHistory("usr_m1" as UserId, "ansible")).toEqual([]);

    // FTS5 integrity, FK integrity, DB integrity, and migration idempotency.
    db.exec("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')");
    expect(migrate(db).applied).toEqual([]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });
});

describe("v142..v145 staged-to-main migration alignment", () => {
  function seedStagedHildaDb(): Database {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    const pre142 = MIGRATIONS.filter((m) => m.version <= 141);
    const v142Main = MIGRATIONS.find((m) => m.version === 142) as Migration;
    const v143Main = MIGRATIONS.find((m) => m.version === 143) as Migration;
    const v144Main = MIGRATIONS.find((m) => m.version === 144) as Migration;
    const v145Main = MIGRATIONS.find((m) => m.version === 145) as Migration;
    const stagedList: Migration[] = [
      ...pre142,
      { version: 142, name: v145Main.name, sql: v145Main.sql },
      { version: 143, name: v142Main.name, sql: v142Main.sql },
      { version: 144, name: v143Main.name, sql: v143Main.sql },
      { version: 145, name: v144Main.name, sql: v144Main.sql },
    ];
    let t = 10_000;
    migrate(db, stagedList, () => ++t);
    return db;
  }

  test("read-only verifyMigrations accepts staged v142..v145 order without mutating schema_migrations, and migrate() canonicalizes it atomically preserving applied_at and data", () => {
    const db = seedStagedHildaDb();
    db.exec(`
      INSERT INTO users (id, display_name, role, created_at, disabled)
        VALUES ('usr_s1', 'Sarel', 'owner', 1, 0);
      INSERT INTO bots (id, user_id, name, avatar, instructions, model, tools, skills, allowed_devices, visibility, created_at, updated_at, is_primary)
        VALUES ('bot_s1', 'usr_s1', 'Boss', 'preset:boss', 'Help', '{}', '["wiki_read"]', '[]', '"all"', 'personal', 1, 1, 1);
      INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at)
        VALUES ('cnv_s1', 'usr_s1', 'bot_s1', 'Chat', 1, 1);
      INSERT INTO messages (id, user_id, conversation_id, role, text, is_final, created_at)
        VALUES ('msg_s1', 'usr_s1', 'cnv_s1', 'user', 'live staging history survives alignment', 1, 1);
    `);

    const beforeRows = db
      .query<
        { version: number; name: string; checksum: string; applied_at: number },
        []
      >(
        "SELECT version, name, checksum, applied_at FROM schema_migrations WHERE version BETWEEN 142 AND 145 ORDER BY version",
      )
      .all();
    expect(beforeRows.map((r) => [r.version, r.name])).toEqual([
      [142, "memory_overhaul"],
      [143, "error_recovery_and_backup_brain"],
      [144, "task_brain_override"],
      [145, "brain_subtask_guardrails"],
    ]);

    // Read-only preflight passes with zero mutations.
    expect(verifyMigrations(db)).toEqual({
      currentVersion: 145,
      targetVersion: MIGRATIONS.length,
      pending: MIGRATIONS.slice(145).map((m) => ({
        version: m.version,
        name: m.name,
      })),
    });
    expect(
      db
        .query<{ version: number; name: string }, []>(
          "SELECT version, name FROM schema_migrations WHERE version BETWEEN 142 AND 145 ORDER BY version",
        )
        .all()
        .map((r) => [r.version, r.name]),
    ).toEqual([
      [142, "memory_overhaul"],
      [143, "error_recovery_and_backup_brain"],
      [144, "task_brain_override"],
      [145, "brain_subtask_guardrails"],
    ]);

    // Write-mode migrate() canonicalizes to main order without re-running SQL or losing data.
    const result = migrate(db);
    expect(result.applied).toEqual(MIGRATIONS.slice(145).map((m) => m.version));
    expect(schemaVersion(db)).toBe(MIGRATIONS.length);

    const afterRows = db
      .query<
        { version: number; name: string; checksum: string; applied_at: number },
        []
      >(
        "SELECT version, name, checksum, applied_at FROM schema_migrations WHERE version BETWEEN 142 AND 145 ORDER BY version",
      )
      .all();
    expect(afterRows.map((r) => [r.version, r.name])).toEqual([
      [142, "error_recovery_and_backup_brain"],
      [143, "task_brain_override"],
      [144, "brain_subtask_guardrails"],
      [145, "memory_overhaul"],
    ]);
    // Exact applied_at and checksum preserved per migration name.
    const beforeByName = new Map(beforeRows.map((r) => [r.name, r]));
    for (const r of afterRows) {
      const orig = beforeByName.get(r.name);
      expect(orig).toBeDefined();
      if (!orig) throw new Error(`missing original row for ${r.name}`);
      expect(r.checksum).toBe(orig.checksum);
      expect(r.applied_at).toBe(orig.applied_at);
    }

    // Subsequent preflight + migrate pass via the standard canonical path, and live data + FTS5 remain intact.
    expect(verifyMigrations(db).pending).toEqual([]);
    expect(migrate(db).applied).toEqual([]);
    expect(
      messagesRepo(db)
        .searchHistory("usr_s1" as UserId, "staging history")
        .map((h) => String(h.messageId)),
    ).toEqual(["msg_s1"]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });

  test("staged v142..v145 alignment also applies future v146+ migrations cleanly", () => {
    const db = seedStagedHildaDb();
    const extended: Migration[] = [
      ...MIGRATIONS,
      {
        version: MIGRATIONS.length + 1,
        name: "future_smoke_table",
        sql: "CREATE TABLE future_smoke_table (id TEXT PRIMARY KEY) STRICT;",
      },
    ];
    expect(verifyMigrations(db, extended).pending).toEqual([
      ...MIGRATIONS.slice(145).map((m) => ({
        version: m.version,
        name: m.name,
      })),
      { version: MIGRATIONS.length + 1, name: "future_smoke_table" },
    ]);
    expect(migrate(db, extended).applied).toEqual([
      ...MIGRATIONS.slice(145).map((m) => m.version),
      MIGRATIONS.length + 1,
    ]);
    expect(schemaVersion(db)).toBe(MIGRATIONS.length + 1);
    db.close();
  });

  test("refuses partial staged window or tampered checksum inside v142..v145", () => {
    // Partial window (only v142 memory_overhaul, missing 143..145) must fail closed.
    const partial = new Database(":memory:", { strict: true });
    const v145Main = MIGRATIONS.find((m) => m.version === 145) as Migration;
    migrate(partial, [
      ...MIGRATIONS.filter((m) => m.version <= 141),
      { version: 142, name: v145Main.name, sql: v145Main.sql },
    ]);
    expect(() => verifyMigrations(partial)).toThrow(MigrationError);
    expect(() => migrate(partial)).toThrow(MigrationError);
    partial.close();

    // Tampered checksum inside the staged window must fail closed.
    const tampered = seedStagedHildaDb();
    tampered
      .query(
        "UPDATE schema_migrations SET checksum = '0000' WHERE version = 142",
      )
      .run();
    expect(() => verifyMigrations(tampered)).toThrow(MigrationError);
    expect(() => migrate(tampered)).toThrow(MigrationError);
    tampered.close();
  });
});

describe("v146_task_checkin_watch", () => {
  test("adds nullable tasks.checkin_watch with json_valid CHECK constraint and preserves existing tasks", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 146),
    );
    expect(schemaVersion(db)).toBe(145);
    db.exec(`
      INSERT INTO users (id, display_name, role, created_at, disabled)
        VALUES ('usr_w1', 'Owner', 'owner', 1, 0);
      INSERT INTO bots (id, user_id, name, avatar, instructions, model, tools, skills, allowed_devices, visibility, created_at, updated_at, is_primary)
        VALUES ('bot_w1', 'usr_w1', 'Coder', 'preset:coder', 'Code', '{}', '[]', '[]', '"all"', 'personal', 1, 1, NULL);
      INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at)
        VALUES ('cnv_w1', 'usr_w1', 'bot_w1', 'Task', 1, 1);
      INSERT INTO tasks (id, user_id, bot_id, conversation_id, title, prompt, state, created_by_kind, created_at, updated_at)
        VALUES ('tsk_w1', 'usr_w1', 'bot_w1', 'cnv_w1', 'Existing watch task', 'Work', 'working', 'user', 1, 1);
    `);

    expect(MIGRATIONS.find((m) => m.version === 146)?.name).toBe(
      "task_checkin_watch",
    );
    expect(migrate(db).applied).toEqual([
      146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160,
      161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);
    expect(
      db.query("SELECT id, checkin_watch FROM tasks WHERE id = 'tsk_w1'").get(),
    ).toEqual({ id: "tsk_w1", checkin_watch: null });

    db.exec(
      `UPDATE tasks SET checkin_watch = '{"version":1}' WHERE id = 'tsk_w1'`,
    );
    expect(() =>
      db.exec(
        `UPDATE tasks SET checkin_watch = 'not-json' WHERE id = 'tsk_w1'`,
      ),
    ).toThrow(/CHECK/);

    expect(migrate(db).applied).toEqual([]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });
});

describe("v147_web_search_routing", () => {
  test("adds web_search_override_native defaulting to 0 (native-first) and preserves existing capability selections", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 147),
    );
    db.exec(`
      INSERT INTO users (id, display_name, role, disabled, created_at)
      VALUES ('usr_owner', 'Owner', 'owner', 0, 100);
      INSERT INTO capability_settings (user_id, selections)
      VALUES ('usr_owner', '{"web_search":{"source":{"kind":"brain","brainId":"harness:grok:default"},"model":"default"}}');
    `);

    expect(MIGRATIONS.find((m) => m.version === 147)?.name).toBe(
      "web_search_routing",
    );
    expect(migrate(db).applied).toEqual([
      147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161,
      162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);

    const row = db
      .query<
        { selections: string; web_search_override_native: number },
        [string]
      >(
        "SELECT selections, web_search_override_native FROM capability_settings WHERE user_id = ?",
      )
      .get("usr_owner");
    expect(row?.web_search_override_native).toBe(0);
    expect(JSON.parse(row?.selections ?? "{}")).toEqual({
      web_search: {
        source: { kind: "brain", brainId: "harness:grok:default" },
        model: "default",
      },
    });
    expect(() =>
      db.exec(
        "UPDATE capability_settings SET web_search_override_native = 2 WHERE user_id = 'usr_owner'",
      ),
    ).toThrow();
    db.close();
  });
});

describe("v148_antigravity_concurrency", () => {
  test("allows antigravityMaxConcurrent in hub_config_settings while preserving existing rows and rejecting unknown keys", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 148),
    );
    db.exec(`
      INSERT INTO hub_config_settings (key, value, updated_at, updated_by)
      VALUES ('projectMaxWorkers', '4', 100, 'usr_owner');
    `);

    expect(MIGRATIONS.find((m) => m.version === 148)?.name).toBe(
      "antigravity_concurrency",
    );
    expect(migrate(db).applied).toEqual([
      148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162,
      163,
    ]);
    expect(schemaVersion(db)).toBe(163);

    const preserved = db
      .query<{ value: string }, [string]>(
        "SELECT value FROM hub_config_settings WHERE key = ?",
      )
      .get("projectMaxWorkers");
    expect(preserved?.value).toBe("4");

    db.exec(`
      INSERT INTO hub_config_settings (key, value, updated_at, updated_by)
      VALUES ('antigravityMaxConcurrent', '6', 200, 'usr_owner');
    `);
    const added = db
      .query<{ value: string }, [string]>(
        "SELECT value FROM hub_config_settings WHERE key = ?",
      )
      .get("antigravityMaxConcurrent");
    expect(added?.value).toBe("6");

    expect(() =>
      db.exec(`
        INSERT INTO hub_config_settings (key, value, updated_at, updated_by)
        VALUES ('notAllowedKey', '1', 200, 'usr_owner');
      `),
    ).toThrow(/CHECK/);

    expect(migrate(db).applied).toEqual([]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });
});

describe("v149_history_retention_and_tool_telemetry", () => {
  test("upgrades cleanly from v148, allows historyRetentionDays, creates telemetry tables, and passes integrity checks", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 149),
    );
    db.exec(`
      INSERT INTO users (id, display_name, role, created_at, disabled)
      VALUES ('usr_owner', 'Owner', 'owner', 1, 0);
      INSERT INTO hub_config_settings (key, value, updated_at, updated_by)
      VALUES ('antigravityMaxConcurrent', '6', 100, 'usr_owner');
    `);

    expect(MIGRATIONS.find((m) => m.version === 149)?.name).toBe(
      "history_retention_and_tool_telemetry",
    );
    expect(migrate(db).applied).toEqual([
      149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);

    const preserved = db
      .query<{ value: string }, [string]>(
        "SELECT value FROM hub_config_settings WHERE key = ?",
      )
      .get("antigravityMaxConcurrent");
    expect(preserved?.value).toBe("6");

    db.exec(`
      INSERT INTO hub_config_settings (key, value, updated_at, updated_by)
      VALUES ('historyRetentionDays', '180', 200, 'usr_owner');
    `);
    expect(
      db
        .query<{ value: string }, [string]>(
          "SELECT value FROM hub_config_settings WHERE key = ?",
        )
        .get("historyRetentionDays")?.value,
    ).toBe("180");

    expect(() =>
      db.exec(`
        INSERT INTO hub_config_settings (key, value, updated_at, updated_by)
        VALUES ('notAllowedKey', '1', 200, 'usr_owner');
      `),
    ).toThrow(/CHECK/);

    db.exec(`
      INSERT INTO tool_telemetry
        (user_id, bot_id, run_id, conversation_id, tool, source, outcome,
         error_category, duration_ms, queue_wait_ms, started_at, ended_at)
      VALUES ('usr_owner', 'bot_1', 'run_1', 'conv_1', 'shell', 'device', 'ok',
              NULL, 250, 10, 1000, 1250);
      INSERT INTO run_telemetry
        (run_id, user_id, bot_id, conversation_id, trigger_kind, queue_wait_ms,
         duration_ms, status, error_category, started_at, finished_at)
      VALUES ('run_1', 'usr_owner', 'bot_1', 'conv_1', 'task', 500,
              3000, 'succeeded', NULL, 1000, 4000);
    `);
    expect(() =>
      db.exec(`
        INSERT INTO tool_telemetry
          (user_id, tool, source, outcome, duration_ms, started_at, ended_at)
        VALUES ('usr_owner', 'shell', 'invalid_src', 'ok', 10, 100, 110);
      `),
    ).toThrow(/CHECK/);

    expect(migrate(db).applied).toEqual([]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });

  test("applies cleanly on a fresh database", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    const res = migrate(db);
    expect(res.version).toBe(163);
    expect(schemaVersion(db)).toBe(163);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });
});

describe("v150_task_crash_recoveries", () => {
  test("upgrades cleanly from v149, adds tasks.crash_recoveries defaulting to 0, preserves stall_recoveries, and enforces non-negative CHECK", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 150),
    );
    expect(schemaVersion(db)).toBe(149);
    db.exec(`
      INSERT INTO users (id, display_name, role, created_at, disabled)
      VALUES ('usr_owner', 'Owner', 'owner', 1, 0);
      INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at)
      VALUES ('bot_1', 'usr_owner', 'Coder', 'preset:coder', 'Code.', '[]', '[]', '"all"', 'personal', 1, 2);
      INSERT INTO conversations (id, user_id, bot_id, title, created_at, updated_at)
      VALUES ('cnv_1', 'usr_owner', 'bot_1', 'Task thread', 1, 2);
      INSERT INTO tasks (id, user_id, bot_id, conversation_id, title, prompt, state, stall_recoveries, created_by_kind, created_at, updated_at)
      VALUES ('tsk_1', 'usr_owner', 'bot_1', 'cnv_1', 'Existing task', 'Keep going', 'working', 2, 'user', 1, 2);
    `);

    expect(MIGRATIONS.find((m) => m.version === 150)?.name).toBe(
      "task_crash_recoveries",
    );
    expect(migrate(db).applied).toEqual([
      150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);

    const row = db
      .query<{ stall_recoveries: number; crash_recoveries: number }, [string]>(
        "SELECT stall_recoveries, crash_recoveries FROM tasks WHERE id = ?",
      )
      .get("tsk_1");
    expect(row).toEqual({ stall_recoveries: 2, crash_recoveries: 0 });

    db.exec("UPDATE tasks SET crash_recoveries = 3 WHERE id = 'tsk_1'");
    const updated = db
      .query<{ stall_recoveries: number; crash_recoveries: number }, [string]>(
        "SELECT stall_recoveries, crash_recoveries FROM tasks WHERE id = ?",
      )
      .get("tsk_1");
    expect(updated).toEqual({ stall_recoveries: 2, crash_recoveries: 3 });

    expect(() =>
      db.exec("UPDATE tasks SET crash_recoveries = -1 WHERE id = 'tsk_1'"),
    ).toThrow(/CHECK/);

    expect(migrate(db).applied).toEqual([]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });

  test("applies cleanly on a fresh database", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    const res = migrate(db);
    expect(res.version).toBe(163);
    expect(schemaVersion(db)).toBe(163);
    const cols = (
      db.query("PRAGMA table_info(tasks)").all() as { name: string }[]
    ).map((c) => c.name);
    expect(cols).toContain("crash_recoveries");
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });
});

describe("v151_device_pending_updates", () => {
  test("upgrades cleanly from v150, creates device_pending_updates, enforces CHECKs and composite tenant FK, and cascades on device delete", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 151),
    );
    expect(schemaVersion(db)).toBe(150);
    db.exec(`
      INSERT INTO users (id, display_name, role, created_at, disabled)
      VALUES ('usr_alice', 'Alice', 'owner', 1, 0),
             ('usr_bob', 'Bob', 'member', 2, 0);
      INSERT INTO devices (id, user_id, name, kind, status, policy, created_at)
      VALUES ('dev_laptop', 'usr_alice', 'Laptop', 'desktop', 'offline', '{}', 10);
    `);

    expect(MIGRATIONS.find((m) => m.version === 151)?.name).toBe(
      "device_pending_updates",
    );
    expect(migrate(db).applied).toEqual([
      151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);

    db.exec(`
      INSERT INTO device_pending_updates (user_id, device_id, target_version, target_commit, target_sha256, target_tag, requested_at, attempt_count, last_attempt_at, last_error_code, updated_at)
      VALUES ('usr_alice', 'dev_laptop', '1.5.0', 'abc1234', '0000000000000000000000000000000000000000000000000000000000000000', 'v1.5.0', 100, 0, NULL, NULL, 100);
    `);

    // Composite FK prevents another user from referencing Alice's device.
    expect(() =>
      db.exec(`
        INSERT INTO device_pending_updates (user_id, device_id, requested_at, attempt_count, updated_at)
        VALUES ('usr_bob', 'dev_laptop', 101, 0, 101);
      `),
    ).toThrow(/UNIQUE|PRIMARY KEY|FOREIGN KEY/);

    // CHECK constraints reject negative attempt_count and timestamps.
    expect(() =>
      db.exec(
        "UPDATE device_pending_updates SET attempt_count = -1 WHERE device_id = 'dev_laptop'",
      ),
    ).toThrow(/CHECK/);
    expect(() =>
      db.exec(
        "UPDATE device_pending_updates SET last_attempt_at = -5 WHERE device_id = 'dev_laptop'",
      ),
    ).toThrow(/CHECK/);

    // Deleting the device cascades to device_pending_updates cleanly.
    db.exec("DELETE FROM devices WHERE id = 'dev_laptop'");
    expect(db.query("SELECT * FROM device_pending_updates").all()).toEqual([]);

    expect(migrate(db).applied).toEqual([]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });

  test("applies cleanly on a fresh database", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    const res = migrate(db);
    expect(res.version).toBe(163);
    expect(schemaVersion(db)).toBe(163);
    const cols = (
      db.query("PRAGMA table_info(device_pending_updates)").all() as {
        name: string;
      }[]
    ).map((c) => c.name);
    expect(cols).toEqual([
      "user_id",
      "device_id",
      "target_version",
      "target_commit",
      "target_sha256",
      "target_tag",
      "requested_at",
      "attempt_count",
      "last_attempt_at",
      "last_error_code",
      "updated_at",
    ]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });
});

describe("v152..v155 multi-user support migrations", () => {
  test("upgrades cleanly from v151, backfills runtime account owners, and enforces constraints", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 152),
    );
    expect(schemaVersion(db)).toBe(151);

    db.exec(`
      INSERT INTO users (id, display_name, role, created_at, disabled)
      VALUES
        ('usr_owner', 'Owner', 'owner', 1, 0),
        ('usr_member', 'Dad', 'member', 2, 0);
      INSERT INTO runtime_accounts (id, runtime_id, label, email, created_at)
      VALUES ('default', 'antigravity', 'Owner Agy', 'owner@example.com', 10);
      INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at)
      VALUES ('bot_pisnoka', 'usr_owner', 'Pisnoka', 'preset:a', 'Hi', '[]', '[]', '["dev_school"]', 'shared', 10, 10);
    `);

    expect(migrate(db).applied).toEqual([
      152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);

    // v152 backfills existing runtime accounts to the Hub owner and allows per-user accounts.
    const ownerAcct = db
      .query(
        "SELECT owner_user_id FROM runtime_accounts WHERE runtime_id = 'antigravity' AND id = 'default'",
      )
      .get() as { owner_user_id: string | null };
    expect(ownerAcct.owner_user_id).toBe("usr_owner");
    db.exec(`
      INSERT INTO runtime_accounts (id, runtime_id, label, email, created_at, owner_user_id)
      VALUES ('a-dad123', 'antigravity', 'Dad Agy', 'dad@example.com', 11, 'usr_member');
    `);

    // v153 brain_shares rejects self-share and enforces target_kind invariants.
    db.exec(`
      INSERT INTO brain_shares (id, brain_id, owner_user_id, target_kind, target_user_id, allowed_models, daily_limit_usd, monthly_limit_usd, tos_risk_ack_at, created_at, updated_at)
      VALUES ('bsh_123456', 'api:prv_123456', 'usr_owner', 'user', 'usr_member', '["anthropic/claude-sonnet-4"]', 2.5, 25, NULL, 20, 20);
      INSERT INTO brain_spend_ledger (id, brain_id, owner_user_id, consumer_user_id, run_id, bot_id, model, input_tokens, output_tokens, cached_input_tokens, cost_usd, created_at)
      VALUES ('bsp_123456', 'api:prv_123456', 'usr_owner', 'usr_member', 'run_123456', 'bot_pisnoka', 'anthropic/claude-sonnet-4', 100, 50, 0, 0.01, 21);
    `);
    expect(() =>
      db.exec(`
        INSERT INTO brain_shares (id, brain_id, owner_user_id, target_kind, target_user_id, allowed_models, daily_limit_usd, monthly_limit_usd, tos_risk_ack_at, created_at, updated_at)
        VALUES ('bsh_self00', 'api:prv_123456', 'usr_owner', 'user', 'usr_owner', NULL, NULL, NULL, NULL, 20, 20);
      `),
    ).toThrow(/CHECK/);

    // v154 backfills existing shared bots to '[]' so upgrades never silently expose owner devices.
    const botRow = db
      .query("SELECT shared_devices FROM bots WHERE id = 'bot_pisnoka'")
      .get() as { shared_devices: string | null };
    expect(botRow.shared_devices).toBe("[]");
    db.exec(
      `UPDATE bots SET shared_devices = '["dev_school"]' WHERE id = 'bot_pisnoka'`,
    );
    expect(() =>
      db.exec(
        `UPDATE bots SET shared_devices = 'not-json' WHERE id = 'bot_pisnoka'`,
      ),
    ).toThrow(/CHECK/);

    // v155 multi-user rooms enforce member->bot and room_bot->turn composite FKs.
    db.exec(`
      INSERT INTO multi_user_rooms (id, title, created_by_user_id, turn_policy, max_autonomous_hops, autonomous_hops_used, status, created_at, updated_at)
      VALUES ('rm_123456', 'Collab', 'usr_owner', 'human_gated', 4, 0, 'active', 30, 30);
      INSERT INTO multi_user_room_members (room_id, user_id, role, status, joined_at)
      VALUES ('rm_123456', 'usr_owner', 'owner', 'active', 30);
      INSERT INTO multi_user_room_bots (room_id, bot_id, owner_user_id, autonomous_consent, added_at)
      VALUES ('rm_123456', 'bot_pisnoka', 'usr_owner', 0, 30);
      INSERT INTO multi_user_room_messages (id, room_id, sender_kind, sender_user_id, sender_bot_id, run_id, text, metadata, created_at)
      VALUES ('rmm_123456', 'rm_123456', 'user', 'usr_owner', NULL, NULL, 'Hello room', NULL, 31);
      INSERT INTO multi_user_room_turns (id, room_id, target_bot_id, target_owner_user_id, requested_by_user_id, source_message_id, mode, hop_number, status, prompt_note, run_id, error, created_at, updated_at)
      VALUES ('rmt_123456', 'rm_123456', 'bot_pisnoka', 'usr_owner', 'usr_owner', 'rmm_123456', 'human_gated', 0, 'pending_owner', NULL, NULL, NULL, 32, 32);
    `);
    expect(() =>
      db.exec(`
        INSERT INTO multi_user_room_bots (room_id, bot_id, owner_user_id, autonomous_consent, added_at)
        VALUES ('rm_123456', 'bot_pisnoka', 'usr_member', 0, 33);
      `),
    ).toThrow(/FOREIGN KEY|UNIQUE|PRIMARY KEY/);

    expect(migrate(db).applied).toEqual([]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });

  test("applies v152..v155 cleanly on a fresh database", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    const res = migrate(db);
    expect(res.version).toBe(163);
    expect(schemaVersion(db)).toBe(163);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });
});

describe("v156 per-bot subtask routing guardrails migration", () => {
  test("upgrades from v155 carrying over brain_settings flags onto matching bots while respecting multi-user isolation", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 156),
    );
    expect(schemaVersion(db)).toBe(155);

    db.exec(`
      INSERT INTO users (id, display_name, role, created_at, disabled)
      VALUES
        ('usr_owner', 'Owner', 'owner', 1, 0),
        ('usr_member', 'Alice', 'member', 2, 0);

      INSERT INTO runtime_accounts (id, runtime_id, label, email, created_at, owner_user_id)
      VALUES
        ('a-personal', 'antigravity', 'Personal', 'owner@example.com', 10, 'usr_owner'),
        ('default', 'claude-code', 'Default', 'owner@example.com', 10, 'usr_owner');

      INSERT INTO providers (id, user_id, kind, name, base_url, auth, models, enabled, created_at)
      VALUES
        ('prv_owner_or', 'usr_owner', 'openai-compatible', 'OpenRouter', 'https://openrouter.ai/api/v1', 'api_key', '["deepseek/deepseek-r1"]', 1, 10),
        ('prv_owner_shared', 'usr_owner', 'openai-compatible', 'Shared API', 'https://openrouter.ai/api/v1', 'api_key', '["fast-model"]', 1, 10);

      INSERT INTO model_presets (id, user_id, scope, name, provider_id, model, created_at)
      VALUES
        ('prs_owner_or', 'usr_owner', 'user', 'DeepSeek Preset', 'prv_owner_or', 'deepseek/deepseek-r1', 10);

      INSERT INTO brain_settings (brain_id, allow_swarm, allow_subtask_models, allow_other_brains, updated_at)
      VALUES
        ('harness:antigravity:a-personal', 1, 1, 1, 20),
        ('harness:claude-code:default', 0, 1, 0, 20),
        ('api:prv_owner_or', 0, 0, 1, 20),
        ('api:prv_owner_shared', 0, 1, 1, 20);

      -- 1. Terry on Antigravity – Personal (both flags enabled)
      INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, brain, created_at, updated_at)
      VALUES ('bot_terry', 'usr_owner', 'Terry', 'preset:coder', 'Hi', '[]', '[]', '[]', 'personal', '{"kind":"harness","runtimeId":"antigravity","accountId":"a-personal","model":"gemini-4-neon"}', 10, 10);

      -- 2. Legacy runtime-kind harness bot on claude-code default account (only allow_subtask_models = 1)
      INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, brain, created_at, updated_at)
      VALUES ('bot_legacy_rt', 'usr_owner', 'LegacyClaude', 'preset:coder', 'Hi', '[]', '[]', '[]', 'personal', '{"kind":"runtime","runtimeId":"claude-code"}', 10, 10);

      -- 3. Owner bot using API brain directly (only allow_other_brains = 1)
      INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, brain, model, created_at, updated_at)
      VALUES ('bot_api', 'usr_owner', 'ApiBot', 'preset:coder', 'Hi', '[]', '[]', '[]', 'personal', '{"kind":"api"}', '{"providerId":"prv_owner_or","model":"deepseek/deepseek-r1"}', 10, 10);

      -- 4. Owner bot using a model preset pointing to prv_owner_or (allow_other_brains = 1)
      INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, model_preset_id, created_at, updated_at)
      VALUES ('bot_preset', 'usr_owner', 'PresetBot', 'preset:coder', 'Hi', '[]', '[]', '[]', 'personal', 'prs_owner_or', 10, 10);

      -- 5. Owner bot on a brain with NO brain_settings row -> stays NULL (false)
      INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, brain, created_at, updated_at)
      VALUES ('bot_plain', 'usr_owner', 'PlainBot', 'preset:coder', 'Hi', '[]', '[]', '[]', 'personal', '{"kind":"harness","runtimeId":"codex","accountId":"default"}', 10, 10);

      -- 6. Member bot pointing to Owner's shared API brain -> MUST NOT inherit Owner's old brain-level flags!
      INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, brain, model, created_at, updated_at)
      VALUES ('bot_member_shared', 'usr_member', 'AliceBot', 'preset:coder', 'Hi', '[]', '[]', '[]', 'personal', '{"kind":"api","providerId":"prv_owner_shared","model":"fast-model"}', '{"providerId":"prv_owner_shared","model":"fast-model"}', 10, 10);
    `);

    expect(migrate(db).applied).toEqual([
      156, 157, 158, 159, 160, 161, 162, 163,
    ]);
    expect(schemaVersion(db)).toBe(163);

    const flagsOf = (botId: string) =>
      db
        .query<
          {
            allow_subtask_models: number | null;
            allow_other_brains: number | null;
          },
          [string]
        >(
          "SELECT allow_subtask_models, allow_other_brains FROM bots WHERE id = ?",
        )
        .get(botId);

    // Terry keeps both flags enabled automatically
    expect(flagsOf("bot_terry")).toEqual({
      allow_subtask_models: 1,
      allow_other_brains: 1,
    });
    // Legacy runtime bot inherits allow_subtask_models only
    expect(flagsOf("bot_legacy_rt")).toEqual({
      allow_subtask_models: 1,
      allow_other_brains: null,
    });
    // API bot and preset bot inherit allow_other_brains only
    expect(flagsOf("bot_api")).toEqual({
      allow_subtask_models: null,
      allow_other_brains: 1,
    });
    expect(flagsOf("bot_preset")).toEqual({
      allow_subtask_models: null,
      allow_other_brains: 1,
    });
    // Plain bot remains NULL/NULL (false/false)
    expect(flagsOf("bot_plain")).toEqual({
      allow_subtask_models: null,
      allow_other_brains: null,
    });
    // Member bot using owner's shared brain does NOT inherit owner's flags
    expect(flagsOf("bot_member_shared")).toEqual({
      allow_subtask_models: null,
      allow_other_brains: null,
    });

    // Legacy brain_settings guardrail columns are cleared while allow_swarm is preserved
    const agyRow = db
      .query<
        {
          allow_swarm: number;
          allow_subtask_models: number | null;
          allow_other_brains: number | null;
        },
        []
      >(
        "SELECT allow_swarm, allow_subtask_models, allow_other_brains FROM brain_settings WHERE brain_id = 'harness:antigravity:a-personal'",
      )
      .get();
    expect(agyRow).toEqual({
      allow_swarm: 1,
      allow_subtask_models: null,
      allow_other_brains: null,
    });

    // CHECK constraints enforce 0/1/NULL
    expect(() =>
      db.exec(
        "UPDATE bots SET allow_subtask_models = 2 WHERE id = 'bot_plain'",
      ),
    ).toThrow(/CHECK/);
    expect(() =>
      db.exec("UPDATE bots SET allow_other_brains = -1 WHERE id = 'bot_plain'"),
    ).toThrow(/CHECK/);

    expect(migrate(db).applied).toEqual([]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });

  test("applies v156 cleanly on a fresh database", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    const res = migrate(db);
    expect(res.version).toBe(163);
    expect(schemaVersion(db)).toBe(163);
    const cols = (
      db.query("PRAGMA table_info(bots)").all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(cols).toContain("allow_subtask_models");
    expect(cols).toContain("allow_other_brains");
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });
});

describe("v157_sandbox_host_device migration", () => {
  test("upgrades cleanly from v156 and permits sandboxHostDevice in hub_config_settings", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 157),
    );
    expect(schemaVersion(db)).toBe(156);
    db.exec(`
      INSERT INTO hub_config_settings (key, value, updated_at, updated_by)
      VALUES ('logLevel', '"info"', 10, 'usr_owner');
    `);
    expect(() =>
      db.exec(`
        INSERT INTO hub_config_settings (key, value, updated_at, updated_by)
        VALUES ('sandboxHostDevice', '"dev_hilda"', 11, 'usr_owner');
      `),
    ).toThrow(/CHECK/);

    expect(migrate(db).applied).toEqual([157, 158, 159, 160, 161, 162, 163]);
    expect(schemaVersion(db)).toBe(163);
    db.exec(`
      INSERT INTO hub_config_settings (key, value, updated_at, updated_by)
      VALUES ('sandboxHostDevice', '"dev_hilda"', 12, 'usr_owner');
    `);
    const rows = db
      .query<{ key: string; value: string }, []>(
        "SELECT key, value FROM hub_config_settings ORDER BY key",
      )
      .all();
    expect(rows).toEqual([
      { key: "logLevel", value: '"info"' },
      { key: "sandboxHostDevice", value: '"dev_hilda"' },
    ]);
    expect(migrate(db).applied).toEqual([]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });
});

describe("v158_upstream_model_transparency migration", () => {
  test("upgrades cleanly from v157, preserves existing runs and run_telemetry rows, and enforces CHECK constraints", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 158),
    );
    expect(schemaVersion(db)).toBe(157);

    db.exec(`
      INSERT INTO users (id, display_name, role, created_at, disabled)
      VALUES ('usr_v157', 'Alice', 'owner', 1, 0);
      INSERT INTO bots (id, user_id, name, avatar, instructions, tools, skills, allowed_devices, visibility, created_at, updated_at)
      VALUES ('bot_v157', 'usr_v157', 'Helper', 'preset:coder', '', '[]', '[]', '[]', 'personal', 1, 1);
      INSERT INTO conversations (id, user_id, bot_id, kind, title, created_at, updated_at)
      VALUES ('cnv_v157', 'usr_v157', 'bot_v157', 'main', 'Main', 1, 1);
      INSERT INTO runs (id, user_id, conversation_id, bot_id, status, trigger_kind, tainted, taint_sources, started_at)
      VALUES ('run_v157', 'usr_v157', 'cnv_v157', 'bot_v157', 'succeeded', 'user', 0, '[]', 10);
      INSERT INTO run_telemetry (run_id, user_id, bot_id, conversation_id, trigger_kind, queue_wait_ms, status, started_at)
      VALUES ('run_v157', 'usr_v157', 'bot_v157', 'cnv_v157', 'user', 0, 'succeeded', 10);
    `);

    expect(migrate(db).applied).toEqual([158, 159, 160, 161, 162, 163]);
    expect(schemaVersion(db)).toBe(163);

    const existingRun = db
      .query<
        {
          id: string;
          brain: string | null;
          resolved_model: string | null;
          model_mismatch: number | null;
        },
        []
      >(
        "SELECT id, brain, resolved_model, model_mismatch FROM runs WHERE id = 'run_v157'",
      )
      .get();
    expect(existingRun).toEqual({
      id: "run_v157",
      brain: null,
      resolved_model: null,
      model_mismatch: null,
    });

    db.exec(`
      UPDATE runs
      SET brain = '{"kind":"harness","runtimeId":"antigravity","accountId":"default","model":"gemini-4-neon"}',
          resolved_model = 'gemini-helium',
          model_mismatch = 1
      WHERE id = 'run_v157';
      UPDATE run_telemetry
      SET brain_id = 'harness:antigravity:default',
          requested_model = 'gemini-4-neon',
          resolved_model = 'gemini-helium',
          model_mismatch = 1
      WHERE run_id = 'run_v157';
    `);

    expect(() =>
      db.exec(`UPDATE runs SET brain = 'not-json' WHERE id = 'run_v157';`),
    ).toThrow(/CHECK/);
    expect(() =>
      db.exec(`UPDATE runs SET model_mismatch = 2 WHERE id = 'run_v157';`),
    ).toThrow(/CHECK/);
    expect(() =>
      db.exec(
        `UPDATE run_telemetry SET model_mismatch = 9 WHERE run_id = 'run_v157';`,
      ),
    ).toThrow(/CHECK/);

    expect(migrate(db).applied).toEqual([]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });

  test("applies v158 cleanly on a fresh database", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    const res = migrate(db);
    expect(res.version).toBe(163);
    expect(schemaVersion(db)).toBe(163);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });
});

describe("v159_google_colab_mcp_and_quota_project migration", () => {
  test("preserves existing mcp_connectors and mcp_oauth_pending rows, adds quota_project, and allows google_colab preset", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 159),
    );

    db.exec(`
      INSERT INTO users (id, display_name, role, created_at, disabled)
      VALUES ('usr_colab', 'Colab Owner', 'owner', 1, 0);
      INSERT INTO mcp_connectors
        (id, user_id, catalogue_id, name, url, host, oauth_client_id,
         oauth_client_secret_ref, tools, tool_count, status, created_at, updated_at)
      VALUES ('con_gmail', 'usr_colab', 'google_gmail', 'Google Gmail',
              'https://gmailmcp.googleapis.com/mcp/v1', 'gmailmcp.googleapis.com',
              'cid_g', 'vlt_sec', '[]', 0, 'connected', 10, 10);
      INSERT INTO mcp_oauth_pending
        (state_hash, user_id, catalogue_id, connector_id, name, url, host,
         client_id, token_endpoint, authorization_server, scopes, redirect_uri,
         verifier_ref, created_at, expires_at)
      VALUES ('sh_1', 'usr_colab', 'google_gmail', NULL, 'Google Gmail',
              'https://gmailmcp.googleapis.com/mcp/v1', 'gmailmcp.googleapis.com',
              'cid_g', 'https://oauth2.googleapis.com/token', 'https://accounts.google.com',
              'scope', 'https://hub.example.com/oauth/callback', 'vlt_v', 10, 20);
    `);

    expect(migrate(db).applied).toEqual([159, 160, 161, 162, 163]);
    expect(schemaVersion(db)).toBe(163);

    expect(
      db
        .query<{ id: string; quota_project: string | null }, []>(
          "SELECT id, quota_project FROM mcp_connectors WHERE id = 'con_gmail'",
        )
        .get(),
    ).toEqual({ id: "con_gmail", quota_project: null });

    expect(
      db
        .query<{ state_hash: string; quota_project: string | null }, []>(
          "SELECT state_hash, quota_project FROM mcp_oauth_pending WHERE state_hash = 'sh_1'",
        )
        .get(),
    ).toEqual({ state_hash: "sh_1", quota_project: null });

    // google_colab with valid quota_project succeeds.
    db.exec(`
      INSERT INTO mcp_connectors
        (id, user_id, catalogue_id, name, url, host, quota_project, oauth_client_id,
         oauth_client_secret_ref, tools, tool_count, status, created_at, updated_at)
      VALUES ('con_colab', 'usr_colab', 'google_colab', 'Google Colab',
              'https://colaboratory.googleapis.com/mcp', 'colaboratory.googleapis.com',
              'my-colab-proj', 'cid_g', 'vlt_sec2', '[]', 0, 'connected', 20, 20);
      INSERT INTO mcp_oauth_pending
        (state_hash, user_id, catalogue_id, connector_id, name, url, host, quota_project,
         client_id, token_endpoint, authorization_server, scopes, redirect_uri,
         verifier_ref, created_at, expires_at)
      VALUES ('sh_colab', 'usr_colab', 'google_colab', NULL, 'Google Colab',
              'https://colaboratory.googleapis.com/mcp', 'colaboratory.googleapis.com',
              'my-colab-proj', 'cid_g', 'https://oauth2.googleapis.com/token',
              'https://accounts.google.com', 'https://www.googleapis.com/auth/colaboratory',
              'https://hub.example.com/oauth/callback', 'vlt_v2', 20, 30);
    `);

    // Singleton preset uniqueness applies to google_colab too.
    expect(() =>
      db.exec(`
        INSERT INTO mcp_connectors
          (id, user_id, catalogue_id, name, url, host, tools, tool_count, status, created_at, updated_at)
        VALUES ('con_colab_dup', 'usr_colab', 'google_colab', 'Google Colab 2',
                'https://colaboratory.googleapis.com/mcp/v2', 'colaboratory.googleapis.com',
                '[]', 0, 'connected', 21, 21);
      `),
    ).toThrow(/UNIQUE/);

    // Invalid quota_project length fails CHECK.
    expect(() =>
      db.exec(
        "UPDATE mcp_connectors SET quota_project = 'short' WHERE id = 'con_colab';",
      ),
    ).toThrow(/CHECK/);

    expect(migrate(db).applied).toEqual([]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });
});

describe("v160_google_workspace_mcp_upgrade migration", () => {
  test("preserves existing rows, allows slides/chat/contacts presets, and creates user_google_oauth_clients", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 160),
    );
    db.exec(`
      INSERT INTO users (id, display_name, role, created_at, disabled)
      VALUES ('usr_gw', 'Alice', 'owner', 1, 0);
      INSERT INTO mcp_connectors
        (id, user_id, catalogue_id, name, url, host, quota_project, oauth_client_id,
         oauth_client_secret_ref, tools, tool_count, status, created_at, updated_at)
      VALUES ('con_colab', 'usr_gw', 'google_colab', 'Google Colab',
              'https://colaboratory.googleapis.com/mcp', 'colaboratory.googleapis.com',
              'my-colab-proj', 'cid_g', 'vlt_sec', '[]', 0, 'connected', 10, 10);
    `);

    expect(migrate(db).applied).toEqual([160, 161, 162, 163]);
    expect(schemaVersion(db)).toBe(163);

    expect(
      db
        .query<{ id: string; quota_project: string | null }, []>(
          "SELECT id, quota_project FROM mcp_connectors WHERE id = 'con_colab'",
        )
        .get(),
    ).toEqual({ id: "con_colab", quota_project: "my-colab-proj" });

    db.exec(`
      INSERT INTO mcp_connectors
        (id, user_id, catalogue_id, name, url, host, tools, tool_count, status, created_at, updated_at)
      VALUES
        ('con_slides', 'usr_gw', 'google_slides', 'Google Slides', 'https://slidesmcp.googleapis.com/mcp/v1', 'slidesmcp.googleapis.com', '[]', 0, 'connected', 20, 20),
        ('con_chat', 'usr_gw', 'google_chat', 'Google Chat', 'https://chatmcp.googleapis.com/mcp/v1', 'chatmcp.googleapis.com', '[]', 0, 'connected', 20, 20),
        ('con_contacts', 'usr_gw', 'google_contacts', 'Google Contacts', 'https://people.googleapis.com/mcp/v1', 'people.googleapis.com', '[]', 0, 'connected', 20, 20);

      INSERT INTO user_google_oauth_clients
        (user_id, client_id, client_secret_ref, created_at, updated_at)
      VALUES ('usr_gw', '12345.apps.googleusercontent.com', 'vlt_gsec', 20, 20);
    `);

    expect(() =>
      db.exec(`
        INSERT INTO mcp_connectors
          (id, user_id, catalogue_id, name, url, host, tools, tool_count, status, created_at, updated_at)
        VALUES ('con_slides_dup', 'usr_gw', 'google_slides', 'Google Slides 2',
                'https://slidesmcp.googleapis.com/mcp/v2', 'slidesmcp.googleapis.com', '[]', 0, 'connected', 21, 21);
      `),
    ).toThrow(/UNIQUE/);

    expect(
      db
        .query<{ user_id: string; client_id: string }, []>(
          "SELECT user_id, client_id FROM user_google_oauth_clients WHERE user_id = 'usr_gw'",
        )
        .get(),
    ).toEqual({
      user_id: "usr_gw",
      client_id: "12345.apps.googleusercontent.com",
    });

    // Deleting user cascades user_google_oauth_clients.
    db.exec("DELETE FROM users WHERE id = 'usr_gw';");
    expect(db.query("SELECT * FROM user_google_oauth_clients").all()).toEqual(
      [],
    );

    expect(migrate(db).applied).toEqual([]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });
});

describe("v161_user_must_change_password migration", () => {
  test("adds must_change_password defaulting to 0, preserves existing accounts, and enforces CHECK (0, 1)", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    const upto160 = MIGRATIONS.filter((m) => m.version <= 160);
    migrate(db, upto160);

    db.exec(
      "INSERT INTO users (id, display_name, role, created_at, disabled) VALUES ('usr_m161', 'Existing User', 'member', 10, 0);",
    );
    db.exec(
      "INSERT INTO accounts (user_id, login_name, login_verifier, totp_vault_ref, totp_enabled, totp_last_step, created_at, updated_at) VALUES ('usr_m161', 'existing', 'hash', NULL, 0, NULL, 10, 10);",
    );

    expect(migrate(db).applied).toEqual([161, 162, 163]);
    const row = db
      .query<{ must_change_password: number }, [string]>(
        "SELECT must_change_password FROM accounts WHERE user_id = ?",
      )
      .get("usr_m161");
    expect(row?.must_change_password).toBe(0);
    const userRow = db
      .query<{ deleted_at: number | null }, [string]>(
        "SELECT deleted_at FROM users WHERE id = ?",
      )
      .get("usr_m161");
    expect(userRow?.deleted_at).toBeNull();

    db.query(
      "UPDATE accounts SET must_change_password = 1 WHERE user_id = ?",
    ).run("usr_m161");
    expect(
      db
        .query<{ must_change_password: number }, [string]>(
          "SELECT must_change_password FROM accounts WHERE user_id = ?",
        )
        .get("usr_m161")?.must_change_password,
    ).toBe(1);

    expect(() =>
      db
        .query("UPDATE accounts SET must_change_password = 2 WHERE user_id = ?")
        .run("usr_m161"),
    ).toThrow();
    expect(migrate(db).applied).toEqual([]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });
});

describe("v162_vercel_token_pass migration", () => {
  test("adds nullable token_pass column with 0/1 check constraint on providers", () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 162),
    );
    db.exec(`
      INSERT INTO users (id, display_name, role, disabled, created_at)
      VALUES ('usr_tp', 'Owner', 'owner', 0, 1);
      INSERT INTO providers (id, user_id, kind, name, base_url, auth, models, enabled, created_at)
      VALUES ('prv_tp1', 'usr_tp', 'openai-compatible', 'Vercel AI Gateway', 'https://ai-gateway.vercel.sh/v1', 'api_key', '[]', 1, 1);
    `);

    expect(migrate(db).applied).toEqual([162, 163]);
    expect(schemaVersion(db)).toBe(163);

    expect(
      db
        .query<{ token_pass: number | null }, []>(
          "SELECT token_pass FROM providers WHERE id = 'prv_tp1'",
        )
        .get(),
    ).toEqual({ token_pass: null });

    db.exec("UPDATE providers SET token_pass = 1 WHERE id = 'prv_tp1';");
    expect(
      db
        .query<{ token_pass: number | null }, []>(
          "SELECT token_pass FROM providers WHERE id = 'prv_tp1'",
        )
        .get(),
    ).toEqual({ token_pass: 1 });

    expect(() =>
      db.exec("UPDATE providers SET token_pass = 2 WHERE id = 'prv_tp1';"),
    ).toThrow(/CHECK/);

    expect(migrate(db).applied).toEqual([]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });
});

describe("v163_conversation_compactions migration", () => {
  test("creates STRICT conversation_compactions table with tenant FK cascade and CHECK constraints", () => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < 163),
    );
    expect(migrate(db).applied).toEqual([163]);
    expect(schemaVersion(db)).toBe(163);
    expect(migrate(db).applied).toEqual([]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").all()).toEqual([
      { integrity_check: "ok" },
    ]);
    db.close();
  });
});
