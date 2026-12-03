/** Sarel 2026-11-15: Grok's plan usage, read over ACP's `_x.ai/billing`. */
import { describe, expect, test } from "bun:test";
import type { AcpSpawn } from "./acp.ts";
import { grokPlanUsage, grokWindows } from "./grok-usage.ts";

/** What Grok 1.0.77 answered live on homelab, trimmed. */
const BILLING = {
  config: {
    creditUsagePercent: 1.0,
    currentPeriod: {
      type: "USAGE_PERIOD_TYPE_WEEKLY",
      start: "2026-11-10T13:01:39.391+00:00",
      end: "2026-11-17T13:01:39.391+00:00",
    },
    prepaidBalance: { val: 0 },
    isUnifiedBillingUser: true,
  },
  subscription_tier: "SuperGrok Lite",
};

/**
 * A fake `grok agent stdio`: answers each request with `reply(method)` (a result, an error,
 * or nothing at all), after a notification of its own. Records what it was sent and whether
 * it was closed.
 */
function fakeAgent(
  reply: (method: string) => { result?: unknown; error?: unknown } | null,
) {
  const sent: { method: string; params: unknown }[] = [];
  let closed = false;
  let push: ((line: string | null) => void) | undefined;
  const queue: (string | null)[] = [];
  const lines: AsyncIterable<string> = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const next =
          queue.shift() ??
          (await new Promise<string | null>((r) => {
            push = r;
          }));
        push = undefined;
        if (next === null) return;
        yield next;
      }
    },
  };
  const emit = (line: string | null) => (push ? push(line) : queue.push(line));
  const spawn: AcpSpawn = (command) => {
    expect(command.args).toEqual(["agent", "stdio"]);
    return {
      lines,
      write: (line) => {
        const frame = JSON.parse(line) as {
          id: number;
          method: string;
          params: unknown;
        };
        sent.push({ method: frame.method, params: frame.params });
        emit(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "_x.ai/mcp/servers_updated",
            params: { mcpServers: [] },
          }),
        );
        const answer = reply(frame.method);
        if (answer)
          emit(JSON.stringify({ jsonrpc: "2.0", id: frame.id, ...answer }));
      },
      close: () => {
        closed = true;
        emit(null);
      },
    };
  };
  return { spawn, sent, closed: () => closed };
}

const run = (spawn: AcpSpawn, timeoutMs = 2_000) =>
  grokPlanUsage({ path: "/bin/grok", env: {}, cwd: "/home", spawn, timeoutMs });

describe("Grok plan usage", () => {
  test("the billing reply becomes one weekly window that resets at the period's end", () => {
    expect(grokWindows(BILLING)).toEqual([
      {
        name: "Weekly",
        usedPercent: 1,
        resetsAt: Date.parse("2026-11-17T13:01:39.391Z"),
      },
    ]);
  });

  test("an odd reply is clamped or dropped, never trusted: no percentage, no window", () => {
    expect(grokWindows({ config: { creditUsagePercent: 250 } })).toEqual([
      { name: "Credits", usedPercent: 100 },
    ]);
    expect(
      grokWindows({
        config: {
          creditUsagePercent: 40.4,
          currentPeriod: { type: "<script>", end: "not a date" },
        },
      }),
    ).toEqual([{ name: "Credits", usedPercent: 40 }]);
    expect(grokWindows({ config: { creditUsagePercent: "12" } })).toEqual([]);
    expect(grokWindows({ config: { creditUsagePercent: Number.NaN } })).toEqual(
      [],
    );
    expect(grokWindows(null)).toEqual([]);
    expect(grokWindows([BILLING])).toEqual([]);
  });

  test("the agent is initialized, asked for billing once, and closed; no session is opened", async () => {
    const agent = fakeAgent((method) =>
      method === "initialize"
        ? { result: { protocolVersion: 1 } }
        : method === "_x.ai/billing"
          ? { result: BILLING }
          : { error: { code: -32601, message: "Method not found" } },
    );
    expect(await run(agent.spawn)).toEqual(grokWindows(BILLING));
    expect(agent.sent.map((s) => s.method)).toEqual([
      "initialize",
      "_x.ai/billing",
    ]);
    expect(agent.closed()).toBe(true);
  });

  test("a refused billing request (an older Grok, or not signed in) reads as unavailable, and the agent is closed", async () => {
    const agent = fakeAgent((method) =>
      method === "initialize"
        ? { result: {} }
        : { error: { code: -32601, message: "Method not found" } },
    );
    expect(await run(agent.spawn)).toBeNull();
    expect(agent.closed()).toBe(true);
  });

  test("an agent that never answers is given up on at the timeout and closed", async () => {
    const agent = fakeAgent(() => null);
    const started = performance.now();
    expect(await run(agent.spawn, 50)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(agent.closed()).toBe(true);
  });

  test("an agent that exits before answering reads as unavailable at once, not at the timeout", async () => {
    const spawn: AcpSpawn = () => ({
      // Its stdout ends with nothing on it: the process is gone.
      lines: (async function* () {})(),
      write: () => {},
      close: () => {},
    });
    const started = performance.now();
    expect(await run(spawn, 5_000)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("an agent that can't start reads as unavailable rather than throwing", async () => {
    const spawn: AcpSpawn = () => {
      throw new Error("ENOENT");
    };
    expect(await run(spawn)).toBeNull();
  });
});
