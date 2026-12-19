/** OB-28: reads Claude Code plan usage from Anthropic using the account's existing OAuth token (never refreshes). */
import { join } from "node:path";
import type { UsageWindow } from "@bokybot/protocol";
import { z } from "zod";
import { readRegularFileLimited } from "./stdio-rpc.ts";
import { claudeWindows } from "./usage.ts";

export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const CLAUDE_USAGE_TIMEOUT_MS = 8_000;
const MAX_BODY = 64 * 1024;

const Credentials = z.object({
  claudeAiOauth: z.object({
    accessToken: z.string().min(1).max(4096),
    expiresAt: z.number().optional(),
  }),
});

export async function claudePlanUsage(options: {
  home: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  timeoutMs?: number;
}): Promise<UsageWindow[] | null> {
  let token: string;
  try {
    const text = await readRegularFileLimited(
      join(options.home, ".credentials.json"),
      MAX_BODY,
    );
    if (text === null) return null;
    const parsed = Credentials.safeParse(JSON.parse(text));
    if (!parsed.success) return null;
    const { accessToken, expiresAt } = parsed.data.claudeAiOauth;
    if (expiresAt !== undefined) {
      const expiresAtMs =
        expiresAt > 0 && expiresAt < 1e12 ? expiresAt * 1000 : expiresAt;
      if (expiresAtMs <= (options.now ?? Date.now)()) return null;
    }
    token = accessToken;
  } catch {
    return null;
  }
  try {
    const res = await (options.fetch ?? fetch)(CLAUDE_USAGE_URL, {
      headers: {
        authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
        accept: "application/json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? CLAUDE_USAGE_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const text = await res.text();
    if (text.length > MAX_BODY) return null;
    const windows = claudeWindows(JSON.parse(text));
    return windows.length ? windows : null;
  } catch {
    return null;
  }
}
