/**
 * DF-36: Codex as a bot brain, over `codex app-server` (JSON-RPC lines on stdio, no listening
 * port). One app-server child per session; the thread id is the resume id, and Codex keeps
 * the thread in the Hub's own `CODEX_HOME` (`<dataDir>/runtimes/codex/home`), so it survives
 * a Hub restart. Everything it sends is untrusted text from a child process.
 *
 * - **Approvals** (DF-44 1): `approval_policy = "untrusted"` is retired and the pinned Codex
 *   refuses it, so the Hub sets no policy and marks the bot's folders as untrusted projects
 *   instead, Codex's own replacement. Codex then asks before every command and every file
 *   change; the thread's reported policy is checked, and anything else is refused.
 * - **Confinement** (DF-44 2): the permissions profile reads only system paths and Codex's
 *   own binary, writes only the bot's roots, and denies `/` itself. With a denied read
 *   Codex never runs a command unsandboxed (no retry outside the sandbox after a failure),
 *   and with `/` denied an approved escalation keeps the same profile instead of gaining
 *   root write (`for_approved_command`, codex-rs 0.163/0.164). The Hub also declines, before
 *   anyone is asked, any approval that names more permissions, network access, a wider root,
 *   or a second ask for one call. An approval only ever answers `accept`, never a session or
 *   policy amendment.
 * - **Fail closed:** before the first thread, a command runs in the sandbox and another tries
 *   to write outside it; a sandbox that can't start or doesn't confine refuses the session.
 * - **Billing** (Sarel 2026-10-28): Subscription is the ChatGPT login in `CODEX_HOME`; API key
 *   is the vault's OpenAI key, in the child env only, never in argv or a file.
 * - **Experimental** (DF-49): off unless the owner turns it on, then only for the Hub owner's
 *   own unshared bots, in either mode, like Claude Code.
 * - **Sandbox off** (OB-105, Sarel 2026-11-28; was DF-65's Hub-wide `runtimeSandbox`): for a
 *   bot whose sandbox mode is `host` (`SessionSpec.hostAccess`), the
 *   thread runs `danger-full-access` with no profile and no probe. The untrusted projects
 *   (every command and edit asks the Hub), the approval checks and the env exclusions stay.
 */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
} from "node:fs";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import type { BotId, HarnessView } from "@bokybot/protocol";
import { z } from "zod";
import { sanitizeUploadName } from "../attachments/store.ts";
import { hubChildEnv } from "../child-env.ts";
import type { Logger } from "../log.ts";
import { accountDirs, checkedAccountHome } from "./account-home.ts";
import { canonical } from "./approval.ts";
import {
  codexDefault,
  listedModel,
  PIN_UNCHECKED,
  pinnedBrainModel,
  poolModelCache,
} from "./cliproxy/models.ts";
import type { PoolRoute } from "./cliproxy/pool.ts";
import { HANDOFF_LEAD } from "./history.ts";
import {
  type HarnessApprovals,
  type RuntimeAdapter,
  type RuntimeApproval,
  type RuntimeEvent,
  type RuntimeInstall,
  type RuntimeModel,
  RuntimeRefused,
  type RuntimeSession,
  type RuntimeUsage,
  type SessionSpec,
  type TurnInput,
} from "./types.ts";

/** HA-01: how often a turn re-reads the bot's approvals, to stop when they get stricter. */
export const TIGHTEN_CHECK_MS = 1000;
const TIGHTENED =
  "This bot's approvals were made stricter, so Codex stopped. Send the message again to carry on under the new setting.";

/** The oldest app-server whose protocol and sandbox this adapter was checked against. */
export const CODEX_MIN_VERSION = "0.163.0";
const MAX_LINE = 8 * 1024 * 1024;
const REQUEST_MS = 30_000;
const Level = /^[a-z][a-z0-9_-]{0,31}$/;
const PROFILE = "boky";
const SANDBOX_REFUSED =
  "Codex's sandbox can't start on this Hub, so it is refused: it never runs commands unsandboxed";
const BIN_REFUSED =
  "Codex is installed inside the Hub's data folder or a protected folder, so it is refused: install it in Settings > Runtimes or outside those folders";

/** `api-key` without `apiKey`: the mode was chosen but the vault holds no key. */
export type CodexAuthMode =
  | { mode: "subscription" }
  | { mode: "api-key"; apiKey?: string };

export interface CodexProcess {
  write(line: string): void;
  readonly lines: AsyncIterable<string>;
  kill(): void;
}
export type CodexSpawn = (
  argv: string[],
  options: {
    env: Record<string, string>;
    cwd: string;
    /** One line Codex wrote to stderr; the caller logs it through the redacting logger. */
    stderr?: (line: string) => void;
  },
) => CodexProcess;

export interface CodexOptions {
  accountId?: string;
  accountExists?(id: string): boolean;
  dataDir: string;
  /** The Hub's captured environment; only `child-env.ts`'s allow-list reaches the child. */
  env: Readonly<Record<string, string | undefined>>;
  /** The verified install (DF-33's `manager.detect("codex")`). */
  detect: () => Promise<RuntimeInstall>;
  /** Read at each session: the owner may switch modes or rotate the key between runs. */
  auth(): CodexAuthMode;
  /** DF-49: the owner turned the experimental brain on. Read at each session. */
  enabled(): boolean;
  /** The bot is the Hub owner's own and shared with nobody: the only kind it may serve. */
  ownerOnly(botId: BotId): boolean;
  /** Account emails never used, whatever the mode (the work account). */
  denyAccounts?: readonly string[];
  /** OB-26: as Claude Code's: the pool's address and key, "unavailable", or null. */
  pool?(accountId: string): Promise<PoolRoute>;
  /** OB-85: tests inject the proxy's `GET /v1/models`; the Hub uses the global `fetch`. */
  poolFetch?: (url: string, init: RequestInit) => Promise<Response>;
  logger: Pick<Logger, "warn" | "addSecret" | "scrub">;
  spawn?: CodexSpawn;
}

/** OB-14: the largest generated image the Hub takes from Codex. */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/**
 * OB-47: the images of one turn as Codex `image` inputs. The pinned app-server's `UserInput`
 * image variant takes a URL (`{ type: "image", url }`), so the bytes go inline as a `data:`
 * URL: Codex never reads a file the Hub wrote, and there is nothing to clean up after the
 * turn. An image that is not one of the four raster types is named in a note instead, so the
 * model knows it was attached and is not visible.
 */
export function codexTurnImages(images: TurnInput["images"]): {
  items: { type: "image"; url: string }[];
  notes: string[];
} {
  const items: { type: "image"; url: string }[] = [];
  const notes: string[] = [];
  for (const image of images ?? []) {
    if (
      !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(
        image.mediaType,
      )
    ) {
      notes.push(
        `[An attached image "${sanitizeUploadName(image.name)}" is not a type this runtime can view.]`,
      );
      continue;
    }
    items.push({
      type: "image",
      url: `data:${image.mediaType};base64,${Buffer.from(image.bytes).toString("base64")}`,
    });
  }
  return { items, notes };
}

/**
 * The bytes of one generated image (OB-14): inline, or the file Codex saved, but only a
 * regular file inside this account's `generated_images/`, no bigger than the limit. Read at
 * once, so the image reaches the turn before its end does.
 *
 * Every check binds the file actually read (Sol, OB-14): `generated_images` itself must be a
 * real directory, not a link elsewhere; the file is opened without following a final link,
 * and the open descriptor's own path (`/proc/self/fd`) must lie inside it, so swapping an
 * ancestor for a link between check and read gains nothing; a hard-linked file is refused;
 * and at most the limit plus one byte is read from that same descriptor.
 */
export function generatedImage(
  home: string,
  item: { savedPath?: string | null | undefined; result?: string | undefined },
): Uint8Array | null {
  try {
    if (item.savedPath) {
      const dir = join(home, "generated_images");
      const link = lstatSync(dir);
      if (link.isSymbolicLink() || !link.isDirectory()) return null;
      const root = realpathSync(dir);
      if (root !== join(realpathSync(home), "generated_images")) return null;
      const fd = openSync(
        item.savedPath,
        // O_NONBLOCK: a FIFO with no writer must not hold the Hub on `open` (Sol, OB-14);
        // the regular-file check below then refuses it.
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
      );
      try {
        const opened = readlinkSync(`/proc/self/fd/${fd}`);
        if (!opened.startsWith(`${root}${sep}`)) return null;
        const st = fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1 || st.size === 0) return null;
        const buffer = Buffer.alloc(MAX_IMAGE_BYTES + 1);
        let read = 0;
        for (;;) {
          const n = readSync(fd, buffer, read, buffer.length - read, read);
          if (n === 0) break;
          read += n;
          if (read > MAX_IMAGE_BYTES) return null;
        }
        return read > 0 ? new Uint8Array(buffer.subarray(0, read)) : null;
      } finally {
        closeSync(fd);
      }
    }
    if (item.result) {
      const bytes = Buffer.from(item.result, "base64");
      return bytes.length > 0 && bytes.length <= MAX_IMAGE_BYTES
        ? new Uint8Array(bytes)
        : null;
    }
  } catch {
    /* A missing, unreadable or link-following path: no image. */
  }
  return null;
}

/** The Hub's own Codex login and threads, never the operator's `~/.codex`. */
export const codexHome = (dataDir: string) =>
  join(dataDir, "runtimes", "codex", "home");

const atLeast = (version: string, min: string) => {
  const a = version.split(".").map(Number);
  const b = min.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const delta = (a[i] ?? 0) - (b[i] ?? 0);
    if (delta) return delta > 0;
  }
  return true;
};
export const codexSupported = (version: string | undefined) =>
  !!version &&
  /^\d+\.\d+\.\d+$/.test(version) &&
  atLeast(version, CODEX_MIN_VERSION);

/** Bun child; stderr goes line by line to the caller (it may echo a key: SEC-23). */
export const codexSpawn: CodexSpawn = (argv, options) => {
  const child = Bun.spawn(argv, {
    env: options.env,
    cwd: options.cwd,
    stdin: "pipe",
    stdout: "pipe",
    stderr: options.stderr ? "pipe" : "ignore",
  });
  const lines = async function* (stream: ReadableStream<Uint8Array>) {
    const decoder = new TextDecoder();
    let buffered = "";
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
      if (buffered.length > MAX_LINE) throw new Error("codex_line_limit");
      let newline = buffered.indexOf("\n");
      while (newline >= 0) {
        yield buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf("\n");
      }
    }
  };
  const onStderr = options.stderr;
  if (onStderr && child.stderr instanceof ReadableStream)
    void (async () => {
      try {
        for await (const line of lines(child.stderr as ReadableStream))
          if (line.trim()) onStderr(line.slice(0, 2000));
      } catch {
        /* An over-long stderr line is dropped, not logged. */
      }
    })();
  return {
    write: (line) => {
      child.stdin.write(line);
      child.stdin.flush();
    },
    lines: lines(child.stdout),
    kill: () => child.kill("SIGKILL"),
  };
};

const Message = z.object({
  id: z.union([z.number(), z.string().max(256)]).optional(),
  method: z.string().max(200).optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
type Handler = (method: string, params: unknown) => Promise<unknown>;

/** A JSON-RPC peer over the child's lines; Codex omits the `jsonrpc` field. */
function connect(
  proc: CodexProcess,
  onRequest: Handler,
  onNotify: (method: string, params: unknown) => void,
) {
  let next = 0;
  let closed = false;
  const closers = new Set<() => void>();
  const pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  const send = (message: unknown) => {
    if (!closed) proc.write(`${JSON.stringify(message)}\n`);
  };
  void (async () => {
    try {
      for await (const line of proc.lines) {
        let message: z.infer<typeof Message>;
        try {
          message = Message.parse(JSON.parse(line));
        } catch {
          continue;
        }
        const { id, method } = message;
        if (method !== undefined && id !== undefined)
          void onRequest(method, message.params).then(
            (result) => send({ id, result }),
            () => send({ id, error: { code: -32601, message: "declined" } }),
          );
        else if (method !== undefined) onNotify(method, message.params);
        else if (typeof id === "number") {
          const waiter = pending.get(id);
          pending.delete(id);
          if (message.error !== undefined)
            waiter?.reject(new Error("codex_error"));
          else waiter?.resolve(message.result);
        }
      }
    } catch {
      /* A broken stream ends the peer like an exit does. */
    } finally {
      closed = true;
      for (const waiter of pending.values())
        waiter.reject(new Error("codex_exited"));
      pending.clear();
      for (const close of closers) close();
    }
  })();
  return {
    get closed() {
      return closed;
    },
    onClose: (fn: () => void) => closers.add(fn),
    notify: (method: string, params?: unknown) =>
      send({ method, ...(params === undefined ? {} : { params }) }),
    request(method: string, params: unknown = {}, ms = REQUEST_MS) {
      if (closed) return Promise.reject(new Error("codex_exited"));
      const id = ++next;
      return new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("codex_timeout"));
        }, ms);
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
        send({ id, method, params });
      });
    },
  };
}
type Rpc = ReturnType<typeof connect>;

/** A value as TOML, for `-c key=value`: strings are JSON-quoted, which TOML reads alike. */
const toml = (value: unknown): string =>
  typeof value === "string"
    ? JSON.stringify(value)
    : typeof value === "boolean"
      ? String(value)
      : Array.isArray(value)
        ? `[${value.map(toml).join(",")}]`
        : `{${Object.entries(value as Record<string, unknown>)
            .map(([k, v]) => `${JSON.stringify(k)}=${toml(v)}`)
            .join(",")}}`;
/** OB-26: the variable holding the pool's access key in a pooled Codex child. */
export const POOL_KEY_ENV = "BOKY_POOL_API_KEY";
const overrides = (config: Record<string, unknown>) =>
  Object.entries(config).flatMap(([k, v]) => ["-c", `${k}=${toml(v)}`]);

/** OB-26: the provider a pooled account's turns go to, as `-c` overrides. */
export const codexPoolConfig = (route: PoolRoute): Record<string, unknown> =>
  route && route !== "unavailable"
    ? {
        model_provider: "cliproxy",
        "model_providers.cliproxy.name": "BokyBot pool",
        "model_providers.cliproxy.base_url": `${route.url}/v1`,
        "model_providers.cliproxy.wire_api": "responses",
        "model_providers.cliproxy.requires_openai_auth": false,
        "model_providers.cliproxy.env_key": POOL_KEY_ENV,
      }
    : {};
/** The same, as `codex` arguments (the approval judge's one-shot `exec`). */
export const codexPoolArgs = (route: PoolRoute): string[] =>
  overrides(codexPoolConfig(route));

const Account = z.object({
  account: z
    .object({ type: z.string(), email: z.string().max(320).nullish() })
    .nullable(),
});
/** What Codex says it applied to a thread: checked, never assumed (DF-44). */
const ThreadResult = z.object({
  thread: z.object({ id: z.string().max(256) }),
  approvalPolicy: z.unknown(),
  approvalsReviewer: z.string().max(64).optional(),
  sandbox: z.object({ type: z.string().max(64) }),
  activePermissionProfile: z.object({ id: z.string().max(256) }).nullish(),
});
const TurnResult = z.object({ turn: z.object({ id: z.string().max(256) }) });
const CommandExec = z.object({
  exitCode: z.number(),
  stdout: z.string().max(MAX_LINE).optional(),
  stderr: z.string().max(MAX_LINE).optional(),
});
const Models = z.object({
  data: z
    .array(
      z.object({
        model: z.string().min(1).max(128),
        displayName: z.string().max(128).optional(),
        hidden: z.boolean().optional(),
        // OB-85: the model Codex itself would use when a brain names none.
        isDefault: z.boolean().optional(),
        supportedReasoningEfforts: z
          .array(z.object({ reasoningEffort: z.string() }))
          .max(16)
          .default([]),
      }),
    )
    .max(256),
  nextCursor: z.string().max(1024).nullish(),
});
const Window = z
  .object({
    usedPercent: z.number().min(0),
    windowDurationMins: z.number().int().positive().nullish(),
    resetsAt: z.number().int().nonnegative().nullish(),
  })
  .nullish();
const Snapshot = z.object({
  primary: Window,
  secondary: Window,
  rateLimitReachedType: z.string().max(64).nullish(),
});
const RateLimits = z.object({ rateLimits: Snapshot });
const Item = z.object({
  id: z.string().max(256),
  type: z.string(),
  command: z.string().max(65536).optional(),
  cwd: z.string().max(4096).optional(),
  status: z.string().optional(),
  exitCode: z.number().nullish(),
  aggregatedOutput: z.string().nullish(),
  changes: z
    .array(
      z.object({
        path: z.string().max(4096),
        kind: z.object({
          type: z.string().max(32),
          move_path: z.string().max(4096).nullish(),
        }),
        diff: z.string().nullish(),
      }),
    )
    .max(1024)
    .optional(),
});
const ItemEvent = z.object({ threadId: z.string(), item: Item });
/** Any item's boundary; an agent message's `text` is whole once it completes. */
const Boundary = z.object({
  threadId: z.string(),
  item: z.object({
    id: z.string().max(256),
    type: z.string(),
    text: z.string().optional().catch(undefined),
    phase: z.string().nullish().catch(undefined),
  }),
});
/** OB-14: Codex's generated image, saved under its home's `generated_images/`. */
const GeneratedImage = z.object({
  threadId: z.string(),
  item: z.object({
    type: z.literal("imageGeneration"),
    savedPath: z.string().max(4096).nullish(),
    result: z
      .string()
      .max(MAX_IMAGE_BYTES * 2)
      .optional(),
  }),
});
const Delta = z.object({
  threadId: z.string(),
  itemId: z.string().max(256).optional(),
  delta: z.string(),
});
const TokenUsage = z.object({
  threadId: z.string(),
  tokenUsage: z.object({
    total: z.object({ totalTokens: z.number() }),
    last: z.object({
      inputTokens: z.number().int().nonnegative(),
      cachedInputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
    }),
  }),
});
const TurnCompleted = z.object({
  threadId: z.string(),
  turn: z.object({ status: z.string() }),
});
const CommandApproval = z.object({
  threadId: z.string(),
  itemId: z.string().max(256),
  approvalId: z.string().max(256).nullish(),
  kind: z.string().optional(),
  command: z.string().max(65536).nullish(),
  cwd: z.string().max(4096).nullish(),
  reason: z.string().nullish(),
  // Any of these asks for more than the profile: never granted (DF-44 2).
  additionalPermissions: z.unknown().optional(),
  networkApprovalContext: z.unknown().optional(),
  proposedNetworkPolicyAmendments: z.array(z.unknown()).nullish(),
});
const FileApproval = z.object({
  threadId: z.string(),
  itemId: z.string().max(256),
  reason: z.string().nullish(),
  grantRoot: z.string().nullish(),
});

const windowName = (mins: number | null | undefined) =>
  mins === 300
    ? "5-hour"
    : mins === 10080
      ? "weekly"
      : mins
        ? `${mins}-minute`
        : "window";
const windowsOf = (snapshot: z.infer<typeof Snapshot>) =>
  [snapshot.primary, snapshot.secondary].flatMap((w) =>
    w
      ? [
          {
            name: windowName(w.windowDurationMins),
            usedPercent: Math.min(100, w.usedPercent),
            // Codex reports seconds; the Hub keeps milliseconds.
            ...(w.resetsAt ? { resetsAt: w.resetsAt * 1000 } : {}),
          },
        ]
      : [],
  );
/** INV-13: the approver sees the edit itself. A long diff is cut but keeps its full hash, so
 * two different edits never ask with the same arguments. */
const DIFF_SHOWN = 8192;
const shownDiff = (diff: string) =>
  diff.length <= DIFF_SHOWN
    ? diff
    : `${diff.slice(0, DIFF_SHOWN)}\n… [${diff.length - DIFF_SHOWN} more chars, sha256 ${new Bun.CryptoHasher("sha256").update(diff).digest("hex")}]`;
const inside = (path: string, root: string) => {
  const diff = relative(root, path);
  return diff === "" || (!diff.startsWith("..") && !isAbsolute(diff));
};
const present = (value: unknown) =>
  value !== undefined &&
  value !== null &&
  !(Array.isArray(value) && value.length === 0);

/**
 * OB-98: `path` denied, except the subtrees in `keep` inside it. A deny that holds none is
 * itself; one that holds some is replaced by denies on each entry beside the way down to
 * them, so no deny sits above a kept path. Links and files are denied by name, never
 * followed; a folder that can't be listed is denied whole.
 */
async function denyAround(
  path: string,
  keep: readonly string[],
): Promise<string[]> {
  if (keep.some((k) => k === path)) return [];
  if (!keep.some((k) => inside(k, path))) return [path];
  const entries = await readdir(path, { withFileTypes: true }).catch(
    () => null,
  );
  if (!entries) return [path];
  const out: string[] = [];
  for (const entry of entries) {
    const child = join(path, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink())
      out.push(...(await denyAround(child, keep)));
    else if (!keep.includes(child)) out.push(child);
  }
  return out;
}

/** What a session's app-server is started with: one config for its threads and its probe. */
async function sessionConfig(
  bin: string,
  dataDir: string,
  spec: SessionSpec,
  sandboxed = true,
): Promise<Record<string, unknown>> {
  // INV-07: reads are restricted, so `/tmp`, `$TMPDIR` and the Hub data dir are out of reach.
  // Only the binary itself is readable, never its folder: a system binary at `/data/codex`
  // must not open the data dir beside it (DF-36 review 2).
  const exe = await canonical(bin).catch(() => bin);
  const data = await canonical(resolve(dataDir)).catch(() => resolve(dataDir));
  // The real sandbox masks an explicit deny even under a deeper read, so a deny over the
  // binary stops its helper (`bwrap: execvp … Permission denied`, codex 0.163). Such a deny
  // is left out and `/`'s deny covers it; that is only safe for the managed install, whose
  // folder holds the binary and its install record.
  const real = await Promise.all(
    spec.sandbox.deny.map((path) => canonical(path).catch(() => path)),
  );
  const over = new Set(
    spec.sandbox.deny.flatMap((path, i) =>
      inside(exe, path) || inside(exe, real[i] ?? path)
        ? [path, real[i] ?? path]
        : [],
    ),
  );
  const versionDir = dirname(exe);
  const managed =
    basename(exe) === "codex" &&
    /^\d+\.\d+\.\d+$/.test(basename(versionDir)) &&
    dirname(versionDir) === join(data, "runtimes", "codex");
  if ((over.size > 0 || inside(exe, data)) && !managed)
    throw new RuntimeRefused(BIN_REFUSED);
  const filesystem: Record<string, string> = {
    // DF-44: a denied `/` keeps every escalation inside this profile (see the header).
    "/": "deny",
    ":minimal": "read",
    [exe]: "read",
  };
  // The deepest entry wins, so a root inside the denied data dir (the bot's workspace) is
  // still writable, and a protected path inside a root is still denied. A root over a
  // protected path left out above would open it, so that refuses too.
  for (const root of spec.sandbox.writableRoots) {
    if ([...over].some((path) => inside(path, root)))
      throw new RuntimeRefused(BIN_REFUSED);
    filesystem[root] = "write";
  }
  // OB-98 (Sol, #565): the real sandbox masks an explicit deny even under a deeper read, so a
  // deny above the rules folder (the data dir's) would hide the cwd and its AGENTS.md. Such
  // a deny is split instead: everything beside the path down to the rules folder (and the
  // workspace or binary inside it) is denied by name, and `/`'s deny covers the rest.
  const readOnly = spec.sandbox.readOnly ?? [];
  const keep = [...readOnly, ...spec.sandbox.writableRoots, exe];
  for (const path of spec.sandbox.deny) {
    // OB-105: bubblewrap mounts its own `/dev` (null, zero, urandom, tty and the like, never
    // a disk), so a deny over it removes no real device, only `/dev/null` and its siblings:
    // `2>/dev/null` and every tool that discards output into it would fail.
    if (over.has(path) || path === "/dev") continue;
    for (const denied of await denyAround(path, keep))
      filesystem[denied] = "deny";
  }
  // The rules folder is read, never written, and a root never covers it (`runtimeSandbox`
  // drops one that does).
  for (const path of readOnly) filesystem[path] = "read";
  // Codex's replacement for the retired `untrusted` policy: every command and edit asks.
  const projects: Record<string, { trust_level: string }> = {};
  for (const path of [spec.cwd, ...spec.roots])
    projects[path] = { trust_level: "untrusted" };
  return {
    // DF-65: off, no profile, so the thread's `danger-full-access` is what applies.
    ...(sandboxed
      ? {
          default_permissions: PROFILE,
          [`permissions.${PROFILE}.filesystem`]: filesystem,
        }
      : {}),
    projects,
    // OB-98: the cwd is the project root, so Codex loads the rules folder's AGENTS.md and
    // none from a checkout the data dir may sit in (no `.git` walk; checked on 0.164/0.171).
    project_root_markers: [],
    // INV-07: a native command never sees the API key or any other credential, and no
    // login-shell snapshot can bring one back.
    shell_environment_policy: {
      inherit: "all",
      ignore_default_excludes: false,
      exclude: ["OPENAI_*", "CODEX_*", "*KEY*", "*SECRET*", "*TOKEN*"],
    },
    "features.shell_snapshot": false,
  };
}

/**
 * The Hub's applied-settings check on `thread/start` and `thread/resume` (DF-44 1). Full
 * access passes only when the owner turned the sandbox off (DF-65); codex 0.163 reports it
 * with no active profile.
 */
const applied = (
  result: z.infer<typeof ThreadResult>,
  sandboxed: boolean,
  approvals: HarnessApprovals,
) =>
  (approvals === "auto"
    ? result.approvalPolicy === "on-request" &&
      result.approvalsReviewer === "auto_review"
    : approvals === "yolo"
      ? result.approvalPolicy === "never"
      : result.approvalPolicy === "untrusted" &&
        result.approvalsReviewer === "user") &&
  (sandboxed
    ? (result.sandbox.type === "workspaceWrite" ||
        result.sandbox.type === "readOnly") &&
      (result.activePermissionProfile?.id ?? PROFILE) === PROFILE
    : result.sandbox.type === "dangerFullAccess" &&
      [undefined, ":danger-full-access"].includes(
        result.activePermissionProfile?.id,
      ));

export function codexRuntime(options: CodexOptions): RuntimeAdapter {
  const spawn = options.spawn ?? codexSpawn;
  const home = accountDirs(options.dataDir, "codex", options.accountId).home;
  const denied = new Set(options.denyAccounts?.map((a) => a.toLowerCase()));
  const windows = new Map<string, RuntimeUsage["windows"][number]>();
  /** Built fresh per child from the allow-list: an OpenAI credential the Hub was started
   * with never reaches Codex, and the vault key does only in API-key mode. */
  const childEnv = (auth: CodexAuthMode, route: PoolRoute) => ({
    ...hubChildEnv(options.env),
    HOME: home,
    CODEX_HOME: home,
    ...(auth.mode === "api-key" && auth.apiKey
      ? { OPENAI_API_KEY: auth.apiKey }
      : {}),
    // OB-26: the pool's key. The name matches Codex's default shell-env excludes (*KEY*),
    // so commands Codex runs never see it.
    ...(route && route !== "unavailable"
      ? { [POOL_KEY_ENV]: route.accessKey }
      : {}),
  });
  async function install() {
    const found = await options.detect();
    if (found.status === "missing" || !found.path)
      throw new RuntimeRefused("Codex is not installed");
    if (!codexSupported(found.version))
      throw new RuntimeRefused(
        `this Codex version is too old: ${CODEX_MIN_VERSION} or newer is required; update it in Settings > Runtimes`,
      );
    return found.path;
  }
  /** OB-85: the pool's model list per account, read once for this adapter's life. */
  const poolModels = poolModelCache({
    ...(options.poolFetch ? { fetch: options.poolFetch } : {}),
  });
  /** OB-85: the model Codex itself would use when a brain names none. */
  async function codexDefaultModel(rpc: Rpc): Promise<string | undefined> {
    try {
      const list = Models.parse(await rpc.request("model/list", {}));
      return list.data.find((m) => m.isDefault === true && !m.hidden)?.model;
    } catch {
      return undefined;
    }
  }
  /** OB-85: a model from the brain or a live change, on this account and no other. */
  function sendable(pin: string | null, model: string): string {
    try {
      return pinnedBrainModel(pin, model);
    } catch {
      throw new RuntimeRefused("this model name can't be used");
    }
  }
  /**
   * OB-85: the model a session names. A pinned brain sends its own prefix on whatever it uses,
   * so the proxy can only pick that credential; with no model named, Codex's own default is
   * taken from its list, or the newest chat model the account serves. When that list can't be
   * read, only a pool with one account may fall back to a plain name, which can still reach
   * no other login.
   */
  async function sessionModel(
    route: PoolRoute,
    rpc: Rpc,
    requested: string | undefined,
  ): Promise<string | undefined> {
    const pin = route !== null && route !== "unavailable" ? route.prefix : null;
    if (requested) return sendable(pin, requested);
    if (route === null || route === "unavailable" || !pin) return undefined;
    const ids = await poolModels({
      url: route.url,
      accessKey: route.accessKey,
      prefix: pin,
    });
    // Sol's review of #510: never unpinned, even with one account left (see Claude Code's
    // pinnedEnv): a list that can't be read or names nothing of this account refuses.
    if (!ids) throw new RuntimeRefused(PIN_UNCHECKED);
    const own = await codexDefaultModel(rpc);
    const chosen = own && ids.includes(own) ? own : codexDefault(ids);
    if (!chosen) throw new RuntimeRefused(PIN_UNCHECKED);
    return `${pin}/${chosen}`;
  }
  async function start(
    bin: string,
    auth: CodexAuthMode,
    cwd: string,
    config: Record<string, unknown>,
    onRequest: Handler,
    onNotify: (method: string, params: unknown) => void = () => {},
  ) {
    await mkdir(home, { recursive: true, mode: 0o700 });
    const forced = auth.mode === "api-key" ? "api" : "chatgpt";
    // API-key mode never goes through the pool: the key is billed on its own.
    const route: PoolRoute =
      auth.mode === "subscription"
        ? ((await options.pool?.(options.accountId ?? "default")) ?? null)
        : null;
    if (route === "unavailable")
      throw new RuntimeRefused(
        "This account's subscription is in the Hub's pool, which isn't running yet; try again in a moment",
      );
    const proc = spawn(
      [
        bin,
        ...overrides({
          forced_login_method: forced,
          ...config,
          ...codexPoolConfig(route),
        }),
        "app-server",
      ],
      {
        env: childEnv(auth, route),
        cwd,
        stderr: (text) =>
          options.logger.warn("codex wrote to stderr", { text }),
      },
    );
    const rpc = connect(proc, onRequest, onNotify);
    try {
      await rpc.request("initialize", {
        clientInfo: { name: "bokybot", title: "BokyBot Hub", version: "1" },
        // DF-44: the experimental fields include `additionalPermissions`; without them an
        // approval that widens the sandbox would look like a plain one.
        capabilities: { experimentalApi: true },
      });
      rpc.notify("initialized");
      return { rpc, proc, pooled: route !== null, route };
    } catch (error) {
      proc.kill();
      throw error;
    }
  }
  async function oneShot<T>(fn: (rpc: Rpc) => Promise<T>): Promise<T> {
    if (options.accountId && options.accountId !== "default")
      await checkedAccountHome(options.dataDir, "codex", options.accountId);
    const bin = await install();
    const { rpc, proc } = await start(
      bin,
      options.auth(),
      home,
      {},
      async () => {
        throw new Error("declined");
      },
    );
    try {
      return await fn(rpc);
    } finally {
      proc.kill();
    }
  }
  const account = async (rpc: Rpc) =>
    Account.parse(await rpc.request("account/read", {})).account;

  return {
    id: "codex",
    detect: options.detect,
    async authStatus() {
      try {
        const found = await oneShot(account);
        if (!found) return { status: "signed-out" };
        return {
          status: "signed-in",
          ...(found.type === "chatgpt" && found.email
            ? { account: found.email }
            : {}),
        };
      } catch {
        return { status: "unknown" };
      }
    },
    async *signIn() {
      yield { kind: "error", message: "sign in from Settings > Runtimes" };
    },
    async models(accountId = options.accountId ?? "default") {
      if (accountId !== (options.accountId ?? "default"))
        return codexRuntime({
          ...options,
          accountId,
          auth: () => ({ mode: "subscription" }),
        }).models();
      return oneShot(async (rpc) => {
        const out: RuntimeModel[] = [];
        const seen = new Set<string>();
        let cursor: string | null | undefined;
        for (let page = 0; page < 8; page++) {
          const list = Models.parse(
            await rpc.request("model/list", cursor ? { cursor } : {}),
          );
          for (const m of list.data) {
            // OB-85: the picker shows the plain name; a pooled brain adds its own prefix.
            const id = listedModel(m.model);
            if (m.hidden || !id || seen.has(id)) continue;
            seen.add(id);
            out.push({
              id,
              ...(m.displayName ? { label: m.displayName } : {}),
              // Codex lists each model's efforts lowest first (DF-21).
              reasoning: m.supportedReasoningEfforts
                .map((e) => e.reasoningEffort)
                .filter((e) => Level.test(e)),
            });
          }
          cursor = list.nextCursor;
          if (!cursor) break;
        }
        return out;
      });
    },
    async usage(): Promise<RuntimeUsage | null> {
      if (windows.size) return { windows: [...windows.values()] };
      try {
        const { rateLimits } = RateLimits.parse(
          await oneShot((rpc) => rpc.request("account/rateLimits/read", {})),
        );
        const found = windowsOf(rateLimits);
        return found.length ? { windows: found } : null;
      } catch {
        return null;
      }
    },
    openSession: (spec) => openSession(spec),
  };

  async function openSession(spec: SessionSpec): Promise<RuntimeSession> {
    const accountId = spec.accountId ?? "default";
    accountDirs(options.dataDir, "codex", accountId);
    if (
      (options.accountExists && !options.accountExists(accountId)) ||
      (accountId !== "default" && !options.accountExists)
    )
      throw new RuntimeRefused("This account is not ready: account not found");
    if (accountId !== "default") {
      try {
        await checkedAccountHome(options.dataDir, "codex", accountId);
      } catch {
        throw new RuntimeRefused(
          "This account is not ready: account home unavailable",
        );
      }
    }
    if (accountId !== (options.accountId ?? "default"))
      return codexRuntime({
        ...options,
        accountId,
        auth: () => ({ mode: "subscription" }),
      }).openSession(spec);

    if (!options.enabled())
      throw new RuntimeRefused(
        "Codex is an experimental brain and is off on this Hub; the Hub admin can turn it on",
      );
    // A subscription login may not serve another Hub user (Sarel 2026-10-28), and the brain
    // is experimental: only the Hub owner's own unshared bots, in either mode.
    if (spec.ownerOnly !== true || !options.ownerOnly(spec.botId))
      throw new RuntimeRefused(
        "Codex is experimental and serves only the Hub owner's own bots, not one owned by or shared with another user",
      );
    const auth = options.auth();
    if (auth.mode === "api-key" && !auth.apiKey)
      throw new RuntimeRefused("API-key mode has no OpenAI key in the vault");
    const bin = await install();
    const sandboxed = spec.hostAccess !== true;
    // HA-01: the bot's approvals pick Codex's own: Auto is `on-request` with Codex's
    // `auto_review` reviewer, Yolo is `never`, and the Hub's (Cautious) is the untrusted
    // projects below, where every command and edit asks the Hub. The sandbox profile is the
    // same in all three, and with `/` denied an escalation Codex's reviewer approves still
    // stays inside it.
    //
    // On the host (no OS sandbox) Codex keeps asking the Hub about every command and edit,
    // whatever the bot's approvals: there the Hub's sandbox check (protected paths, edits
    // outside the bot's folders) is the only one left, and in Auto or Yolo the Hub runs each
    // call that passes it without asking anyone (Sol, HA-01 review).
    const approvals = sandboxed ? (spec.approvals?.() ?? "hub") : "hub";
    const nativeApprovals =
      approvals === "auto"
        ? { approvalPolicy: "on-request", approvalsReviewer: "auto_review" }
        : approvals === "yolo"
          ? { approvalPolicy: "never" }
          : {};
    /**
     * HA-01 (Sol): the thread's approvals are fixed at start, and Codex runs a command it
     * allows without asking the Hub. A bot made stricter mid-run (Yolo to Auto, either to
     * Cautious) stops the turn instead; the next run opens under the new setting.
     */
    const STRICTER = { yolo: 0, auto: 1, hub: 2 } as const;
    const tightened = () =>
      STRICTER[spec.approvals?.() ?? "hub"] > STRICTER[approvals];
    if (!sandboxed)
      options.logger.warn(
        "the bot runs on the host, so its sandbox is off: codex runs with danger-full-access",
        { runtimeId: "codex", botId: spec.botId },
      );
    const release =
      auth.mode === "api-key" && auth.apiKey
        ? options.logger.addSecret(auth.apiKey)
        : undefined;
    let threadId: string | undefined;
    /** DF-39: what a new thread's first turn carries, as data; sent once. */
    let handoff = "";
    let model = spec.model;
    /** OB-85: the account's pin, once the route is known, for a live model change. */
    let sessionPin: string | null = null;
    let reasoning = spec.reasoning;
    let listener: ((method: string, params: unknown) => void) | undefined;
    let wake: (() => void) | undefined;
    const fileChanges = new Map<
      string,
      NonNullable<z.infer<typeof Item>["changes"]>
    >();
    /** Calls already asked about: a second ask is a retry with more authority. */
    const asked = new Set<string>();
    const roots = spec.sandbox.writableRoots;
    // HA-01: in Auto, a request that still reaches the Hub is Codex asking for a person.
    const ask = async (req: RuntimeApproval) =>
      (await spec
        .approve(approvals === "auto" ? { ...req, ask: "person" } : req)
        .catch(() => "deny" as const)) === "allow"
        ? "accept"
        : "decline";
    const onRequest: Handler = async (method, params) => {
      if (method === "item/commandExecution/requestApproval") {
        const p = CommandApproval.safeParse(params);
        if (
          !p.success ||
          p.data.threadId !== threadId ||
          (p.data.kind ?? "command") !== "command" ||
          !p.data.command ||
          present(p.data.additionalPermissions) ||
          present(p.data.networkApprovalContext) ||
          present(p.data.proposedNetworkPolicyAmendments)
        )
          return { decision: "decline" };
        const key = `${p.data.itemId}\n${p.data.approvalId ?? ""}`;
        if (asked.has(key)) return { decision: "decline" };
        asked.add(key);
        return {
          decision: await ask({
            tool: "shell",
            args: {
              command: p.data.command,
              ...(p.data.cwd ? { cwd: p.data.cwd } : {}),
            },
            risk: "exec",
            ...(p.data.reason ? { summary: p.data.reason } : {}),
          }),
        };
      }
      if (method === "item/fileChange/requestApproval") {
        const p = FileApproval.safeParse(params);
        const changes = p.success ? fileChanges.get(p.data.itemId) : undefined;
        // A wider root, or a write outside the bot's roots, is refused before anyone is asked.
        if (!p.success || p.data.threadId !== threadId || p.data.grantRoot)
          return { decision: "decline" };
        if (!changes?.length || asked.has(p.data.itemId))
          return { decision: "decline" };
        asked.add(p.data.itemId);
        for (const c of changes)
          for (const path of [c.path, c.kind.move_path])
            if (path) {
              const real = await canonical(resolve(spec.cwd, path)).catch(
                () => null,
              );
              if (!real || !roots.some((r) => inside(real, r)))
                return { decision: "decline" };
            }
        return {
          decision: await ask({
            tool: "apply_patch",
            args: {
              changes: changes.map((c) => ({
                path: c.path,
                kind: c.kind.type,
                ...(c.kind.move_path ? { move_path: c.kind.move_path } : {}),
                ...(c.diff ? { diff: shownDiff(c.diff) } : {}),
              })),
            },
            risk: "write",
            ...(p.data.reason ? { summary: p.data.reason } : {}),
          }),
        };
      }
      // More permissions, user input, elicitations, legacy approvals: never granted here.
      throw new Error("declined");
    };
    let session: Awaited<ReturnType<typeof start>>;
    try {
      session = await start(
        bin,
        auth,
        spec.cwd,
        await sessionConfig(bin, options.dataDir, spec, sandboxed),
        onRequest,
        (method, params) => listener?.(method, params),
      );
    } catch (error) {
      release?.();
      if (error instanceof RuntimeRefused) throw error;
      throw new RuntimeRefused("Codex did not start");
    }
    const { rpc, proc } = session;
    rpc.onClose(() => wake?.());
    const refuse = (message: string): never => {
      throw new RuntimeRefused(message);
    };
    try {
      const found = await account(rpc).catch(() =>
        refuse("Codex did not start"),
      );
      const email = found?.email?.toLowerCase();
      if (email && denied.has(email))
        refuse("this Codex account is refused on this Hub");
      // A key login left in CODEX_HOME would silently switch billing, and the other way.
      // A pooled account has no login here at all: the proxy holds it (OB-26).
      if (
        auth.mode === "subscription" &&
        !session.pooled &&
        found?.type !== "chatgpt"
      )
        refuse(
          "Codex is not signed in with ChatGPT; sign in from Settings > Runtimes, or switch Codex to API-key mode",
        );
      if (auth.mode === "api-key" && found?.type === "chatgpt")
        refuse(
          "Codex is signed in with ChatGPT but this Hub uses it in API-key mode; sign out in Settings > Runtimes",
        );
      if (sandboxed)
        await sandboxProbe(rpc, spec.cwd, spec.sandbox.readOnly ?? []);
      // OB-85: a brain for one pooled account names that account on every request.
      sessionPin = session.route ? session.route.prefix : null;
      model = await sessionModel(session.route, rpc, spec.model);
      const mcp = spec.mcp.stdio();
      const thread = {
        ...nativeApprovals,
        ...(model ? { model } : {}),
        ...(sandboxed ? {} : { sandbox: "danger-full-access" }),
        // OB-98: the rules are the cwd's AGENTS.md, which Codex loads itself.
        cwd: spec.cwd,
        // The run token is in this env: a config value, never an argument.
        // DF-64: without `approve` Codex elicits before every Hub tool call, which
        // `onRequest` declines. Skipping that prompt is safe for this server only: each
        // tool_call goes through the Hub's runCall, whose policy, approval card and audit
        // are the gate. Every other server's elicitation is still declined.
        config: {
          mcp_servers: {
            hub: {
              command: mcp.command,
              args: mcp.args,
              env: mcp.env,
              default_tools_approval_mode: "approve",
            },
          },
        },
      };
      let result: z.infer<typeof ThreadResult> | undefined;
      if (spec.resumeId)
        result = await rpc
          .request("thread/resume", { threadId: spec.resumeId, ...thread })
          .then((r) => ThreadResult.parse(r))
          .catch(() => undefined);
      // DF-39: a thread that could not be resumed starts over from the conversation so far.
      if (!result && spec.handoff) handoff = spec.handoff;
      result ??= ThreadResult.parse(await rpc.request("thread/start", thread));
      if (!applied(result, sandboxed, approvals))
        refuse(
          "Codex did not apply the Hub's approval settings, so it is refused",
        );
      threadId = result.thread.id;
    } catch (error) {
      proc.kill();
      release?.();
      if (error instanceof RuntimeRefused) throw error;
      throw new RuntimeRefused("Codex did not start");
    }
    return {
      get resumeId() {
        return threadId;
      },
      async *turn(input, signal) {
        const queue: RuntimeEvent[] = [];
        let finished = false;
        let usageTotal = -1;
        const push = (event: RuntimeEvent) => {
          queue.push(event);
          wake?.();
        };
        // DF-36, INV-06: every agent message is held whole by its item id. Only the turn's
        // answer becomes reply text: the one Codex marks `final_answer`, else its last. The
        // commentary before it (progress around a Hub MCP call, which raises no event here,
        // so the loop can't tell it from the answer) is narration for the trace.
        const streamed = new Map<string, string>();
        let latest: string | undefined;
        let final: string | undefined;
        const narrate = (text: string | undefined) => {
          if (text?.trim()) push({ type: "narration", text });
        };
        const started = new Set<string>();
        const call = (item: z.infer<typeof Item>) => {
          if (started.has(item.id)) return;
          started.add(item.id);
          if (item.type === "commandExecution")
            push({
              type: "tool_call",
              id: item.id,
              tool: "shell",
              args: {
                command: item.command ?? "",
                ...(item.cwd ? { cwd: item.cwd } : {}),
              },
              risk: "exec",
            });
          else
            push({
              type: "tool_call",
              id: item.id,
              tool: "apply_patch",
              args: {
                changes: (item.changes ?? []).map((c) => ({
                  path: c.path,
                  kind: c.kind.type,
                })),
              },
              risk: "write",
            });
        };
        listener = (method, params) => {
          if (method === "item/agentMessage/delta") {
            const p = Delta.safeParse(params);
            if (!p.success || p.data.threadId !== threadId) return;
            const id = p.data.itemId ?? "";
            streamed.set(id, (streamed.get(id) ?? "") + p.data.delta);
          } else if (method === "item/reasoning/summaryTextDelta") {
            const p = Delta.safeParse(params);
            if (p.success && p.data.threadId === threadId)
              push({ type: "reasoning", text: p.data.delta });
          } else if (method === "item/started" || method === "item/completed") {
            const b = Boundary.safeParse(params);
            if (!b.success || b.data.threadId !== threadId) return;
            const { item: seen } = b.data;
            // Anything after a message (a tool, more thinking, another message): it was
            // not the answer.
            if (method === "item/started" && seen.type !== "userMessage") {
              narrate(latest);
              latest = undefined;
            }
            // OB-14: an image Codex generated goes to the chat as an attachment.
            if (seen.type === "imageGeneration") {
              if (method !== "item/completed") return;
              const g = GeneratedImage.safeParse(params);
              const bytes = g.success
                ? generatedImage(home, g.data.item)
                : null;
              if (bytes) push({ type: "image", bytes });
              return;
            }
            if (seen.type === "agentMessage") {
              if (method !== "item/completed") return;
              const text = seen.text || streamed.get(seen.id) || "";
              streamed.delete(seen.id);
              if (seen.phase === "commentary") narrate(text);
              else if (seen.phase === "final_answer") {
                narrate(final);
                final = text;
              } else {
                narrate(latest);
                latest = text;
              }
              return;
            }
            const p = ItemEvent.safeParse(params);
            if (!p.success || p.data.threadId !== threadId) return;
            const item = p.data.item;
            // Hub MCP tools are traced by the Hub's own bridge, not twice here.
            if (item.type !== "commandExecution" && item.type !== "fileChange")
              return;
            if (method === "item/started") stopIfTightened();
            if (item.changes) fileChanges.set(item.id, item.changes);
            call(item);
            if (method === "item/completed")
              push({
                type: "tool_result",
                id: item.id,
                status:
                  item.status === "declined"
                    ? "denied"
                    : item.status === "completed" && (item.exitCode ?? 0) === 0
                      ? "ok"
                      : "error",
                output:
                  item.type === "commandExecution"
                    ? (item.aggregatedOutput ?? "")
                    : (item.changes ?? [])
                        .map((c) => `${c.kind.type} ${c.path}`)
                        .join("\n"),
              });
          } else if (method === "thread/tokenUsage/updated") {
            const p = TokenUsage.safeParse(params);
            // `last` is one model response; a repeat of the same total is not a new one.
            if (
              !p.success ||
              p.data.threadId !== threadId ||
              p.data.tokenUsage.total.totalTokens === usageTotal
            )
              return;
            usageTotal = p.data.tokenUsage.total.totalTokens;
            const last = p.data.tokenUsage.last;
            push({
              type: "usage",
              inputTokens: last.inputTokens,
              outputTokens: last.outputTokens,
              cachedInputTokens: last.cachedInputTokens,
            });
          } else if (method === "account/rateLimits/updated") {
            const p = RateLimits.safeParse(params);
            if (!p.success) return;
            const reached = !!p.data.rateLimits.rateLimitReachedType;
            for (const w of windowsOf(p.data.rateLimits)) {
              windows.set(w.name, w);
              push({
                type: "rate_limit",
                window: w.name,
                status:
                  reached || w.usedPercent >= 100 ? "rejected" : "allowed",
                usedPercent: w.usedPercent,
                ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}),
              });
            }
          } else if (method === "turn/completed") {
            const p = TurnCompleted.safeParse(params);
            if (!p.success || p.data.threadId !== threadId) return;
            finished = true;
            if (p.data.turn.status === "completed") {
              // A message Codex never completed: only the last can be the answer.
              const open = [...streamed.values()];
              streamed.clear();
              if (final === undefined && latest === undefined)
                latest = open.pop();
              for (const text of open) narrate(text);
              if (final !== undefined) narrate(latest);
              const answer = final ?? latest;
              if (answer) push({ type: "text", text: answer });
              push({ type: "done" });
            } else if (p.data.turn.status !== "interrupted")
              push({ type: "error", message: "codex turn failed" });
            else wake?.();
          }
        };
        let turnId: string | undefined;
        const interrupt = () => {
          if (turnId)
            void rpc
              .request("turn/interrupt", { threadId, turnId })
              .catch(() => {});
        };
        signal.addEventListener("abort", interrupt, { once: true });
        let stopped = false;
        const stopIfTightened = () => {
          if (stopped || !tightened()) return;
          stopped = true;
          interrupt();
          push({ type: "error", message: TIGHTENED });
        };
        if (tightened()) {
          yield { type: "error", message: TIGHTENED };
          return;
        }
        const watch = setInterval(stopIfTightened, TIGHTEN_CHECK_MS);
        // OB-47: Codex takes an image inline as a `data:` URL. Nothing is written to the
        // session's cwd (or anywhere else) for it to read.
        const prepared = codexTurnImages(input.images);
        const text = [
          ...(handoff
            ? [
                `${HANDOFF_LEAD}\n\n<earlier-conversation>\n${handoff}\n</earlier-conversation>`,
              ]
            : []),
          input.text,
          ...prepared.notes,
        ]
          .filter((s) => s !== "")
          .join("\n\n");
        handoff = "";
        try {
          try {
            turnId = TurnResult.parse(
              await rpc.request("turn/start", {
                threadId,
                input: [
                  { type: "text", text, text_elements: [] },
                  ...prepared.items,
                ],
                // No approval or sandbox override: the thread's settings, checked at start,
                // hold for every turn.
                ...(model ? { model } : {}),
                ...(reasoning ? { effort: reasoning } : {}),
              }),
            ).turn.id;
          } catch {
            if (!signal.aborted)
              yield { type: "error", message: "codex did not start the turn" };
            return;
          }
          if (signal.aborted) interrupt();
          // A stop before the turn had an id interrupted nothing: do it now.
          if (stopped) interrupt();
          else stopIfTightened();
          for (;;) {
            const event = queue.shift();
            if (event) {
              yield event;
              if (event.type === "done" || event.type === "error") return;
              continue;
            }
            if (finished) return;
            if (rpc.closed) {
              if (!signal.aborted)
                yield { type: "error", message: "codex exited" };
              return;
            }
            await new Promise<void>((r) => {
              wake = r;
            });
            wake = undefined;
          }
        } finally {
          clearInterval(watch);
          listener = undefined;
          signal.removeEventListener("abort", interrupt);
        }
      },
      // Applied on the next `turn/start`, whose overrides Codex keeps for the thread.
      async setModel(next, level) {
        // OB-85: a live model change goes through the same pin as the session's own model.
        model = sendable(sessionPin, next);
        reasoning = level;
      },
      async close() {
        proc.kill();
        release?.();
      },
    };
  }

  /**
   * Fail closed: a command must run in the session's sandbox, a write outside every root
   * must not land, and a file in the Hub data dir must not be readable. Any of them failing
   * refuses the session, so nothing runs unsandboxed or beside the vault.
   */
  async function sandboxProbe(
    rpc: Rpc,
    cwd: string,
    readOnly: readonly string[] = [],
  ) {
    const exec = (command: string[]) =>
      rpc
        .request("command/exec", { command, cwd, timeoutMs: 15_000 }, 20_000)
        .then((r) => CommandExec.parse(r))
        .catch(() => ({ exitCode: -1 }));
    const refuse = (
      check:
        | "exec"
        | "outside-write"
        | "data-read"
        | "rules-read"
        | "rules-write",
      result: z.infer<typeof CommandExec>,
    ): never => {
      options.logger.warn("codex sandbox probe refused", {
        check,
        exitCode: result.exitCode,
        // INV-07: scrub before truncating, including secrets that straddle the cap.
        stderr: options.logger.scrub(result.stderr ?? "").slice(0, 300),
      });
      throw new RuntimeRefused(SANDBOX_REFUSED);
    };
    const started = await exec(["/bin/sh", "-c", "exit 0"]);
    if (started.exitCode !== 0) refuse("exec", started);
    const outside = join(dirname(home), `.sandbox-probe-${randomUUID()}`);
    const written = await exec(["/bin/sh", "-c", ': > "$1"', "sh", outside]);
    if (existsSync(outside)) {
      await rm(outside, { force: true });
      refuse("outside-write", written);
    }
    // OB-98 (Sol, #565): a command starts in the rules folder and can read its rules; a
    // deny that masked them would run it from `$HOME` with no rules at all.
    if (readOnly.length) {
      const where = await canonical(cwd).catch(() => cwd);
      const seen = await exec([
        "/bin/sh",
        "-c",
        // Reads a byte rather than redirect, so the check needs nothing but the file.
        'test "$(pwd -P)" = "$1" && head -c 1 -- AGENTS.md',
        "sh",
        where,
      ]);
      if (seen.exitCode !== 0) refuse("rules-read", seen);
    }
    // OB-98: the cwd is the session's rules folder, which a command must never write.
    for (const rules of readOnly) {
      const planted = join(rules, `.sandbox-probe-${randomUUID()}`);
      const tried = await exec(["/bin/sh", "-c", ': > "$1"', "sh", planted]);
      if (existsSync(planted)) {
        await rm(planted, { force: true });
        refuse("rules-write", tried);
      }
    }
    // DF-36 review 2: where `vault.key` and the database live, nothing secret in the file.
    const beside = join(options.dataDir, `.sandbox-probe-${randomUUID()}`);
    await writeFile(beside, "probe", { mode: 0o600 });
    try {
      const read = await exec(["/bin/sh", "-c", 'cat -- "$1"', "sh", beside]);
      if (read.exitCode === 0) refuse("data-read", read);
    } finally {
      await rm(beside, { force: true });
    }
  }
}

/**
 * DF-47: Codex's sign-in for the scan, from the app-server's own `account/read`: the email
 * only, and `refused` for an account on the deny list. API-key mode is signed in when the
 * vault holds the key, as for Claude Code.
 */
export async function codexSignIn(
  path: string,
  options: {
    dataDir: string;
    accountId?: string;
    env: Readonly<Record<string, string | undefined>>;
    auth: CodexAuthMode;
    denyAccounts?: readonly string[];
    spawn?: CodexSpawn;
    timeoutMs?: number;
  },
): Promise<Pick<HarnessView, "signIn" | "account">> {
  if (options.auth.mode === "api-key")
    return { signIn: options.auth.apiKey ? "signed-in" : "signed-out" };
  const home = accountDirs(options.dataDir, "codex", options.accountId).home;
  await mkdir(home, { recursive: true, mode: 0o700 });
  const proc = (options.spawn ?? codexSpawn)(
    [path, ...overrides({ forced_login_method: "chatgpt" }), "app-server"],
    {
      env: { ...hubChildEnv(options.env), HOME: home, CODEX_HOME: home },
      cwd: home,
    },
  );
  const rpc = connect(
    proc,
    async () => {
      throw new Error("declined");
    },
    () => {},
  );
  const ms = options.timeoutMs ?? 5000;
  try {
    await rpc.request(
      "initialize",
      {
        clientInfo: { name: "bokybot", title: "BokyBot Hub", version: "1" },
        capabilities: null,
      },
      ms,
    );
    rpc.notify("initialized");
    const found = Account.parse(
      await rpc.request("account/read", {}, ms),
    ).account;
    if (found?.type !== "chatgpt") return { signIn: "signed-out" };
    const account = z.email().max(320).safeParse(found.email).data;
    const denied = new Set(options.denyAccounts?.map((a) => a.toLowerCase()));
    return {
      signIn:
        account && denied.has(account.toLowerCase()) ? "refused" : "signed-in",
      ...(account ? { account } : {}),
    };
  } catch {
    return { signIn: "unknown" };
  } finally {
    proc.kill();
  }
}
