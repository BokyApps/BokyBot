/**
 * OpenCode Go's usage bars (OB-28 follow-up; Sarel 2026-11-06: "the usage thing is not seeing
 * Opencode Go"). Go isn't in the pool: OpenCode keeps its own Go key, in the Hub's OpenCode
 * account home, and the plan's limits are read with it from `GET opencode.ai/zen/go/v1/usage`
 * (anomalyco/opencode#16513), the same numbers as the web console.
 *
 * The key is read from OpenCode's own store, in a sandbox, and sent only to that one fixed
 * URL. Nothing from the key or the reply is logged; an error names the status only (§4).
 */
import type { UsageWindow } from "@bokybot/protocol";
import { bwrapProcMode } from "./acp.ts";

export const OPENCODE_GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
/** A key goes into a header: no spaces, no control characters, a sane length. */
const KEY = /^[A-Za-z0-9_.-]{16,256}$/;
/** Where the account home is mounted inside the read's sandbox. */
const MOUNT = "/h";

const record = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;

/**
 * Prints `{"key": …}` for the Go credential under `$OC_DIR`: OpenCode 2 keeps it in
 * `opencode.db`'s `credential` table, OpenCode 1 kept it in `auth.json`.
 */
export const READ_GO_KEY = `
const dir = process.env.OC_DIR;
let found = null;
try {
  const { Database } = require("bun:sqlite");
  const db = new Database(dir + "/opencode.db", { readonly: true });
  const row = db.query("SELECT value FROM credential WHERE integration_id = 'opencode-go' AND active = 1 ORDER BY time_updated DESC LIMIT 1").get();
  db.close();
  if (row) found = JSON.parse(row.value);
} catch {}
if (!found) {
  try {
    found = JSON.parse(require("node:fs").readFileSync(dir + "/auth.json", "utf8"))["opencode-go"];
  } catch {}
}
process.stdout.write(JSON.stringify({ key: found && typeof found.key === "string" ? found.key : null }));
`;

/**
 * The read runs in bubblewrap with only the account home mounted (Sol, #410): OpenCode's bots
 * can write that home, so a link planted anywhere in it (`.local/share/opencode` pointing at
 * another account's store, say) must not be followed with the Hub's own access. Inside, the
 * only other things are read-only system libraries and Bun, with no network.
 */
export function goKeyReadArgs(bwrap: string, bun: string, home: string) {
  const procFlag = bwrapProcMode(bwrap) === "tmpfs" ? "--tmpfs" : "--proc";
  return [
    bwrap,
    ...["--unshare-all", "--die-with-parent", "--new-session", "--clearenv"],
    ...["--ro-bind", "/usr", "/usr"],
    ...["--ro-bind-try", "/lib", "/lib"],
    ...["--ro-bind-try", "/lib64", "/lib64"],
    ...["--ro-bind", bun, bun],
    ...[procFlag, "/proc", "--dev", "/dev", "--tmpfs", "/tmp"],
    // Writable, as for OpenCode itself: SQLite's reader may need the WAL index.
    ...["--bind", home, MOUNT],
    ...[
      "--setenv",
      "HOME",
      "/tmp",
      "--setenv",
      "OC_DIR",
      `${MOUNT}/.local/share/opencode`,
    ],
    ...["--chdir", "/tmp", "--", bun, "-e", READ_GO_KEY],
  ];
}

/** Runs argv; resolves stdout (bounded), whatever the exit. Tests inject it. */
export type RunArgv = (argv: string[]) => Promise<string>;

const runArgv: RunArgv = async (argv) => {
  const child = Bun.spawn(argv, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    env: {},
  });
  const timer = setTimeout(() => child.kill(), 10_000);
  try {
    const out = await new Response(child.stdout).text();
    await child.exited;
    return out.slice(0, 4096);
  } finally {
    clearTimeout(timer);
  }
};

/** The Go key in an OpenCode account home, or null when Go isn't signed in there. */
export async function opencodeGoKey(
  home: string,
  options: { bwrap: string | undefined; bun?: string; run?: RunArgv },
): Promise<string | null> {
  // No sandbox, no read: the home is the bots' to write (fail closed, INV-07).
  if (!options.bwrap) return null;
  try {
    const out = await (options.run ?? runArgv)(
      goKeyReadArgs(options.bwrap, options.bun ?? process.execPath, home),
    );
    const key = record(JSON.parse(out))?.key;
    return typeof key === "string" && KEY.test(key) ? key : null;
  } catch {
    return null;
  }
}

const WINDOWS: [key: string, name: string][] = [
  ["rolling", "5-hour"],
  ["weekly", "Weekly"],
  ["monthly", "Monthly"],
];

/** `{usage: {rolling, weekly, monthly}}`, each `{status, percent, resetsAt}`; percent is used. */
export function opencodeGoWindows(body: unknown): UsageWindow[] {
  const usage = record(record(body)?.usage);
  if (!usage) return [];
  const out: UsageWindow[] = [];
  for (const [key, name] of WINDOWS) {
    const w = record(usage[key]);
    if (!w) continue;
    const percent =
      typeof w.percent === "number" && Number.isFinite(w.percent)
        ? Math.round(Math.min(100, Math.max(0, w.percent)))
        : // A window that says it's spent but gives no number is full.
          w.status !== undefined && w.status !== "ok"
          ? 100
          : null;
    if (percent === null) continue;
    const at = typeof w.resetsAt === "string" ? Date.parse(w.resetsAt) : NaN;
    out.push({
      name,
      usedPercent: percent,
      ...(Number.isSafeInteger(at) && at > 0 ? { resetsAt: at } : {}),
    });
  }
  return out;
}

/** The plan's windows; throws a fixed error naming at most the HTTP status (Sol, #410). */
export async function opencodeGoUsage(
  key: string,
  fetchImpl: typeof fetch = fetch,
): Promise<UsageWindow[]> {
  let res: Response;
  let text: string;
  try {
    res = await fetchImpl(OPENCODE_GO_USAGE_URL, {
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    text = res.ok ? await res.text() : "";
  } catch {
    throw new Error("OpenCode Go usage unreachable");
  }
  if (!res.ok) throw new Error(`OpenCode Go usage answered ${res.status}`);
  if (text.length > 64_000) throw new Error("OpenCode Go usage too large");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // Bun's parse error can quote the body; never let it near a log.
    throw new Error("OpenCode Go usage unreadable");
  }
  return opencodeGoWindows(body);
}
