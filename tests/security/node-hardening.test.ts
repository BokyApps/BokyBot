/**
 * SEC-27 abuse cases: the node-side policy floor and local audit log (threat-model gap G1,
 * T2.12). A compromised Hub can sign any `tool.call`, so the floor is the node's own last
 * line: a locally denied tool never runs, a call above the local risk ceiling is refused,
 * and the Hub can't relabel a tool to slip past either (the floor reads the tool's declared
 * risk, not the Hub's claim). Every refusal is written to the local, append-only audit log,
 * which survives a Hub compromise (T2.09) — and so is every completion, recorded with the
 * tool's declared risk rather than the Hub's word for it. The elevation guard (T8.01) is
 * the other half: a node that finds itself running as root refuses to start.
 *
 * The last block pins what the floor and the log do NOT cover (SEC-27 review, PR #145):
 * the `files_*` tools can't touch the node's home, but an exec tool runs as the node's own
 * uid and can wipe the log and rewrite `policy.json` unless the floor keeps exec out. That
 * residual is written down in the threat model (T2.09, T2.12) until G2 separates them.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUDIT_FILE,
  DEFAULT_POLICY,
  elevationDecision,
  Node,
  type NodePolicy,
  openAuditLog,
  POLICY_FILE,
  registerFilesTools,
  registerShellTool,
} from "@bokybot/node";
import type { DeviceId, ToolCallId } from "@bokybot/protocol";
import {
  FakeHub,
  fixtures,
  type ToolOutcome,
  tools,
} from "@bokybot/protocol/testing";

const cleanups: (() => Promise<void>)[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "boky-sec-node-hard-"));
  dirs.push(d);
  return d;
}

/** Lines of the local audit log, parsed. */
function auditLines(dir: string): Record<string, unknown>[] {
  const text = readFileSync(join(dir, AUDIT_FILE), "utf8").trim();
  return text.length === 0
    ? []
    : text.split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
}

/** A node with the `shell` (exec) tool and a given local policy; returns the Hub's outcome. */
async function callShell(
  policy: NodePolicy,
  claimedRisk: "read" | "exec" = "exec",
) {
  const dir = tempDir();
  const hub = await FakeHub.start({ devices: [fixtures.vm] });
  const node = new Node({
    hubUrl: hub.nodeUrl,
    token: hub.nodeToken,
    deviceInfo: () => fixtures.vmInfo,
    policy,
    audit: openAuditLog(dir),
  });
  let runs = 0;
  node.registerTool(tools.shell, () => {
    runs++;
    return { status: "ok", output: "ran" };
  });
  cleanups.push(async () => {
    await node.stop();
    await hub.stop();
  });
  node.start();
  await node.whenReady(5000);
  let outcome: ToolOutcome | undefined;
  await hub.play(async function* (ctx) {
    outcome = await ctx.callTool({
      tool: "shell",
      args: { command: "echo hi" },
      deviceId: fixtures.ids.vm as DeviceId,
      // A compromised Hub can lie about the risk; the node must not believe it.
      risk: claimedRisk,
    });
    yield { delayMs: 0 };
  });
  if (!outcome) throw new Error("no outcome");
  return { outcome, runs: () => runs, dir };
}

describe("SEC-27: the node's local policy floor holds under a hostile Hub", () => {
  test("a locally denied tool is refused, never runs, and the refusal is audited", async () => {
    const { outcome, runs, dir } = await callShell({
      ...DEFAULT_POLICY,
      denyTools: ["shell"],
    });
    expect(outcome.status).toBe("error");
    expect(outcome.error?.code).toBe("Forbidden");
    expect(runs()).toBe(0);
    const denied = auditLines(dir).find((e) => e.decision === "deny");
    expect(denied).toMatchObject({
      tool: "shell",
      decision: "deny",
      reason: "denied_tool",
    });
  });

  test("a call above the local risk ceiling is refused even when the Hub calls it read", async () => {
    const { outcome, runs, dir } = await callShell(
      { ...DEFAULT_POLICY, maxRisk: "read" },
      "read", // the Hub's claim, which the node ignores
    );
    expect(outcome.status).toBe("error");
    expect(outcome.error?.code).toBe("Forbidden");
    expect(runs()).toBe(0);
    expect(auditLines(dir).find((e) => e.decision === "deny")).toMatchObject({
      tool: "shell",
      // The tool's declared risk, not the Hub's "read" claim.
      risk: "exec",
      decision: "deny",
      reason: "risk_too_high",
    });
  });

  test("a host tool under a scoped maxSandboxMode is refused and audited, whatever the Hub resolved (SB-04)", async () => {
    // The Hub computes a run's effective mode (SB-03), but the node's ceiling is its own
    // config: a Hub that sends `shell` to a scoped-only device is refused here.
    const { outcome, runs, dir } = await callShell({
      ...DEFAULT_POLICY,
      maxSandboxMode: "scoped",
    });
    expect(outcome.status).toBe("error");
    expect(outcome.error?.code).toBe("Forbidden");
    expect(runs()).toBe(0);
    expect(auditLines(dir).find((e) => e.decision === "deny")).toMatchObject({
      tool: "shell",
      decision: "deny",
      reason: "sandbox_ceiling",
    });
  });

  test("a call the floor allows runs and is logged as allowed, then as finished", async () => {
    const { outcome, runs, dir } = await callShell(DEFAULT_POLICY);
    expect(outcome.status).toBe("ok");
    expect(runs()).toBe(1);
    const lines = auditLines(dir);
    expect(
      lines.find((e) => e.decision === "allow" && e.status === undefined),
    ).toBeDefined();
    expect(lines.find((e) => e.status === "ok")).toBeDefined();
  });

  test("a finished call is audited with the tool's declared risk, not the Hub's claim", async () => {
    // The Hub signs the exec-risk `shell` tool as a "read". The completion entry must
    // still record what actually ran: a log that takes the Hub's word for the risk is
    // no evidence after a Hub compromise (T2.09, SEC-27 review).
    const { outcome, dir } = await callShell(DEFAULT_POLICY, "read");
    expect(outcome.status).toBe("ok");
    expect(auditLines(dir).find((e) => e.status === "ok")).toMatchObject({
      tool: "shell",
      risk: "exec",
    });
  });
});

describe("SEC-27: a refused call can't be replayed to pad the audit log", () => {
  test("the same refused callId sent twice is a Conflict the second time, with one deny line", async () => {
    const dir = tempDir();
    const hub = await FakeHub.start({ devices: [fixtures.vm] });
    const node = new Node({
      hubUrl: hub.nodeUrl,
      token: hub.nodeToken,
      deviceInfo: () => fixtures.vmInfo,
      policy: { ...DEFAULT_POLICY, denyTools: ["shell"] },
      audit: openAuditLog(dir),
    });
    node.registerTool(tools.shell, () => ({ status: "ok", output: "ran" }));
    cleanups.push(async () => {
      await node.stop();
      await hub.stop();
    });
    node.start();
    await node.whenReady(5000);
    const callId = "call_sec27replay01" as ToolCallId;
    const outcomes: ToolOutcome[] = [];
    await hub.play(async function* (ctx) {
      for (let i = 0; i < 2; i++) {
        outcomes.push(
          await ctx.callTool({
            tool: "shell",
            args: { command: "echo hi" },
            deviceId: fixtures.ids.vm as DeviceId,
            risk: "exec",
            callId,
          }),
        );
      }
      yield { delayMs: 0 };
    });
    expect(outcomes.map((o) => o.error?.code)).toEqual([
      "Forbidden",
      "Conflict",
    ]);
    expect(
      auditLines(dir).filter(
        (e) => e.callId === callId && e.decision === "deny",
      ),
    ).toHaveLength(1);
  });
});

/**
 * The node's real `shell` and `files_*` tools, wired as the CLI wires them
 * (`builtinToolOptions`: the node's home is a protected path), over a FakeHub that plays
 * a compromised Hub signing whatever it likes.
 */
async function realToolsNode(policy: NodePolicy) {
  const home = tempDir();
  const userHome = tempDir();
  const hub = await FakeHub.start({ devices: [fixtures.vm] });
  const node = new Node({
    hubUrl: hub.nodeUrl,
    token: hub.nodeToken,
    deviceInfo: () => fixtures.vmInfo,
    policy,
    audit: openAuditLog(home),
  });
  registerShellTool(node, { home: userHome });
  registerFilesTools(node, { home: userHome, protectedPaths: [home] });
  cleanups.push(async () => {
    await node.stop();
    await hub.stop();
  });
  node.start();
  await node.whenReady(5000);
  const call = async (tool: string, args: Record<string, unknown>) => {
    let outcome: ToolOutcome | undefined;
    await hub.play(async function* (ctx) {
      outcome = await ctx.callTool({
        tool,
        args,
        deviceId: fixtures.ids.vm as DeviceId,
        risk: "read",
      });
      yield { delayMs: 0 };
    });
    if (!outcome) throw new Error("no outcome");
    return outcome;
  };
  const policyPath = join(home, POLICY_FILE);
  writeFileSync(policyPath, '{"maxRisk":"write"}', { mode: 0o600 });
  return { home, call, policyPath };
}

// The real shell is /bin/sh here; the Windows path is the same rule (v2).
const posix = process.platform !== "win32";

describe("SEC-27 residual: what guards the audit log and policy.json from the node's own tools", () => {
  test.if(posix)(
    "a files tool can't overwrite the audit log or policy.json: the node's home is protected",
    async () => {
      const { home, call, policyPath } = await realToolsNode(DEFAULT_POLICY);
      const before = auditLines(home).length;
      for (const path of [join(home, AUDIT_FILE), policyPath]) {
        const outcome = await call("files_write", { path, content: "{}" });
        expect(outcome.status).toBe("error");
      }
      expect(readFileSync(policyPath, "utf8")).toBe('{"maxRisk":"write"}');
      // Nothing was lost: the log only grew (each refused write is itself recorded).
      expect(auditLines(home).length).toBeGreaterThan(before);
    },
  );

  test.if(posix)(
    "RESIDUAL (T2.09/T2.12, until G2): under the default floor an exec call wipes the audit log and rewrites policy.json",
    async () => {
      // This is what a compromised Hub can do today when the owner leaves `maxRisk` at
      // its default ("destructive"). If this test starts failing because the attack no
      // longer works, G2 has landed: update T2.09/T2.12 and turn this around.
      const { home, call, policyPath } = await realToolsNode(DEFAULT_POLICY);
      await call("files_read", { path: "nothing-here.txt" });
      const marker = auditLines(home)[0]?.callId;
      expect(marker).toBeDefined();
      const outcome = await call("shell", {
        command: `: > '${join(home, AUDIT_FILE)}'; printf '{}' > '${policyPath}'`,
      });
      expect(outcome.status).toBe("ok");
      expect(auditLines(home).some((e) => e.callId === marker)).toBe(false);
      expect(readFileSync(policyPath, "utf8")).toBe("{}");
    },
  );

  test.if(posix)(
    "with maxRisk below exec the same shell call is refused and the log and policy.json survive",
    async () => {
      // The configuration in which the audit log does survive a hostile Hub: no exec
      // tool runs at all, and the files tools can't reach the node's home.
      const { home, call, policyPath } = await realToolsNode({
        ...DEFAULT_POLICY,
        maxRisk: "write",
      });
      await call("files_read", { path: "nothing-here.txt" });
      const marker = auditLines(home)[0]?.callId;
      const outcome = await call("shell", {
        command: `: > '${join(home, AUDIT_FILE)}'; printf '{}' > '${policyPath}'`,
      });
      expect(outcome.error?.code).toBe("Forbidden");
      expect(auditLines(home).some((e) => e.callId === marker)).toBe(true);
      expect(auditLines(home).at(-1)).toMatchObject({
        tool: "shell",
        decision: "deny",
        reason: "risk_too_high",
      });
      expect(readFileSync(policyPath, "utf8")).toBe('{"maxRisk":"write"}');
    },
  );
});

describe("SEC-27: the elevation guard (T8.01)", () => {
  test("a node running as root refuses to start unless the local policy opts in", () => {
    // The CLI wires isElevated() into this pure decision and exits 2 on "refuse". A
    // spawned node is never root in CI, so the rule is asserted here (and the wiring via
    // the injected `isElevated` in cli.test.ts).
    expect(elevationDecision(DEFAULT_POLICY, true)).toBe("refuse");
    expect(
      elevationDecision({ ...DEFAULT_POLICY, elevation: true }, true),
    ).toBe("run");
    expect(elevationDecision(DEFAULT_POLICY, false)).toBe("run");
  });
});
