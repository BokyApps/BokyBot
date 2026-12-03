/**
 * OB-28 follow-up (Sarel 2026-11-15: "Grok usage is missing"): the plan usage of a Grok
 * account, for the sidebar's bars.
 *
 * `grok usage` prints it only on Grok's daemon route, so the Hub asks the agent itself: it
 * starts `grok agent stdio` in the account's own home, initializes ACP and sends Grok's
 * `_x.ai/billing` extension request (what the TUI's `/usage` reads), then closes it. No
 * session opens and no prompt is sent, so no tool can run. Measured live on Grok 1.0.77:
 *
 *   {"config":{"creditUsagePercent":1.0,"currentPeriod":{"type":"USAGE_PERIOD_TYPE_WEEKLY",
 *    "start":"…","end":"…"},…},"subscription_tier":"SuperGrok Lite"}
 *
 * The reply came off a child process: untrusted. Only the percentage, the period's kind and
 * its end are read; anything else, the tier included, is dropped (AGENTS.md §4).
 */
import type { UsageWindow } from "@bokybot/protocol";
import { type AcpSpawn, type AcpTransport, acpSpawn } from "./acp.ts";

/**
 * How long one read may take, start-up included (about 1.5 s measured live). Under the usage
 * read's own deadline (`USAGE_READ_DEADLINE_MS`), so a hung Grok shows as unavailable and
 * the other plans read beside it still show (Sol, #507).
 */
export const GROK_USAGE_TIMEOUT_MS = 8_000;

const record = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;

const PERIODS: Record<string, string> = {
  USAGE_PERIOD_TYPE_DAILY: "Daily",
  USAGE_PERIOD_TYPE_WEEKLY: "Weekly",
  USAGE_PERIOD_TYPE_MONTHLY: "Monthly",
};

/** `_x.ai/billing`'s result as one window; none when it has no usable percentage. */
export function grokWindows(body: unknown): UsageWindow[] {
  const config = record(record(body)?.config);
  const used = config?.creditUsagePercent;
  if (typeof used !== "number" || !Number.isFinite(used)) return [];
  const period = record(config?.currentPeriod);
  const end =
    typeof period?.end === "string" ? Date.parse(period.end) : Number.NaN;
  const resetsAt =
    Number.isSafeInteger(Math.round(end)) && end > 0
      ? Math.round(end)
      : undefined;
  return [
    {
      name:
        (typeof period?.type === "string" ? PERIODS[period.type] : undefined) ??
        "Credits",
      usedPercent: Math.round(Math.min(100, Math.max(0, used))),
      ...(resetsAt ? { resetsAt } : {}),
    },
  ];
}

/**
 * One account's windows: null when Grok couldn't answer (not signed in, too old, timed out).
 * The agent is always closed, on every path.
 */
export async function grokPlanUsage(options: {
  path: string;
  env: Record<string, string>;
  /** The account's home: Grok runs there, so no project's config is picked up. */
  cwd: string;
  spawn?: AcpSpawn;
  timeoutMs?: number;
}): Promise<UsageWindow[] | null> {
  let transport: AcpTransport;
  try {
    transport = (options.spawn ?? acpSpawn)({
      path: options.path,
      args: ["agent", "stdio"],
      env: options.env,
      cwd: options.cwd,
    });
  } catch {
    return null;
  }
  const send = (id: number, method: string, params: unknown) =>
    transport.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
    );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(
      () => resolve(null),
      options.timeoutMs ?? GROK_USAGE_TIMEOUT_MS,
    );
  });
  const read = (async (): Promise<UsageWindow[] | null> => {
    send(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
    for await (const line of transport.lines) {
      let frame: Record<string, unknown> | null;
      try {
        frame = record(JSON.parse(line));
      } catch {
        continue;
      }
      // Only our own two replies count; the agent's notifications and requests are ignored.
      if (frame?.method !== undefined) continue;
      if (frame?.id === 1) {
        if (frame.error !== undefined) return null;
        send(2, "_x.ai/billing", {});
      } else if (frame?.id === 2) {
        if (frame.error !== undefined) return null;
        const windows = grokWindows(frame.result);
        return windows.length ? windows : null;
      }
    }
    return null;
  })().catch(() => null);
  try {
    return await Promise.race([read, timeout]);
  } finally {
    clearTimeout(timer);
    await Promise.resolve(transport.close()).catch(() => undefined);
  }
}
