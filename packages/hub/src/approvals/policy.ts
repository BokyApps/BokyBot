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

/** Effective approval tier (`yolo`, `auto`, `paranoid`) for a `DevicePolicy`. */
export function approvalTier(policy: DevicePolicy): ApprovalMode {
  if (policyMode(policy) === "yolo") return "yolo";
  return policy.judge === true ? "auto" : "paranoid";
}

export function decide(
  policy: DevicePolicy,
  risk: Risk,
  tainted: boolean,
): Verdict {
  const mode = policy[risk];
  if (mode === "deny") {
    return {
      decision: "deny",
      reason: `the device's policy doesn't allow ${risk} actions`,
    };
  }
  if (mode === "ask") {
    const judge = policy.judge === true && risk === "destructive";
    return {
      decision: "ask",
      reason: judge && tainted ? "tainted" : "policy",
      judge,
    };
  }
  if (risk === "read" || !tainted || policy.autoWhenTainted.includes(risk)) {
    return { decision: "allow" };
  }
  return { decision: "ask", reason: "tainted", judge: policy.judge === true };
}

const STRICTNESS = { auto: 0, ask: 1, deny: 2 } as const;
const RISKS = ["read", "write", "exec", "destructive"] as const;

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

/** Tightens `policy` to at least `preset` for every risk and `autoWhenTainted`. */
export function tighten(
  policy: DevicePolicy,
  preset: DevicePolicy,
): DevicePolicy {
  const out: DevicePolicy = { ...policy };
  for (const risk of RISKS) {
    if (STRICTNESS[preset[risk]] > STRICTNESS[policy[risk]]) {
      out[risk] = preset[risk];
    }
  }
  const tightened =
    RISKS.some((risk) => out[risk] !== policy[risk]) ||
    policy.autoWhenTainted.some((r) => !preset.autoWhenTainted.includes(r));
  out.autoWhenTainted = policy.autoWhenTainted.filter((r) =>
    preset.autoWhenTainted.includes(r),
  );
  if (preset.destructive === "ask" && preset.judge !== true) {
    delete out.judge;
  } else if (preset.judge === true && tightened) {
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
  before: DevicePolicy,
  after: DevicePolicy,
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
