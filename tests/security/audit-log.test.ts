/**
 * Abuse cases for H-14, the audit log's query API (INV-20, INV-03, INV-04). TASKS.md rule 6;
 * the attacker is a signed-in user who wants another user's tool history, the arguments
 * behind it, or a way to erase or rewrite it. The property that matters: the user comes from
 * the authenticated connection and nothing else, the result carries no arguments and no
 * `detail`, and the log has no way to delete a row.
 */
import { describe, expect, test } from "bun:test";
import { type ClientConnection, createAuditService } from "@bokybot/hub";
import { memoryStorage, seedTenant, T0 } from "@bokybot/hub/testing";
import { ClientToHub, type UserId } from "@bokybot/protocol";

const CANARY = "CANARY-audit-7f3a9c";

function setup() {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice");
  const bob = seedTenant(storage, "bob");
  const list = auditList(createAuditService({ storage }));
  const asUser = (userId: UserId) =>
    ({ identity: { role: "client", userId } }) as unknown as ClientConnection;
  return { storage, alice, bob, list, asUser };
}

/** The handler the service wires for `audit.list`; the method map types every entry as optional. */
function auditList(service: ReturnType<typeof createAuditService>) {
  const fn = service.handler.client.methods["audit.list"];
  if (!fn) throw new Error("audit.list is not wired");
  return fn;
}

describe("audit.list abuse cases", () => {
  test("bob gets none of alice's rows, even when filtering by alice's run", async () => {
    const { storage, alice, bob, list, asUser } = setup();
    storage.audit.open({
      userId: alice.user.id,
      ts: T0,
      kind: "tool_call",
      runId: alice.run.id,
      deviceId: alice.device.id,
      tool: "files_read",
    });
    const forBob = await list(asUser(bob.user.id), { runId: alice.run.id });
    expect(forBob).toEqual({ entries: [] });
    const forBobDevice = await list(asUser(bob.user.id), {
      deviceId: alice.device.id,
    });
    expect(forBobDevice).toEqual({ entries: [] });
    const forAlice = await list(asUser(alice.user.id), { runId: alice.run.id });
    expect(forAlice).toEqual({
      entries: [expect.objectContaining({ tool: "files_read" })],
    });
  });

  test("a userId smuggled into params is ignored: the caller's own identity decides", async () => {
    const { storage, alice, bob, list, asUser } = setup();
    storage.audit.open({
      userId: alice.user.id,
      ts: T0,
      kind: "tool_call",
      tool: "files_read",
    });
    // Bypasses the protocol schema on purpose: the handler must not read the field at all.
    const smuggled = { userId: alice.user.id } as unknown as Parameters<
      typeof list
    >[1];
    expect(await list(asUser(bob.user.id), smuggled)).toEqual({ entries: [] });

    // And the protocol schema drops it before any handler sees it.
    const parsed = ClientToHub["audit.list"].params.safeParse({
      userId: alice.user.id,
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({});
  });

  test("the result never carries a row's detail, and detail's canary is absent from the JSON", async () => {
    const { storage, alice, list, asUser } = setup();
    const id = storage.audit.open({
      userId: alice.user.id,
      ts: T0,
      kind: "tool_call",
      tool: "shell_run",
      argsHash: `sha256:${"cd".repeat(32)}`,
      detail: { args: { command: CANARY }, note: CANARY },
    });
    storage.audit.close(alice.user.id, id, {
      status: "ok",
      closedAt: T0 + 1,
      detail: { stdout: CANARY },
    });
    const result = await list(asUser(alice.user.id), {});
    const json = JSON.stringify(result);
    expect(json).not.toContain(CANARY);
    expect(json).not.toContain("detail");
    expect(json).not.toContain('"args"');
    expect(json).not.toContain("userId");
    // The row itself is still there and still lists its hash, which is all a client needs.
    expect(result.entries[0]).toMatchObject({
      tool: "shell_run",
      argsHash: `sha256:${"cd".repeat(32)}`,
      status: "ok",
    });
  });

  test("a limit above 500 is refused by the protocol schema, not silently served", () => {
    const params = ClientToHub["audit.list"].params;
    expect(params.safeParse({ limit: 10_000 }).success).toBe(false);
    expect(params.safeParse({ limit: 501 }).success).toBe(false);
    expect(params.safeParse({ limit: 0 }).success).toBe(false);
    expect(params.safeParse({ limit: 500 }).success).toBe(true);
    expect(params.safeParse({ beforeId: -1 }).success).toBe(false);
    expect(params.safeParse({ runId: "not-a-run-id" }).success).toBe(false);
  });

  test("the audit repository exposes no way to delete or rewrite a row", () => {
    const { storage } = setup();
    expect("delete" in storage.audit).toBe(false);
    expect(Object.keys(storage.audit).sort()).toEqual([
      "close",
      "list",
      "open",
    ]);
  });
});
