// OB-69 / OB-69c: Grok CLI search and headless image-generation runners.
import { randomUUID } from "node:crypto";
import { constants, type Dirent, readlinkSync } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { type AttachmentMediaType, LIMITS } from "@bokybot/protocol";
import { attachmentMediaType } from "../attachments/store.ts";
import { accountDirs } from "../runtimes/account-home.ts";
import {
  GROK_ACTING_TOOLS as DENIED,
  GROK_NO_CREDITS,
  grokOutOfCredits,
} from "../runtimes/grok.ts";
import type { run } from "../runtimes/scan.ts";
import type { RuntimeInstall } from "../runtimes/types.ts";
import { parseCliJsonAnswer, runHarnessCli } from "./http.ts";
import {
  CapabilitySourceError,
  type GrokMedia,
  type GrokMediaRunInput,
  type GrokRunInput,
} from "./sources.ts";

export const GROK_MEDIA_TOOLS = { image: "image_gen" } as const;
export type GrokMediaSlot = keyof typeof GROK_MEDIA_TOOLS;
export const GROK_MEDIA_TESTED_VERSION = /^1\.0\.\d+$/;

const MEDIA_TIMEOUT_MS: Readonly<Record<GrokMediaSlot, number>> = {
  image: 170_000,
};
const MEDIA_LIMIT: Readonly<Record<GrokMediaSlot, string>> = {
  image: "Grok's image limit was reached; try again later.",
};
const RATE_LIMITED = [
  /"http_status"\s*:\s*"?429"?(?!\d)/,
  /\bstatus\s*:?\s*429\b/i,
  /\b429\b[^\n]{0,40}\brate[ _-]?limit/i,
  /\b429 Too Many Requests\b/i,
];
const MEDIA_PATH = /\.(?:png|jpe?g|webp|gif)$/i;
const TOKEN_SPLIT_RE = /[\s"'`<>()[\]{}]+/;
const TRAILING_PUNCT_RE = /[.,;:!?]+$/;

const parsedJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export function grokRateLimited(...values: unknown[]): boolean {
  const says = (value: unknown, depth: number): boolean => {
    if (depth > 6) return false;
    if (typeof value === "string") {
      if (RATE_LIMITED.some((p) => p.test(value))) return true;
      const nested = parsedJson(value.trim());
      return nested !== undefined && says(nested, depth + 1);
    }
    if (Array.isArray(value))
      return value.some((item) => says(item, depth + 1));
    if (typeof value !== "object" || value === null) return false;
    const row = value as Record<string, unknown>;
    return (
      row.http_status === 429 ||
      row.http_status === "429" ||
      Object.values(row).some((v) => says(v, depth + 1))
    );
  };
  for (const value of values) {
    if (says(value, 0)) return true;
    if (typeof value === "string")
      for (const line of value.split("\n"))
        if (says(parsedJson(line.trim()) ?? line, 0)) return true;
  }
  return false;
}

export interface GrokCapabilityOptions {
  dataDir: string;
  env: Readonly<Record<string, string | undefined>>;
  detect(): Promise<RuntimeInstall>;
  run?: typeof run;
  timeoutMs?: number;
}
export interface GrokMediaOptions extends GrokCapabilityOptions {
  sessionId?: () => string;
  mediaTimeoutMs?: Partial<Record<GrokMediaSlot, number>>;
}

export const parseGrokAnswer = parseCliJsonAnswer;

export function grokCapabilityRun(options: GrokCapabilityOptions) {
  return (input: GrokRunInput): Promise<string> =>
    runHarnessCli({
      dataDir: options.dataDir,
      env: options.env,
      runtimeId: "grok",
      runtimeLabel: "Grok",
      accountId: input.accountId,
      prefix: "grok-",
      detect: options.detect,
      ...(options.run && { runCli: options.run }),
      timeoutMs: options.timeoutMs ?? 60_000,
      signal: input.signal,
      buildArgs: (path, cwd) => [
        path,
        "-p",
        `${
          input.slot === "x_search"
            ? "Search X (Twitter) for the following query.\nUse the X search tool. Do not use web search or any other tool.\nAnswer in a few sentences and include the links to the posts you found."
            : "Search the web for the following query.\nUse the web search tool.\nAnswer in a few sentences and include the links you used."
        }\n\n${input.query}`,
        "--output-format",
        "json",
        "--tools",
        input.slot === "x_search" ? "x_search,XSearch" : "web_search",
        "--disallowed-tools",
        input.slot === "x_search" ? `${DENIED},web_search` : DENIED,
        "--permission-mode",
        "dontAsk",
        "--no-plan",
        "--no-subagents",
        "--no-auto-update",
        "--cwd",
        cwd,
        "--leader-socket",
        join(cwd, "leader.sock"),
      ],
      onCancel: () =>
        new CapabilitySourceError(
          "cancelled",
          "The Grok search was cancelled.",
        ),
      onTimeout: () =>
        new CapabilitySourceError("timeout", "Grok did not answer in time"),
      onOutput(out) {
        if (grokOutOfCredits(out.stdout))
          throw new CapabilitySourceError("grok_no_credits", GROK_NO_CREDITS);
        if (out.code !== 0)
          throw new CapabilitySourceError(
            "capability_failed",
            "Grok could not answer; sign in to Grok again",
          );
        const answer = parseCliJsonAnswer(out.stdout);
        if (!answer)
          throw new CapabilitySourceError(
            "capability_failed",
            "Grok returned an answer this Hub could not read",
          );
        return answer;
      },
    });
}

export function grokMediaRun(options: GrokMediaOptions) {
  const sessionId = options.sessionId ?? (() => randomUUID());
  return (input: GrokMediaRunInput): Promise<GrokMedia> => {
    const id = sessionId();
    const tool = GROK_MEDIA_TOOLS[input.slot];
    const denied = DENIED.split(",")
      .filter((n) => n !== tool)
      .join(",");
    return runHarnessCli({
      dataDir: options.dataDir,
      env: options.env,
      runtimeId: "grok",
      runtimeLabel: "Grok",
      accountId: input.accountId,
      prefix: `grok-${input.slot}-`,
      detect: options.detect,
      checkInstall(install) {
        if (!GROK_MEDIA_TESTED_VERSION.test(install.version ?? ""))
          throw new CapabilitySourceError(
            "capability_unavailable",
            "This Grok version hasn't been checked for image generation yet. Update BokyBot, then try again.",
          );
      },
      ...(options.run && { runCli: options.run }),
      timeoutMs:
        options.mediaTimeoutMs?.[input.slot] ?? MEDIA_TIMEOUT_MS[input.slot],
      signal: input.signal,
      buildArgs: (path, cwd) => [
        path,
        "-p",
        `Generate one ${input.slot} from the description below.\nUse only the ${tool} tool. Do not use any other tool.\nWhen it is saved, reply with only the saved file's path and nothing else.\n\n${input.prompt}`,
        "--output-format",
        "json",
        // Pin version + --tools + --disallowed-tools so --always-approve cannot reach other tools.
        "--tools",
        tool,
        "--disallowed-tools",
        denied,
        "--always-approve",
        "--no-plan",
        "--no-subagents",
        "--no-auto-update",
        "--session-id",
        id,
        "--cwd",
        cwd,
        "--leader-socket",
        join(cwd, "leader.sock"),
      ],
      onCancel: () =>
        new CapabilitySourceError(
          "cancelled",
          `The Grok ${input.slot} was cancelled.`,
        ),
      onTimeout: () =>
        new CapabilitySourceError(
          "timeout",
          `Grok did not make the ${input.slot} in time`,
        ),
      async onOutput(out, cwd) {
        if (grokOutOfCredits(out.stdout))
          throw new CapabilitySourceError("grok_no_credits", GROK_NO_CREDITS);
        if (grokRateLimited(out.stdout))
          throw new CapabilitySourceError(
            "rate_limited",
            MEDIA_LIMIT[input.slot],
          );
        if (out.code !== 0)
          throw new CapabilitySourceError(
            "capability_failed",
            `Grok could not make that ${input.slot}; sign in to Grok again`,
          );
        const session = await sessionDir(options.dataDir, input.accountId, id);
        const found = await locateMedia(
          [cwd, ...(session ? [session] : [])],
          parseCliJsonAnswer(out.stdout) ?? "",
        );
        if (found === "too-large")
          throw new CapabilitySourceError(
            "capability_failed",
            `Grok's ${input.slot} is larger than this Hub can store`,
          );
        if (!found)
          throw new CapabilitySourceError(
            "capability_failed",
            `Grok did not save the ${input.slot} anywhere this Hub can read`,
          );
        const mediaType = attachmentMediaType(found.bytes);
        if (!mediaType?.startsWith("image/"))
          throw new CapabilitySourceError(
            "capability_failed",
            "Grok's answer was not an image",
          );
        return {
          bytes: found.bytes,
          mediaType: mediaType as AttachmentMediaType,
        };
      },
    });
  };
}

async function sessionDir(
  dataDir: string,
  accountId: string,
  sessionId: string,
): Promise<string | null> {
  const sessions = join(
    accountDirs(dataDir, "grok", accountId).home,
    ".grok",
    "sessions",
  );
  const entries = await readdir(sessions, { withFileTypes: true }).catch(
    () => [] as Dirent[],
  );
  for (const entry of entries.slice(0, 512)) {
    if (!entry.isDirectory()) continue;
    const candidate = join(sessions, entry.name, sessionId);
    if ((await lstat(candidate).catch(() => null))?.isDirectory())
      return candidate;
  }
  return null;
}

type MediaFound = { bytes: Uint8Array } | "too-large" | null;
const looksLikeMedia = (v: string) =>
  MEDIA_PATH.test(v) && !v.includes("://") && v.length <= 1024;
const inside = (path: string, root: string) =>
  path === root || path.startsWith(`${root}${sep}`);

async function locateMedia(
  roots: readonly string[],
  answer: string,
): Promise<MediaFound> {
  const realRoots = (
    await Promise.all(roots.map((r) => realpath(r).catch(() => null)))
  ).filter((r): r is string => r !== null);
  if (realRoots.length === 0) return null;
  for (const token of answer.split(TOKEN_SPLIT_RE)) {
    const candidate = token.replace(TRAILING_PUNCT_RE, "");
    if (!candidate || !looksLikeMedia(candidate)) continue;
    const paths = candidate.startsWith("/")
      ? [candidate]
      : realRoots.map((root) => join(root, candidate));
    for (const p of paths) {
      const found = await readMedia(p, realRoots);
      if (found) return found;
    }
  }
  const named: { path: string; mtimeMs: number }[] = [];
  for (const root of realRoots) await collect(root, 0, named);
  named.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let tooLarge = false;
  for (const file of named.slice(0, 64)) {
    const found = await readMedia(file.path, realRoots);
    if (found === "too-large") tooLarge = true;
    else if (found) return found;
  }
  return tooLarge ? "too-large" : null;
}

async function collect(
  dir: string,
  depth: number,
  into: { path: string; mtimeMs: number }[],
): Promise<void> {
  if (depth > 2 || into.length >= 64) return;
  const entries = await readdir(dir, { withFileTypes: true }).catch(
    () => [] as Dirent[],
  );
  for (const entry of entries.slice(0, 256)) {
    if (into.length >= 64) return;
    if (entry.isSymbolicLink()) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collect(path, depth + 1, into);
      continue;
    }
    if (!entry.isFile() || !looksLikeMedia(entry.name)) continue;
    const st = await lstat(path).catch(() => null);
    if (st?.isFile()) into.push({ path, mtimeMs: st.mtimeMs });
  }
}

async function readMedia(
  path: string,
  roots: readonly string[],
): Promise<MediaFound> {
  try {
    const resolved = await realpath(path);
    if (!roots.some((r) => inside(resolved, r))) return null;
    const link = await lstat(path);
    if (!link.isFile() || link.isSymbolicLink() || link.size <= 0) return null;
    if (link.size > LIMITS.attachmentBytes) return "too-large";
    const handle = await open(
      resolved,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK,
    );
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.nlink !== 1 || st.size !== link.size) return null;
      try {
        if (
          !roots.some((r) =>
            inside(readlinkSync(`/proc/self/fd/${handle.fd}`), r),
          )
        )
          return null;
      } catch {
        /* Non-Linux fallback relies on realpath + lstat. */
      }
      const bytes = Buffer.alloc(st.size);
      let read = 0;
      for (;;) {
        const { bytesRead } = await handle.read(
          bytes,
          read,
          bytes.length - read,
          read,
        );
        if (bytesRead === 0) break;
        read += bytesRead;
        if (read > st.size) return null;
      }
      return read === st.size ? { bytes: new Uint8Array(bytes) } : null;
    } finally {
      await handle.close().catch(() => {});
    }
  } catch {
    return null;
  }
}
