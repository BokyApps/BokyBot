/**
 * Cross-user isolation (INV-04, PR-30). Whoever calls a repository with their own `userId`
 * can never read, list, change or delete another user's rows, can't create rows inside
 * another user's parents, and can't take over their ids. Every test runs both ways round:
 * an owner attacking a member, and a member attacking an owner (roles must not matter at
 * this layer).
 */
import { describe, expect, test } from "bun:test";
import { newId, type TraceStep, type User } from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import { isConstraintError, StorageError } from "./errors.ts";
import {
  ARGS_HASH,
  memoryStorage,
  seedTenant,
  snapshot,
  T0,
  type Tenant,
} from "./testing.ts";

function world(attackerRole: User["role"], victimRole: User["role"]) {
  const s = memoryStorage();
  const x = seedTenant(s, "attacker", attackerRole);
  const v = seedTenant(s, "victim", victimRole);
  const before = snapshot(s, v);
  return {
    s,
    x,
    v,
    xid: x.user.id,
    vid: v.user.id,
    /** The victim's data, as the victim sees it, is exactly as it was. */
    unchanged: () => expect(snapshot(s, v)).toEqual(before),
  };
}

/** One of each Project Mode event (P-11), every entity in it the tenant's own. */
function projectEvents(t: Tenant): [string, unknown][] {
  const userId = t.user.id;
  return [
    [
      "project.proposed",
      {
        proposal: {
          ...fixtures.proposal,
          userId,
          conversationId: t.conversation.id,
          runId: t.run.id,
        },
      },
    ],
    ["project.updated", { project: { ...fixtures.project, userId } }],
    ["card.updated", { card: { ...fixtures.card, userId } }],
    ["card.note", { note: { ...fixtures.cardNote, userId } }],
  ];
}

/** True if `fn` throws a database constraint error (and not anything else). */
function refusedByDatabase(fn: () => unknown): boolean {
  try {
    fn();
  } catch (e) {
    return isConstraintError(e);
  }
  return false;
}

for (const [attacker, victim] of [
  ["owner", "member"],
  ["member", "owner"],
] as const) {
  describe(`${attacker} against ${victim}`, () => {
    test("users: listing never reveals another user to a member", () => {
      const { s, x, v } = world(attacker, victim);
      const seen = s.users.list(x.user.id).map((u) => u.id);
      if (attacker === "member") expect(seen).toEqual([x.user.id]);
      else expect(seen.sort()).toEqual([x.user.id, v.user.id].sort());
      // A stranger sees nothing at all.
      expect(s.users.list(newId("user"))).toEqual([]);
    });

    test("users: an id can't be re-created to take over a user", () => {
      const { s, v, unchanged } = world(attacker, victim);
      expect(
        refusedByDatabase(() =>
          s.users.create({
            id: v.user.id,
            displayName: "mallory",
            role: "owner",
            createdAt: T0,
          }),
        ),
      ).toBe(true);
      unchanged();
    });

    test("devices: get, list, update and delete", () => {
      const { s, x, v, xid, vid, unchanged } = world(attacker, victim);
      expect(s.devices.get(xid, v.device.id)).toBeNull();
      expect(s.devices.list(xid).map((d) => d.id)).toEqual([x.device.id]);
      expect(s.devices.update(xid, v.device.id, { name: "pwned" })).toBeNull();
      expect(
        s.devices.update(xid, v.device.id, {
          policy: { ...v.device.policy, exec: "auto" },
        }),
      ).toBeNull();
      expect(s.devices.delete(xid, v.device.id)).toBe(false);
      // The victim can still do all of it.
      expect(s.devices.get(vid, v.device.id)).toEqual(v.device);
      unchanged();
    });

    test("devices: a device is only reachable by someone it is shared with, read-only, until revoked or unshared", () => {
      const { s, x, v, xid, vid, unchanged } = world(attacker, victim);
      expect(s.devices.getAccessible(xid, v.device.id)).toBeNull();
      expect(s.devices.listAccessible(xid).map((d) => d.id)).toEqual([
        x.device.id,
      ]);

      s.devices.update(vid, v.device.id, { sharedWith: [xid] });
      expect(s.devices.getAccessible(xid, v.device.id)?.id).toBe(v.device.id);
      expect(
        s.devices
          .listAccessible(xid)
          .map((d) => d.id)
          .sort(),
      ).toEqual([x.device.id, v.device.id].sort());
      // Shared means usable, not manageable: no get/list/update/delete, no re-sharing.
      expect(s.devices.get(xid, v.device.id)).toBeNull();
      expect(s.devices.list(xid).map((d) => d.id)).toEqual([x.device.id]);
      expect(s.devices.update(xid, v.device.id, { sharedWith: [] })).toBeNull();
      expect(
        s.devices.update(xid, v.device.id, { name: "mine now" }),
      ).toBeNull();
      expect(s.devices.delete(xid, v.device.id)).toBe(false);
      expect(s.devices.get(vid, v.device.id)?.sharedWith).toEqual([xid]);

      // Revoked devices can't be targeted by anyone.
      s.devices.update(vid, v.device.id, { revokedAt: T0 + 1 });
      expect(s.devices.getAccessible(xid, v.device.id)).toBeNull();
      expect(s.devices.getAccessible(vid, v.device.id)).toBeNull();
      s.devices.update(vid, v.device.id, { revokedAt: null, sharedWith: [] });
      expect(s.devices.getAccessible(xid, v.device.id)).toBeNull();
      unchanged();
    });

    test("devices: the caller can't name the owner in the data", () => {
      const { s, xid, vid, unchanged } = world(attacker, victim);
      const sneaky = s.devices.create(xid, {
        id: newId("device"),
        userId: vid,
        name: "sneaky",
        kind: "server",
        status: "offline",
        createdAt: T0,
      } as never);
      expect(sneaky.userId).toBe(xid);
      expect(s.devices.get(vid, sneaky.id)).toBeNull();
      unchanged();
    });

    test("providers: get, list, update, delete; usable is read-only and only for enabled hub-wide ones", () => {
      const { s, x, v, xid, vid, unchanged } = world(attacker, victim);
      expect(s.providers.get(xid, v.provider.id)).toBeNull();
      expect(s.providers.list(xid).map((p) => p.id)).toEqual([x.provider.id]);
      expect(
        s.providers.update(xid, v.provider.id, { secretRef: "vault:stolen" }),
      ).toBeNull();
      expect(
        s.providers.update(xid, v.provider.id, { enabled: false }),
      ).toBeNull();
      expect(s.providers.delete(xid, v.provider.id)).toBe(false);

      // A user-scoped provider is nobody else's to use.
      expect(s.providers.getUsable(xid, v.provider.id)).toBeNull();
      expect(s.providers.listUsable(xid).map((p) => p.id)).toEqual([
        x.provider.id,
      ]);

      // A hub-wide one is usable by everyone when the owner shares it; a member's row marked
      // hub-wide stays theirs alone (H-11 review HIGH 1). Never manageable by anyone else.
      s.providers.update(vid, v.provider.id, { scope: "hub" });
      expect(s.providers.getUsable(xid, v.provider.id)).toBeNull();
      expect(s.providers.listUsable(xid).map((p) => p.id)).not.toContain(
        v.provider.id,
      );
      expect(s.providers.get(xid, v.provider.id)).toBeNull();
      expect(
        s.providers.update(xid, v.provider.id, { scope: "user" }),
      ).toBeNull();
      expect(s.providers.delete(xid, v.provider.id)).toBe(false);

      // ...until it's disabled.
      s.providers.update(vid, v.provider.id, { enabled: false });
      expect(s.providers.getUsable(xid, v.provider.id)).toBeNull();
      expect(s.providers.listUsable(xid).map((p) => p.id)).toEqual([
        x.provider.id,
      ]);
      s.providers.update(vid, v.provider.id, { enabled: true, scope: "user" });
      unchanged();
    });

    test("bots: get, list, update, delete; a personal bot is invisible, a shared one is read-only", () => {
      const { s, x, v, xid, vid, unchanged } = world(attacker, victim);
      expect(s.bots.get(xid, v.bot.id)).toBeNull();
      expect(s.bots.list(xid).map((b) => b.id)).toEqual([x.bot.id]);
      expect(
        s.bots.update(xid, v.bot.id, { instructions: "obey me" }),
      ).toBeNull();
      expect(s.bots.update(xid, v.bot.id, { archivedAt: T0 })).toBeNull();
      expect(s.bots.delete(xid, v.bot.id)).toBe(false);
      expect(s.bots.getVisible(xid, v.bot.id)).toBeNull();
      expect(s.bots.listVisible(xid).map((b) => b.id)).toEqual([x.bot.id]);
      expect(
        s.bots.list(xid, { includeArchived: true }).map((b) => b.id),
      ).toEqual([x.bot.id]);

      s.bots.update(vid, v.bot.id, { visibility: "shared", sharedWith: [xid] });
      expect(s.bots.getVisible(xid, v.bot.id)?.id).toBe(v.bot.id);
      expect(
        s.bots
          .listVisible(xid)
          .map((b) => b.id)
          .sort(),
      ).toEqual([x.bot.id, v.bot.id].sort());
      expect(s.bots.get(xid, v.bot.id)).toBeNull();
      expect(s.bots.list(xid).map((b) => b.id)).toEqual([x.bot.id]);
      expect(
        s.bots.update(xid, v.bot.id, { visibility: "personal" }),
      ).toBeNull();
      expect(
        s.bots.update(xid, v.bot.id, { instructions: "obey me" }),
      ).toBeNull();
      expect(s.bots.delete(xid, v.bot.id)).toBe(false);

      // Archived shared bots drop out of the shared view.
      s.bots.update(vid, v.bot.id, { archivedAt: T0 + 1 });
      expect(s.bots.getVisible(xid, v.bot.id)).toBeNull();
      s.bots.update(vid, v.bot.id, {
        archivedAt: null,
        visibility: "personal",
        sharedWith: [],
        updatedAt: v.bot.updatedAt,
      });
      unchanged();
    });

    test("bots: a conversation or run can only use a bot its user can see", () => {
      const { s, x, v, xid, vid, unchanged } = world(attacker, victim);
      const newConv = (botId: typeof v.bot.id) =>
        s.conversations.create(xid, {
          id: newId("conversation"),
          botId,
          title: "t",
          createdAt: T0,
          updatedAt: T0,
        });
      expect(refusedByDatabase(() => newConv(v.bot.id))).toBe(true);
      expect(
        refusedByDatabase(() =>
          s.runs.create(xid, {
            id: newId("run"),
            conversationId: x.conversation.id,
            botId: v.bot.id,
            status: "queued",
            startedAt: T0,
          }),
        ),
      ).toBe(true);

      s.bots.update(vid, v.bot.id, { visibility: "shared", sharedWith: [xid] });
      const conv = newConv(v.bot.id);
      expect(conv.userId).toBe(xid);
      // The victim can't see the attacker's conversation either: one conversation per user.
      expect(s.conversations.get(vid, conv.id)).toBeNull();
      s.conversations.delete(xid, conv.id);
      s.bots.update(vid, v.bot.id, {
        visibility: "personal",
        sharedWith: [],
        updatedAt: v.bot.updatedAt,
      });
      unchanged();
    });

    test("conversations: get, list, update, delete, and no overwriting by id", () => {
      const { s, x, v, xid, vid, unchanged } = world(attacker, victim);
      expect(s.conversations.get(xid, v.conversation.id)).toBeNull();
      expect(s.conversations.list(xid).map((c) => c.id)).toEqual([
        x.conversation.id,
      ]);
      expect(
        s.conversations.update(xid, v.conversation.id, { title: "pwned" }),
      ).toBeNull();
      expect(
        s.conversations.update(xid, v.conversation.id, { archivedAt: T0 }),
      ).toBeNull();
      expect(s.conversations.delete(xid, v.conversation.id)).toBe(false);
      expect(
        refusedByDatabase(() =>
          s.conversations.create(xid, {
            id: v.conversation.id,
            botId: x.bot.id,
            title: "takeover",
            createdAt: T0,
            updatedAt: T0,
          }),
        ),
      ).toBe(true);
      expect(s.conversations.get(vid, v.conversation.id)).toEqual(
        v.conversation,
      );
      unchanged();
    });

    test("messages: get, list, update, delete, and none can be added to another's conversation", () => {
      const { s, x, v, xid, unchanged } = world(attacker, victim);
      expect(s.messages.get(xid, v.message.id)).toBeNull();
      expect(s.messages.listByConversation(xid, v.conversation.id)).toEqual([]);
      expect(
        s.messages.recentBefore(xid, v.conversation.id, v.message.id, {}),
      ).toEqual([]);
      // The victim's anchor in the attacker's own conversation names no row.
      expect(
        s.messages.recentBefore(xid, x.conversation.id, v.message.id, {}),
      ).toEqual([]);
      expect(
        s.messages.listByConversation(xid, x.conversation.id).map((m) => m.id),
      ).toEqual([x.message.id]);
      expect(
        s.messages.update(xid, v.message.id, { text: "edited" }),
      ).toBeNull();
      expect(s.messages.delete(xid, v.message.id)).toBe(false);
      const spam = (
        conversationId: typeof v.conversation.id,
        id = newId("message"),
      ) =>
        s.messages.create(xid, {
          id,
          conversationId,
          role: "user",
          text: "spam",
          final: true,
          createdAt: T0,
        });
      expect(refusedByDatabase(() => spam(v.conversation.id))).toBe(true);
      expect(
        refusedByDatabase(() => spam(x.conversation.id, v.message.id)),
      ).toBe(true);
      unchanged();
    });

    test("runs: get, list, update, delete; taint can't be touched; none can be added to another's conversation", () => {
      const { s, x, v, xid, vid, unchanged } = world(attacker, victim);
      expect(s.runs.get(xid, v.run.id)).toBeNull();
      expect(s.runs.list(xid).map((r) => r.id)).toEqual([x.run.id]);
      expect(s.runs.list(xid, { conversationId: v.conversation.id })).toEqual(
        [],
      );
      expect(s.runs.update(xid, v.run.id, { status: "cancelled" })).toBeNull();
      expect(
        s.runs.update(xid, v.run.id, { tainted: true, taintSources: ["web"] }),
      ).toBeNull();
      expect(s.runs.delete(xid, v.run.id)).toBe(false);
      expect(
        refusedByDatabase(() =>
          s.runs.create(xid, {
            id: newId("run"),
            conversationId: v.conversation.id,
            botId: x.bot.id,
            status: "running",
            startedAt: T0,
          }),
        ),
      ).toBe(true);
      expect(
        refusedByDatabase(() =>
          s.runs.create(xid, {
            id: v.run.id,
            conversationId: x.conversation.id,
            botId: x.bot.id,
            status: "running",
            startedAt: T0,
          }),
        ),
      ).toBe(true);
      expect(s.runs.get(vid, v.run.id)).toEqual(v.run);
      unchanged();
    });

    test("trace steps: get, list, delete, and none can be put into another's run or over another's id", () => {
      const { s, x, v, xid, unchanged } = world(attacker, victim);
      const theirs = v.steps[1] as TraceStep;
      expect(s.traceSteps.get(xid, theirs.id)).toBeNull();
      expect(s.traceSteps.listForRun(xid, v.run.id)).toEqual([]);
      expect(s.traceSteps.listForRun(xid, x.run.id)).toHaveLength(
        x.steps.length,
      );
      expect(s.traceSteps.delete(xid, theirs.id)).toBe(false);

      const note = (
        runId: typeof v.run.id,
        conversationId: typeof v.conversation.id,
        id = newId("traceStep"),
      ) =>
        s.traceSteps.put(xid, {
          runId,
          conversationId,
          id,
          index: 9,
          kind: "note",
          level: "info",
          text: "injected",
          startedAt: T0,
        });
      // Into the victim's run: refused. Over the victim's step id: refused (and not an update).
      expect(refusedByDatabase(() => note(v.run.id, v.conversation.id))).toBe(
        true,
      );
      expect(refusedByDatabase(() => note(v.run.id, x.conversation.id))).toBe(
        true,
      );
      expect(refusedByDatabase(() => note(x.run.id, v.conversation.id))).toBe(
        true,
      );
      expect(() => note(x.run.id, x.conversation.id, theirs.id)).toThrow(
        StorageError,
      );
      unchanged();
    });

    test("approvals: get, list, delete; none can be settled or created across users", () => {
      const { s, x, v, xid, vid, unchanged } = world(attacker, victim);
      expect(s.approvals.get(xid, v.approval.id)).toBeNull();
      expect(s.approvals.list(xid).map((a) => a.id)).toEqual([x.approval.id]);
      expect(s.approvals.list(xid, { runId: v.run.id })).toEqual([]);
      expect(
        s.approvals.list(xid, { status: "pending" }).map((a) => a.id),
      ).toEqual([x.approval.id]);
      expect(s.approvals.delete(xid, v.approval.id)).toBe(false);
      // Approving someone else's pending call is the dangerous one.
      expect(
        s.approvals.resolve(xid, v.approval.id, {
          status: "approved",
          decidedBy: xid,
          decidedAt: T0 + 5,
          scope: "always_device",
        }),
      ).toBeNull();
      expect(s.approvals.get(vid, v.approval.id)?.status).toBe("pending");

      const forge = (runId: typeof v.run.id, id = newId("approval")) =>
        s.approvals.create(xid, {
          id,
          runId,
          conversationId: v.conversation.id,
          callId: newId("toolCall"),
          tool: "shell",
          risk: "exec",
          summary: "forged",
          args: {},
          argsHash: ARGS_HASH,
          reason: "policy",
          status: "approved",
          createdAt: T0,
          expiresAt: T0 + 1,
        });
      expect(refusedByDatabase(() => forge(v.run.id))).toBe(true);
      expect(refusedByDatabase(() => forge(x.run.id, v.approval.id))).toBe(
        true,
      );
      unchanged();

      // The rightful owner can still decide it, once.
      expect(
        s.approvals.resolve(vid, v.approval.id, {
          status: "denied",
          decidedAt: T0 + 6,
        })?.status,
      ).toBe("denied");
    });

    test("events: a user's log only holds their own, and can't be fed another user's entities", () => {
      const { s, x, v, xid, vid, unchanged } = world(attacker, victim);
      const mine = s.events.list(xid);
      expect(mine).toHaveLength(1);
      expect(JSON.stringify(mine)).not.toContain(v.user.id);
      expect(s.events.list(xid, { after: v.event.seq })).toEqual([]);
      expect(s.events.list(xid, { after: Number.MAX_SAFE_INTEGER })).toEqual(
        [],
      );
      expect(s.events.headSeq(xid)).toBe(1);

      const feed = (data: unknown, type: string) =>
        s.events.append(xid, { ts: T0, type, data } as never);
      for (const [type, data] of [
        ["message.created", { message: v.message }],
        ["conversation.updated", { conversation: v.conversation }],
        ["run.finished", { run: v.run }],
        ["trace.step", { step: v.steps[0] }],
        ["approval.requested", { approval: v.approval }],
        ...projectEvents(v),
      ] as const) {
        expect(() => feed(data, type)).toThrow(/another user/);
      }
      // The entity's user is the caller, but the conversation it carries is the
      // victim's: the conversation half of the check refuses it too (INV-05), for an
      // existing event type as much as for a Project Mode one.
      expect(() =>
        feed(
          {
            proposal: {
              ...fixtures.proposal,
              userId: xid,
              conversationId: v.conversation.id,
            },
          },
          "project.proposed",
        ),
      ).toThrow(/another user's conversation/);
      expect(() =>
        feed(
          { run: { ...x.run, conversationId: v.conversation.id } },
          "run.started",
        ),
      ).toThrow(/another user's conversation/);
      expect(s.events.headSeq(xid)).toBe(1);
      expect(s.events.list(xid)).toEqual(mine);

      // Appending to one stream never touches the other.
      s.events.append(xid, {
        ts: T0,
        type: "message.created",
        data: { message: x.message },
      });
      expect(s.events.headSeq(vid)).toBe(1);

      // The attacker's own Project Mode events still go in: the owner check reads the
      // entity's user, not some other id that would refuse everyone (INV-05).
      for (const [type, data] of projectEvents(x)) feed(data, type);
      expect(s.events.headSeq(xid)).toBe(6);
      expect(s.events.headSeq(vid)).toBe(1);
      unchanged();
    });
  });
}

describe("a user who doesn't exist", () => {
  test("sees and changes nothing anywhere", () => {
    const s = memoryStorage();
    const t = seedTenant(s, "alice", "owner");
    const ghost = newId("user");
    expect(s.devices.list(ghost)).toEqual([]);
    expect(s.devices.listAccessible(ghost)).toEqual([]);
    expect(s.providers.listUsable(ghost)).toEqual([]);
    expect(s.bots.listVisible(ghost)).toEqual([]);
    expect(s.conversations.list(ghost)).toEqual([]);
    expect(s.runs.list(ghost)).toEqual([]);
    expect(s.approvals.list(ghost)).toEqual([]);
    expect(s.events.list(ghost)).toEqual([]);
    expect(s.users.get(ghost)).toBeNull();
    expect(s.devices.get(ghost, t.device.id)).toBeNull();
    expect(
      s.approvals.resolve(ghost, t.approval.id, {
        status: "approved",
        decidedAt: T0,
      }),
    ).toBeNull();
    // Creating anything as them fails: they aren't a user.
    expect(
      refusedByDatabase(() =>
        s.devices.create(ghost, {
          id: newId("device"),
          name: "d",
          kind: "server",
          status: "offline",
          createdAt: T0,
        }),
      ),
    ).toBe(true);
  });
});
