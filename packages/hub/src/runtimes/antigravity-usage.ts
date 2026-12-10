/**
 * OB-99: reads Antigravity quota usage by running Google's official unmodified
 * `agy usage --json` CLI against the account's verified `antigravity-acp` state.
 *
 * `antigravity usage` reads `$HOME/.gemini/antigravity-cli` instead of `--gemini-dir`,
 * so each read creates an isolated `0o700` temp home whose `.gemini/antigravity-cli`
 * symlinks to the symlink-verified `antigravity-acp` directory, executes `usage --json`
 * with the scrubbed `antigravityEnv` and a per-call temp dir, and cleans up in `finally`.
 * No Hub code reads sign-in files or calls Google endpoints directly.
 */
import { chmod, lstat, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { antigravityEnv } from "./antigravity.ts";
import {
  antigravityManagedPath,
  antigravityProfileRoot,
  antigravitySignedIn,
} from "./antigravity-paths.ts";
import type { RuntimeUsage } from "./types.ts";

/**
 * Bounded per-read timeout strictly under `USAGE_READ_DEADLINE_MS` (13 s), giving `agy`
 * headroom for periodic cache rebuilds while still degrading without blocking other sources.
 */
export const ANTIGRAVITY_USAGE_TIMEOUT_MS = 12_000;
/** How long the last successful usage reading may stand in for a timed-out `agy usage`. */
export const ANTIGRAVITY_USAGE_STALE_FALLBACK_MS = 30 * 60_000;

const OUTPUT_LIMIT = 64 * 1024;
const MAX_WINDOWS = 8;
const MAX_GROUPS = 32;
const MAX_BUCKETS = 32;
const MAX_CACHED_PROFILES = 16;
/** Ignore epoch-0 (`1970-01-01T00:00:00Z`) and negative/sentinel reset timestamps. */
const MIN_RESET_MS = 86_400_000;
const WINDOW_NAME = /^[A-Za-z0-9][\w .-]{0,63}$/;

const lastUsageByRoot = new Map<
  string,
  { at: number; windows: RuntimeUsage["windows"] }
>();

export type AntigravityUsageRun = (
  argv: string[],
  env: Record<string, string>,
  timeoutMs: number,
  options?: { cwd?: string },
) => Promise<{ code: number; stdout: string } | null>;

export interface AntigravityPlanUsageOptions {
  path: string;
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  run?: AntigravityUsageRun;
  timeoutMs?: number;
  now?: () => number;
  staleFallbackMs?: number;
}

const record = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;

const GROUP_NAMES: Record<string, string> = {
  "gemini models": "Gemini",
  "claude and gpt models": "Claude and GPT",
};

const WINDOW_MAP: Record<string, { label: string; rank: number }> = {
  "5h": { label: "5-hour", rank: 0 },
  daily: { label: "Daily", rank: 1 },
  weekly: { label: "Weekly", rank: 2 },
  monthly: { label: "Monthly", rank: 3 },
};

function sanitizeLabel(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[^A-Za-z0-9_ .-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[^A-Za-z0-9]+/, "");
}

function mapBucketWindow(
  bucket: Record<string, unknown>,
): { label: string; rank: number } | null {
  const rawWindow =
    typeof bucket.window === "string" ? bucket.window.trim().toLowerCase() : "";
  const mapped = WINDOW_MAP[rawWindow];
  if (mapped) return mapped;
  const fallback = sanitizeLabel(bucket.window) || sanitizeLabel(bucket.name);
  return fallback ? { label: fallback, rank: 4 } : null;
}

/**
 * Parses `agy usage --json` output into validated `RuntimeUsage["windows"]` entries.
 * Output comes from a child process and is treated as untrusted.
 */
export function antigravityWindows(body: unknown): RuntimeUsage["windows"] {
  const root = record(body);
  if (root?.status !== "SUCCESS") return [];
  const command = record(root.command);
  if (!command) return [];
  if (command.name !== undefined && command.name !== "usage") return [];
  const data = record(command.data);
  if (!data || !Array.isArray(data.groups)) return [];

  const out: RuntimeUsage["windows"] = [];
  const seenNames = new Set<string>();

  for (const rawGroup of data.groups.slice(0, MAX_GROUPS)) {
    const group = record(rawGroup);
    if (!group || !Array.isArray(group.buckets)) continue;
    const groupKey =
      typeof group.name === "string" ? group.name.trim().toLowerCase() : "";
    const groupName = GROUP_NAMES[groupKey] ?? sanitizeLabel(group.name);

    const entries: { rank: number; window: RuntimeUsage["windows"][number] }[] =
      [];
    for (const rawBucket of group.buckets.slice(0, MAX_BUCKETS)) {
      const bucket = record(rawBucket);
      if (!bucket) continue;
      const remaining = bucket.remaining_fraction;
      if (typeof remaining !== "number" || !Number.isFinite(remaining)) {
        continue;
      }
      const win = mapBucketWindow(bucket);
      if (!win) continue;
      const name = (groupName ? `${groupName} ${win.label}` : win.label)
        .slice(0, 64)
        .trim();
      if (!WINDOW_NAME.test(name)) continue;

      const usedPercent = Math.round(
        Math.min(100, Math.max(0, (1 - remaining) * 100)),
      );
      let resetsAt: number | undefined;
      if (typeof bucket.reset_time === "string") {
        const parsed = Math.round(Date.parse(bucket.reset_time));
        if (Number.isSafeInteger(parsed) && parsed > MIN_RESET_MS) {
          resetsAt = parsed;
        }
      }
      entries.push({
        rank: win.rank,
        window: {
          name,
          usedPercent,
          ...(resetsAt !== undefined ? { resetsAt } : {}),
        },
      });
    }

    entries.sort((a, b) => a.rank - b.rank);
    for (const entry of entries) {
      if (out.length >= MAX_WINDOWS) return out;
      if (seenNames.has(entry.window.name)) continue;
      seenNames.add(entry.window.name);
      out.push(entry.window);
    }
  }

  return out;
}

const runUsageCommand: AntigravityUsageRun = async (
  argv,
  env,
  timeoutMs,
  options,
) => {
  let child: Bun.Subprocess<"ignore", "pipe", "ignore">;
  try {
    child = Bun.spawn(argv, {
      env,
      detached: process.platform !== "win32",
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
  const timedOut = new Promise<void>((resolve) => {
    resolveTimeout = resolve;
  });
  const reader = child.stdout.getReader();

  const kill = (asTimeout: boolean) => {
    if (settled) return;
    failed = true;
    settled = true;
    try {
      if (process.platform === "win32") {
        child.kill("SIGKILL");
      } else {
        process.kill(-child.pid, "SIGKILL");
      }
    } catch {
      /* Already gone. */
    }
    try {
      child.kill("SIGKILL");
    } catch {
      /* Already gone. */
    }
    reader.cancel().catch(() => {});
    if (asTimeout) resolveTimeout();
  };

  const timer = setTimeout(() => kill(true), timeoutMs);
  const readOutput = async (): Promise<{
    code: number;
    stdout: string;
  } | null> => {
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > OUTPUT_LIMIT) {
        overflowed = true;
        kill(false);
        return { code: -1, stdout: "" };
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    if (overflowed) return { code: -1, stdout: "" };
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
    try {
      reader.releaseLock();
    } catch {
      /* Reader already released or cancelled. */
    }
    // Wait briefly for the killed child to exit before antigravityPlanUsage removes runTmp,
    // so agy cannot keep writing into or recreating u-* temp directories after rm().
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      child.exited.catch(() => {}),
      new Promise<void>((resolve) => {
        exitTimer = setTimeout(resolve, 2_000);
        exitTimer.unref?.();
      }),
    ]);
    if (exitTimer !== undefined) clearTimeout(exitTimer);
  }
};

/**
 * Returns cached Antigravity quota windows for `home` if still within `staleFallbackMs`
 * and the profile is still signed in.
 */
export async function cachedAntigravityUsage(
  home: string,
  options?: {
    now?: () => number;
    staleFallbackMs?: number;
  },
): Promise<RuntimeUsage["windows"] | null> {
  try {
    const homeInfo = await lstat(home).catch(() => undefined);
    if (!homeInfo || homeInfo.isSymbolicLink() || !homeInfo.isDirectory()) {
      return null;
    }
    const root = await antigravityProfileRoot(home);
    if (!root) return null;
    const acpDir = await antigravityManagedPath(
      root,
      ["antigravity-acp"],
      "directory",
    );
    if (!acpDir || !(await antigravitySignedIn(root))) {
      lastUsageByRoot.delete(root);
      return null;
    }
    const cached = lastUsageByRoot.get(root);
    if (!cached) return null;
    const now = options?.now ?? Date.now;
    const staleFallbackMs =
      options?.staleFallbackMs ?? ANTIGRAVITY_USAGE_STALE_FALLBACK_MS;
    if (now() - cached.at > staleFallbackMs) return null;
    return cached.windows.map((w) => ({ ...w }));
  } catch {
    return null;
  }
}

/**
 * Reads quota windows for the Hub's Antigravity account by invoking `agy usage --json`.
 * Returns `null` when not signed in, path safety fails, the CLI errors/times out, or no
 * valid windows are reported. Never leaks raw child process output or errors.
 */
export async function antigravityPlanUsage(
  options: AntigravityPlanUsageOptions,
): Promise<RuntimeUsage["windows"] | null> {
  let tmpHome: string | undefined;
  let runTmp: string | undefined;
  try {
    const homeInfo = await lstat(options.home).catch(() => undefined);
    if (!homeInfo || homeInfo.isSymbolicLink() || !homeInfo.isDirectory()) {
      return null;
    }
    const root = await antigravityProfileRoot(options.home);
    if (!root) return null;
    const acpDir = await antigravityManagedPath(
      root,
      ["antigravity-acp"],
      "directory",
    );
    if (!acpDir) {
      lastUsageByRoot.delete(root);
      return null;
    }
    if (!(await antigravitySignedIn(root))) {
      lastUsageByRoot.delete(root);
      return null;
    }

    const now = options.now ?? Date.now;
    const staleFallbackMs =
      options.staleFallbackMs ?? ANTIGRAVITY_USAGE_STALE_FALLBACK_MS;

    tmpHome = await mkdtemp(join(tmpdir(), "boky-agy-usage-"));
    await chmod(tmpHome, 0o700);
    const geminiDir = join(tmpHome, ".gemini");
    await mkdir(geminiDir, { mode: 0o700 });
    await symlink(acpDir.path, join(geminiDir, "antigravity-cli"));

    const tmpRootPath = join(acpDir.path, "tmp");
    if ((await lstat(tmpRootPath).catch(() => undefined)) === undefined) {
      await mkdir(tmpRootPath, { mode: 0o700 });
    }
    const tmpRoot = await antigravityManagedPath(
      root,
      ["antigravity-acp", "tmp"],
      "directory",
    );
    if (!tmpRoot) return null;
    runTmp = await mkdtemp(join(tmpRoot.path, "u-"));
    await chmod(runTmp, 0o700);

    const env = antigravityEnv(tmpHome, options.env, { tempDir: runTmp });
    const out = await (options.run ?? runUsageCommand)(
      [options.path, "usage", "--json"],
      env,
      options.timeoutMs ?? ANTIGRAVITY_USAGE_TIMEOUT_MS,
      { cwd: tmpHome },
    );
    if (out === null) {
      const cached = lastUsageByRoot.get(root);
      if (cached && now() - cached.at <= staleFallbackMs) {
        return cached.windows.map((w) => ({ ...w }));
      }
      return null;
    }
    if (out.code !== 0) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(out.stdout);
    } catch {
      return null;
    }
    const windows = antigravityWindows(parsed);
    if (!windows.length) return null;
    if (
      !lastUsageByRoot.has(root) &&
      lastUsageByRoot.size >= MAX_CACHED_PROFILES
    ) {
      const oldestKey = lastUsageByRoot.keys().next().value;
      if (oldestKey !== undefined) lastUsageByRoot.delete(oldestKey);
    }
    lastUsageByRoot.set(root, {
      at: now(),
      windows: windows.map((w) => ({ ...w })),
    });
    return windows;
  } catch {
    return null;
  } finally {
    if (runTmp) {
      await rm(runTmp, { recursive: true, force: true }).catch(() => {});
    }
    if (tmpHome) {
      await rm(tmpHome, { recursive: true, force: true }).catch(() => {});
    }
  }
}
