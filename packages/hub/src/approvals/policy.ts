/**
 * The policy decision for one call (H-13): what a device's policy says about a call of this
 * risk, on a run that is or isn't tainted. Pure, so every mode and every edge is a table test.
 *
 * - `deny` refuses; `ask` goes to a human, or first to Boss (the approval model) when the
 *   policy enables it (*Auto*, `judge: true`) for tainted calls and destructive actions, so
 *   work the user asked for proceeds without babysitting (decisions.md, 2026-12-16).
 * - Read runs whenever its mode is `auto`, tainted or not: INV-10 forces `ask` on write, exec
 *   and destructive only.
 * - Paranoid mode and the Cautious bot preset (`judge` absent) always ask a person directly.
 * - Yolo asks nobody (`approvalTier`), save an explicit `deny` its owner set by hand.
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

/**
 * How a policy treats the Hub's extra approval rules (secret places, root commands, taint on
 * destructive or egress calls, always-ask tools): *yolo* is exactly the Yolo preset, so
 * nothing asks at all; *auto* enables Boss (`judge: true`), so what would ask goes to Boss
 * first; anything else, the Paranoid preset or a policy its owner set risk by risk without
 * Boss, is *paranoid* and asks a person directly.
 */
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
  return {
    decision: "ask",
    reason: "tainted",
    judge: policy.judge === true,
  };
}

const STRICTNESS = { auto: 0, ask: 1, deny: 2 } as const;
const RISKS = ["read", "write", "exec", "destructive"] as const;

/**
 * Security and Approvals (decisions.md 2026-12-16): a mode's policy with only the explicit
 * `deny`s an owner set on a device carried over. Every other risk-by-risk setting (a
 * leftover `ask`, say) is dropped, so it can never override Auto or Yolo.
 */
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

/**
 * A mode change applied to a device its owner set risk by risk (H-13 review, 2026-10-10): each
 * risk moves to whichever is stricter, the device's own setting or the mode's, so choosing a
 * mode can tighten such a device but never loosens what its owner chose for it.
 */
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
  // A preset that asks a human directly on destructive without enabling the judge (Paranoid
  // / Cautious) turns off Boss too, so a Cautious bot on an Auto device still asks a person
  // directly.
  if (preset.destructive === "ask" && preset.judge !== true) {
    delete out.judge;
  } else if (preset.judge === true && tightened) {
    // An Auto preset that tightened a looser (Yolo) policy brings Boss with it: the asks it
    // added are Boss's to decide, as on an Auto device, not a person's.
    out.judge = true;
  }
  return out;
}

function verdictRank(v: Verdict): number {
  if (v.decision === "deny") return 3;
  if (v.decision === "ask") return v.judge ? 1 : 2;
  return 0;
}

/**
 * The stricter of two verdicts (OB-90): `deny > ask(human-only) > ask(judge-eligible) > allow`.
 * When a tool's effective risk is promoted above its declared risk (e.g. `shell` `exec` ->
 * `destructive`), evaluating both and taking the stricter verdict ensures promotion can
 * never weaken an owner's per-device policy (such as `exec: deny` + `destructive: auto`,
 * or a human-only `exec: ask`).
 */
/**
 * OB-94: whether `after` loosens any authorization outcome compared to `before` — either by
 * adding a risk to `autoWhenTainted`, or by moving any `(risk, tainted)` pair to a looser
 * `verdictRank` (`deny > ask(human) > ask(judge) > allow`). Transitions like `yolo -> auto`
 * tighten every outcome and return false; `paranoid -> auto` or `auto -> yolo` return true.
 */
export function widensPolicy(
  before: DevicePolicy,
  after: DevicePolicy,
): boolean {
  if (after.autoWhenTainted.some((r) => !before.autoWhenTainted.includes(r))) {
    return true;
  }
  for (const risk of RISKS) {
    for (const tainted of [false, true]) {
      if (
        verdictRank(decide(after, risk, tainted)) <
        verdictRank(decide(before, risk, tainted))
      ) {
        return true;
      }
    }
  }
  return false;
}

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

/**
 * For a run nobody can answer an approval for (tests, and embedders without clients): Auto,
 * with every ask refused instead of waiting. Read runs; untainted write and exec run;
 * destructive and tainted calls are refused. It was M1's whole policy.
 */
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
