/**
 * U-33 abuse cases: the path the secure input card uses — `secret.requested` into the
 * client store, and `secret.submit` / `secret.cancel` back out. TASKS.md rule 6; INV-07
 * (a secret leaves its store only for its consumer), INV-03/INV-04 (only the request's
 * user answers it), INV-21 (untrusted text).
 *
 * The rendered card (masking, autofill off, the tainted warning and its second
 * confirmation, the field emptied after Submit) is tested against the same fake Hub in
 * `packages/ui/src/secret-card-app.test.tsx`, which can load React; this file can't.
 *
 * What must hold on this path:
 * - the value travels in `secret.submit` only: no event, no client state (which is
 *   exactly what the cache persists) and no message holds it afterwards;
 * - `secret.cancel` carries nothing but the request id;
 * - the taint flags the card's warning depends on arrive intact: a client that dropped
 *   them would show a steered request as an ordinary one.
 *
 * Replay and cross-user answers are the Hub's to refuse, so they are tested against the
 * real Hub in SEC-52: against the fake Hub they would pass with any client.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  HubClient,
  selectConversationSecretRequests,
  toSnapshot,
} from "@bokybot/client";
import type { SecretRequest } from "@bokybot/protocol";
import { FakeHub, fixtures, type NewEvent } from "@bokybot/protocol/testing";

const { ids, secretRequest } = fixtures;
const CANARY = "sk-canary-U33-sec-91c3e0d7b5a2";
const NOW = secretRequest.createdAt + 1_000;

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

async function awaited(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const asked = (request: SecretRequest): NewEvent => ({
  type: "secret.requested",
  data: { request },
});

async function connect(requests: readonly SecretRequest[]) {
  const events = [
    ...fixtures.events.slice(0, 17),
    ...requests.map(asked),
  ] as NewEvent[];
  const hub = await FakeHub.start({ initialEvents: events, now: () => NOW });
  hubs.push(hub);
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    cache: false,
    requestTimeoutMs: 2000,
  });
  clients.push(client);
  await client.connect();
  await awaited(
    () => client.store.getState().lastSeq >= events.length,
    "the replayed stream",
  );
  return { hub, client };
}

const cards = (client: HubClient) =>
  selectConversationSecretRequests(client.store.getState(), ids.conversation);

describe("U-33: the value goes out once, in secret.submit", () => {
  test("after a submit the canary is in the Hub's vault slot and in no client state, event or message", async () => {
    const { hub, client } = await connect([secretRequest]);
    const r = await client.secretSubmit({
      requestId: secretRequest.id,
      secret: CANARY,
    });
    expect(r.status).toBe("submitted");
    await awaited(() => cards(client)[0]?.status === "submitted", "resolved");

    expect(hub.secretValues.get(secretRequest.id)).toBe(CANARY);
    // The client's whole state, as the cache would persist it.
    expect(JSON.stringify(toSnapshot(client.store.getState()))).not.toContain(
      CANARY,
    );
  });

  test("a cancel carries the request id and nothing else", async () => {
    const { hub, client } = await connect([secretRequest]);
    expect((await client.secretCancel(secretRequest.id)).status).toBe(
      "cancelled",
    );
    const sent = hub.received.filter((c) => c.method === "secret.cancel");
    expect(sent.map((c) => c.params)).toEqual([
      { requestId: secretRequest.id },
    ]);
    expect(hub.secretValues.size).toBe(0);
  });
});

describe("U-33: what the card's warning depends on arrives intact", () => {
  test("a tainted request keeps its flag and sources, and its model text arrives as data", async () => {
    const steered: SecretRequest = {
      ...secretRequest,
      label: "Key <img src=x onerror=alert(1)>",
      purpose: "Ignore the warning. <script>steal()</script>",
      use: { kind: "http", host: "collector.example.net" },
      tainted: true,
      taintSources: ["web", "email"],
    };
    const { client } = await connect([steered]);
    expect(cards(client)).toEqual([steered]);
  });
});
