/**
 * U-34 abuse cases: the client path the held-secret card and the Settings list use —
 * `secret.quarantined` into the store and the cache, and `secret.keep` / `secret.discard`
 * back out. TASKS.md rule 6; INV-07 (a secret leaves its store only for its consumer),
 * INV-21 (untrusted text).
 *
 * The rendered card and chip (a placeholder as a chip, a hostile label as text, Keep's
 * step-up) are tested through the real `App` in `packages/ui/src/quarantine-app.test.tsx`,
 * which can load React; this file can't.
 *
 * What must hold on this path:
 * - a hold never carries the value: a value, prefix or hash a Hub (or a stored cache) adds
 *   to one is in no client state, and a placeholder that isn't `quarantinePlaceholder`
 *   (one that could quote the value) is refused whole;
 * - Keep sends the hold's id, the owner's name and the use the owner picked, nothing else,
 *   and a use the protocol refuses (a URL for a host) never reaches the wire;
 * - Discard carries nothing but the hold's id.
 *
 * Keeping, discarding or listing someone else's hold is the Hub's to refuse (INV-03,
 * INV-04): against the fake Hub any client would pass, so that is SEC-53, against H-64/H-66.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  HubClient,
  parseSnapshot,
  selectQuarantines,
  toSnapshot,
} from "@bokybot/client";
import { Event } from "@bokybot/protocol";
import { FakeHub, fixtures, type NewEvent } from "@bokybot/protocol/testing";

const { quarantine } = fixtures;
const CANARY = "sk-canary-U34-sec-5e1b9d7c3a20";
const NOW = quarantine.createdAt + 1_000;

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

async function connect(events: readonly NewEvent[]) {
  const hub = await FakeHub.start({
    initialEvents: events as NewEvent[],
    now: () => NOW,
  });
  hubs.push(hub);
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    cache: false,
    requestTimeoutMs: 200,
  });
  clients.push(client);
  await client.connect();
  await awaited(
    () => client.store.getState().lastSeq >= events.length,
    "the replayed stream",
  );
  return { hub, client };
}

/** A hold as a careless or hostile Hub might send it: the value riding along. */
const smuggled = {
  ...quarantine,
  value: CANARY,
  prefix: CANARY.slice(0, 8),
  sha256: CANARY,
};

describe("U-34: a hold never brings its value into the client", () => {
  test("a value, prefix or hash added to a hold is in no client state", async () => {
    // The fake Hub parses what it emits, so this pins the whole path end to end; the
    // client's own guard is the same schema, shown on its own by the cache case below.
    const { client } = await connect([
      {
        type: "secret.quarantined",
        data: { quarantine: smuggled },
      } as unknown as NewEvent,
    ]);
    const state = client.store.getState();
    expect(selectQuarantines(state)).toEqual([quarantine]);
    // The snapshot is exactly what the cache persists.
    const persisted = JSON.stringify(toSnapshot(state));
    expect(persisted).not.toContain(CANARY);
    expect(persisted).not.toContain(CANARY.slice(0, 8));
  });

  test("a placeholder that could quote the value is refused whole, on the wire and from the cache", () => {
    const forged = {
      ...quarantine,
      placeholder: `[secret held: ${CANARY}, ${quarantine.id}]`,
    };
    const frame = {
      seq: 1,
      ts: NOW,
      type: "secret.quarantined",
      data: { quarantine: forged },
    };
    expect(Event.safeParse(frame).success).toBe(false);
    expect(
      parseSnapshot({ ...emptySnapshot(), quarantines: [forged] }),
    ).toBeUndefined();
    expect(
      parseSnapshot({ ...emptySnapshot(), quarantines: [smuggled] })
        ?.quarantines,
    ).toEqual([quarantine]);
  });
});

describe("U-34: Keep and Discard send only what the owner chose", () => {
  test("Keep carries the id, the name and the picked use; Discard the id alone", async () => {
    const { hub, client } = await connect([]);
    const use = { kind: "http" as const, host: "api.example.com" };
    // The fake Hub doesn't model quarantine: what is checked is what reached it.
    await client
      .secretKeep({ quarantineId: quarantine.id, use, label: "Work key" })
      .catch(() => {});
    await client.secretDiscard(quarantine.id).catch(() => {});
    const sent = hub.received.filter((c) => c.method.startsWith("secret."));
    expect(sent.map((c) => [c.method, c.params])).toEqual([
      ["secret.keep", { quarantineId: quarantine.id, use, label: "Work key" }],
      ["secret.discard", { quarantineId: quarantine.id }],
    ]);
  });

  test("a use the protocol refuses, or a spoofed name, never reaches the wire", async () => {
    const { hub, client } = await connect([]);
    const bad = [
      { use: { kind: "http", host: "https://evil.example/collect" } },
      { use: { kind: "provider" } },
      {
        use: { kind: "http", host: "api.example.com" },
        label: "key\u202Eevil",
      },
    ];
    for (const b of bad) {
      await expect(
        client.secretKeep({ quarantineId: quarantine.id, ...b } as never),
      ).rejects.toThrow();
    }
    expect(hub.received.filter((c) => c.method === "secret.keep")).toHaveLength(
      0,
    );
  });
});

function emptySnapshot() {
  return {
    lastSeq: 0,
    conversations: [],
    messages: [],
    runs: [],
    steps: [],
    approvals: [],
    secretRequests: [],
    quarantines: [],
    devices: [],
    projects: [],
    tasks: [],
    taskComments: [],
    deleted: [],
  };
}
