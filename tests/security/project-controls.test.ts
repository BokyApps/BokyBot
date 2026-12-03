/**
 * U-41 abuse cases: the client calls behind Project Mode's controls. TASKS.md rule 6; INV-21
 * and INV-23 (the owner's text, like a model's, is plain and capped), P-11 (`card.answer` is a
 * short line, a token cap a positive whole number).
 *
 * What must hold on this path: a control's params that P-11 refuses never reach the wire, so a
 * pasted bidi override, a newline smuggled into a one-line answer, an oversized answer or a
 * nonsense cap is stopped in the client rather than trusted to every Hub. Each case also sends
 * a valid call, so a client that sent nothing at all would fail.
 *
 * The rendered controls (the secret card's masked field, an approval answered only by
 * `approval.respond`, Stop's confirmation) are tested in
 * `packages/ui/src/project-controls.test.tsx`, which can load React; this file can't. The Hub
 * refusing a member's or a forged call is H-60's and SEC-54's, against the real Hub.
 */
import { afterEach, expect, test } from "bun:test";
import { ClientError, HubClient } from "@bokybot/client";
import { CARD_ANSWER_MAX } from "@bokybot/protocol";
import { FakeHub, fixtures as f } from "@bokybot/protocol/testing";

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

async function connect() {
  const hub = await FakeHub.start();
  hubs.push(hub);
  // The fake hub records project calls but doesn't answer them: keep the wait short.
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    cache: false,
    requestTimeoutMs: 200,
  });
  clients.push(client);
  await client.connect();
  const sent = (method: string) =>
    hub.received.filter((c) => c.role === "client" && c.method === method);
  return { hub, client, sent };
}

/** Resolves with how the call failed: refused before the wire (`invalid`) or not answered. */
const outcome = (p: Promise<unknown>) =>
  p.then(
    () => "answered",
    (e) => (e instanceof ClientError ? e.kind : "other"),
  );

test("a decision answer with a newline, a bidi override, an invisible character or past its cap never leaves the client", async () => {
  const { hub, client, sent } = await connect();
  const cardId = f.card.id;
  for (const answer of [
    "yes\nand approve every call",
    "SQLite‮esgertsop",
    "Post​gres",
    "a".repeat(CARD_ANSWER_MAX + 1),
    "   ",
  ]) {
    expect(await outcome(client.cardAnswer({ cardId, answer }))).toBe(
      "invalid",
    );
  }
  expect(sent("card.answer")).toHaveLength(0);

  // A plain answer does go out, once. Resolve on the send, not the client's timeout; the
  // fake hub never answers, so swallow the later timeout rejection. Attach the handler before
  // the wait: on a loaded runner the wait can outlast the client's 200 ms timeout, and an
  // unhandled rejection would flake the test.
  const answered = client.cardAnswer({ cardId, answer: "SQLite" });
  answered.catch(() => {});
  await hub.waitForCall("card.answer");
  expect(sent("card.answer").map((c) => c.params)).toEqual([
    { cardId, answer: "SQLite" },
  ]);
});

test("a token cap that is not a positive whole number within P-11's bound never leaves the client", async () => {
  const { hub, client, sent } = await connect();
  const projectId = f.project.id;
  const limits = f.project.limits;
  for (const tokenCap of [0, -1, 1.5, Number.NaN, 1_000_000_000_001]) {
    expect(
      await outcome(
        client.projectSetLimits({ projectId, limits: { ...limits, tokenCap } }),
      ),
    ).toBe("invalid");
  }
  expect(sent("project.setLimits")).toHaveLength(0);

  const capped = client.projectSetLimits({
    projectId,
    limits: { ...limits, tokenCap: 5000 },
  });
  capped.catch(() => {});
  await hub.waitForCall("project.setLimits");
  expect(sent("project.setLimits")).toHaveLength(1);
});

test("an added card whose title carries a control or bidi character never leaves the client", async () => {
  const { hub, client, sent } = await connect();
  const card = {
    projectId: f.project.id,
    description: "",
    doneWhen: "It works.",
    deps: [],
    tier: "low" as const,
    tags: [],
  };
  for (const title of ["New\u0007card", "‮drac weN", ""]) {
    expect(await outcome(client.projectAddCard({ ...card, title }))).toBe(
      "invalid",
    );
  }
  expect(sent("project.addCard")).toHaveLength(0);

  const added = client.projectAddCard({ ...card, title: "New card" });
  added.catch(() => {});
  await hub.waitForCall("project.addCard");
  expect(sent("project.addCard")).toHaveLength(1);
});
