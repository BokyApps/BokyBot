/** Shared stdio JSONL/JSON-RPC lifecycle, event queue, and harness guard helpers. */
import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { LIMITS } from "@bokybot/protocol";
import {
  accountDirs,
  checkedAccountHome,
  ensureAccountHome,
} from "./account-home.ts";
import { HANDOFF_LEAD } from "./history.ts";
import { RuntimeRefused, type SessionSpec, type TurnInput } from "./types.ts";

export const RASTER_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export const asRecord = (v: unknown): Record<string, unknown> =>
  isRecord(v) ? v : {};
export const asString = (v: unknown): string | undefined =>
  typeof v === "string" ? v : undefined;

export function semverAtLeast(
  version: string | null | undefined,
  min: readonly [number, number, number],
): boolean {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? "");
  if (!m) return false;
  for (let i = 0; i < 3; i++) {
    const d = Number(m[i + 1]) - (min[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return true;
}

/** Formats prior conversation history fenced as untrusted data (DF-39, INV-15). */
export function formatHandoff(
  handoff: string,
  options?: { stripFence?: boolean; fence?: boolean; sep?: string },
): string {
  if (options?.fence === false) return `${HANDOFF_LEAD}\n\n${handoff}`;
  const body = options?.stripFence
    ? handoff.replace(/<\s*\/?\s*earlier-conversation\s*>/gi, "")
    : handoff;
  return `${HANDOFF_LEAD}${options?.sep ?? "\n\n"}<earlier-conversation>\n${body}\n</earlier-conversation>`;
}

export const filterRasterImages = (images: TurnInput["images"]) =>
  (images ?? []).filter((img) => RASTER_IMAGE_TYPES.has(img.mediaType));

/** Shared account/flag/ownership guard for experimental harness adapters (DF-35/36/58). */
export async function guardHarnessSession(
  opts: {
    runtimeId: string;
    name: string;
    dataDir: string;
    accountExists?: ((id: string) => boolean) | undefined;
    enabled(): boolean;
    ownerOnly(botId: SessionSpec["botId"], accountId?: string): boolean;
    ensureHome?: boolean;
    requireSpecOwnerOnly?: boolean;
  },
  spec: Pick<SessionSpec, "accountId" | "botId" | "ownerOnly">,
): Promise<string> {
  const accountId = spec.accountId ?? "default";
  accountDirs(opts.dataDir, opts.runtimeId, accountId);
  if (
    (opts.accountExists && !opts.accountExists(accountId)) ||
    (accountId !== "default" && !opts.accountExists)
  )
    throw new RuntimeRefused("This account is not ready: account not found");
  if (accountId !== "default") {
    const check = opts.ensureHome ? ensureAccountHome : checkedAccountHome;
    await check(opts.dataDir, opts.runtimeId, accountId).catch(() => {
      throw new RuntimeRefused(
        "This account is not ready: account home unavailable",
      );
    });
  }
  if (!opts.enabled())
    throw new RuntimeRefused(
      `${opts.name} is an experimental brain and is off on this Hub; the Hub admin can turn it on`,
    );
  if (
    (opts.requireSpecOwnerOnly !== false && spec.ownerOnly !== true) ||
    !opts.ownerOnly(spec.botId, accountId)
  )
    throw new RuntimeRefused(
      `${opts.name} is experimental and serves only its account owner's own bots, not one owned by or shared with another user`,
    );
  return accountId;
}

export function sleepAbortable(
  ms: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Symlink- and FIFO-safe bounded file read (INV-07). */
export async function readRegularFileLimited(
  path: string,
  maxBytes: number,
): Promise<string | null> {
  const handle = await open(
    path,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
  ).catch(() => null);
  if (!handle) return null;
  try {
    const s = await handle.stat();
    return s.isFile() && s.size <= maxBytes
      ? await handle.readFile("utf8")
      : null;
  } finally {
    await handle.close();
  }
}

export function killProcessGroup(
  child: { pid: number; kill(signal?: NodeJS.Signals | number): void },
  group = process.platform !== "win32",
): void {
  if (group) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      /* Already gone. */
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    /* Already gone. */
  }
}

const concatBytes = (parts: Uint8Array[], size: number) => {
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/** Byte-bounded newline-delimited frame reader (OB-10). */
export async function* readJsonlFrames(
  stdout: ReadableStream<Uint8Array>,
  limit: number = LIMITS.frameBytes,
  options?: { onOverflow?: "end" | "throw" | "drop"; emitTrailing?: boolean },
): AsyncGenerator<string> {
  const onOverflow = options?.onOverflow ?? "end";
  const decoder = new TextDecoder();
  const reader = stdout.getReader();
  let parts: Uint8Array[] = [];
  let size = 0;
  let skipping = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      let start = 0;
      for (;;) {
        const nl = value.indexOf(0x0a, start);
        const end = nl < 0 ? value.length : nl;
        if (!skipping) {
          size += end - start;
          if (size > limit) {
            if (onOverflow === "throw") throw new Error("line_limit");
            if (onOverflow === "end") return;
            parts = [];
            size = 0;
            skipping = true;
          } else parts.push(value.subarray(start, end));
        }
        if (nl < 0) break;
        if (!skipping) {
          yield decoder.decode(concatBytes(parts, size));
          parts = [];
          size = 0;
        } else skipping = false;
        start = nl + 1;
      }
    }
    if (options?.emitTrailing && !skipping && size > 0)
      yield decoder.decode(concatBytes(parts, size));
  } finally {
    reader.releaseLock();
  }
}

/** Runs a child command with bounded stdout, process-group kill, timeout, and optional abort. */
export async function runBounded(
  argv: string[],
  env: Record<string, string>,
  timeoutMs: number,
  options?: {
    cwd?: string;
    signal?: AbortSignal;
    maxBytes?: number;
    waitOnKillMs?: number;
    overflowResult?: { code: number; stdout: string } | null;
  },
): Promise<{ code: number; stdout: string } | null> {
  const maxBytes = options?.maxBytes ?? 64 * 1024;
  const group = process.platform !== "win32";
  let child: Bun.Subprocess<"ignore", "pipe", "ignore">;
  try {
    child = Bun.spawn(argv, {
      env,
      detached: group,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      ...(options?.cwd ? { cwd: options.cwd } : {}),
    });
  } catch {
    return null;
  }
  let failed = false;
  let overflowed = false;
  let settled = false;
  let resolveTimeout!: () => void;
  const timedOut = new Promise<void>((r) => {
    resolveTimeout = r;
  });
  const reader = child.stdout.getReader();
  const kill = (asTimeout: boolean) => {
    if (settled) return;
    failed = true;
    settled = true;
    killProcessGroup(child, group);
    reader.cancel().catch(() => {});
    if (asTimeout) resolveTimeout();
  };
  const timer = setTimeout(() => kill(true), timeoutMs);
  const onAbort = () => kill(true);
  if (options?.signal?.aborted) onAbort();
  else options?.signal?.addEventListener("abort", onAbort, { once: true });
  const readOutput = async () => {
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        overflowed = true;
        kill(false);
        return options?.overflowResult ?? null;
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    if (overflowed) return options?.overflowResult ?? null;
    if (failed) return null;
    chunks.push(decoder.decode());
    const code = await child.exited;
    if (failed) return null;
    settled = true;
    return { code, stdout: chunks.join("") };
  };
  try {
    return await Promise.race([
      readOutput().catch(() => null),
      timedOut.then(() => null),
    ]);
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      /* Already released/cancelled. */
    }
    if (options?.waitOnKillMs) {
      let exitTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        child.exited.catch(() => {}),
        new Promise<void>((r) => {
          exitTimer = setTimeout(r, options.waitOnKillMs);
          exitTimer.unref?.();
        }),
      ]);
      if (exitTimer !== undefined) clearTimeout(exitTimer);
    }
  }
}

export interface LineTransport {
  write(line: string): void;
  readonly lines: AsyncIterable<string>;
}

export function createJsonRpcPeer(
  transport: LineTransport,
  serve: {
    request(method: string, params: unknown): Promise<unknown>;
    notify(method: string, params: unknown): void;
  },
  options: {
    jsonrpc2?: boolean;
    exitedMessage: string;
    abortedMessage?: string;
    declinedMessage?: string;
    parseFrame(raw: unknown):
      | {
          id?: string | number | null | undefined;
          method?: string | undefined;
          params?: unknown;
          result?: unknown;
          error?: unknown;
        }
      | undefined;
    makeError(error: unknown): Error;
  },
) {
  let next = 0;
  let ended = false;
  const closers = new Set<() => void>();
  const pending = new Map<
    number,
    { resolve(v: unknown): void; reject(e: Error): void }
  >();
  const tag = options.jsonrpc2 ? { jsonrpc: "2.0" } : {};
  const send = (frame: object) => {
    if (!ended) transport.write(`${JSON.stringify(frame)}\n`);
  };
  void (async () => {
    try {
      for await (const line of transport.lines) {
        let frame: ReturnType<typeof options.parseFrame>;
        try {
          frame = options.parseFrame(JSON.parse(line));
        } catch {
          continue;
        }
        if (!frame) continue;
        const { id, method } = frame;
        if (method === undefined) {
          const waiter = typeof id === "number" ? pending.get(id) : undefined;
          if (!waiter || typeof id !== "number") continue;
          pending.delete(id);
          if (frame.error !== undefined)
            waiter.reject(options.makeError(frame.error));
          else waiter.resolve(frame.result ?? null);
        } else if (id !== undefined && id !== null) {
          void serve.request(method, frame.params).then(
            (result) => send({ ...tag, id, result }),
            () =>
              send({
                ...tag,
                id,
                error: {
                  code: -32601,
                  message: options.declinedMessage ?? "method not supported",
                },
              }),
          );
        } else serve.notify(method, frame.params);
      }
    } catch {
      /* Stream failure ends the connection like an exit. */
    } finally {
      ended = true;
      for (const w of pending.values())
        w.reject(new Error(options.exitedMessage));
      pending.clear();
      for (const fn of closers) fn();
    }
  })();
  return {
    get closed() {
      return ended;
    },
    onClose: (fn: () => void) => closers.add(fn),
    request(method: string, params: unknown = {}, opts?: AbortSignal | number) {
      if (ended) return Promise.reject(new Error(options.exitedMessage));
      const id = ++next;
      const signal = opts instanceof AbortSignal ? opts : undefined;
      const ms = typeof opts === "number" ? opts : undefined;
      return new Promise<unknown>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cleanup = () => {
          if (timer !== undefined) clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
        };
        const abort = () => {
          pending.delete(id);
          cleanup();
          reject(new Error(options.abortedMessage ?? options.exitedMessage));
        };
        if (signal) {
          signal.addEventListener("abort", abort, { once: true });
          if (signal.aborted) return abort();
        }
        if (ms !== undefined) timer = setTimeout(abort, ms);
        pending.set(id, {
          resolve: (v) => {
            cleanup();
            resolve(v);
          },
          reject: (e) => {
            cleanup();
            reject(e);
          },
        });
        send({ ...tag, id, method, params });
      });
    },
    notify: (method: string, params?: unknown) =>
      send({ ...tag, method, ...(params === undefined ? {} : { params }) }),
  };
}

export function createEventQueue<T>() {
  const queue: T[] = [];
  let wake: (() => void) | undefined;
  return {
    push(event: T) {
      queue.push(event);
      wake?.();
    },
    wake: () => wake?.(),
    shift: () => queue.shift(),
    async wait() {
      await new Promise<void>((r) => {
        wake = r;
      });
      wake = undefined;
    },
  };
}

export function assertOwner(
  users: {
    get(id: never): { role: string; disabled?: boolean } | null | undefined;
  },
  userId: string,
  RpcErrorCtor: new (code: number, message: string) => Error,
  forbiddenCode: number,
): void {
  const user = users.get(userId as never);
  if (user?.role !== "owner" || user.disabled)
    throw new RpcErrorCtor(forbiddenCode, "not allowed");
}
