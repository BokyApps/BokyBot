/**
 * SV-02 abuse cases: the Secret Vault's items store. TASKS.md rule 6 and
 * docs/design/secret-vault.md's "Every 🛡 card adds abuse cases":
 *
 * - another person's handle is NotFound for reveal and update, and skipped by delete and
 *   revoke (as an unknown one is), and absent from their list and their bots' view;
 * - a revoked or expired item is not offered to a bot;
 * - showing or editing a value from an ended (dead) session is ReauthRequired, while an
 *   active session needs no recent sign-in (2026-12-16);
 * - an oversized value is refused without echoing it;
 * - no value appears in an event, an audit row or a log line.
 *
 * The assertions are the observable consequence (an error code, an absent string), so a
 * test fails when the protection is removed. The step-up and cross-user cases were
 * mutation-checked by taking the guard out of the code and watching them fail.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  type ClientConnection,
  composeHandlers,
  createEventStream,
  createQuarantine,
  createVaultItems,
  openVault,
  requireRecentAuth,
  USER_SECRET_KIND,
} from "@bokybot/hub";
import {
  captureLogs,
  memoryStorage,
  seedTenant,
  T0,
} from "@bokybot/hub/testing";
import {
  ErrorCode,
  type Event,
  RpcError,
  type UserId,
  type VaultItem,
} from "@bokybot/protocol";
import { secretsRepo } from "../../packages/hub/src/secrets/repo.ts";

const CANARY = "sv02-canary-4f0c1a9d8b7e6f5a4b3c";

function setup() {
  const { lines, logger } = captureLogs();
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  let clock = T0;
  const now = () => clock;
  const advance = (ms: number) => {
    clock += ms;
  };
  const events: Event[] = [];
  const stream = createEventStream({
    storage,
    logger,
    now,
    onEvents: (_userId, batch) => events.push(...batch),
  });
  const vault = openVault({
    db: storage.db,
    dataDir: "/nonexistent/data",
    key: {
      secretFile: "/nonexistent/secret",
      secretFileRequired: false,
      envSecret: randomBytes(32).toString("base64"),
    },
    logger,
    now,
  });
  const quarantine = createQuarantine({
    db: storage.db,
    vault,
    stream,
    logger,
    now,
  });
  const items = createVaultItems({
    db: storage.db,
    vault,
    stream,
    audit: storage.audit,
    quarantine,
    logger,
    now,
  });

  // The real wiring (assemble.ts): step-up gated by the session being active
  // (`trustedSession`); a recent sign-in is never required (2026-12-16).
  const identity = (userId: UserId, session?: string) => {
    const conn = { identity: { userId } } as unknown as ClientConnection;
    if (session !== undefined) {
      (conn.identity as { session?: string }).session = session;
    }
    return conn;
  };
  const gate = (alive: boolean) => {
    const handler = requireRecentAuth(composeHandlers(items.handler), {
      // Signed in long ago: never "recent". Only liveness decides.
      recent: () => false,
      trusted: () => alive,
      claimed: () => true,
    });
    // biome-ignore lint/suspicious/noExplicitAny: test-only dispatch across method types
    type Dispatch = (conn: ClientConnection, params: unknown) => any;
    const methods = (handler.client?.methods ?? {}) as Record<string, Dispatch>;
    return (userId: UserId, method: string, params: unknown) =>
      (methods[method] as Dispatch)(identity(userId, "session"), params);
  };
  /** An ended session: the step-up methods are the only ones that refuse. */
  const call = gate(false);
  /** An active session signed in long ago, proving the refusal was the session check alone. */
  const callAfterStepUp = gate(true);

  const add = (userId: UserId, overrides: Record<string, unknown> = {}) =>
    callAfterStepUp(userId, "vault.add", {
      type: "api_key",
      fields: { name: "Tavily", service: "tavily", bots: "all" },
      values: { type: "api_key", key: CANARY },
      ...overrides,
    }).item;

  /** `botOwner`: whose bot it is; another person's shared bot when it isn't `userId`. */
  const runTool = (
    userId: UserId,
    botId: string,
    args: unknown,
    botOwner: UserId = userId,
  ) =>
    items.tool.run(args as Record<string, unknown>, {
      userId,
      bot: { id: botId, userId: botOwner } as never,
      tainted: false,
      signal: new AbortController().signal,
    });

  return {
    storage,
    db: storage.db,
    lines,
    alice,
    bob,
    events,
    items,
    vault,
    call,
    callAfterStepUp,
    add,
    runTool,
    advance,
    identity,
    gate,
    secrets: secretsRepo(storage.db),
  };
}

function rpc(fn: () => unknown): RpcError {
  try {
    fn();
  } catch (e) {
    if (e instanceof RpcError) return e;
    throw e;
  }
  throw new Error("expected an RpcError");
}

describe("SV-02: another person's item", () => {
  test("reveal and update are NotFound, word for word as for an unknown id", () => {
    const h = setup();
    const item = h.add(h.alice.user.id);
    const unknown = "vlt_00000000000000000000000000";
    for (const method of ["vault.reveal", "vault.update"] as const) {
      const theirs = rpc(() =>
        h.callAfterStepUp(h.bob.user.id, method, { id: item.id }),
      );
      const missing = rpc(() =>
        h.callAfterStepUp(h.bob.user.id, method, { id: unknown }),
      );
      expect({ method, code: theirs.code, message: theirs.message }).toEqual({
        method,
        code: missing.code,
        message: missing.message,
      });
      expect(theirs.code).toBe(ErrorCode.NotFound);
    }
    // Nothing was changed or shown.
    expect(
      h.callAfterStepUp(h.alice.user.id, "vault.reveal", { id: item.id }).values
        .key,
    ).toBe(CANARY);
  });

  test("delete and revoke skip them, and their list and bots never show the item", async () => {
    const h = setup();
    const item = h.add(h.alice.user.id);
    expect(h.call(h.bob.user.id, "vault.delete", { ids: [item.id] })).toEqual({
      deleted: 0,
    });
    expect(
      h.call(h.bob.user.id, "vault.revoke", { ids: [item.id], revoked: true }),
    ).toEqual({ changed: 0 });
    expect(h.call(h.bob.user.id, "vault.list", {}).items).toEqual([]);
    const tool = await h.runTool(h.bob.user.id, h.bob.bot.id, {});
    expect(tool.output).not.toContain(item.id);
    expect(tool.output).not.toContain("Tavily");
    expect(h.vault.has(h.alice.user.id, item.id)).toBe(true);
  });
});

describe("SV-02: someone else's shared bot", () => {
  test("a bot Bob shares with Alice lists none of Alice's items, even ones open to all her bots", async () => {
    const h = setup();
    const item = h.add(h.alice.user.id);
    // Alice talks to Bob's shared bot: the run is hers, the bot is his (Sol, #456).
    const tool = await h.runTool(
      h.alice.user.id,
      h.bob.bot.id,
      {},
      h.bob.user.id,
    );
    expect(tool.output).not.toContain(item.id);
    expect(tool.output).not.toContain("Tavily");
    // Her own bot still sees it, so the refusal is the ownership check alone.
    const own = await h.runTool(h.alice.user.id, h.alice.bot.id, {});
    expect(own.output).toContain(item.id);
  });
});

describe("SV-02: more items than one event holds", () => {
  test("expiring 300 items, then purging 300 more, removes them all instead of rolling back", () => {
    const h = setup();
    const addMany = (expiresIn?: number) => {
      for (let i = 0; i < 300; i++) {
        h.add(h.alice.user.id, {
          values: { type: "api_key", key: `${CANARY}-${i}` },
          ...(expiresIn !== undefined ? { expiresIn } : {}),
        });
      }
    };
    const vaultRows = () =>
      (
        h.db
          .query(
            "SELECT COUNT(*) AS n FROM vault_entries WHERE kind = 'vault_item'",
          )
          .get() as { n: number }
      ).n;
    // Past the 256 ids one `vault.removed` holds (Sol, #456).
    addMany(60);
    h.advance(61_000);
    expect(h.items.sweep()).toBe(300);
    expect(vaultRows()).toBe(0);
    addMany();
    const purged = h.call(h.alice.user.id, "vault.purge", { confirm: "PURGE" });
    expect(purged.deleted).toBe(300);
    expect(h.call(h.alice.user.id, "vault.list", {}).items).toEqual([]);
    expect(vaultRows()).toBe(0);
  });
});

describe("SV-02: step-up", () => {
  test("reveal and update from an ended session are ReauthRequired and change nothing; an active one needs no recent sign-in", () => {
    const h = setup();
    const item = h.add(h.alice.user.id);
    for (const [method, params] of [
      ["vault.reveal", { id: item.id }],
      ["vault.update", { id: item.id, fields: { name: "Hijacked" } }],
    ] as const) {
      const e = rpc(() => h.call(h.alice.user.id, method, params));
      expect({ method, code: e.code }).toEqual({
        method,
        code: ErrorCode.ReauthRequired,
      });
    }
    expect(h.call(h.alice.user.id, "vault.list", {}).items[0]?.name).toBe(
      "Tavily",
    );
    // An active session (however old its sign-in) makes the same calls work.
    expect(
      h.callAfterStepUp(h.alice.user.id, "vault.reveal", { id: item.id })
        .values,
    ).toEqual({ type: "api_key", key: CANARY });
  });

  test("listing, deleting and revoking don't need a sign-in, and still work", () => {
    const h = setup();
    const item = h.add(h.alice.user.id);
    expect(h.call(h.alice.user.id, "vault.list", {}).items).toHaveLength(1);
    expect(
      h.call(h.alice.user.id, "vault.revoke", {
        ids: [item.id],
        revoked: true,
      }),
    ).toEqual({ changed: 1 });
    expect(h.call(h.alice.user.id, "vault.delete", { ids: [item.id] })).toEqual(
      { deleted: 1 },
    );
  });
});

describe("SV-02: revoked and expired items", () => {
  test("a revoked item is kept but no bot may list it", async () => {
    const h = setup();
    const item = h.add(h.alice.user.id);
    h.call(h.alice.user.id, "vault.revoke", { ids: [item.id], revoked: true });
    const tool = await h.runTool(h.alice.user.id, h.alice.bot.id, {});
    expect(tool.output).not.toContain(item.id);
    expect(tool.output).not.toContain("Tavily");
    // Its owner still sees it in the Vault, as the design says.
    expect(h.call(h.alice.user.id, "vault.list", {}).items).toHaveLength(1);
  });

  test("an expired item is not listed, not revealed and not offered to a bot", async () => {
    const h = setup();
    const item = h.add(h.alice.user.id, { expiresIn: 60 });
    h.advance(60_000);
    const e = rpc(() =>
      h.callAfterStepUp(h.alice.user.id, "vault.reveal", { id: item.id }),
    );
    expect(e.code).toBe(ErrorCode.NotFound);
    const tool = await h.runTool(h.alice.user.id, h.alice.bot.id, {});
    expect(tool.output).not.toContain(item.id);
    // The sweep then removes the row and the value, and says so.
    expect(h.items.sweep()).toBe(1);
    expect(h.vault.has(h.alice.user.id, item.id)).toBe(false);
  });
});

describe("SV-02: oversized input", () => {
  test("a value past the cap is InvalidParams, stores nothing and is never echoed", () => {
    const h = setup();
    const huge = `${CANARY}${"A".repeat(100_000)}`;
    const e = rpc(() =>
      h.callAfterStepUp(h.alice.user.id, "vault.add", {
        type: "api_key",
        fields: { name: "Huge", service: "tavily", bots: "all" },
        values: { type: "api_key", key: huge },
      }),
    );
    expect(e.code).toBe(ErrorCode.InvalidParams);
    expect(e.message).not.toContain(CANARY);
    expect(h.call(h.alice.user.id, "vault.list", {}).items).toEqual([]);
    expect(h.db.query("SELECT COUNT(*) AS n FROM vault_entries").get()).toEqual(
      { n: 0 },
    );
  });

  test("a note past the cap on update is refused and leaves the old values", () => {
    const h = setup();
    const item = h.add(h.alice.user.id);
    const e = rpc(() =>
      h.callAfterStepUp(h.alice.user.id, "vault.update", {
        id: item.id,
        values: { type: "api_key", key: `${CANARY}${"B".repeat(70_000)}` },
      }),
    );
    expect(e.code).toBe(ErrorCode.InvalidParams);
    expect(
      h.callAfterStepUp(h.alice.user.id, "vault.reveal", { id: item.id }).values
        .key,
    ).toBe(CANARY);
  });
});

describe("SV-02: a value never leaves the vault", () => {
  test("no event, audit row or log line holds any value after add, reveal, update and purge", () => {
    const h = setup();
    const item = h.add(h.alice.user.id);
    h.callAfterStepUp(h.alice.user.id, "vault.reveal", { id: item.id });
    h.callAfterStepUp(h.alice.user.id, "vault.update", {
      id: item.id,
      values: { type: "api_key", key: CANARY },
    });
    // A legacy secret, a quarantine and a purge: every path that touches a value.
    const ref = h.vault.put(h.alice.user.id, USER_SECRET_KIND, CANARY);
    h.secrets.addSecret(h.alice.user.id, {
      handle: ref,
      label: "Legacy",
      use: { kind: "http", host: "bank.example" },
      botId: h.alice.bot.id,
      createdAt: T0,
    });
    h.call(h.alice.user.id, "vault.purge", { confirm: "PURGE" });

    const shown = [
      JSON.stringify(h.events),
      JSON.stringify(h.storage.audit.list(h.alice.user.id)),
      JSON.stringify(h.lines),
    ];
    for (const text of shown) {
      expect(text).not.toContain(CANARY);
    }
    // The audit does name what happened, with a handle and a name only.
    const kinds = h.storage.audit
      .list(h.alice.user.id)
      .map((row) => row.kind)
      .sort();
    expect(kinds).toContain("vault.added");
    expect(kinds).toContain("vault.revealed");
    expect(kinds).toContain("vault.updated");
    expect(kinds).toContain("vault.purged");
  });

  test("the tool's view of an item has no value and no note in it", async () => {
    const h = setup();
    const item = h.add(h.alice.user.id, {
      type: "login",
      fields: {
        name: "Bank",
        sites: [{ host: "bank.example", match: "domain" }],
        bots: "all",
      },
      values: {
        type: "login",
        username: "alice",
        password: CANARY,
        note: CANARY,
      },
    });
    const tool = await h.runTool(h.alice.user.id, h.alice.bot.id, {});
    expect(tool.output).toContain(item.id);
    expect(tool.output).not.toContain(CANARY);
    expect(tool.output).not.toContain("alice");
  });
});

describe("API key host-binding security (isolation, validation, audit)", () => {
  test("another user cannot modify or widen host bindings, and audit logs never leak the secret value", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, {
      type: "api_key",
      fields: {
        name: "Tavily",
        bots: "all",
        hosts: ["api.tavily.com", "oceanofpdf.com"],
      },
      values: { type: "api_key", key: CANARY },
    });

    // Cross-user update is indistinguishable from unknown id and leaves Alice's bindings untouched.
    const crossErr = rpc(() =>
      h.callAfterStepUp(h.bob.user.id, "vault.update", {
        id: item.id,
        fields: { hosts: ["api.tavily.com", "evil.example"] },
      }),
    );
    expect(crossErr.code).toBe(ErrorCode.NotFound);
    const aliceItem = (
      h.call(h.alice.user.id, "vault.list", {}).items as VaultItem[]
    ).find((i) => i.id === item.id);
    expect(aliceItem?.hosts).toEqual(["api.tavily.com", "oceanofpdf.com"]);

    // Unsafe hosts fail closed on update.
    for (const unsafeHost of [
      "127.0.0.1",
      "169.254.169.254",
      "10.0.0.1",
      "localhost",
      "metadata.google.internal",
      "*.example.com",
      "http://evil.example",
    ]) {
      const badErr = rpc(() =>
        h.callAfterStepUp(h.alice.user.id, "vault.update", {
          id: item.id,
          fields: { hosts: [unsafeHost] },
        }),
      );
      expect(badErr.code).toBe(ErrorCode.InvalidParams);
    }

    // Owner removes oceanofpdf.com: audit records the change cleanly without leaking CANARY.
    const updated = h.callAfterStepUp(h.alice.user.id, "vault.update", {
      id: item.id,
      fields: { hosts: ["api.tavily.com"] },
    }).item;
    expect(updated.hosts).toEqual(["api.tavily.com"]);

    const audits = h.storage.audit.list(h.alice.user.id);
    expect(JSON.stringify(audits)).not.toContain(CANARY);
    expect(
      audits.some(
        (row) =>
          row.kind === "vault.hostsUpdated" &&
          JSON.stringify(row.detail).includes("oceanofpdf.com"),
      ),
    ).toBe(true);
  });
});
