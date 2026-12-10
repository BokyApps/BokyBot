/**
 * OB-28: the plan usage of a Claude Code account, for the sidebar's bars, read straight from
 * the account's own login (Sarel 2026-12-09: no subscription proxy, straight harness only).
 *
 * Claude Code's `/usage` asks Anthropic's `/api/oauth/usage` with the account's OAuth access
 * token; the Hub does the same with the token in the account's `CLAUDE_CONFIG_DIR`. It only
 * reads that file: it never refreshes the token (that would rotate it under the CLI), so a
 * token that has run out reads as unavailable until the account's next turn refreshes it.
 * The token goes to Anthropic's own origin only and is never logged or returned. The file is
 * opened without following a link and read only when it is a small regular file, so a link
 * planted in the account home is never read with the Hub's own access (as `grok.ts` reads
 * its trust file).
 */
import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { UsageWindow } from "@bokybot/protocol";
import { z } from "zod";
import { claudeWindows } from "./usage.ts";

export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
/** Under the usage read's own deadline (`USAGE_READ_DEADLINE_MS`). */
export const CLAUDE_USAGE_TIMEOUT_MS = 8_000;
/** Bigger than any real answer or login file; a larger one is not read. */
const MAX_BODY = 64 * 1024;

/** The login file's text, or null for none, a link, a non-file or one past `MAX_BODY`. */
async function readLogin(path: string): Promise<string | null> {
  const handle = await open(
    path,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
  ).catch(() => null);
  if (!handle) return null;
  try {
    const s = await handle.stat();
    if (!s.isFile() || s.size > MAX_BODY) return null;
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

const Credentials = z.object({
  claudeAiOauth: z.object({
    accessToken: z.string().min(1).max(4096),
    expiresAt: z.number().optional(),
  }),
});

/**
 * One account's windows: null when it has no subscription login, its token has run out, or
 * Anthropic didn't answer with any.
 */
export async function claudePlanUsage(options: {
  /** The account's `CLAUDE_CONFIG_DIR`. */
  home: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  timeoutMs?: number;
}): Promise<UsageWindow[] | null> {
  let token: string;
  try {
    const text = await readLogin(join(options.home, ".credentials.json"));
    if (text === null) return null;
    const parsed = Credentials.safeParse(JSON.parse(text));
    if (!parsed.success) return null;
    const o = parsed.data.claudeAiOauth;
    if (o.expiresAt !== undefined) {
      const expiresAtMs =
        o.expiresAt > 0 && o.expiresAt < 1e12
          ? o.expiresAt * 1000
          : o.expiresAt;
      if (expiresAtMs <= (options.now ?? Date.now)()) return null;
    }
    token = o.accessToken;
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
