import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { T0 } from "../../testing/storage/testing.ts";
import {
  DATA_DIR_ENV,
  DB_FILENAME,
  openDb,
  resolveDataDir,
  verifyMigrationsInDir,
} from "./db.ts";
import { MigrationError, StorageError } from "./errors.ts";
import { schemaVersion } from "./migrate.ts";
import { MIGRATIONS } from "./migrations.ts";
import { openStorage } from "./repos.ts";

const posix = process.platform !== "win32";
const mode = (path: string) => statSync(path).mode & 0o777;
const testCwd = process.cwd();

let root: string;
let savedEnv: string | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "boky-db-"));
  savedEnv = process.env[DATA_DIR_ENV];
  delete process.env[DATA_DIR_ENV];
});
afterEach(() => {
  if (savedEnv === undefined) delete process.env[DATA_DIR_ENV];
  else process.env[DATA_DIR_ENV] = savedEnv;
  rmSync(root, { recursive: true, force: true });
});

const pragma = (db: Database, name: string): unknown =>
  Object.values(db.query(`PRAGMA ${name}`).get() as object)[0];

describe("data directory", () => {
  test("comes from BOKY_DATA_DIR, and the argument overrides it", () => {
    process.env[DATA_DIR_ENV] = join(root, "from-env");
    expect(resolveDataDir()).toBe(join(root, "from-env"));
    expect(resolveDataDir(join(root, "from-arg"))).toBe(join(root, "from-arg"));

    openDb().close();
    expect(existsSync(join(root, "from-env", DB_FILENAME))).toBe(true);
    openDb({ dir: join(root, "from-arg") }).close();
    expect(existsSync(join(root, "from-arg", DB_FILENAME))).toBe(true);
  });

  test("with neither, throws a clear error instead of guessing a location", () => {
    expect(() => openDb()).toThrow(StorageError);
    expect(() => openDb()).toThrow(/BOKY_DATA_DIR/);
    expect(() => openDb({ dir: "  " })).toThrow(/BOKY_DATA_DIR/);
  });

  test(":memory: is supported and migrated", () => {
    const db = openDb({ dir: ":memory:" });
    expect(schemaVersion(db)).toBe(MIGRATIONS.length);
    expect(pragma(db, "foreign_keys")).toBe(1);
    db.close();
  });

  test("relative paths are resolved to absolute", () => {
    expect(resolveDataDir("some/where")).toBe(join(testCwd, "some/where"));
  });
});

describe("pragmas", () => {
  test("WAL, foreign keys, busy timeout, synchronous NORMAL, secure delete", () => {
    const db = openDb({ dir: join(root, "d") });
    expect(pragma(db, "journal_mode")).toBe("wal");
    expect(pragma(db, "foreign_keys")).toBe(1);
    expect(pragma(db, "busy_timeout")).toBe(15000);
    expect(pragma(db, "synchronous")).toBe(1); // 1 = NORMAL
    expect(pragma(db, "secure_delete")).toBe(1);
    db.close();
  });

  test("foreign keys are enforced on the returned handle", () => {
    const db = openDb({ dir: ":memory:" });
    expect(() =>
      db
        .query(
          "INSERT INTO devices (id, user_id, name, kind, status, policy, created_at) VALUES ('dev_x', 'usr_nobody', 'n', 'server', 'offline', '{}', 1)",
        )
        .run(),
    ).toThrow(/FOREIGN KEY/);
    db.close();
  });
});

describe("permissions", () => {
  test.skipIf(!posix)("creates the dir 0700 and the db file 0600", () => {
    const dir = join(root, "a", "b", "data");
    const db = openDb({ dir });
    expect(mode(dir)).toBe(0o700);
    expect(mode(join(dir, DB_FILENAME))).toBe(0o600);
    db.close();
  });

  test.skipIf(!posix)("WAL side files are 0600 too", () => {
    const dir = join(root, "data");
    const s = openStorage({ dir });
    s.users.create({
      id: "usr_perm00001" as never,
      displayName: "x",
      role: "owner",
      createdAt: T0,
    });
    for (const f of ["-wal", "-shm"]) {
      expect(existsSync(join(dir, DB_FILENAME) + f)).toBe(true);
      expect(mode(join(dir, DB_FILENAME) + f)).toBe(0o600);
    }
    s.close();
  });

  test.skipIf(!posix)("a permissive umask doesn't widen anything", () => {
    const old = process.umask(0);
    try {
      const dir = join(root, "umask");
      const db = openDb({ dir });
      expect(mode(dir)).toBe(0o700);
      expect(mode(join(dir, DB_FILENAME))).toBe(0o600);
      db.close();
    } finally {
      process.umask(old);
    }
  });

  test.skipIf(!posix)("tightens an existing, wider dir and db file", () => {
    const dir = join(root, "existing");
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    writeFileSync(join(dir, DB_FILENAME), "", { mode: 0o644 });
    chmodSync(join(dir, DB_FILENAME), 0o644);
    openDb({ dir }).close();
    expect(mode(dir)).toBe(0o700);
    expect(mode(join(dir, DB_FILENAME))).toBe(0o600);
  });
});

describe("opening", () => {
  test("data survives a close and reopen, and re-opening doesn't re-migrate", () => {
    const dir = join(root, "persist");
    const first = openStorage({ dir });
    first.users.create({
      id: "usr_persist01" as never,
      displayName: "Sarel",
      role: "owner",
      createdAt: T0,
    });
    const applied = first.db
      .query("SELECT applied_at FROM schema_migrations")
      .all();
    first.close();

    const second = openStorage({ dir });
    expect(second.users.get("usr_persist01" as never)?.displayName).toBe(
      "Sarel",
    );
    expect(
      second.db.query("SELECT applied_at FROM schema_migrations").all(),
    ).toEqual(applied);
    second.close();
  });

  test("migrate: false leaves the database empty", () => {
    const db = openDb({ dir: join(root, "raw"), migrate: false });
    expect(schemaVersion(db)).toBe(0);
    expect(db.query("SELECT name FROM sqlite_master").all()).toEqual([]);
    db.close();
  });

  test("refuses a database that is newer than this build, and doesn't touch it", () => {
    const dir = join(root, "newer");
    openDb({ dir }).close();
    const raw = new Database(join(dir, DB_FILENAME));
    raw
      .query(
        "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, 'from_the_future', 'x', 1)",
      )
      .run(MIGRATIONS.length + 1);
    raw.close();

    expect(() => openDb({ dir })).toThrow(MigrationError);
    expect(() => openDb({ dir })).toThrow(/newer|only knows/);

    const check = new Database(join(dir, DB_FILENAME));
    expect(
      check.query("SELECT COUNT(*) AS n FROM schema_migrations").get(),
    ).toEqual({ n: MIGRATIONS.length + 1 });
    check.close();
  });
});

describe("verifyMigrationsInDir & CLI --check-migrations", () => {
  const HUB_MAIN = resolve(import.meta.dir, "..", "main.ts");

  test("does not create a database or directory when checking an empty data dir", () => {
    const dir = join(root, "does-not-exist");
    const res = verifyMigrationsInDir({ dir });
    expect(res.currentVersion).toBe(0);
    expect(res.targetVersion).toBe(MIGRATIONS.length);
    expect(res.pending.length).toBe(MIGRATIONS.length);
    expect(existsSync(dir)).toBe(false);
  });

  test("verifies a live WAL database read-only without applying pending migrations", () => {
    const dir = join(root, "live-wal");
    const live = openDb({ dir, migrations: MIGRATIONS.slice(0, 10) });
    try {
      const res = verifyMigrationsInDir({ dir });
      expect(res.currentVersion).toBe(10);
      expect(res.targetVersion).toBe(MIGRATIONS.length);
      expect(res.pending.length).toBe(MIGRATIONS.length - 10);
      // Confirm the live DB was NOT mutated.
      expect(schemaVersion(live)).toBe(10);
    } finally {
      live.close();
    }
  });

  test("CLI --check-migrations exits 0 when compatible and 78 on downgrade or collision without BOKY_TOKEN", () => {
    const dir = join(root, "cli-preflight");
    openDb({ dir }).close();

    const ok = Bun.spawnSync(
      ["bun", "run", HUB_MAIN, "--check-migrations", "--data-dir", dir],
      { env: { PATH: process.env.PATH ?? "" } },
    );
    expect(ok.exitCode).toBe(0);
    const parsed = JSON.parse(ok.stdout.toString("utf8")) as {
      ok: boolean;
      currentVersion: number;
      targetVersion: number;
      pending: unknown[];
    };
    expect(parsed).toEqual({
      ok: true,
      currentVersion: MIGRATIONS.length,
      targetVersion: MIGRATIONS.length,
      pending: [],
    });

    // Simulate a live staging DB with a migration one version ahead of this build.
    const raw = new Database(join(dir, DB_FILENAME));
    raw
      .query(
        "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, 'conversation_context_handoff', ?, 1)",
      )
      .run(MIGRATIONS.length + 1, "a".repeat(64));
    raw.close();

    const ahead = Bun.spawnSync(
      ["bun", "run", HUB_MAIN, "--check-migrations", "--data-dir", dir],
      { env: { PATH: process.env.PATH ?? "" } },
    );
    expect(ahead.exitCode).toBe(78);
    expect(ahead.stderr.toString("utf8")).toContain(
      "migration preflight failed",
    );
    expect(ahead.stderr.toString("utf8")).toContain(
      `version ${MIGRATIONS.length + 1}`,
    );

    // Simulate a same-version branch collision (different name & checksum on latest version).
    const raw2 = new Database(join(dir, DB_FILENAME));
    raw2
      .query("DELETE FROM schema_migrations WHERE version = ?")
      .run(MIGRATIONS.length + 1);
    raw2
      .query(
        "UPDATE schema_migrations SET name = 'other_branch_migration', checksum = ? WHERE version = ?",
      )
      .run("b".repeat(64), MIGRATIONS.length);
    raw2.close();

    const collision = Bun.spawnSync(
      ["bun", "run", HUB_MAIN, "--check-migrations", "--data-dir", dir],
      { env: { PATH: process.env.PATH ?? "" } },
    );
    expect(collision.exitCode).toBe(78);
    expect(collision.stderr.toString("utf8")).toContain("collision");
    expect(collision.stderr.toString("utf8")).toContain(
      "other_branch_migration",
    );
  });
});
