/**
 * Pure policy evaluation for a single tool call (H-13).
 */
import {
  type ApprovalMode,
  approvalPolicy,
  type DevicePolicy,
  policyMode,
  type Risk,
} from "@bokybot/protocol";
import type { Authorization, CallToAuthorize } from "../agent/loop.ts";

export type Verdict =
  | { decision: "allow" }
  | { decision: "deny"; reason: string }
  | { decision: "ask"; reason: "policy" | "tainted"; judge: boolean };

export type ApprovalGate = "auto" | "ask_judge" | "ask_human" | "deny";
export type TaintFallbackGate = "ask_judge" | "ask_human";

/**
 * Runtime policy view extending persisted `DevicePolicy` with an optional
 * independent `taintFallback` gate so `tighten` is strictly pointwise `max`
 * without downgrading human-only `ask` to `ask_judge`.
 */
export type EffectiveDevicePolicy = DevicePolicy & {
  taintFallback?: TaintFallbackGate | undefined;
};

const GATE_RANK: Record<ApprovalGate, number> = {
  auto: 0,
  ask_judge: 1,
  ask_human: 2,
  deny: 3,
};

function maxGate(a: ApprovalGate, b: ApprovalGate): ApprovalGate {
  return GATE_RANK[a] >= GATE_RANK[b] ? a : b;
}

/** 4-level clean gate (`auto < ask_judge < ask_human < deny`) for one risk. */
export function cleanGateOf(
  policy: EffectiveDevicePolicy,
  risk: Risk,
): ApprovalGate {
  const mode = policy[risk];
  if (mode === "deny") return "deny";
  if (mode === "ask") {
    return policy.judge === true && risk === "destructive"
      ? "ask_judge"
      : "ask_human";
  }
  return "auto";
}

/** Effective gate when a call runs in a tainted run without `autoWhenTainted`. */
export function taintFallbackOf(
  policy: EffectiveDevicePolicy,
): TaintFallbackGate {
  if (policy.taintFallback !== undefined) return policy.taintFallback;
  return policy.judge === true ? "ask_judge" : "ask_human";
}

/** Effective 4-level gate for `(policy, risk, tainted)`. */
export function effectiveGateOf(
  policy: EffectiveDevicePolicy,
  risk: Risk,
  tainted: boolean,
): ApprovalGate {
  const clean = cleanGateOf(policy, risk);
  if (!tainted || clean === "deny") return clean;
  if (risk === "read" || policy.autoWhenTainted.includes(risk)) return clean;
  return maxGate(clean, taintFallbackOf(policy));
}

/** Effective approval tier (`yolo`, `auto`, `paranoid`) for a `DevicePolicy`. */
export function approvalTier(policy: EffectiveDevicePolicy): ApprovalMode {
  if (policyMode(policy) === "yolo") return "yolo";
  return policy.judge === true || policy.taintFallback === "ask_judge"
    ? "auto"
    : "paranoid";
}

export function decide(
  policy: EffectiveDevicePolicy,
  risk: Risk,
  tainted: boolean,
): Verdict {
  const clean = cleanGateOf(policy, risk);
  if (clean === "deny") {
    return {
      decision: "deny",
      reason: `the device's policy doesn't allow ${risk} actions`,
    };
  }
  const gate = effectiveGateOf(policy, risk, tainted);
  if (gate === "auto") {
    return { decision: "allow" };
  }
  if (gate === "ask_judge") {
    return {
      decision: "ask",
      reason: tainted ? "tainted" : "policy",
      judge: true,
    };
  }
  return {
    decision: "ask",
    reason: clean === "ask_human" ? "policy" : "tainted",
    judge: false,
  };
}

const RISKS = ["read", "write", "exec", "destructive"] as const;
const TAINT_SENSITIVE_RISKS = ["write", "exec", "destructive"] as const;

/** Applies a mode preset while preserving only explicit `deny` settings from `policy`. */
export function keepDenies(
  policy: DevicePolicy,
  preset: DevicePolicy,
): DevicePolicy {
  const out: DevicePolicy = {
    ...preset,
    autoWhenTainted: [...preset.autoWhenTainted],
  };
  for (const risk of RISKS) {
    if (policy[risk] === "deny") out[risk] = "deny";
  }
  return out;
}

function gateToPolicyMode(gate: ApprovalGate): DevicePolicy["read"] {
  if (gate === "deny") return "deny";
  if (gate === "auto") return "auto";
  return "ask";
}

/**
 * Strictly monotonic policy tightening: pointwise `max` across the 4-level
 * ordered gate (`auto < ask_judge < ask_human < deny`) and independent
 * `taintFallback` gate, so `widensPolicy(policy, tighten(policy, preset))`
 * is always `false`.
 */
export function tighten(
  policy: EffectiveDevicePolicy,
  preset: EffectiveDevicePolicy,
): EffectiveDevicePolicy {
  const clean = {
    read: maxGate(cleanGateOf(policy, "read"), cleanGateOf(preset, "read")),
    write: maxGate(cleanGateOf(policy, "write"), cleanGateOf(preset, "write")),
    exec: maxGate(cleanGateOf(policy, "exec"), cleanGateOf(preset, "exec")),
    destructive: maxGate(
      cleanGateOf(policy, "destructive"),
      cleanGateOf(preset, "destructive"),
    ),
  };
  const autoWhenTainted = policy.autoWhenTainted.filter((r) =>
    preset.autoWhenTainted.includes(r),
  );

  let needsHumanTaintFallback = false;
  let needsJudgeTaintFallback = false;
  for (const risk of TAINT_SENSITIVE_RISKS) {
    if (autoWhenTainted.includes(risk)) continue;
    const reqTainted = maxGate(
      effectiveGateOf(policy, risk, true),
      effectiveGateOf(preset, risk, true),
    );
    if (GATE_RANK[reqTainted] > GATE_RANK[clean[risk]]) {
      if (reqTainted === "ask_human") {
        needsHumanTaintFallback = true;
      } else if (reqTainted === "ask_judge") {
        needsJudgeTaintFallback = true;
      }
    }
  }

  const resolvedTaintFallback: TaintFallbackGate = needsHumanTaintFallback
    ? "ask_human"
    : needsJudgeTaintFallback
      ? "ask_judge"
      : clean.destructive === "ask_judge"
        ? "ask_judge"
        : "ask_human";

  const out: EffectiveDevicePolicy = {
    read: gateToPolicyMode(clean.read),
    write: gateToPolicyMode(clean.write),
    exec: gateToPolicyMode(clean.exec),
    destructive: gateToPolicyMode(clean.destructive),
    autoWhenTainted,
  };

  if (clean.destructive === "ask_judge") {
    out.judge = true;
    if (resolvedTaintFallback === "ask_human") {
      out.taintFallback = "ask_human";
    }
  } else if (clean.destructive === "ask_human") {
    if (resolvedTaintFallback === "ask_judge") {
      out.taintFallback = "ask_judge";
    }
  } else if (resolvedTaintFallback === "ask_judge") {
    out.judge = true;
  }

  return out;
}

function verdictRank(v: Verdict): number {
  if (v.decision === "deny") return 3;
  if (v.decision === "ask") return v.judge ? 1 : 2;
  return 0;
}

/** Whether `after` loosens any authorization outcome compared to `before` (OB-94). */
export function widensPolicy(
  before: EffectiveDevicePolicy,
  after: EffectiveDevicePolicy,
): boolean {
  if (after.autoWhenTainted.some((r) => !before.autoWhenTainted.includes(r))) {
    return true;
  }
  return RISKS.some((risk) =>
    [false, true].some(
      (tainted) =>
        verdictRank(decide(after, risk, tainted)) <
        verdictRank(decide(before, risk, tainted)),
    ),
  );
}

/** Stricter of two verdicts (`deny > ask(human) > ask(judge) > allow`, OB-90). */
export function stricterVerdict(a: Verdict, b: Verdict): Verdict {
  const ra = verdictRank(a);
  const rb = verdictRank(b);
  if (ra !== rb) return ra > rb ? a : b;
  if (a.decision === "ask" && b.decision === "ask") {
    return a.reason === "tainted" || b.reason === "tainted"
      ? { decision: "ask", reason: "tainted", judge: a.judge }
      : a;
  }
  return a;
}

/** Unattended fallback policy: Auto with all asks denied. */
export function unattendedPolicy(call: CallToAuthorize): Authorization {
  const auto = approvalPolicy("auto");
  const base = decide(auto, call.risk, call.tainted);
  const v =
    call.declaredRisk !== undefined && call.declaredRisk !== call.risk
      ? stricterVerdict(decide(auto, call.declaredRisk, call.tainted), base)
      : base;
  if (v.decision !== "ask") return v;
  return {
    decision: "deny",
    reason:
      v.reason === "tainted"
        ? "this run read untrusted content, and nobody is here to approve a write or command"
        : "this needs an approval, and nobody is here to give one",
  };
}
