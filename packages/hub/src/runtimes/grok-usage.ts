/** OB-28: reads Grok CLI plan usage via `_x.ai/billing` over stdio ACP without opening a session. */
import type { UsageWindow } from "@bokybot/protocol";
import { type AcpSpawn, type AcpTransport, acpSpawn } from "./acp.ts";
import { asPercent, asRecordOrNull, parseResetMs } from "./usage-store.ts";

export const GROK_USAGE_TIMEOUT_MS = 8_000;

const PERIODS: Record<string, string> = {
  USAGE_PERIOD_TYPE_DAILY: "Daily",
  USAGE_PERIOD_TYPE_WEEKLY: "Weekly",
  USAGE_PERIOD_TYPE_MONTHLY: "Monthly",
};

export function grokWindows(body: unknown): UsageWindow[] {
  const config = asRecordOrNull(asRecordOrNull(body)?.config);
  const used = asPercent(config?.creditUsagePercent);
  if (used === null) return [];
  const period = asRecordOrNull(config?.currentPeriod);
  const resetsAt =
    typeof period?.end === "string" ? parseResetMs(period.end) : undefined;
  return [
    {
      name:
        (typeof period?.type === "string" ? PERIODS[period.type] : undefined) ??
        "Credits",
      usedPercent: used,
      ...(resetsAt ? { resetsAt } : {}),
    },
  ];
}

export async function grokPlanUsage(options: {
  path: string;
  env: Record<string, string>;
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
        frame = asRecordOrNull(JSON.parse(line));
      } catch {
        continue;
      }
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
