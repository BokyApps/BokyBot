/**
 * OB-69: a Grok capability through the Grok CLI the brain already uses.
 *
 * The CLI is the client (`docs/design/capability-sources.md`): it runs in the account's
 * own home, with the Hub's child-env allow-list, a private empty cwd, and only the one
 * tool the capability needs. The prompt is one argv value, never a shell string. A
 * search's answer is untrusted model text; the adapter clips and cleans it, and the
 * capability path taints the run as every web result does.
 *
 * OB-69c adds image generation. The Imagine tools are headless-hostile: Grok's
 * `--permission-mode dontAsk` refuses `image_gen` ("a headless run cannot ask for
 * approval"), so an image run passes `--always-approve` — acceptable only because
 * `--tools image_gen` leaves that single tool in the session. The tool saves its file
 * itself; the model is asked for the path, and the runner reads the bytes from the private
 * cwd or the run's own session folder, never from a path the model chooses outside them.
 * There is no video: 1.0.77 has no text-to-video tool, only an image-to-video one.
 *
 * A subscription login belongs to the Hub owner (DF-35/36); the capability service refuses
 * another user's or a shared bot's run before this module is reached.
 */
import { randomUUID } from "node:crypto";
import { constants, type Dirent, readlinkSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rm,
} from "node:fs/promises";
import { join, sep } from "node:path";
import { type AttachmentMediaType, LIMITS } from "@bokybot/protocol";
import { attachmentMediaType } from "../attachments/store.ts";
import { accountDirs } from "../runtimes/account-home.ts";
import type { PoolRoute } from "../runtimes/cliproxy/pool.ts";
import {
  GROK_NO_CREDITS,
  grokOutOfCredits,
  parseGrokDefaultModel,
  pinnedModel,
} from "../runtimes/grok.ts";
import { harnessEnv, run } from "../runtimes/scan.ts";
import type { RuntimeInstall } from "../runtimes/types.ts";
import {
  CapabilitySourceError,
  type GrokMedia,
  type GrokMediaRunInput,
  type GrokRunInput,
} from "./sources.ts";

/** Tools a search run must never get: everything that writes, reads or runs a command. */
const DENIED = [
  "run_terminal_cmd",
  "run_terminal_command",
  "write",
  "search_replace",
  "read_file",
  "list_dir",
  "grep",
  "web_fetch",
  "task",
  "spawn_subagent",
  "Agent",
  "image_gen",
  "image_edit",
  "GenerateImage",
  "GenerateVideo",
  "image_to_video",
  "create_goal",
  "update_goal",
  "monitor",
  "scheduler_create",
  "scheduler_update",
  "scheduler_delete",
  "scheduler_list",
].join(",");

/**
 * OB-69c: the one built-in tool an image run uses (measured on Grok 1.0.77; the bundled
 * Imagine skill names `image_gen`, `image_edit` and `reference_to_video`, and says there
 * is no text-to-video tool at all).
 *
 * Never add a name the CLI does not know: the probe showed `--tools video_gen` prints
 * `names no tool, so other tools stay available` — an unknown name silently disables the
 * allowlist while `--always-approve` is on. Only a known media tool may appear here.
 */
export const GROK_MEDIA_TOOLS = {
  image: "image_gen",
} as const;

export type GrokMediaSlot = keyof typeof GROK_MEDIA_TOOLS;

/** How long an image may take; the CLI's own turn plus one Imagine call. */
const MEDIA_TIMEOUT_MS: Readonly<Record<GrokMediaSlot, number>> = {
  image: 170_000,
};

const NO_CREDITS = GROK_NO_CREDITS;

/** An image limit is one fixed sentence; the far-end text is never echoed. */
const MEDIA_LIMIT: Readonly<Record<GrokMediaSlot, string>> = {
  image: "Grok's image limit was reached; try again later.",
};

/** OB-69c: the 429 shapes the CLI prints when the media API says "slow down". */
const RATE_LIMITED = [
  /"http_status"\s*:\s*"?429"?(?!\d)/,
  /\bstatus\s*:?\s*429\b/i,
  /\b429\b[^\n]{0,40}\brate[ _-]?limit/i,
  /\b429 Too Many Requests\b/i,
];

const parsedJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/**
 * OB-69c: whether any part of a Grok CLI answer says the media API rate-limited the
 * call. It walks the JSON one string level at a time, like `grokOutOfCredits`, and only
 * answers yes or no: the far-end text never leaves this function (INV-01).
 */
export function grokRateLimited(...values: unknown[]): boolean {
  const says = (value: unknown, depth: number): boolean => {
    if (depth > 6) return false;
    if (typeof value === "string") {
      if (RATE_LIMITED.some((pattern) => pattern.test(value))) return true;
      const nested = parsedJson(value.trim());
      return nested !== undefined && says(nested, depth + 1);
    }
    if (Array.isArray(value))
      return value.some((item) => says(item, depth + 1));
    if (typeof value !== "object" || value === null) return false;
    const row = value as Record<string, unknown>;
    if (row.http_status === 429 || row.http_status === "429") return true;
    return Object.values(row).some((item) => says(item, depth + 1));
  };
  for (const value of values) {
    if (typeof value !== "string") {
      if (says(value, 0)) return true;
      continue;
    }
    if (says(value, 0)) return true;
    for (const line of value.split("\n")) {
      if (says(parsedJson(line.trim()) ?? line, 0)) return true;
    }
  }
  return false;
}

export interface GrokCapabilityOptions {
  dataDir: string;
  env: Readonly<Record<string, string | undefined>>;
  /** The Grok runtime's detect, so this uses the same installed binary. */
  detect(): Promise<RuntimeInstall>;
  /**
   * OB-69d: where a pooled account's run goes; null for a direct login. Same route the
   * brain uses, so a source run and a turn reach the account the same way.
   */
  pool?(accountId: string): Promise<PoolRoute>;
  /** OB-69d: the pooled account's model prefix, or null when it is not pooled. */
  pin?(accountId: string): Promise<string | null>;
  /** Tests inject a fake CLI. */
  run?: typeof run;
  timeoutMs?: number;
}

/** OB-69c: one media call's limits; tests compress the ceiling. */
export interface GrokMediaOptions extends GrokCapabilityOptions {
  /** Tests pin the session id; production uses a fresh UUID per call. */
  sessionId?: () => string;
  mediaTimeoutMs?: Partial<Record<GrokMediaSlot, number>>;
}

/**
 * OB-69d: the child env and, when the selection pins one, the model that carries the
 * account's prefix. A pinned run asks the CLI for its own default model id once, because
 * the prefix has to go on a real model name; the pool's own choice (`"pool"`) sends none
 * and the proxy picks an account.
 */
async function poolSetup(
  options: GrokCapabilityOptions,
  installPath: string,
  input: { accountId: string; pinAccountId?: string | undefined },
): Promise<{
  env: Record<string, string>;
  model: string | null;
  home: string;
}> {
  const home = input.pinAccountId ?? input.accountId;
  const route = (await options.pool?.(home)) ?? null;
  if (route === "unavailable")
    throw new CapabilitySourceError(
      "capability_unavailable",
      "the subscription proxy that holds this Grok sign-in is off; turn it on in Settings",
    );
  let prefix: string | null = null;
  if (input.pinAccountId) {
    prefix = (await options.pin?.(input.pinAccountId)) ?? null;
    if (!prefix)
      throw new CapabilitySourceError(
        "capability_unavailable",
        "that pooled Grok account is not available",
      );
  }
  const env: Record<string, string> = {
    ...harnessEnv(options.dataDir, options.env, "grok", home),
    ...(route
      ? {
          XAI_API_KEY: route.accessKey,
          GROK_XAI_API_BASE_URL: `${route.url}/v1`,
        }
      : {}),
  };
  if (!prefix) return { env, model: null, home };
  const out = await (options.run ?? run)([installPath, "models"], env, 10_000);
  const id = out?.code === 0 ? parseGrokDefaultModel(out.stdout) : null;
  if (!id)
    throw new CapabilitySourceError(
      "capability_unavailable",
      "Grok's default model could not be read, so the account can't be pinned",
    );
  return { env, model: pinnedModel(prefix, id), home };
}

/** `grok -p --output-format json` prints one object; take the answer, never raw output. */
export function parseGrokAnswer(stdout: string): string | null {
  const parsed = (text: string): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  };
  const whole = parsed(stdout.trim());
  const candidates = [whole];
  if (!whole) {
    for (const line of stdout.split("\n")) {
      const value = parsed(line.trim());
      if (value) candidates.push(value);
    }
  }
  for (const value of candidates) {
    if (typeof value !== "object" || value === null) continue;
    const row = value as {
      is_error?: unknown;
      result?: unknown;
      text?: unknown;
    };
    if (row.is_error === true) continue;
    const answer =
      typeof row.result === "string"
        ? row.result
        : typeof row.text === "string"
          ? row.text
          : "";
    if (answer.trim() !== "") return answer;
  }
  return null;
}

export function grokCapabilityRun(options: GrokCapabilityOptions) {
  const runCli = options.run ?? run;
  const timeoutMs = options.timeoutMs ?? 60_000;
  return async (input: GrokRunInput): Promise<string> => {
    const install = await options.detect();
    if (!install.path)
      throw new CapabilitySourceError(
        "capability_unavailable",
        "Grok is not installed on this Hub",
      );
    const root = join(options.dataDir, "capability-runs");
    await mkdir(root, { recursive: true, mode: 0o700 });
    const cwd = await mkdtemp(join(root, "grok-"));
    const setup = await poolSetup(options, install.path, input);
    const prompt =
      input.slot === "x_search"
        ? [
            "Search X (Twitter) for the following query.",
            "Use the X search tool. Do not use web search or any other tool.",
            "Answer in a few sentences and include the links to the posts you found.",
            "",
            input.query,
          ].join("\n")
        : [
            "Search the web for the following query.",
            "Use the web search tool.",
            "Answer in a few sentences and include the links you used.",
            "",
            input.query,
          ].join("\n");
    const args = [
      install.path,
      // OB-69d: a pinned pooled account names its credential in the model.
      ...(setup.model ? ["-m", setup.model] : []),
      "-p",
      prompt,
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
      // One leader per capability call: a search must not share a daemon with a bot turn.
      "--leader-socket",
      join(cwd, "leader.sock"),
    ];
    try {
      const out = await runCli(args, setup.env, timeoutMs, {
        cwd,
        signal: input.signal,
      });
      if (!out) {
        if (input.signal.aborted)
          throw new CapabilitySourceError(
            "cancelled",
            "The Grok search was cancelled.",
          );
        throw new CapabilitySourceError(
          "timeout",
          "Grok did not answer in time",
        );
      }
      if (grokOutOfCredits(out.stdout))
        throw new CapabilitySourceError("grok_no_credits", NO_CREDITS);
      if (out.code !== 0)
        throw new CapabilitySourceError(
          "capability_failed",
          "Grok could not answer; sign in to Grok again",
        );
      const answer = parseGrokAnswer(out.stdout);
      if (!answer)
        throw new CapabilitySourceError(
          "capability_failed",
          "Grok returned an answer this Hub could not read",
        );
      return answer;
    } finally {
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  };
}

/**
 * OB-69c: one headless image generation through the Grok CLI.
 *
 * The run can only see the one image tool (`--tools` is the allowlist), so
 * `--always-approve` cannot approve anything else. The file is read from the private cwd
 * or from the session folder the Hub named with `--session-id`; a path the model writes
 * is a hint that must resolve inside one of those roots, and a symlink or hard link is
 * refused (`readMedia`). At most one attachment's worth of bytes is read.
 */
/**
 * Sol's review of #495: `--always-approve` is only safe while `--tools <name>` really
 * narrows the session to that one tool. A Grok release that renames the tool would make
 * `--tools` name nothing, and every tool would run unasked. So a media run only starts on a
 * Grok version this was checked against, and the deny list goes along as a second fence.
 */
export const GROK_MEDIA_TESTED_VERSION = /^1\.0\.\d+$/;

export function grokMediaRun(options: GrokMediaOptions) {
  const runCli = options.run ?? run;
  const sessionId = options.sessionId ?? (() => randomUUID());
  return async (input: GrokMediaRunInput): Promise<GrokMedia> => {
    const install = await options.detect();
    if (!install.path)
      throw new CapabilitySourceError(
        "capability_unavailable",
        "Grok is not installed on this Hub",
      );
    if (!GROK_MEDIA_TESTED_VERSION.test(install.version ?? ""))
      throw new CapabilitySourceError(
        "capability_unavailable",
        "This Grok version hasn't been checked for image generation yet. Update BokyBot, then try again.",
      );
    const root = join(options.dataDir, "capability-runs");
    await mkdir(root, { recursive: true, mode: 0o700 });
    const cwd = await mkdtemp(join(root, `grok-${input.slot}-`));
    const setup = await poolSetup(options, install.path, input);
    const id = sessionId();
    const tool = GROK_MEDIA_TOOLS[input.slot];
    const denied = DENIED.split(",")
      .filter((name) => name !== tool)
      .join(",");
    const prompt = [
      `Generate one ${input.slot} from the description below.`,
      `Use only the ${tool} tool. Do not use any other tool.`,
      "When it is saved, reply with only the saved file's path and nothing else.",
      "",
      input.prompt,
    ].join("\n");
    const args = [
      install.path,
      // OB-69d: a pinned pooled account names its credential in the model.
      ...(setup.model ? ["-m", setup.model] : []),
      "-p",
      prompt,
      "--output-format",
      "json",
      // The single-tool allowlist is what makes `--always-approve` safe here (OB-69c).
      "--tools",
      tool,
      // Everything that writes, reads or runs a command stays removed even if `--tools`
      // ever stops narrowing the session (Sol's review of #495).
      "--disallowed-tools",
      denied,
      // `dontAsk` refuses a headless approval; the tool must run unasked.
      "--always-approve",
      "--no-plan",
      "--no-subagents",
      "--no-auto-update",
      "--session-id",
      id,
      "--cwd",
      cwd,
      // One leader per capability call: media generation must not share a bot's daemon.
      "--leader-socket",
      join(cwd, "leader.sock"),
    ];
    const timeoutMs =
      options.mediaTimeoutMs?.[input.slot] ?? MEDIA_TIMEOUT_MS[input.slot];
    try {
      const out = await runCli(args, setup.env, timeoutMs, {
        cwd,
        signal: input.signal,
      });
      if (!out) {
        if (input.signal.aborted)
          throw new CapabilitySourceError(
            "cancelled",
            `The Grok ${input.slot} was cancelled.`,
          );
        throw new CapabilitySourceError(
          "timeout",
          `Grok did not make the ${input.slot} in time`,
        );
      }
      // A media tool can fail after the turn itself succeeded, with exit code 0; the
      // answer carries the upstream status. Both are checked before any file is read.
      if (grokOutOfCredits(out.stdout))
        throw new CapabilitySourceError("grok_no_credits", NO_CREDITS);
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
      const answer = parseGrokAnswer(out.stdout) ?? "";
      const session = await sessionDir(options.dataDir, setup.home, id);
      const roots = [cwd, ...(session ? [session] : [])];
      const found = await locateMedia(roots, answer);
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
      const mediaType = mediaTypeForSlot(found.bytes);
      if (!mediaType)
        throw new CapabilitySourceError(
          "capability_failed",
          `Grok's answer was not an image`,
        );
      return { bytes: found.bytes, mediaType };
    } finally {
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  };
}

/**
 * The run's own session folder: `$HOME/.grok/sessions/<workspace>/<session id>`, where
 * Grok's media tools save their files. The id is the one this call passed to
 * `--session-id`, so a previous run's file is never picked up.
 */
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
  let entries: Dirent[];
  try {
    entries = await readdir(sessions, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries.slice(0, 512)) {
    if (!entry.isDirectory()) continue;
    const candidate = join(sessions, entry.name, sessionId);
    const st = await lstat(candidate).catch(() => null);
    if (st?.isDirectory()) return candidate;
  }
  return null;
}

/** Media a run may read: the private cwd and the run's own session folder. */
type MediaFound = { bytes: Uint8Array } | "too-large" | null;

/**
 * OB-69c: find the file a media tool saved. The answer's own path is tried first; a
 * relative `images/1.jpg` resolves only inside a run root, and an absolute path outside
 * one is refused. If nothing named resolves, the roots are walked (two levels, bounded)
 * and the newest file whose magic numbers match wins.
 */
async function locateMedia(
  roots: readonly string[],
  answer: string,
): Promise<MediaFound> {
  const realRoots = (
    await Promise.all(roots.map((root) => realpath(root).catch(() => null)))
  ).filter((root): root is string => root !== null);
  if (realRoots.length === 0) return null;
  for (const token of answer.split(/[\s"'`<>()[\]{}]+/)) {
    const candidate = token.replace(/[.,;:!?]+$/, "");
    if (candidate === "" || !looksLikeMedia(candidate)) continue;
    const paths = candidate.startsWith("/")
      ? [candidate]
      : realRoots.map((root) => join(root, candidate));
    for (const path of paths) {
      const found = await readMedia(path, realRoots);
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

const MEDIA_PATH = /\.(?:png|jpe?g|webp|gif)$/i;

/** A path shaped like a generated file, never a sentence or a link. */
function looksLikeMedia(value: string): boolean {
  return (
    MEDIA_PATH.test(value) && !value.includes("://") && value.length <= 1024
  );
}

/** Bounded walk: two levels, no symlinks, at most 64 files. */
async function collect(
  dir: string,
  depth: number,
  into: { path: string; mtimeMs: number }[],
): Promise<void> {
  if (depth > 2 || into.length >= 64) return;
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries.slice(0, 256)) {
    if (into.length >= 64) return;
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      await collect(path, depth + 1, into);
      continue;
    }
    if (!entry.isFile() || !looksLikeMedia(entry.name)) continue;
    const st = await lstat(path).catch(() => null);
    if (st?.isFile()) into.push({ path, mtimeMs: st.mtimeMs });
  }
}

/**
 * The bytes of one media file, only when it is a regular file inside a run root (OB-69c):
 * the path is realpath'd and must stay under a root, the final component must not be a
 * symlink, the opened descriptor must still be inside the root, a hard link is refused,
 * the size is checked before reading, and at most one attachment's worth is read.
 */
async function readMedia(
  path: string,
  roots: readonly string[],
): Promise<MediaFound> {
  try {
    const resolved = await realpath(path);
    if (!roots.some((root) => inside(resolved, root))) return null;
    const link = await lstat(path);
    if (!link.isFile() || link.isSymbolicLink()) return null;
    if (link.size <= 0) return null;
    if (link.size > LIMITS.attachmentBytes) return "too-large";
    const handle = await open(
      resolved,
      // O_NONBLOCK: a FIFO with no writer must not hold the Hub (OB-14's rule).
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK,
    );
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.nlink !== 1 || st.size !== link.size) return null;
      // The descriptor itself must be in a root, not a path swapped after the check.
      try {
        const opened = readlinkSync(`/proc/self/fd/${handle.fd}`);
        if (!roots.some((root) => inside(opened, root))) return null;
      } catch {
        // No /proc (another OS): the realpath and lstat checks above still hold.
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
      if (read !== st.size) return null;
      return { bytes: new Uint8Array(bytes) };
    } finally {
      await handle.close().catch(() => {});
    }
  } catch {
    // A missing, unreadable or link-following path: no media from it.
    return null;
  }
}

/** Whether `path` lies inside `root`, both already absolute and resolved. */
function inside(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}${sep}`);
}

/** The attachment type the bytes prove, only when it is an image. */
function mediaTypeForSlot(bytes: Uint8Array): AttachmentMediaType | null {
  const type = attachmentMediaType(bytes);
  if (!type) return null;
  return type.startsWith("image/") ? type : null;
}
