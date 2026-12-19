/**
 * M-01: memory rows, their scopes, and the fences around them.
 *
 * The schema convention suite in `../storage/schema.test.ts` already walks every table that has
 * a `user_id`, so `memories` satisfies the generic rules (NOT NULL, a users foreign key, an
 * index starting with `user_id`) or that suite fails. What it cannot know is what the *scopes*
 * mean, so that is what this file is for: each scope accepts exactly the reference it needs,
 * one user cannot reach another's rows, uniqueness survives the NULL columns, and the fences the
 * repository gives clear errors for also hold when something writes to the table directly.
 */
import { describe, expect, test } from "bun:test";
import { newId } from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import { isConstraintError } from "../storage/errors.ts";
import { type NewMemoryEntry, scopeProblem } from "./schema.ts";

const T = T0 + 1_000_000;

/** A store with two tenants, and a shared bot of Bob's for Alice to write against. */
function twoUsers() {
  const s = memoryStorage(() => T);
  const alice = seedTenant(s, "alice", "owner");
  const bob = seedTenant(s, "bob");
  s.bots.update(bob.user.id, bob.bot.id, {
    visibility: "shared",
    sharedWith: [alice.user.id],
  });
  return { s, alice, bob };
}

describe("the four scopes", () => {
  test("a user's own memory needs no reference and is theirs alone", () => {
    const { s, alice } = twoUsers();
    const entry = s.memories.write(alice.user.id, {
      scope: "user",
      key: "profile",
      content: "Prefers tabs. Lives in Phnom Penh.",
      source: "user",
    });
    expect(entry.scope).toBe("user");
    expect(entry.botId).toBeUndefined();
    expect(entry.deviceId).toBeUndefined();
    expect(entry.createdAt).toBe(T);
    expect(entry.updatedAt).toBe(T);
    expect(
      s.memories.get(alice.user.id, { scope: "user", key: "profile" }),
    ).toEqual(entry);
  });

  test("a bot's shared memory names the bot", () => {
    const { s, alice } = twoUsers();
    const entry = s.memories.write(alice.user.id, {
      scope: "bot",
      key: "deploy",
      content: "Deploys go out on Thursdays.",
      source: "model",
      botId: alice.bot.id,
    });
    expect(entry.botId).toBe(alice.bot.id);
    expect(s.memories.listForBot(alice.user.id, alice.bot.id)).toEqual([entry]);
  });

  test("one user's private memory inside a bot is a separate scope from the bot's own", () => {
    const { s, bob } = twoUsers();
    // Same user, same bot, same key, two scopes. Written by the bot's owner so both are allowed,
    // which is what makes this a test of the uniqueness key: an index without `scope` in it
    // refuses the second write, and that is the bug the review found.
    const shared = s.memories.write(bob.user.id, {
      scope: "bot",
      key: "style",
      content: "Be brief.",
      source: "user",
      botId: bob.bot.id,
    });
    const bobPrivate = s.memories.write(bob.user.id, {
      scope: "bot_user",
      key: "style",
      content: "For me, explain the reasoning.",
      source: "user",
      botId: bob.bot.id,
    });
    expect(bobPrivate.scope).toBe("bot_user");
    expect(s.memories.list(bob.user.id, { botId: bob.bot.id })).toHaveLength(2);
    expect(
      s.memories.get(bob.user.id, {
        scope: "bot",
        key: "style",
        botId: bob.bot.id,
      }),
    ).toEqual(shared);
    expect(
      s.memories.get(bob.user.id, {
        scope: "bot_user",
        key: "style",
        botId: bob.bot.id,
      }),
    ).toEqual(bobPrivate);
  });

  test("a member's private memory on a shared bot is invisible to its owner", () => {
    const { s, alice, bob } = twoUsers();
    const member = s.memories.write(alice.user.id, {
      scope: "bot_user",
      key: "style",
      content: "For me, explain the reasoning.",
      source: "user",
      botId: bob.bot.id,
    });
    expect(member.userId).toBe(alice.user.id);
    // `user_id` is the privacy boundary: the owner's view of that bot has none of it.
    expect(s.memories.listForBot(bob.user.id, bob.bot.id)).toEqual([]);
    expect(
      s.memories.get(alice.user.id, {
        scope: "bot_user",
        key: "style",
        botId: bob.bot.id,
      }),
    ).toEqual(member);
  });

  test("device facts name the device", () => {
    const { s, alice } = twoUsers();
    const entry = s.memories.write(alice.user.id, {
      scope: "device",
      key: "repos",
      content: "Repos live in D:\\Code.",
      source: "node_info",
      deviceId: alice.device.id,
    });
    expect(entry.deviceId).toBe(alice.device.id);
    expect(
      s.memories.list(alice.user.id, {
        scope: "device",
        deviceId: alice.device.id,
      }),
    ).toEqual([entry]);
  });
});

describe("the scope rule", () => {
  test("says what is missing or surplus, in the code that explains itself", () => {
    expect(scopeProblem({ scope: "user" })).toBeNull();
    expect(scopeProblem({ scope: "bot", botId: "bot_x" })).toBeNull();
    expect(scopeProblem({ scope: "bot_user", botId: "bot_x" })).toBeNull();
    expect(scopeProblem({ scope: "device", deviceId: "dev_x" })).toBeNull();

    expect(scopeProblem({ scope: "bot" })).toContain("needs a botId");
    expect(scopeProblem({ scope: "device" })).toContain("needs a deviceId");
    expect(scopeProblem({ scope: "user", botId: "bot_x" })).toContain(
      "must not carry a botId",
    );
    expect(
      scopeProblem({ scope: "device", deviceId: "dev_x", botId: "bot_x" }),
    ).toContain("must not carry a botId");
  });

  test("the repository refuses a half-specified scope, naming the field", () => {
    const { s, alice } = twoUsers();
    const bad = [
      {
        scope: "bot" as const,
        key: "k",
        content: "c",
        source: "user" as const,
      },
      {
        scope: "device" as const,
        key: "k",
        content: "c",
        source: "user" as const,
      },
      {
        scope: "user" as const,
        key: "k",
        content: "c",
        source: "user" as const,
        botId: alice.bot.id,
      },
    ];
    for (const input of bad) {
      expect(() => s.memories.write(alice.user.id, input)).toThrow(
        /invalid memory entry: scope/,
      );
    }
  });

  test("and the table refuses it too, for anything writing around the repository", () => {
    const { s, alice } = twoUsers();
    const insert = (
      scope: string,
      botId: string | null,
      deviceId: string | null,
    ) =>
      s.db
        .query(
          `INSERT INTO memories
             (user_id, scope, entry_key, bot_id, device_id, content, source, created_at, updated_at)
           VALUES (?, ?, 'k', ?, ?, 'c', 'user', ?, ?)`,
        )
        .run(alice.user.id, scope, botId, deviceId, T, T);

    // These three carry a NULL bot_id, so the visibility trigger's WHEN is false and only the
    // table's CHECK can be what refuses them. That is the CHECK, proved rather than assumed.
    expect(() => insert("bot", null, null)).toThrow(/CHECK/);
    expect(() => insert("device", null, null)).toThrow(/CHECK/);
    expect(() => insert("nonsense", null, null)).toThrow(/CHECK/);
    // A surplus reference is refused too, but by the *trigger*, which runs before the CHECK:
    // a BEFORE INSERT trigger fires first, so the message names the scope rather than the
    // constraint. Refused either way, which is the property that matters.
    expect(() => insert("user", alice.bot.id, null)).toThrow(
      /cannot write that memory scope/,
    );
    // The well-formed one goes in, so neither guard is simply refusing everything.
    expect(insert("user", null, null).changes).toBe(1);
  });

  test("a device row that also carries a bot is refused, by the trigger that gets there first", () => {
    const { s, alice } = twoUsers();
    // Both references at once, with a bot and a device this user owns so nothing else is in play.
    // The visibility trigger's WHEN matches any non-NULL `bot_id`, and its condition only has
    // arms for the two bot scopes, so it refuses this before the CHECK is reached. The CHECK's
    // own "must not carry a botId" arms are therefore defence in depth rather than the guard that
    // fires here — worth knowing when reading a failure message, and both refuse the row.
    expect(() =>
      s.db
        .query(
          `INSERT INTO memories
             (user_id, scope, entry_key, bot_id, device_id, content, source, created_at, updated_at)
           VALUES (?, 'device', 'k', ?, ?, 'c', 'user', ?, ?)`,
        )
        .run(alice.user.id, alice.bot.id, alice.device.id, T, T),
    ).toThrow(/cannot write that memory scope/);
  });
});

describe("identity and uniqueness", () => {
  test("writing the same key again replaces the content, it does not duplicate", () => {
    const { s, alice } = twoUsers();
    const first = s.memories.write(alice.user.id, {
      scope: "user",
      key: "profile",
      content: "First.",
      source: "user",
    });
    const second = s.memories.write(alice.user.id, {
      scope: "user",
      key: "profile",
      content: "Second.",
      source: "model",
    });
    expect(second.createdAt).toBe(first.createdAt);
    expect(second.updatedAt).toBe(T);
    expect(second.content).toBe("Second.");
    expect(s.memories.list(alice.user.id, { scope: "user" })).toHaveLength(1);
  });

  test("uniqueness survives the NULL columns a plain UNIQUE would have missed", () => {
    // `scope='user'` and `scope='device'` rows carry NULLs, and SQLite treats NULLs as
    // distinct, which is why the table uses one partial index per scope.
    const { s, alice } = twoUsers();
    const insert = (scope: string, deviceId: string | null) =>
      s.db
        .query(
          `INSERT INTO memories
             (user_id, scope, entry_key, bot_id, device_id, content, source, created_at, updated_at)
           VALUES (?, ?, 'k', NULL, ?, 'c', 'user', ?, ?)`,
        )
        .run(alice.user.id, scope, deviceId, T, T);

    expect(insert("user", null).changes).toBe(1);
    expect(() => insert("user", null)).toThrow(/UNIQUE/);
    expect(insert("device", alice.device.id).changes).toBe(1);
    expect(() => insert("device", alice.device.id)).toThrow(/UNIQUE/);
  });

  test("an entry's identity is fixed: it cannot be moved to another bot or key", () => {
    const { s, alice, bob } = twoUsers();
    s.memories.write(alice.user.id, {
      scope: "user",
      key: "profile",
      content: "Mine.",
      source: "user",
    });
    const move = (column: string, value: string) =>
      s.db
        .query(
          `UPDATE memories SET ${column} = ? WHERE user_id = ? AND scope = 'user' AND entry_key = 'profile'`,
        )
        .run(value, alice.user.id);

    expect(() => move("scope", "bot")).toThrow(/identity is fixed/);
    expect(() => move("entry_key", "other")).toThrow(/identity is fixed/);
    expect(() => move("bot_id", bob.bot.id)).toThrow(/identity is fixed/);
    // Content, source and the timestamp are editable, so the guard is not simply refusing updates.
    expect(move("content", "Still mine.").changes).toBe(1);
  });
});

describe("one user cannot reach another's memory", () => {
  test("reads, listings and deletes stay inside the caller's rows", () => {
    const { s, alice, bob } = twoUsers();
    s.memories.write(alice.user.id, {
      scope: "user",
      key: "profile",
      content: "Alice's business.",
      source: "user",
    });

    expect(
      s.memories.get(bob.user.id, { scope: "user", key: "profile" }),
    ).toBeNull();
    expect(s.memories.list(bob.user.id)).toEqual([]);
    expect(
      s.memories.delete(bob.user.id, { scope: "user", key: "profile" }),
    ).toBe(false);
    // Still there for its owner.
    expect(
      s.memories.get(alice.user.id, { scope: "user", key: "profile" }),
    ).not.toBeNull();
  });

  test("the caller's identity wins: a payload cannot write as somebody else", () => {
    const { s, alice, bob } = twoUsers();
    // `NewMemoryEntry` has no `userId` field, so this is not expressible in TypeScript; a caller
    // that bypasses the types still cannot forge one, because the writing user is the argument
    // and the store puts it last (INV-03).
    const forged = {
      scope: "user",
      key: "profile",
      content: "Trying to write as Bob.",
      source: "user",
      userId: bob.user.id,
    } as unknown as NewMemoryEntry;
    const entry = s.memories.write(alice.user.id, forged);
    expect(entry.userId).toBe(alice.user.id);
    expect(s.memories.list(bob.user.id)).toEqual([]);
  });
});

describe("the fences the table adds", () => {
  test("only a bot's owner writes its shared memory, on a shared bot too", () => {
    const { s, alice, bob } = twoUsers();
    // `bot` is the bot's own MEMORY.md, one canonical document, so a member cannot add to it —
    // not even on a bot that is shared with them. Before migration 3 this was allowed, which
    // would have let a member put words in another user's prompt the moment M-02 read those
    // rows across users.
    s.bots.update(bob.user.id, bob.bot.id, {
      visibility: "shared",
      sharedWith: [alice.user.id],
    });
    expect(() =>
      s.memories.write(alice.user.id, {
        scope: "bot",
        key: "notes",
        content: "Not Alice's to write.",
        source: "user",
        botId: bob.bot.id,
      }),
    ).toThrow(/cannot write that memory scope for this bot/);

    // The owner can, and that is the row M-02 will read for the bot.
    const owners = s.memories.write(bob.user.id, {
      scope: "bot",
      key: "notes",
      content: "Deploys go out on Thursdays.",
      source: "user",
      botId: bob.bot.id,
    });
    expect(owners.botId).toBe(bob.bot.id);

    // A member keeps their own memory on the shared bot in the `bot_user` scope, which is
    // theirs alone.
    const privateToAlice = s.memories.write(alice.user.id, {
      scope: "bot_user",
      key: "notes",
      content: "For me, explain the reasoning.",
      source: "user",
      botId: bob.bot.id,
    });
    expect(privateToAlice.scope).toBe("bot_user");
    expect(s.memories.list(bob.user.id)).toEqual([owners]);
  });

  test("and not to a bot that is somebody else's and personal", () => {
    const { s, alice, bob } = twoUsers();
    const privateBot = s.bots.create(bob.user.id, {
      id: newId("bot"),
      name: "Bob's private bot",
      avatar: "preset:boss",
      instructions: "Be terse.",
      allowedDevices: "all",
      visibility: "personal",
      createdAt: T0,
      updatedAt: T0,
    });
    for (const scope of ["bot", "bot_user"] as const) {
      expect(() =>
        s.memories.write(alice.user.id, {
          scope,
          key: "notes",
          content: "Not yours.",
          source: "user",
          botId: privateBot.id,
        }),
      ).toThrow(/cannot write that memory scope for this bot/);
    }
  });

  test("device facts belong to the device's owner", () => {
    const { s, alice, bob } = twoUsers();
    expect(() =>
      s.memories.write(alice.user.id, {
        scope: "device",
        key: "repos",
        content: "Facts about Bob's PC.",
        source: "node_info",
        deviceId: bob.device.id,
      }),
    ).toThrow(/device facts belong to the device owner/);
  });

  test("content and the source come from the contract, so a bad one is refused", () => {
    const { s, alice } = twoUsers();
    expect(() =>
      s.memories.write(alice.user.id, {
        scope: "user",
        key: "profile",
        content: "x".repeat(65_537),
        source: "user",
      }),
    ).toThrow(/invalid memory entry/);
    expect(() =>
      s.memories.write(alice.user.id, {
        scope: "user",
        key: "profile",
        content: "fine",
        // @ts-expect-error deliberately not a TrustSource: the contract decides the list.
        source: "telepathy",
      }),
    ).toThrow(/invalid memory entry/);
    expect(() =>
      s.memories.write(alice.user.id, {
        scope: "user",
        key: "  ",
        content: "fine",
        source: "user",
      }),
    ).toThrow(/invalid memory entry/);
  });
});

describe("listing", () => {
  test("is ordered by scope then key, so a prompt built from it is stable", () => {
    const { s, alice } = twoUsers();
    s.memories.write(alice.user.id, {
      scope: "device",
      key: "zeta",
      content: "device fact",
      source: "node_info",
      deviceId: alice.device.id,
    });
    s.memories.write(alice.user.id, {
      scope: "user",
      key: "beta",
      content: "user memory",
      source: "user",
    });
    s.memories.write(alice.user.id, {
      scope: "bot_user",
      key: "alpha",
      content: "private in a bot",
      source: "user",
      botId: alice.bot.id,
    });
    expect(
      s.memories.list(alice.user.id).map((e) => `${e.scope}:${e.key}`),
    ).toEqual(["user:beta", "bot_user:alpha", "device:zeta"]);
  });

  test("delete removes exactly the addressed entry", () => {
    const { s, alice } = twoUsers();
    const ref = { scope: "user" as const, key: "profile" };
    s.memories.write(alice.user.id, {
      ...ref,
      content: "Forget me.",
      source: "user",
    });
    expect(s.memories.delete(alice.user.id, ref)).toBe(true);
    expect(s.memories.get(alice.user.id, ref)).toBeNull();
    expect(s.memories.delete(alice.user.id, ref)).toBe(false);
  });

  test("a constraint failure is recognisable as one", () => {
    const { s, alice } = twoUsers();
    try {
      s.db
        .query(
          `INSERT INTO memories (user_id, scope, entry_key, bot_id, device_id, content, source, created_at, updated_at)
           VALUES (?, 'bot', 'k', NULL, NULL, 'c', 'user', ?, ?)`,
        )
        .run(alice.user.id, T, T);
      throw new Error("the insert should have been refused");
    } catch (err) {
      expect(isConstraintError(err)).toBe(true);
    }
  });
});

describe("the generic schema rules still bite", () => {
  test("deleting the user takes their memory with them", () => {
    // `schema.test.ts` sweeps every table it knows for exactly this; the memory suite seeds a
    // row first so the cascade is actually exercised here rather than checked on an empty table.
    const { s, alice } = twoUsers();
    s.memories.write(alice.user.id, {
      scope: "user",
      key: "profile",
      content: "Gone with the user.",
      source: "user",
    });
    s.users.delete(alice.user.id);
    expect(
      s.db
        .query("SELECT COUNT(*) AS n FROM memories WHERE user_id = ?")
        .get(alice.user.id),
    ).toEqual({ n: 0 });
  });

  test("the table is STRICT, so a mistyped value is refused", () => {
    const { s, alice } = twoUsers();
    s.memories.write(alice.user.id, {
      scope: "user",
      key: "profile",
      content: "Typed.",
      source: "user",
    });
    expect(() =>
      s.db
        .query("UPDATE memories SET created_at = 'yesterday' WHERE user_id = ?")
        .run(alice.user.id),
    ).toThrow(/cannot store TEXT value in INTEGER column/);
  });
});

describe("upgrading an existing Hub", () => {
  test("a version-1 database gains memory in place", async () => {
    // The migration is additive: an operator's existing data directory upgrades by starting the
    // new Hub, with nothing rebuilt and nothing already-applied touched (the checksum rule).
    const { Database } = await import("bun:sqlite");
    const { MIGRATIONS, migrate } = await import("../storage/index.ts");
    const db = new Database(":memory:");
    expect(migrate(db, [MIGRATIONS[0] as (typeof MIGRATIONS)[number]])).toEqual(
      {
        applied: [1],
        version: 1,
      },
    );
    expect(
      db
        .query(
          "SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'memories'",
        )
        .get(),
    ).toEqual({ n: 0 });
    // Derived, not literal: every later migration (4 is the vault, H-15) applies here too.
    const latest = MIGRATIONS.length;
    expect(migrate(db, MIGRATIONS)).toEqual({
      applied: MIGRATIONS.slice(1).map((m) => m.version),
      version: latest,
    });
    expect(
      db.query("SELECT name FROM sqlite_master WHERE name = 'memories'").get(),
    ).toEqual({ name: "memories" });
    // And re-running is a no-op, so a restart cannot re-apply it.
    expect(migrate(db, MIGRATIONS)).toEqual({ applied: [], version: latest });
  });
});
