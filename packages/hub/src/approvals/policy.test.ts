import { describe, expect, test } from "bun:test";
import {
  approvalPolicy,
  type DevicePolicy,
  defaultDevicePolicy,
  type Risk,
  safetyPresetPolicy,
} from "@bokybot/protocol";
import { decide, stricterVerdict, tighten, type Verdict } from "./policy.ts";

const RISKS: Risk[] = ["read", "write", "exec", "destructive"];
const short = (v: ReturnType<typeof decide>) =>
  v.decision === "ask"
    ? `ask:${v.reason}${v.judge ? "+judge" : ""}`
    : v.decision;

describe("decide", () => {
  // [mode, tainted] → read, write, exec, destructive
  const table: [string, boolean, string[]][] = [
    ["manual", false, ["allow", "ask:policy", "ask:policy", "ask:policy"]],
    ["manual", true, ["allow", "ask:policy", "ask:policy", "ask:policy"]],
    ["smart", false, ["allow", "allow", "allow", "ask:policy+judge"]],
    [
      "smart",
      true,
      ["allow", "ask:tainted+judge", "ask:tainted+judge", "ask:tainted+judge"],
    ],
    ["yolo", false, ["allow", "allow", "allow", "allow"]],
    ["yolo", true, ["allow", "allow", "allow", "allow"]],
  ];
  for (const [mode, tainted, want] of table) {
    test(`${mode}${tainted ? ", tainted" : ""}: ${want.join(", ")}`, () => {
      const p = approvalPolicy(mode as "manual" | "smart" | "yolo");
      expect(RISKS.map((r) => short(decide(p, r, tainted)))).toEqual(want);
    });
  }

  test("deny refuses whatever the taint, and judge only applies to ask:destructive or tainted auto calls", () => {
    const p: DevicePolicy = {
      ...approvalPolicy("smart"),
      write: "deny" as const,
      exec: "ask" as const,
      destructive: "auto" as const,
    };
    expect(decide(p, "write", false).decision).toBe("deny");
    expect(decide(p, "write", true).decision).toBe("deny");
    // Explicit write/exec "ask" stays human-only even when judge: true.
    expect(short(decide(p, "exec", false))).toBe("ask:policy");
    expect(short(decide(p, "exec", true))).toBe("ask:policy");
    // Custom auto destructive on a tainted run goes to the Approval Brain when judge: true.
    expect(short(decide(p, "destructive", true))).toBe("ask:tainted+judge");
    // Without judge: true, destructive always asks the human directly.
    const noJudge: DevicePolicy = { ...p, judge: false };
    expect(short(decide(noJudge, "destructive", true))).toBe("ask:tainted");
  });
});

describe("tighten (DA-08: a preset is a ceiling, never a grant)", () => {
  const risks = (p: DevicePolicy): string[] => RISKS.map((r) => p[r]);
  const ask = (p: DevicePolicy): string[] =>
    RISKS.map((r) => decide(p, r, false).decision);

  test("a cautious preset makes a wide-open device ask for write, exec and destructive", () => {
    const yolo = approvalPolicy("yolo");
    const out = tighten(yolo, safetyPresetPolicy("cautious"));
    expect(out).toEqual(defaultDevicePolicy());
    expect(ask(out)).toEqual(["allow", "ask", "ask", "ask"]);
  });

  test("a cautious preset on a smart device clears judge so destructive calls ask a person", () => {
    const smart = approvalPolicy("smart");
    const out = tighten(smart, safetyPresetPolicy("cautious"));
    expect(out.judge).toBeUndefined();
    expect(short(decide(out, "destructive", false))).toBe("ask:policy");
    expect(short(decide(out, "destructive", true))).toBe("ask:policy");
  });

  test("balanced and full_access presets preserve smart's Approval Brain on destructive calls", () => {
    const smart = approvalPolicy("smart");
    const balanced = tighten(smart, safetyPresetPolicy("balanced"));
    const full = tighten(smart, safetyPresetPolicy("full_access"));
    expect(balanced.judge).toBe(true);
    expect(full.judge).toBe(true);
    expect(short(decide(balanced, "destructive", false))).toBe(
      "ask:policy+judge",
    );
    expect(short(decide(full, "destructive", true))).toBe("ask:tainted+judge");
  });

  test("a full_access preset can never loosen a device its owner set to ask or deny", () => {
    const manual = approvalPolicy("manual");
    const out = tighten(manual, safetyPresetPolicy("full_access"));
    expect(risks(out)).toEqual(["auto", "ask", "ask", "ask"]);
    expect(out.judge).toBeUndefined();
    const denied: DevicePolicy = { ...manual, write: "deny" };
    expect(tighten(denied, safetyPresetPolicy("full_access")).write).toBe(
      "deny",
    );
  });

  test("tighten only ever moves a risk toward stricter, and takes the stricter of the two", () => {
    const base: DevicePolicy = {
      read: "auto",
      write: "deny",
      exec: "ask",
      destructive: "auto",
      autoWhenTainted: ["exec"],
    };
    const out = tighten(base, safetyPresetPolicy("balanced"));
    expect(risks(out)).toEqual(["auto", "deny", "ask", "ask"]);
  });

  test("auto-when-tainted is intersected, so a preset can only remove the loosening, never add it", () => {
    const yolo = approvalPolicy("yolo");
    const cautious = tighten(yolo, safetyPresetPolicy("cautious"));
    expect(cautious.autoWhenTainted).toEqual([]);
    const manual = { ...defaultDevicePolicy(), autoWhenTainted: [] as Risk[] };
    const balanced = tighten(manual, safetyPresetPolicy("balanced"));
    expect(balanced.autoWhenTainted).toEqual([]);
  });
});

describe("stricterVerdict (OB-90)", () => {
  const allow: Verdict = { decision: "allow" };
  const judgePolicy: Verdict = {
    decision: "ask",
    reason: "policy",
    judge: true,
  };
  const judgeTainted: Verdict = {
    decision: "ask",
    reason: "tainted",
    judge: true,
  };
  const humanPolicy: Verdict = {
    decision: "ask",
    reason: "policy",
    judge: false,
  };
  const humanTainted: Verdict = {
    decision: "ask",
    reason: "tainted",
    judge: false,
  };
  const denyExec: Verdict = { decision: "deny", reason: "exec denied" };
  const denyDest: Verdict = { decision: "deny", reason: "destructive denied" };

  test("enforces deny > ask(human-only) > ask(judge-eligible) > allow in both orders", () => {
    expect(stricterVerdict(denyExec, allow)).toEqual(denyExec);
    expect(stricterVerdict(allow, denyDest)).toEqual(denyDest);
    expect(stricterVerdict(denyExec, humanPolicy)).toEqual(denyExec);
    expect(stricterVerdict(humanPolicy, denyDest)).toEqual(denyDest);
    expect(stricterVerdict(humanPolicy, judgePolicy)).toEqual(humanPolicy);
    expect(stricterVerdict(judgePolicy, humanPolicy)).toEqual(humanPolicy);
    expect(stricterVerdict(judgePolicy, allow)).toEqual(judgePolicy);
    expect(stricterVerdict(allow, judgePolicy)).toEqual(judgePolicy);
  });

  test("preserves tainted reason on equal-rank asks", () => {
    expect(stricterVerdict(humanPolicy, humanTainted)).toEqual(humanTainted);
    expect(stricterVerdict(judgeTainted, judgePolicy)).toEqual(judgeTainted);
  });

  test("exec: deny + destructive: auto stays deny, and exec: ask + judge: true stays human-only", () => {
    const denyExecPolicy: DevicePolicy = {
      ...approvalPolicy("yolo"),
      exec: "deny",
      destructive: "auto",
    };
    expect(
      stricterVerdict(
        decide(denyExecPolicy, "exec", false),
        decide(denyExecPolicy, "destructive", false),
      ).decision,
    ).toBe("deny");

    const askExecPolicy: DevicePolicy = {
      ...approvalPolicy("smart"),
      exec: "ask",
      destructive: "ask",
      judge: true,
    };
    expect(
      stricterVerdict(
        decide(askExecPolicy, "exec", false),
        decide(askExecPolicy, "destructive", false),
      ),
    ).toEqual({ decision: "ask", reason: "policy", judge: false });
  });
});
