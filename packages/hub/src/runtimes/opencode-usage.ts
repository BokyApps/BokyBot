/** OB-28: reads OpenCode Go key inside bwrap (no network, INV-07) and fetches Go plan usage. */
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import type { UsageWindow } from "@bokybot/protocol";
import { bwrapProcArgs, bwrapProcMode } from "./acp.ts";
import { isCompiledRuntime } from "./mcp.ts";
import { killProcessGroup } from "./stdio-rpc.ts";
import { asPercent, asRecordOrNull, mapUsageWindows } from "./usage-store.ts";

export const OPENCODE_GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
const KEY = /^[A-Za-z0-9_.-]{16,256}$/;
const MOUNT = "/h";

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

export function runReadGoKey(
  dir: string | undefined = process.env.OC_DIR,
): void {
  let found: { key?: unknown } | null = null;
  if (dir) {
    try {
      const db = new Database(`${dir}/opencode.db`, { readonly: true });
      const row = db
        .query<{ value: string }, []>(
          "SELECT value FROM credential WHERE integration_id = 'opencode-go' AND active = 1 ORDER BY time_updated DESC LIMIT 1",
        )
        .get();
      db.close();
      if (row) found = JSON.parse(row.value) as { key?: unknown };
    } catch {}
    if (!found) {
      try {
        const raw = JSON.parse(
          readFileSync(`${dir}/auth.json`, "utf8"),
        ) as Record<string, { key?: unknown }>;
        found = raw["opencode-go"] ?? null;
      } catch {}
    }
  }
  process.stdout.write(
    JSON.stringify({
      key: found && typeof found.key === "string" ? found.key : null,
    }),
  );
}

export function goKeyReadArgs(
  bwrap: string,
  bun: string,
  home: string,
  options: { compiled?: boolean } = {},
) {
  const compiled = options.compiled ?? isCompiledRuntime();
  return [
    bwrap,
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
    "--ro-bind",
    "/usr",
    "/usr",
    "--ro-bind-try",
    "/lib",
    "/lib",
    "--ro-bind-try",
    "/lib64",
    "/lib64",
    "--ro-bind",
    bun,
    bun,
    ...bwrapProcArgs(bwrapProcMode(bwrap)),
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--bind",
    home,
    MOUNT,
    "--setenv",
    "HOME",
    "/tmp",
    "--setenv",
    "OC_DIR",
    `${MOUNT}/.local/share/opencode`,
    "--chdir",
    "/tmp",
    "--",
    bun,
    ...(compiled ? ["--boky-mode=opencode-go-key"] : ["-e", READ_GO_KEY]),
  ];
}

export type RunArgv = (argv: string[]) => Promise<string>;

const runArgv: RunArgv = async (argv) => {
  const child = Bun.spawn(argv, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    env: {},
  });
  const timer = setTimeout(() => killProcessGroup(child, false), 10_000);
  try {
    const out = await new Response(child.stdout).text();
    await child.exited;
    return out.slice(0, 4096);
  } finally {
    clearTimeout(timer);
  }
};

export async function opencodeGoKey(
  home: string,
  options: { bwrap: string | undefined; bun?: string; run?: RunArgv },
): Promise<string | null> {
  if (!options.bwrap) return null;
  try {
    const out = await (options.run ?? runArgv)(
      goKeyReadArgs(options.bwrap, options.bun ?? process.execPath, home),
    );
    const key = asRecordOrNull(JSON.parse(out))?.key;
    return typeof key === "string" && KEY.test(key) ? key : null;
  } catch {
    return null;
  }
}

const WINDOWS: readonly (readonly [string, string])[] = [
  ["rolling", "5-hour"],
  ["weekly", "Weekly"],
  ["monthly", "Monthly"],
];

export const opencodeGoWindows = (body: unknown): UsageWindow[] =>
  mapUsageWindows(
    asRecordOrNull(asRecordOrNull(body)?.usage),
    WINDOWS,
    (w) => ({
      used:
        asPercent(w.percent) ??
        (w.status !== undefined && w.status !== "ok" ? 100 : null),
      resetsAt: typeof w.resetsAt === "string" ? w.resetsAt : undefined,
    }),
  );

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
    throw new Error("OpenCode Go usage unreadable");
  }
  return opencodeGoWindows(body);
}
