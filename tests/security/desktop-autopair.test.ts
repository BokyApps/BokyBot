/**
 * U-20 auto-pairing abuse cases (T1.03 device-code phishing; threat-model §2 "the desktop app
 * is two principals").
 *
 * The shell approves a pending join request without the user typing the check code, because
 * the app launched the node itself and read the code off its own stdout. The safety of that
 * rests on one check: only approve a request whose key is the one *our* sidecar printed. These
 * cases assert the observable consequence — the foreign request is never registered, and a
 * forged check code is refused by the Hub — not that a function was called.
 *
 * The prompt reaches the Hub page through `watchLocalJoinPrompt` (the shell pushes it in only on
 * the configured Hub's origin, `src-tauri/src/lib.rs`); a same-origin script could forge one,
 * so the fingerprint check must hold whatever the delivery says.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { HubClient, type HubClientOptions } from "@bokybot/client";
import {
  autoPair,
  type JoinPrompt,
  NODE_OUTPUT_EVENT,
  PairingError,
  parseJoinPrompt,
  watchLocalJoinPrompt,
} from "@bokybot/desktop";
import { joinHub } from "@bokybot/node";
import { FakeHub, fixtures } from "@bokybot/protocol/testing";

const FAST = {
  reconnect: {
    initialDelayMs: 10,
    maxDelayMs: 40,
    jitter: 0,
    stableAfterMs: 60_000,
  },
  persistDelayMs: 10,
  requestTimeoutMs: 2000,
  heartbeat: { minMs: 10 },
} satisfies Partial<HubClientOptions>;

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];
const aborts: AbortController[] = [];
afterEach(async () => {
  for (const a of aborts.splice(0)) a.abort();
  for (const c of clients.splice(0)) await c.close();
  for (const h of hubs.splice(0)) await h.stop();
});

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await Bun.sleep(5);
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** A pending join request whose output we captured, as the shell would for its own node. */
async function pendingJoin(hub: FakeHub): Promise<JoinPrompt> {
  return parseOrThrow(await pendingOutput(hub));
}

function parseOrThrow(printed: string): JoinPrompt {
  const prompt = parseJoinPrompt(printed);
  if (!prompt) throw new Error("test fixture didn't parse");
  return prompt;
}

/** The raw `login` output of a node that is waiting to be approved. */
async function pendingOutput(hub: FakeHub): Promise<string> {
  const controller = new AbortController();
  aborts.push(controller);
  let printed = "";
  const joining = joinHub({
    hub: hub.nodeUrl,
    name: "Attacker node",
    deviceInfo: () => fixtures.pcInfo,
    out: (t) => {
      printed += t;
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
    signal: controller.signal,
  });
  // Never approved; the poll loop ends when the test aborts it.
  joining.catch(() => {});
  await waitFor(() => printed.includes("Waiting"), "the login prompt");
  return printed;
}

async function liveClient(hub: FakeHub): Promise<HubClient> {
  const client = new HubClient({
    url: hub.clientUrl,
    token: hub.clientToken,
    cache: false,
    ...FAST,
  });
  clients.push(client);
  await client.connect();
  await waitFor(() => client.state === "live", "the client session");
  return client;
}

describe("desktop auto-pairing abuse cases", () => {
  test("a request for a different key is never approved, and stays pending", async () => {
    const hub = await FakeHub.start({ devicePollIntervalMs: 10 });
    hubs.push(hub);
    const mine = await pendingJoin(hub);
    const client = await liveClient(hub);

    const foreign: JoinPrompt = {
      ...mine,
      fingerprint: `sha256:${"ff".repeat(32)}`,
    };
    await expect(autoPair(client, foreign)).rejects.toBeInstanceOf(
      PairingError,
    );
    expect(hub.pendingJoins.map((j) => j.userCode)).toContain(mine.userCode);
  });

  test("the Hub refuses an approval carrying the wrong check code, and nothing is registered", async () => {
    const hub = await FakeHub.start({ devicePollIntervalMs: 10 });
    hubs.push(hub);
    const mine = await pendingJoin(hub);
    const client = await liveClient(hub);

    const forged: JoinPrompt = { ...mine, checkCode: "ZZZZ-ZZZZ" };
    await expect(autoPair(client, forged)).rejects.toThrow();
    expect(hub.pendingJoins.map((j) => j.userCode)).toContain(mine.userCode);
    expect(hub.pairedDevices).toEqual([]);
  });

  test("a forged delivery naming another node's request under our key is refused, and nothing is paired", async () => {
    const hub = await FakeHub.start({ devicePollIntervalMs: 10 });
    hubs.push(hub);
    const ours = await pendingJoin(hub);
    const theirs = await pendingOutput(hub);
    const client = await liveClient(hub);

    // A script on the Hub page dispatches the attacker's output with our key printed in it.
    const forged = theirs.replace(
      parseOrThrow(theirs).fingerprint,
      ours.fingerprint,
    );
    const page = new EventTarget();
    const delivered: JoinPrompt[] = [];
    watchLocalJoinPrompt(page, (p) => delivered.push(p));
    page.dispatchEvent(new CustomEvent(NODE_OUTPUT_EVENT, { detail: forged }));
    const [prompt] = delivered;
    if (!prompt) throw new Error("the forged delivery didn't parse");

    await expect(autoPair(client, prompt)).rejects.toBeInstanceOf(PairingError);
    expect(hub.pendingJoins.map((j) => j.userCode)).toContain(prompt.userCode);
    expect(hub.pairedDevices).toEqual([]);
  });

  test("a prompt missing any field parses to null rather than a partial approval", () => {
    expect(parseJoinPrompt("Waiting for approval...\n")).toBeNull();
    expect(
      parseJoinPrompt("This device's key: sha256:not-a-fingerprint\n"),
    ).toBeNull();
  });

  test("malformed or unsafe --json prompts parse to null and forged JSON prompts are refused by autoPair", async () => {
    const hub = await FakeHub.start({ devicePollIntervalMs: 10 });
    hubs.push(hub);
    const ours = await pendingJoin(hub);
    const theirs = await pendingJoin(hub);
    const client = await liveClient(hub);

    // Unsafe/malformed JSON prompts fail closed in parseJoinPrompt and never trigger watchLocalJoinPrompt.
    const page = new EventTarget();
    const delivered: JoinPrompt[] = [];
    watchLocalJoinPrompt(page, (p) => delivered.push(p));

    for (const badJson of [
      JSON.stringify({
        event: "prompt",
        userCode: ours.userCode,
        checkCode: ours.checkCode,
        fingerprint: "sha256:not-hex",
        link: ours.link,
      }),
      JSON.stringify({
        event: "prompt",
        userCode: ours.userCode,
        checkCode: ours.checkCode,
        fingerprint: ours.fingerprint,
        link: "javascript:alert(1)",
      }),
      JSON.stringify({
        event: "prompt",
        userCode: ours.userCode,
        fingerprint: ours.fingerprint,
      }),
    ]) {
      expect(parseJoinPrompt(badJson)).toBeNull();
      page.dispatchEvent(
        new CustomEvent(NODE_OUTPUT_EVENT, { detail: badJson }),
      );
    }
    expect(delivered).toEqual([]);

    // A valid JSON prompt from an attacker naming another node's userCode under our fingerprint is refused.
    const forgedJson = [
      JSON.stringify({
        event: "prompt",
        userCode: theirs.userCode,
        checkCode: theirs.checkCode,
        fingerprint: ours.fingerprint,
        link: theirs.link,
      }),
      JSON.stringify({ ok: true, deviceId: "dev_forged" }),
    ].join("\n");
    page.dispatchEvent(
      new CustomEvent(NODE_OUTPUT_EVENT, { detail: forgedJson }),
    );
    const [prompt] = delivered;
    if (!prompt) throw new Error("expected forged JSON prompt to parse");

    await expect(autoPair(client, prompt)).rejects.toBeInstanceOf(PairingError);
    expect(hub.pairedDevices).toEqual([]);
  });
});
