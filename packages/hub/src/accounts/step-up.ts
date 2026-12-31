/**
 * Step-up gating for sensitive client methods (T1.02, OB-94).
 * Active sessions are sufficient everywhere (2026-12-16); dead/revoked/expired sessions
 * and unclaimed-bootstrap restrictions (`SESSION_ONLY_METHODS`) are still enforced.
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

export const STEP_UP_METHODS = [
  "provider.add",
  "provider.update",
  "provider.remove",
  "provider.signIn",
  "device.approve",
  "device.revoke",
  "device.delete",
  "skill.approveProposal",
  "skill.approveCuratorProposal",
  "skill.setSkillPinned",
  "skill.setCuratorConfig",
  "registry.install",
  "device.setPolicy",
  "device.share",
  "device.setBotOnly",
  "user.setApprovalMode",
  "approval.setBotDeviceMode",
  "usage.setBudget",
  "mcp.approve",
  "mcp.setServer",
  "secret.keep",
  "secret.saveToVault",
  "vault.update",
  "vault.reveal",
  "folder.roots.set",
  "runtime.check",
  "runtime.install",
  "runtime.cancel",
  "runtime.enable",
  "brain.approval.set",
  "brain.computerUse.set",
  "brain.backup.set",
  "brain.swarm.set",
  "brain.subtaskGuardrails.set",
  "brain.share.upsert",
  "runtime.account.add",
  "runtime.account.rename",
  "runtime.account.remove",
  "runtime.login.start",
  "runtime.login.submit",
  "runtime.login.cancel",
  "runtime.login.signOut",
  "hub.config.set",
  "hub.update.apply",
  "device.update.push",
  "device.update.pushAll",
  "device.update.cancel",
  "bridge.create",
  "bridge.update",
  "bridge.rotateToken",
  "bridge.rotateWebhookSecret",
] as const;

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
  "brain.computerUse.set",
  "brain.backup.set",
  "brain.share.upsert",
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

function widensDevicePolicy(
  conn: ClientConnection,
  params: unknown,
  state: StepUpState | undefined,
): boolean {
  if (!state || !params || typeof params !== "object") return true;
  const p = params as { deviceId?: unknown; mode?: unknown; policy?: unknown };
  if (typeof p.deviceId !== "string") return true;
  const before = state.devicePolicy(conn.identity.userId, p.deviceId);
  if (!before) return true;
  const mode =
    typeof p.mode === "string" ? normalizeApprovalMode(p.mode) : undefined;
  const after =
    mode !== undefined
      ? approvalPolicy(mode)
      : isDevicePolicy(p.policy)
        ? p.policy
        : null;
  return after ? widensPolicy(before, after) : true;
}

function widensApprovalMode(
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
  return state
    .userDevicePolicies(conn.identity.userId)
    .some((policy) => widensPolicy(policy, keepDenies(policy, preset)));
}

function widensBotOnly(params: unknown): boolean {
  if (!params || typeof params !== "object") return true;
  const p = params as { deviceId?: unknown; botOnly?: unknown };
  return !(typeof p.deviceId === "string" && p.botOnly === false);
}

function widensBudget(
  params: unknown,
  state: StepUpState | undefined,
): boolean {
  if (!state || !params || typeof params !== "object") return true;
  const p = params as { targetUserId?: unknown; dailyTokens?: unknown };
  if (
    typeof p.targetUserId !== "string" ||
    typeof p.dailyTokens !== "number" ||
    !Number.isFinite(p.dailyTokens) ||
    p.dailyTokens < 0
  ) {
    return true;
  }
  const current = state.dailyBudget(p.targetUserId);
  if (!current.exists) return true;
  return current.dailyTokens !== null && p.dailyTokens > current.dailyTokens;
}

function widensFolderRoots(
  params: unknown,
  state: StepUpState | undefined,
): boolean {
  if (!state || !params || typeof params !== "object") return true;
  const roots = (params as { roots?: unknown }).roots;
  if (!Array.isArray(roots)) return true;
  const prev = new Set(state.folderRoots());
  return roots.some((entry) => typeof entry !== "string" || !prev.has(entry));
}

function widensSkillPin(params: unknown): boolean {
  if (!params || typeof params !== "object") return true;
  const p = params as { name?: unknown; pinned?: unknown };
  return !(typeof p.name === "string" && p.pinned === true);
}

function widensCuratorConfig(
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
  return (
    (c.reviewEnabled && !before.reviewEnabled) ||
    (c.includeInstalled && !before.includeInstalled) ||
    (c.includeBundled && !before.includeBundled) ||
    (c.enabled && !before.enabled)
  );
}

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

export function widensBrainSwarm(params: unknown): boolean {
  return (params as { allowSwarm?: unknown } | null)?.allowSwarm !== false;
}

export function widensBrainSubtaskGuardrails(params: unknown): boolean {
  if (!params || typeof params !== "object") return true;
  const p = params as {
    allowSubtaskModels?: unknown;
    allowOtherBrains?: unknown;
  };
  const m = p.allowSubtaskModels;
  const b = p.allowOtherBrains;
  const mValid = m === undefined || typeof m === "boolean";
  const bValid = b === undefined || typeof b === "boolean";
  if (!mValid || !bValid || (m === undefined && b === undefined)) return true;
  return m === true || b === true;
}

export type DirectionalPredicate = (
  conn: ClientConnection,
  params: unknown,
  state: StepUpState | undefined,
) => boolean;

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
  "brain.subtaskGuardrails.set": (_conn, params) =>
    widensBrainSubtaskGuardrails(params),
};

export const STEP_UP_WHEN: Readonly<
  Record<string, (params: unknown) => boolean>
> = {
  "approval.respond": (params) => {
    const p = params as { decision?: unknown; scope?: unknown } | null;
    return p?.decision !== "deny" && p?.scope !== "once";
  },
};

export const SESSION_ONLY_METHODS = ["device.approve"] as const;

export interface RecentAuthCheck {
  recent: (sessionDigest: string) => boolean;
  trusted?: (sessionDigest: string) => boolean;
  claimed: () => boolean;
  state?: StepUpState;
}

export function assertRecentAuth(
  conn: ClientConnection,
  check: RecentAuthCheck,
  _strict = false,
): void {
  const s = (conn.identity as ClientIdentity).session;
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
      if (
        s === undefined &&
        (SESSION_ONLY_METHODS as readonly string[]).includes(name)
      ) {
        throw new RpcError(
          ErrorCode.Forbidden,
          "sign in to the Hub to approve a device",
        );
      }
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
