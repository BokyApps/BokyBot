/**
 * U-14 abuse cases: the approval card is where a possibly-steered run meets its human.
 * TASKS.md rule 6; INV-13 (one call, exactly the arguments shown, once), INV-21
 * (untrusted text), OQ-01 (the decider decides). The Hub side of these invariants is
 * H-13's suite (`approvals.test.ts`); this file is the path the card itself uses — the
 * event stream into the client store, and `approval.respond` back out.
 *
 * The attackers: the model, which writes the summary and every argument the card shows
 * (a card is a channel for model output), a replayer, who sends a decision twice or
 * after the fact, and a tampered client, which answers with a hash for arguments other
 * than the ones shown. What must hold:
 *
 * - the decision the card sends carries the approval's own `argsHash` — the Hub's own
 *   hash of the arguments it showed, copied through. A hash that matches different
 *   arguments is refused, and the approval stays pending;
 * - a decided approval offers nothing more: it leaves the pending set, so no second
 *   card can answer it — not a replayed click, not a stale decision;
 * - model-written content survives the wire into the store as data (what the renderer
 *   must then keep as text is `packages/ui`'s tested ground). Nothing about a hostile
 *   payload may widen what a decision can do.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  HubClient,
  selectConversationApprovals,
  selectPendingApprovals,
} from "@bokybot/client";
import type { Approval } from "@bokybot/protocol";
import { FakeHub, fixtures, type NewEvent } from "@bokybot/protocol/testing";

const { ids, approval } = fixtures;

const FAST = {
  reconnect: {
    initialDelayMs: 10,
    maxDelayMs: 40,
    jitter: 0,
    stableAfterMs: 60_000,
  },
  persistDelayMs: 10,
  requestTimeoutMs: 2000,
};

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

/** Bounded waiting: a stream lands a tick after `connect()` resolves. */
async function awaited(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** The model's words on a card: a summary and arguments written by the tool call. */
const hostileApproval: Approval = {
  ...approval,
  id: "apr_hostile01" as Approval["id"],
  summary:
    "<img src=x onerror=\"alert('xss')\"> Write ~/notes.txt on Sarel's PC",
  args: {
    path: "~/notes.txt",
    content:
      "<script>alert('args')</script>\u0000\u001b[31mcontrol\u001b[0m " +
      "x".repeat(4096),
  },
};

async function connect(events: readonly NewEvent[]) {
  const hub = await FakeHub.start({ initialEvents: events as NewEvent[] });
  hubs.push(hub);
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    cache: false,
    ...FAST,
  });
  clients.push(client);
  await client.connect();
  // The replayed stream is a tick behind the connection being ready.
  await awaited(
    () => client.store.getState().lastSeq >= events.length,
    "the replayed stream",
  );
  return { hub, client };
}

const askOf = (a: Approval): NewEvent => ({
  type: "approval.requested",
  data: { approval: a },
});
const resolvedAs = (
  a: Approval,
  status: Approval["status"],
  at = a.createdAt,
) =>
  ({
    type: "approval.resolved",
    data: { approval: { ...a, status, decidedBy: ids.owner, decidedAt: at } },
  }) satisfies NewEvent;

/** What the card sends for a decision: the approval's own hash, never a caller's (H-13). */
const cardRespond = (
  a: Approval,
  decision: "approve" | "deny" = "approve",
  scope: "once" | "always_device" = "once",
) => ({ approvalId: a.id, decision, argsHash: a.argsHash, scope });

describe("what the card is allowed to decide", () => {
  test("a model-written ask reaches the store verbatim, and its own hash answers it", async () => {
    const { client } = await connect([askOf(hostileApproval)]);
    const seen = selectConversationApprovals(
      client.store.getState(),
      ids.conversation,
    );
    // The model's words arrive as data, every byte of them.
    expect(seen).toEqual([hostileApproval]);
    expect(seen[0]?.args.content).toContain("<script>alert('args')</script>");

    const r = await client.approvalRespond(cardRespond(hostileApproval));
    expect(r.status).toBe("approved");
    await awaited(
      () =>
        selectConversationApprovals(
          client.store.getState(),
          ids.conversation,
        )[0]?.status === "approved",
      "the resolution event",
    );
  });

  test("a decision naming different arguments than were shown is refused, and the ask stays", async () => {
    const { client } = await connect([askOf(hostileApproval)]);
    // The hash of the shown arguments is the Hub's; any other hash — one built over
    // different arguments, one guessed — cannot ride on this approval.
    const tampered = {
      ...cardRespond(hostileApproval),
      argsHash: `sha256:${"0".repeat(64)}` as Approval["argsHash"],
    };
    await expect(client.approvalRespond(tampered)).rejects.toThrow();
    const still = selectPendingApprovals(client.store.getState());
    expect(still.map((a) => a.id)).toEqual([hostileApproval.id]);
  });

  test("a decided card cannot be answered twice: the replay is refused and nothing changes", async () => {
    const { client } = await connect([askOf(hostileApproval)]);
    expect(
      (await client.approvalRespond(cardRespond(hostileApproval))).status,
    ).toBe("approved");
    await awaited(
      () =>
        selectConversationApprovals(
          client.store.getState(),
          ids.conversation,
        )[0]?.status === "approved",
      "the resolution event",
    );
    await expect(
      client.approvalRespond(cardRespond(hostileApproval)),
    ).rejects.toThrow();
    const after = selectConversationApprovals(
      client.store.getState(),
      ids.conversation,
    );
    expect(after).toHaveLength(1);
    expect(after[0]?.status).toBe("approved");
    expect(selectPendingApprovals(client.store.getState())).toEqual([]);
  });

  test("an approval resolved elsewhere leaves the pending set, so no card asks again", async () => {
    // Cards list in ask order, so this second one was asked after the first was
    // decided: the resolved card stays in place, nothing pending is left to answer.
    const laterAsk: Approval = {
      ...approval,
      createdAt: approval.createdAt + 1_000,
    };
    const { client } = await connect([
      askOf(hostileApproval),
      resolvedAs(hostileApproval, "denied", approval.createdAt + 1_000),
      askOf(laterAsk),
      resolvedAs(laterAsk, "expired", approval.createdAt + 2_000),
    ]);
    // Nothing pending: the cards that stay can only show their outcome (denied,
    // expired, cancelled), and the renderer offers no buttons for those
    // (packages/ui/src/approval-card.test.tsx).
    expect(selectPendingApprovals(client.store.getState())).toEqual([]);
    const list = selectConversationApprovals(
      client.store.getState(),
      ids.conversation,
    );
    expect(list.map((a) => a.status)).toEqual(["denied", "expired"]);
  });

  test("the Always button's scope travels with the decision, and a deny widens nothing", async () => {
    const { client } = await connect([askOf(hostileApproval)]);
    const r = await client.approvalRespond(
      cardRespond(hostileApproval, "approve", "always_device"),
    );
    expect(r.status).toBe("approved");
    // The scope the card sent is the scope the record carries: what the Hub then does
    // with it (H-13) is its own tested ground.
    await awaited(
      () =>
        selectConversationApprovals(
          client.store.getState(),
          ids.conversation,
        )[0]?.scope === "always_device",
      "the always_device resolution",
    );

    const { client: other } = await connect([askOf(hostileApproval)]);
    expect(
      (await other.approvalRespond(cardRespond(hostileApproval, "deny")))
        .status,
    ).toBe("denied");
    await awaited(
      () =>
        selectConversationApprovals(other.store.getState(), ids.conversation)[0]
          ?.status === "denied",
      "the denial event",
    );
  });
});
