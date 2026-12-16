/**
 * Step-up gating for sensitive client methods (T1.02, OB-94).
 *
 * 2026-12-16 (Sarel): an active signed-in session is enough everywhere. The 10-minute
 * "recent sign-in" wall (`REAUTH_MS`) no longer gates any method: a live session (<=3 days
 * idle, <30 days old, not revoked, user not disabled) may make any change its role allows.
 * What still holds: a dead/revoked/expired session is refused, a claimed Hub refuses a
 * connection with no session, `SESSION_ONLY_METHODS` refuse the bootstrap token, and
 * owner-only / cross-user checks stay in each handler.
 *
 * The directional `widens*` classifiers and `STRICT_STEP_UP` below are kept as the record of
 * which changes widen power (tests and Hub settings still classify with them), but `strict`
 * no longer asks for a recent sign-in.
 */
import {
  type ApprovalMode,
  approvalPolicy,
  type DevicePolicy,
  ErrorCode,
  normalizeApprovalMode,
  RpcError,
  type SkillCuratorConfig,
  type UserId,
} from "@bokybot/protocol";
import { keepDenies, widensPolicy } from "../approvals/policy.ts";
import type { ClientIdentity } from "../auth.ts";
import type { ClientConnection } from "../connection.ts";
import type { ConnectionHandler } from "../handler.ts";

/**
 * Sensitive client methods that pass through step-up gating (T1.02). Connections without a
 * session (the bootstrap token) pass only while the Hub is unclaimed: then they are the
 * owner, setting it up.
 */
export const STEP_UP_METHODS = [
  "provider.add",
  "provider.update",
  "provider.remove",
  "provider.signIn",
  "device.approve",
  "device.revoke",
  "device.delete",
  // A skill becomes instructions every run that enables it reads (H-42).
  "skill.approveProposal",
  // Merging or deleting installed skills is the same act, and pinning and the curator's
  // settings decide what gets proposed at all (K-03).
  "skill.approveCuratorProposal",
  "skill.setSkillPinned",
  "skill.setCuratorConfig",
  // Installing a signed registry entry (per-bot enablement stays separate; H-52).
  "registry.install",
  // What runs without asking, and who can reach a device (H-13).
  "device.setPolicy",
  "device.share",
  // Marking a device as for bots only lets a command ask for root there without asking
  // (SB-05), so it is as big a change as a policy change.
  "device.setBotOnly",
  "user.setApprovalMode",
  // Security and Approvals: one bot's mode on one device (an active session is enough).
  "approval.setBotDeviceMode",
  // Lets a member spend more of what the owner pays for (H-18).
  "usage.setBudget",
  // What an MCP server may tell a model, and whether its calls ask (SEC-41).
  "mcp.approve",
  "mcp.setServer",
  // Keeping a found secret makes it a lasting credential a bot may send somewhere (H-64).
  "secret.keep",
  "secret.saveToVault",
  // SV-02: a stored value is shown or changed only after the person proves who they are;
  // a left-open session must not be able to open the Secret Vault.
  "vault.update",
  "vault.reveal",
  "folder.roots.set",
  // DF-55: `runtime.list` and `runtime.scan` only read (owner-only in the handler), so they
  // are not here: a setup session older than `REAUTH_MS` left every brain card checking,
  // and an install's progress poll stopped ten minutes in. Every runtime change still is.
  "runtime.check",
  "runtime.install",
  "runtime.cancel",
  "runtime.enable",
  // Dedicated Hub-wide Approval Brain for Auto mode; `brain.approval.get` only reads.
  "brain.approval.set",
  "brain.swarm.set",
  "runtime.account.add",
  "runtime.account.rename",
  "runtime.account.remove",
  "runtime.login.start",
  "runtime.login.submit",
  "runtime.login.cancel",
  "runtime.login.signOut",
  // RF-14: mutating Layer 2 runtime configuration (reading diagnostics is owner-only).
  "hub.config.set",
  // 1-click Hub update trigger: owner only + strict step-up.
  "hub.update.apply",
  // NU-01: replacing a device's node binary runs new code there; cancelling a queued one
  // is the same decision undone.
  "device.update.push",
  "device.update.pushAll",
  "device.update.cancel",
  // External Bot Bridge: a bridge token is lasting access to bots, and a webhook URL sends
  // their messages somewhere new. Listing, testing and deleting only read or remove.
  "bridge.create",
  "bridge.update",
  "bridge.rotateToken",
  "bridge.rotateWebhookSecret",
] as const;

/**
 * OB-94 classification: methods that always widen power. Each creates lasting access,
 * touches credentials or vault secrets, sends data/prompts somewhere new, removes an approval
 * check, installs/executes new code, or repoints bots' accounts. Since 2026-12-16 an active
 * session is enough for them too; the list records the classification.
 */
export const STRICT_STEP_UP: readonly string[] = [
  "device.approve",
  "device.share",
  "provider.add",
  "provider.update",
  "provider.signIn",
  "runtime.account.add",
  "runtime.account.remove",
  "runtime.login.start",
  "runtime.login.submit",
  "runtime.install",
  "runtime.enable",
  "brain.approval.set",
  "mcp.approve",
  "mcp.setServer",
  "skill.approveProposal",
  "skill.approveCuratorProposal",
  "secret.keep",
  "secret.saveToVault",
  "vault.update",
  "vault.reveal",
  "hub.config.set",
  "hub.update.apply",
  "device.update.push",
  "device.update.pushAll",
  "bridge.create",
  "bridge.update",
  "bridge.rotateToken",
];

/**
 * Live state read synchronously by directional step-up predicates. When absent, every
 * state-dependent directional method fails closed (classified as widening).
 */
export interface StepUpState {
  devicePolicy: (userId: UserId, deviceId: string) => DevicePolicy | null;
  userApprovalMode: (userId: UserId) => ApprovalMode | null;
  userDevicePolicies: (userId: UserId) => readonly DevicePolicy[];
  dailyBudget: (targetUserId: string) => {
    exists: boolean;
    dailyTokens: number | null;
  };
  folderRoots: () => readonly string[];
  curatorConfig: () => SkillCuratorConfig;
}

const RISK_MODES = new Set(["auto", "ask", "deny"]);
const RISK_KEYS = new Set(["read", "write", "exec", "destructive"]);

function isDevicePolicy(v: unknown): v is DevicePolicy {
  if (!v || typeof v !== "object") return false;
  const p = v as Record<string, unknown>;
  if (
    !RISK_MODES.has(String(p.read)) ||
    !RISK_MODES.has(String(p.write)) ||
    !RISK_MODES.has(String(p.exec)) ||
    !RISK_MODES.has(String(p.destructive))
  ) {
    return false;
  }
  if (
    !Array.isArray(p.autoWhenTainted) ||
    !p.autoWhenTainted.every((r) => typeof r === "string" && RISK_KEYS.has(r))
  ) {
    return false;
  }
  return p.judge === undefined || typeof p.judge === "boolean";
}

/** Widening a device's approval policy (or targeting an unknown device/policy) = strict. */
export function widensDevicePolicy(
  conn: ClientConnection,
  params: unknown,
  state: StepUpState | undefined,
): boolean {
  if (!state || !params || typeof params !== "object") return true;
  const p = params as { deviceId?: unknown; mode?: unknown; policy?: unknown };
  if (typeof p.deviceId !== "string") return true;
  const before = state.devicePolicy(conn.identity.userId, p.deviceId);
  if (!before) return true;
  let after: DevicePolicy;
  // A legacy mode name (`manual`, `smart`, …) is read as the mode it now stands for.
  const mode =
    typeof p.mode === "string" ? normalizeApprovalMode(p.mode) : undefined;
  if (mode !== undefined) {
    after = approvalPolicy(mode);
  } else if (isDevicePolicy(p.policy)) {
    after = p.policy;
  } else {
    return true;
  }
  return widensPolicy(before, after);
}

/**
 * Widening the user's default approval mode OR widening any owned device's effective policy
 * (e.g. a device on `paranoid` moved to `auto` even if the user default was `yolo`) = strict.
 */
export function widensApprovalMode(
  conn: ClientConnection,
  params: unknown,
  state: StepUpState | undefined,
): boolean {
  if (!state || !params || typeof params !== "object") return true;
  const raw = (params as { mode?: unknown }).mode;
  const mode = typeof raw === "string" ? normalizeApprovalMode(raw) : undefined;
  if (mode === undefined) return true;
  const beforeMode = state.userApprovalMode(conn.identity.userId);
  if (!beforeMode) return true;
  const preset = approvalPolicy(mode);
  if (widensPolicy(approvalPolicy(beforeMode), preset)) return true;
  for (const policy of state.userDevicePolicies(conn.identity.userId)) {
    if (widensPolicy(policy, keepDenies(policy, preset))) return true;
  }
  return false;
}

/** Marking a device bot-only removes root confirmations = strict; turning it off = everyday. */
export function widensBotOnly(params: unknown): boolean {
  if (!params || typeof params !== "object") return true;
  const p = params as { deviceId?: unknown; botOnly?: unknown };
  return !(typeof p.deviceId === "string" && p.botOnly === false);
}

/** Raising or clearing (`null`) a member's daily token budget = strict; lowering = everyday. */
export function widensBudget(
  params: unknown,
  state: StepUpState | undefined,
): boolean {
  if (!state || !params || typeof params !== "object") return true;
  const p = params as { targetUserId?: unknown; dailyTokens?: unknown };
  if (typeof p.targetUserId !== "string") return true;
  if (
    typeof p.dailyTokens !== "number" ||
    !Number.isFinite(p.dailyTokens) ||
    p.dailyTokens < 0
  ) {
    return true;
  }
  const current = state.dailyBudget(p.targetUserId);
  if (!current.exists) return true;
  if (current.dailyTokens === null) return false;
  return p.dailyTokens > current.dailyTokens;
}

/** Adding any folder root not already allowed = strict; removing/subset = everyday. */
export function widensFolderRoots(
  params: unknown,
  state: StepUpState | undefined,
): boolean {
  if (!state || !params || typeof params !== "object") return true;
  const roots = (params as { roots?: unknown }).roots;
  if (!Array.isArray(roots)) return true;
  const prev = new Set(state.folderRoots());
  for (const entry of roots) {
    if (typeof entry !== "string") return true;
    if (!prev.has(entry)) return true;
  }
  return false;
}

/** Unpinning a skill lets the curator disable/merge/remove it = strict; pinning = everyday. */
export function widensSkillPin(params: unknown): boolean {
  if (!params || typeof params !== "object") return true;
  const p = params as { name?: unknown; pinned?: unknown };
  return !(typeof p.name === "string" && p.pinned === true);
}

/** Enabling or expanding skill curator review/scope = strict; disabling/narrowing = everyday. */
export function widensCuratorConfig(
  params: unknown,
  state: StepUpState | undefined,
): boolean {
  if (!state || !params || typeof params !== "object") return true;
  const cfg = (params as { config?: unknown }).config;
  if (!cfg || typeof cfg !== "object") return true;
  const c = cfg as Partial<SkillCuratorConfig>;
  if (
    typeof c.enabled !== "boolean" ||
    typeof c.reviewEnabled !== "boolean" ||
    typeof c.includeInstalled !== "boolean" ||
    typeof c.includeBundled !== "boolean" ||
    typeof c.unusedDays !== "number" ||
    !Number.isFinite(c.unusedDays)
  ) {
    return true;
  }
  const before = state.curatorConfig();
  if (c.reviewEnabled && !before.reviewEnabled) return true;
  if (c.includeInstalled && !before.includeInstalled) return true;
  if (c.includeBundled && !before.includeBundled) return true;
  if (c.enabled && !before.enabled) return true;
  return false;
}

/**
 * OB-94: Hub feature/sandbox switches (`hub.settings.set`). Disabling the OS sandbox
 * (`runtimeSandbox: false`) or turning on sharing, devices, routines or projects = strict;
 * turning the OS sandbox on or disabling a feature surface = everyday. Unknown keys fail
 * closed as strict.
 */
export function widensHubSetting(key: unknown, value: unknown): boolean {
  if (typeof value !== "boolean") return true;
  if (key === "runtimeSandbox") return value === false;
  if (
    key === "sharing" ||
    key === "devices" ||
    key === "routines" ||
    key === "projects"
  ) {
    return value === true;
  }
  return true;
}

/** Turning swarm spawning on for a brain widens its authority = strict; turning it off = everyday. */
export function widensBrainSwarm(params: unknown): boolean {
  return (params as { allowSwarm?: unknown } | null)?.allowSwarm !== false;
}

/**
 * OB-94: for non-`once`, non-`deny` `approval.respond` calls (`STEP_UP_WHEN`), only a
 * bounded `screen_session` grant is everyday; `always_device` (and any unknown scope) widens
 * device policy. Classification only: an active session is enough for either (2026-12-16).
 */
export function isStrictApprovalRespond(params: unknown): boolean {
  const p = params as { scope?: unknown } | null;
  return p?.scope !== "screen_session";
}

export type DirectionalPredicate = (
  conn: ClientConnection,
  params: unknown,
  state: StepUpState | undefined,
) => boolean;

/**
 * OB-94: `STEP_UP_METHODS` whose direction (widening or narrowing) depends on params.
 * `true` = widening. Every predicate fails closed on missing/unknown/ambiguous inputs or
 * absent `state`. Classification only: an active session is enough either way (2026-12-16).
 */
export const DIRECTIONAL_STEP_UP: Readonly<
  Record<string, DirectionalPredicate>
> = {
  "device.setPolicy": widensDevicePolicy,
  "user.setApprovalMode": widensApprovalMode,
  "device.setBotOnly": (_conn, params) => widensBotOnly(params),
  "usage.setBudget": (_conn, params, state) => widensBudget(params, state),
  "folder.roots.set": (_conn, params, state) =>
    widensFolderRoots(params, state),
  "skill.setSkillPinned": (_conn, params) => widensSkillPin(params),
  "skill.setCuratorConfig": (_conn, params, state) =>
    widensCuratorConfig(params, state),
  "brain.swarm.set": (_conn, params) => widensBrainSwarm(params),
};

/**
 * Methods that need step-up only for some params. `approval.respond` with `always_device` or
 * `screen_session` needs an active signed-in session (H-13 review; OB-94; recent-sign-in wall
 * removed 2026-12-16); approving or denying one call (`once` / `deny`) stays plain.
 */
export const STEP_UP_WHEN: Readonly<
  Record<string, (params: unknown) => boolean>
> = {
  "approval.respond": (params) => {
    const p = params as { decision?: unknown; scope?: unknown } | null;
    return p?.decision !== "deny" && p?.scope !== "once";
  },
};

/**
 * Methods only a signed-in person may call, claimed or not (H-12 review M1). Approving a
 * device makes a lasting credential in the owner's account; the bootstrap token must not
 * be able to make one that outlives the claim (R11). Before the claim, nodes connect with
 * the token itself and need no approval.
 */
export const SESSION_ONLY_METHODS = ["device.approve"] as const;

export interface RecentAuthCheck {
  /** The session proved who it is within `REAUTH_MS`. Used only when `trusted` is absent. */
  recent: (sessionDigest: string) => boolean;
  /** A live session (not idle, not expired, not revoked). Preferred over `recent`. */
  trusted?: (sessionDigest: string) => boolean;
  claimed: () => boolean;
  /** Live state for directional widening classification (kept for callers; not enforced). */
  state?: StepUpState;
}

/**
 * Throws ReauthRequired unless the connection has an active signed-in session, or is the
 * bootstrap token on an unclaimed Hub. `_strict` is accepted for compatibility and no longer
 * demands a recent (10-minute) sign-in: an active session is sufficient (2026-12-16).
 */
export function assertRecentAuth(
  conn: ClientConnection,
  check: RecentAuthCheck,
  _strict = false,
): void {
  const s = (conn.identity as ClientIdentity).session;
  // No session means the bootstrap token: the owner during setup, nobody once claimed.
  const alive = check.trusted ?? check.recent;
  if (s === undefined ? check.claimed() : !alive(s)) {
    throw new RpcError(
      ErrorCode.ReauthRequired,
      "your sign-in has ended: sign in again",
    );
  }
}

export function requireRecentAuth(
  handler: ConnectionHandler,
  check: RecentAuthCheck,
): ConnectionHandler {
  const methods = handler.client?.methods;
  if (!methods) return handler;
  const gated: Record<string, unknown> = { ...methods };
  const always = () => true;
  const rules: [string, (params: unknown) => boolean][] = [
    ...STEP_UP_METHODS.map((name) => [name, always] as [string, typeof always]),
    ...Object.entries(STEP_UP_WHEN),
  ];
  for (const [name, applies] of rules) {
    const inner = (methods as Record<string, unknown>)[name];
    if (typeof inner !== "function") continue;
    gated[name] = (conn: ClientConnection, params: unknown) => {
      if (!applies(params)) {
        return (inner as (c: ClientConnection, p: unknown) => unknown)(
          conn,
          params,
        );
      }
      const s = (conn.identity as ClientIdentity).session;
      // No session means the bootstrap token: the owner during setup, nobody once claimed.
      if (
        s === undefined &&
        (SESSION_ONLY_METHODS as readonly string[]).includes(name)
      ) {
        throw new RpcError(
          ErrorCode.Forbidden,
          "sign in to the Hub to approve a device",
        );
      }
      // An active session is enough (2026-12-16): no recent-sign-in wall.
      assertRecentAuth(conn, check);
      return (inner as (c: ClientConnection, p: unknown) => unknown)(
        conn,
        params,
      );
    };
  }
  return {
    ...handler,
    client: {
      ...handler.client,
      methods: gated as NonNullable<typeof methods>,
    },
  };
}
