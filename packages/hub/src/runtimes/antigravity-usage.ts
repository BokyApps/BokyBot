/**
 * OB-99: reads Antigravity quota usage via Google's official unmodified `agy usage --json`
 * CLI inside an isolated `0o700` temp home symlinked to the verified `antigravity-acp` dir.
 * Never opens credential files or contacts Google endpoints directly.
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
import { runBounded } from "./stdio-rpc.ts";
import type { RuntimeUsage } from "./types.ts";
import {
  asRecordOrNull,
  clampPercent,
  createUsageCache,
  parseResetMs,
} from "./usage-store.ts";

export const ANTIGRAVITY_USAGE_TIMEOUT_MS = 12_000;
export const ANTIGRAVITY_USAGE_STALE_FALLBACK_MS = 30 * 60_000;

const OUTPUT_LIMIT = 64 * 1024;
const MAX_WINDOWS = 8;
const MAX_GROUPS = 32;
const MAX_BUCKETS = 32;
const MIN_RESET_MS = 86_400_000;
const WINDOW_NAME = /^[A-Za-z0-9][\w .-]{0,63}$/;

const usageCache = createUsageCache<RuntimeUsage["windows"]>(
  16,
  ANTIGRAVITY_USAGE_STALE_FALLBACK_MS,
);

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

const sanitizeLabel = (value: unknown) =>
  typeof value === "string"
    ? value
        .replace(/[^A-Za-z0-9_ .-]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/^[^A-Za-z0-9]+/, "")
    : "";

const mapBucketWindow = (bucket: Record<string, unknown>) => {
  const key =
    typeof bucket.window === "string" ? bucket.window.trim().toLowerCase() : "";
  if (WINDOW_MAP[key]) return WINDOW_MAP[key];
  const fallback = sanitizeLabel(bucket.window) || sanitizeLabel(bucket.name);
  return fallback ? { label: fallback, rank: 4 } : null;
};

export function antigravityWindows(body: unknown): RuntimeUsage["windows"] {
  const root = asRecordOrNull(body);
  const command =
    root?.status === "SUCCESS" ? asRecordOrNull(root.command) : null;
  if (!command || (command.name !== undefined && command.name !== "usage"))
    return [];
  const data = asRecordOrNull(command.data);
  if (!data || !Array.isArray(data.groups)) return [];
  const out: RuntimeUsage["windows"] = [];
  const seen = new Set<string>();
  for (const rawGroup of data.groups.slice(0, MAX_GROUPS)) {
    const group = asRecordOrNull(rawGroup);
    if (!group || !Array.isArray(group.buckets)) continue;
    const gKey =
      typeof group.name === "string" ? group.name.trim().toLowerCase() : "";
    const gName = GROUP_NAMES[gKey] ?? sanitizeLabel(group.name);
    const entries: { rank: number; window: RuntimeUsage["windows"][number] }[] =
      [];
    for (const rawBucket of group.buckets.slice(0, MAX_BUCKETS)) {
      const bucket = asRecordOrNull(rawBucket);
      const remaining = bucket?.remaining_fraction;
      if (
        !bucket ||
        typeof remaining !== "number" ||
        !Number.isFinite(remaining)
      )
        continue;
      const win = mapBucketWindow(bucket);
      if (!win) continue;
      const name = (gName ? `${gName} ${win.label}` : win.label)
        .slice(0, 64)
        .trim();
      if (!WINDOW_NAME.test(name)) continue;
      const resetsAt =
        typeof bucket.reset_time === "string"
          ? parseResetMs(bucket.reset_time, MIN_RESET_MS)
          : undefined;
      entries.push({
        rank: win.rank,
        window: {
          name,
          usedPercent: clampPercent((1 - remaining) * 100),
          ...(resetsAt !== undefined ? { resetsAt } : {}),
        },
      });
    }
    entries.sort((a, b) => a.rank - b.rank);
    for (const entry of entries) {
      if (out.length >= MAX_WINDOWS) return out;
      if (seen.has(entry.window.name)) continue;
      seen.add(entry.window.name);
      out.push(entry.window);
    }
  }
  return out;
}

const runUsageCommand: AntigravityUsageRun = (argv, env, timeoutMs, options) =>
  runBounded(argv, env, timeoutMs, {
    ...(options?.cwd ? { cwd: options.cwd } : {}),
    maxBytes: OUTPUT_LIMIT,
    waitOnKillMs: 2_000,
    overflowResult: { code: -1, stdout: "" },
  });

async function verifiedRoot(home: string) {
  const info = await lstat(home).catch(() => undefined);
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return null;
  const root = await antigravityProfileRoot(home);
  if (!root) return null;
  const acpDir = await antigravityManagedPath(
    root,
    ["antigravity-acp"],
    "directory",
  );
  if (!acpDir || !(await antigravitySignedIn(root))) {
    usageCache.delete(root);
    return null;
  }
  return { root, acpDir };
}

export async function cachedAntigravityUsage(
  home: string,
  options?: { now?: () => number; staleFallbackMs?: number },
): Promise<RuntimeUsage["windows"] | null> {
  try {
    const found = await verifiedRoot(home);
    if (!found) return null;
    const cached = usageCache.get(
      found.root,
      (options?.now ?? Date.now)(),
      options?.staleFallbackMs ?? ANTIGRAVITY_USAGE_STALE_FALLBACK_MS,
    );
    return cached ? cached.map((w) => ({ ...w })) : null;
  } catch {
    return null;
  }
}

export async function antigravityPlanUsage(
  options: AntigravityPlanUsageOptions,
): Promise<RuntimeUsage["windows"] | null> {
  let tmpHome: string | undefined;
  let runTmp: string | undefined;
  try {
    const found = await verifiedRoot(options.home);
    if (!found) return null;
    const { root, acpDir } = found;
    const now = options.now ?? Date.now;
    const staleFallbackMs =
      options.staleFallbackMs ?? ANTIGRAVITY_USAGE_STALE_FALLBACK_MS;
    tmpHome = await mkdtemp(join(tmpdir(), "boky-agy-usage-"));
    await chmod(tmpHome, 0o700);
    const geminiDir = join(tmpHome, ".gemini");
    await mkdir(geminiDir, { mode: 0o700 });
    await symlink(acpDir.path, join(geminiDir, "antigravity-cli"));
    const tmpRootPath = join(acpDir.path, "tmp");
    if ((await lstat(tmpRootPath).catch(() => undefined)) === undefined)
      await mkdir(tmpRootPath, { mode: 0o700 });
    const tmpRoot = await antigravityManagedPath(
      root,
      ["antigravity-acp", "tmp"],
      "directory",
    );
    if (!tmpRoot) return null;
    runTmp = await mkdtemp(join(tmpRoot.path, "u-"));
    await chmod(runTmp, 0o700);
    const out = await (options.run ?? runUsageCommand)(
      [options.path, "usage", "--json"],
      antigravityEnv(tmpHome, options.env, { tempDir: runTmp }),
      options.timeoutMs ?? ANTIGRAVITY_USAGE_TIMEOUT_MS,
      { cwd: tmpHome },
    );
    if (out === null) {
      const cached = usageCache.get(root, now(), staleFallbackMs);
      return cached ? cached.map((w) => ({ ...w })) : null;
    }
    if (out.code !== 0) return null;
    const windows = antigravityWindows(JSON.parse(out.stdout));
    if (!windows.length) return null;
    usageCache.set(
      root,
      windows.map((w) => ({ ...w })),
      now(),
    );
    return windows;
  } catch {
    return null;
  } finally {
    if (runTmp)
      await rm(runTmp, { recursive: true, force: true }).catch(() => {});
    if (tmpHome)
      await rm(tmpHome, { recursive: true, force: true }).catch(() => {});
  }
}
