/**
 * The audit log store (H-14, INV-20): open before dispatch, close after, append-only, and a
 * query API that only ever returns the caller's own rows.
 */
import { describe, expect, test } from "bun:test";
import { BotId, DeviceId, RunId } from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import type { AuditFilter } from "./audit.ts";
import { StorageError } from "./errors.ts";

function setup() {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice");
  const bob = seedTenant(storage, "bob");
  return { storage, alice, bob };
}

describe("audit log store", () => {
  test("an open row closed later round-trips its outcome and detail", () => {
    const { storage, alice } = setup();
    const id = storage.audit.open({
      userId: alice.user.id,
      ts: T0,
      kind: "tool_call",
      runId: alice.run.id,
      deviceId: alice.device.id,
      tool: "files_read",
      detail: { note: "opened" },
    });
    const open = storage.audit.list(alice.user.id, {});
    expect(open).toHaveLength(1);
    expect(open[0]?.closedAt).toBeUndefined();
    expect(open[0]?.status).toBeUndefined();

    expect(
      storage.audit.close(alice.user.id, id, {
        status: "ok",
        closedAt: T0 + 5,
        detail: { bytes: 12 },
      }),
    ).toBe(true);

    const [row] = storage.audit.list(alice.user.id, {});
    expect(row).toMatchObject({
      id,
      ts: T0,
      kind: "tool_call",
      runId: alice.run.id,
      deviceId: alice.device.id,
      tool: "files_read",
      status: "ok",
      closedAt: T0 + 5,
      detail: { bytes: 12 },
    });
  });

  test("a closed row can't be closed again, so its outcome never changes", () => {
    const { storage, alice } = setup();
    const id = storage.audit.open({ userId: alice.user.id, ts: T0, kind: "x" });
    expect(
      storage.audit.close(alice.user.id, id, {
        status: "ok",
        closedAt: T0 + 1,
      }),
    ).toBe(true);
    expect(
      storage.audit.close(alice.user.id, id, {
        status: "denied",
        closedAt: T0 + 2,
      }),
    ).toBe(false);
    const [row] = storage.audit.list(alice.user.id, {});
    expect(row?.status).toBe("ok");
    expect(row?.closedAt).toBe(T0 + 1);
  });

  test("the table itself refuses to change or delete a closed row, even by raw SQL", () => {
    const { storage, alice } = setup();
    const id = storage.audit.open({
      userId: alice.user.id,
      ts: T0,
      kind: "tool_call",
      tool: "files_read",
    });
    storage.audit.close(alice.user.id, id, { status: "ok", closedAt: T0 + 1 });
    expect(() =>
      storage.db.run("UPDATE audit_log SET tool = 'shell_run' WHERE id = ?", [
        id,
      ]),
    ).toThrow(/append-only|audit_log/);
    expect(() =>
      storage.db.run("DELETE FROM audit_log WHERE id = ?", [id]),
    ).toThrow(/append-only|audit_log/);
    expect(storage.audit.list(alice.user.id, {})[0]?.tool).toBe("files_read");
  });

  test("closing with another user's id changes nothing, and reads as a missing row", () => {
    const { storage, alice, bob } = setup();
    const id = storage.audit.open({ userId: alice.user.id, ts: T0, kind: "x" });
    expect(
      storage.audit.close(bob.user.id, id, { status: "ok", closedAt: T0 + 1 }),
    ).toBe(false);
    expect(
      storage.audit.close(bob.user.id, 999_999, {
        status: "ok",
        closedAt: T0 + 1,
      }),
    ).toBe(false);
    const [row] = storage.audit.list(alice.user.id, {});
    expect(row?.closedAt).toBeUndefined();
    // The owner can still close it: the failed attempt left the row open.
    expect(
      storage.audit.close(alice.user.id, id, {
        status: "ok",
        closedAt: T0 + 2,
      }),
    ).toBe(true);
  });

  test("an omitted detail on close keeps the detail written at open", () => {
    const { storage, alice } = setup();
    const id = storage.audit.open({
      userId: alice.user.id,
      ts: T0,
      kind: "x",
      detail: { phase: "dispatch" },
    });
    storage.audit.close(alice.user.id, id, { status: "ok", closedAt: T0 + 1 });
    expect(storage.audit.list(alice.user.id, {})[0]?.detail).toEqual({
      phase: "dispatch",
    });
  });

  test("list returns the newest first and only the requested run, device, tool and time window", () => {
    const { storage, alice } = setup();
    const otherRun = RunId.parse("run_otherrun01");
    const otherDevice = DeviceId.parse("dev_otherdev01");
    const add = (
      ts: number,
      tool: string,
      runId?: RunId,
      deviceId?: DeviceId,
    ) =>
      storage.audit.open({
        userId: alice.user.id,
        ts,
        kind: "tool_call",
        tool,
        ...(runId ? { runId } : {}),
        ...(deviceId ? { deviceId } : {}),
      });
    const a = add(T0 + 1, "files_read", alice.run.id, alice.device.id);
    const b = add(T0 + 2, "shell_run", alice.run.id, alice.device.id);
    const c = add(T0 + 3, "files_read", otherRun, otherDevice);
    const d = add(T0 + 4, "files_read");
    const ids = (filter: AuditFilter) =>
      storage.audit.list(alice.user.id, filter).map((r) => r.id);

    expect(ids({})).toEqual([d, c, b, a]);
    expect(ids({ runId: alice.run.id })).toEqual([b, a]);
    expect(ids({ runId: otherRun })).toEqual([c]);
    expect(ids({ deviceId: otherDevice })).toEqual([c]);
    expect(ids({ deviceId: alice.device.id })).toEqual([b, a]);
    expect(ids({ tool: "files_read" })).toEqual([d, c, a]);
    expect(ids({ tool: "shell_run" })).toEqual([b]);
    expect(ids({ since: T0 + 2, until: T0 + 3 })).toEqual([c, b]);
    expect(ids({ since: T0 + 4 })).toEqual([d]);
    expect(ids({ until: T0 + 1 })).toEqual([a]);
  });

  test("beforeId pages through the log without repeating or skipping rows", () => {
    const { storage, alice } = setup();
    for (let i = 0; i < 5; i++) {
      storage.audit.open({ userId: alice.user.id, ts: T0 + i, kind: "x" });
    }
    const first = storage.audit.list(alice.user.id, { limit: 2 });
    const second = storage.audit.list(alice.user.id, {
      limit: 2,
      beforeId: first.at(-1)?.id,
    });
    const third = storage.audit.list(alice.user.id, {
      limit: 2,
      beforeId: second.at(-1)?.id,
    });
    const seen = [...first, ...second, ...third].map((r) => r.id);
    expect(new Set(seen).size).toBe(5);
    expect(seen).toEqual([...seen].sort((x, y) => y - x));
    expect(third).toHaveLength(1);
  });

  test("the limit defaults to 100 and is clamped to 1..500", () => {
    const { storage, alice } = setup();
    for (let i = 0; i < 510; i++) {
      storage.audit.open({ userId: alice.user.id, ts: T0 + i, kind: "x" });
    }
    expect(storage.audit.list(alice.user.id, {})).toHaveLength(100);
    expect(storage.audit.list(alice.user.id, { limit: 0 })).toHaveLength(1);
    expect(storage.audit.list(alice.user.id, { limit: -5 })).toHaveLength(1);
    expect(storage.audit.list(alice.user.id, { limit: 10_000 })).toHaveLength(
      500,
    );
  });

  test("one user never sees another user's rows, even when asking for their run", () => {
    const { storage, alice, bob } = setup();
    storage.audit.open({
      userId: alice.user.id,
      ts: T0,
      kind: "tool_call",
      runId: alice.run.id,
      deviceId: alice.device.id,
    });
    expect(storage.audit.list(bob.user.id, { runId: alice.run.id })).toEqual(
      [],
    );
    expect(
      storage.audit.list(bob.user.id, { deviceId: alice.device.id }),
    ).toEqual([]);
    expect(storage.audit.list(bob.user.id, {})).toEqual([]);
  });

  test("a row carries its readable line, and the line can't be rewritten afterwards", () => {
    const { storage, alice } = setup();
    const id = storage.audit.open({
      userId: alice.user.id,
      ts: T0,
      kind: "tool.dispatched",
      summary: "Ran shell on alice's PC as the host user",
    });
    expect(storage.audit.list(alice.user.id, {})[0]?.summary).toBe(
      "Ran shell on alice's PC as the host user",
    );
    // The line is part of the record: like the rest of the row, it never changes (INV-20).
    expect(() =>
      storage.db.run(
        "UPDATE audit_log SET summary = 'nothing happened' WHERE id = ?",
        [id],
      ),
    ).toThrow(/append-only|audit_log/);
    expect(storage.audit.list(alice.user.id, {})[0]?.summary).toBe(
      "Ran shell on alice's PC as the host user",
    );
  });

  test("the log narrows to one bot's rows and to one kind", () => {
    const { storage, alice } = setup();
    const other = BotId.parse("bot_otherbot01");
    storage.audit.open({
      userId: alice.user.id,
      ts: T0,
      kind: "tool.call",
      botId: alice.bot.id,
    });
    storage.audit.open({
      userId: alice.user.id,
      ts: T0 + 1,
      kind: "tool.dispatched",
      botId: alice.bot.id,
    });
    storage.audit.open({
      userId: alice.user.id,
      ts: T0 + 2,
      kind: "bot.sandbox_changed",
      botId: other,
    });
    expect(
      storage.audit
        .list(alice.user.id, { botId: alice.bot.id })
        .map((r) => r.kind),
    ).toEqual(["tool.dispatched", "tool.call"]);
    expect(
      storage.audit
        .list(alice.user.id, { kind: "tool.call" })
        .map((r) => r.kind),
    ).toEqual(["tool.call"]);
    expect(
      storage.audit
        .list(alice.user.id, { botId: other, kind: "tool.call" })
        .map((r) => r.kind),
    ).toEqual([]);
  });

  test("an oversized detail is refused, and the error names the field, never the value", () => {
    const { storage, alice } = setup();
    const canary = "CANARY-ab12cd34";
    let caught: unknown;
    try {
      storage.audit.open({
        userId: alice.user.id,
        ts: T0,
        kind: "x",
        detail: { blob: canary + "y".repeat(9000) },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(StorageError);
    expect(String((caught as Error).message)).not.toContain(canary);
    expect(storage.audit.list(alice.user.id, {})).toEqual([]);
  });
});
