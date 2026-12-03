import { afterEach, describe, expect, test } from "bun:test";
import { HubClient, type HubClientOptions } from "@bokybot/client";
import { joinHub } from "@bokybot/node";
import type { DeviceId } from "@bokybot/protocol";
import { FakeHub, fixtures } from "@bokybot/protocol/testing";
import { type JoinPrompt, parseJoinPrompt } from "./join-output.ts";
import { autoPair, type PairingClient, PairingError } from "./pairing.ts";

const prompt = (over: Partial<JoinPrompt> = {}): JoinPrompt => ({
  userCode: "BDFG-HJKL",
  checkCode: "0123-4567",
  fingerprint: `sha256:${"ab".repeat(32)}`,
  link: null,
  ...over,
});

/** A PairingClient that records what it was asked, without a Hub. */
function stub(
  requestFingerprint: string,
  calls: { approved: Array<{ userCode: string; checkCode: string }> } = {
    approved: [],
  },
): PairingClient {
  return {
    deviceLookup() {
      return Promise.resolve({
        request: { keyFingerprint: requestFingerprint },
      });
    },
    deviceApprove(input) {
      calls.approved.push(input);
      return Promise.resolve({ deviceId: "dev-1" as DeviceId });
    },
  };
}

describe("autoPair", () => {
  test("approves only when the pending request's key is the node's own key", async () => {
    const calls = {
      approved: [] as Array<{ userCode: string; checkCode: string }>,
    };
    const client = stub(prompt().fingerprint, calls);
    expect(await autoPair(client, prompt())).toBe("dev-1" as DeviceId);
    expect(calls.approved).toEqual([
      { userCode: "BDFG-HJKL", checkCode: "0123-4567" },
    ]);
  });

  test("refuses a request for a different key, and never approves it", async () => {
    const calls = {
      approved: [] as Array<{ userCode: string; checkCode: string }>,
    };
    const client = stub(`sha256:${"ef".repeat(32)}`, calls);
    await expect(autoPair(client, prompt())).rejects.toBeInstanceOf(
      PairingError,
    );
    expect(calls.approved).toEqual([]);
  });
});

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
afterEach(async () => {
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

describe("autoPair against the fake hub (P-04)", () => {
  test("the bundled node joins the account once the webview approves its own prompt", async () => {
    const hub = await FakeHub.start({ devicePollIntervalMs: 10 });
    hubs.push(hub);

    let printed = "";
    const joining = joinHub({
      hub: hub.nodeUrl,
      name: "Desktop sidecar",
      deviceInfo: () => fixtures.pcInfo,
      out: (t) => {
        printed += t;
      },
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
    });
    await waitFor(() => printed.includes("Waiting"), "the login prompt");
    const parsed = parseJoinPrompt(printed);
    expect(parsed).not.toBeNull();

    // The real printer's own output, not a hand-typed vector: if
    // `join.ts` changes its wording or spacing, `parseJoinPrompt` stops matching and this
    // fails, telling us to follow the printer. `pendingJoins` is the Hub's record of what
    // the sidecar registered, so the parsed key must be the one it holds.
    if (!parsed) throw new Error("the real printer's output didn't parse");
    const request = hub.pendingJoins.find(
      (j) => j.userCode === parsed.userCode,
    );
    expect(request?.keyFingerprint).toBe(parsed.fingerprint);
    expect(parsed.fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(parsed.checkCode).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    expect(printed).toContain(parsed.fingerprint);

    const client = new HubClient({
      url: hub.clientUrl,
      token: hub.clientToken,
      cache: false,
      ...FAST,
    });
    clients.push(client);
    await client.connect();
    await waitFor(() => client.state === "live", "the client session");

    const deviceId = await autoPair(client, parsed);
    const identity = await joining;
    expect(identity.certificate.deviceId).toBe(deviceId);
  });
});
