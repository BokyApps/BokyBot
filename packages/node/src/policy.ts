/**
 * The node's local policy floor (SEC-27, threat-model gaps G1 and T8.01): a small config
 * the Hub can't override, checked before any `tool.call` runs.
 *
 * A BokyBot node executes what its Hub signs, and a compromised Hub can sign anything
 * (R1). The floor caps that damage: a tool listed in `denyTools` never runs, and a call
 * whose risk is above `maxRisk` is refused, whatever the Hub, an approval or the model
 * says. It is the node-side answer to T2.12.
 *
 * Elevation is the other half. A node that runs as root owns the box, so it refuses to
 * start elevated unless the local policy opts in (`elevation: true`), with a warning in
 * the log: T8.01's "elevation per-device opt-in". The config is read from `policy.json`
 * in the node's home (`BOKY_NODE_HOME`), owner-only (0600), like `device.json` (N-05).
 * A missing file means the defaults, and the defaults are safe: elevation denied, no tool
 * restrictions beyond the Hub's own policy.
 *
 * `maxSandboxMode` (SB-04, INV-26, OQ-09) is the most a bot may reach on this device:
 * `host` (the default, the node user's reach), `scoped` (only the `sandbox` container,
 * with the folders a call names) or `sandboxed` (only the container, no host folder at all).
 * Below `host`, every tool that runs on the host as the node user is refused here; the
 * `sandbox` tool enforces the rest of the ceiling on its own folders.
 *
 * The floor binds the Hub, not the node's own uid: an exec tool the floor allows runs as
 * that uid and can rewrite this file, which takes effect on the next start (SEC-27 review;
 * threat model T2.12, gap G2). Windows ACL checks are not implemented yet.
 */
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Risk } from "@bokybot/protocol";
import { z } from "zod";

export const POLICY_FILE = "policy.json";

/** Lowest to highest: index in this list is the order `maxRisk` compares by. */
export const RISK_ORDER = ["read", "write", "exec", "destructive"] as const;

/** Least to most reach: the order `maxSandboxMode` compares by (SB-02, INV-26). */
export const SANDBOX_MODE_ORDER = ["sandboxed", "scoped", "host"] as const;
export type SandboxCeiling = (typeof SANDBOX_MODE_ORDER)[number];

/** The only tool that runs inside a container, not on the host (N-11, SB-04). */
const CONTAINED_TOOLS: ReadonlySet<string> = new Set(["sandbox"]);

export const NodePolicy = z.object({
  /** Run as root/Administrator. Off unless the owner opts in (T8.01). */
  elevation: z.boolean().default(false),
  /** Tool names this node never runs, whatever the Hub asks. */
  denyTools: z.array(z.string().min(1).max(64)).max(256).default([]),
  /** The highest risk this node will run; anything above it is refused. */
  maxRisk: z.enum(RISK_ORDER).default("destructive"),
  /** The most reach a bot gets on this device; the Hub can't raise it (OQ-09). */
  maxSandboxMode: z.enum(SANDBOX_MODE_ORDER).default("host"),
});
export type NodePolicy = z.infer<typeof NodePolicy>;

/** The floor when `policy.json` is absent: no extra restriction, and never elevated. */
export const DEFAULT_POLICY: NodePolicy = NodePolicy.parse({});

export class PolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyError";
  }
}

export interface PolicyOptions {
  /** Default `process.platform`, injected so the permission rules are testable anywhere. */
  platform?: NodeJS.Platform;
  /** Default `process.geteuid?.()`, injected for the same reason. */
  uid?: number | undefined;
}

let cachedWin32IsAdmin: (() => boolean) | null | undefined;

function loadWin32IsAdmin(): (() => boolean) | null {
  if (cachedWin32IsAdmin !== undefined) return cachedWin32IsAdmin;
  if (
    process.platform !== "win32" ||
    (process.arch !== "x64" && process.arch !== "arm64")
  ) {
    cachedWin32IsAdmin = null;
    return cachedWin32IsAdmin;
  }
  try {
    const ffi = require("bun:ffi") as typeof import("bun:ffi");
    const shell32 = ffi.dlopen("shell32.dll", {
      IsUserAnAdmin: { args: [], returns: "i32" },
    });
    cachedWin32IsAdmin = () => Number(shell32.symbols.IsUserAnAdmin()) !== 0;
    return cachedWin32IsAdmin;
  } catch {
    cachedWin32IsAdmin = null;
    return cachedWin32IsAdmin;
  }
}

/**
 * Whether this process holds elevated privileges (root, or Administrator on Windows).
 * The *effective* uid decides what the process can do, so a setuid wrapper or a service
 * manager that leaves the real uid unprivileged is still elevated (SEC-27 review).
 */
export function isElevated(
  platform: NodeJS.Platform = process.platform,
  euid: number | undefined = process.geteuid?.(),
  win32IsAdmin?: () => boolean,
): boolean {
  if (platform === "win32") {
    const check = win32IsAdmin ?? loadWin32IsAdmin();
    if (!check) return false;
    try {
      return check();
    } catch {
      return false;
    }
  }
  return euid === 0;
}

/**
 * Reads `policy.json` from `dir`, or the defaults when there is no file. A file that
 * another user can read or a malformed one is refused rather than guessed at: a floor
 * that fails open is not a floor.
 */
export function loadNodePolicy(
  dir: string,
  options: PolicyOptions = {},
): NodePolicy {
  const platform = options.platform ?? process.platform;
  const path = join(dir, POLICY_FILE);
  let text: string;
  let fd: number | undefined;
  try {
    // Check and read the same open file, so the file can't be swapped between the two
    // (SEC-27 review); O_NOFOLLOW refuses a symlink at the path (0 on Windows).
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    if (platform !== "win32") {
      const st = fstatSync(fd);
      const uid = options.uid ?? process.geteuid?.();
      if (!st.isFile() || st.uid !== uid) {
        throw new PolicyError(`${path} isn't a file you own`);
      }
      if ((st.mode & 0o077) !== 0) {
        throw new PolicyError(
          `${path} is readable by other users; fix it with chmod 600`,
        );
      }
    }
    text = readFileSync(fd, "utf8");
  } catch (e) {
    if (e instanceof PolicyError) throw e;
    if ((e as { code?: string }).code === "ENOENT") return DEFAULT_POLICY;
    if ((e as { code?: string }).code === "ELOOP") {
      throw new PolicyError(`${path} isn't a file you own`);
    }
    throw new PolicyError("can't read this node's local policy");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new PolicyError("this node's local policy is not valid JSON");
  }
  const parsed = NodePolicy.safeParse(raw);
  if (!parsed.success) {
    throw new PolicyError("this node's local policy is malformed");
  }
  return parsed.data;
}

export type PolicyDecision =
  | { allow: true }
  | {
      allow: false;
      reason: "denied_tool" | "risk_too_high" | "sandbox_ceiling";
    };

/**
 * The start-up guard (T8.01): a node running as root owns the box, so it refuses to
 * start elevated unless the local policy opts in. Pure, so the rule is testable without
 * the test process actually being root (CI never is).
 */
export function elevationDecision(
  policy: NodePolicy,
  elevated: boolean,
): "run" | "refuse" {
  return elevated && !policy.elevation ? "refuse" : "run";
}

/**
 * The floor's verdict for one call. Pure, so the Hub's router, the approval engine and
 * the model all run through the same check. The message names the rule, never the value.
 */
export function checkPolicy(
  policy: NodePolicy,
  tool: string,
  risk: Risk,
): PolicyDecision {
  if (policy.denyTools.includes(tool))
    return { allow: false, reason: "denied_tool" };
  // A risk outside the order (a protocol change, a bad cast) has no place in the
  // comparison: indexOf would return -1, which reads as "below the ceiling". Refuse
  // instead of treating unknown as safe (SEC-27 review, defense in depth).
  if (!RISK_ORDER.includes(risk))
    return { allow: false, reason: "risk_too_high" };
  if (RISK_ORDER.indexOf(risk) > RISK_ORDER.indexOf(policy.maxRisk)) {
    return { allow: false, reason: "risk_too_high" };
  }
  // SB-04: below `host`, a tool that runs as the node user on the host would reach past
  // the ceiling whatever mode the Hub resolved, so only the container is left.
  if (policy.maxSandboxMode !== "host" && !CONTAINED_TOOLS.has(tool)) {
    return { allow: false, reason: "sandbox_ceiling" };
  }
  return { allow: true };
}
