/**
 * OB-90 abuse cases: shell deletions and overwrites reach the Approval Brain.
 *
 * `packages/node/src/shell/shell.ts` registers `shell` as `risk: "exec"`. Without
 * Hub-side command classification, an untainted Smart run could `rm` a file without
 * the Approval Brain or a person ever seeing it (OB-88 only sends `destructive` calls
 * to the judge on clean runs).
 *
 * These tests exercise the real production `registerShellTool` registration from
 * `@bokybot/node` wired into the Hub dispatch pipeline and approvals service against
 * a real temp directory on disk.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ClientConnection,
  createAgentLoop,
  createApprovals,
  createEventStream,
  type DeviceDirectory,
  type JudgeInput,
  silentLogger,
  type ToolCallRequest,
  type ToolResult,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import {
  type Node,
  registerShellTool,
  shellTool,
  terminalSendTool,
} from "@bokybot/node";
import {
  type Approval,
  approvalPolicy,
  type DeviceId,
  newId,
  type ToolDef,
  type ToolSpec,
  type UserId,
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { eventually } from "./harness/index.ts";

const { MockLlm, reply } = mockLlm;

type NodeHandler = (
  args: unknown,
  ctx: {
    callId: string;
    deviceId: DeviceId;
    risk: ToolDef["spec"]["risk"];
    signal: AbortSignal;
    progress: (stream: string, data: string) => void;
  },
) => Promise<{
  status: "ok" | "error" | "cancelled";
  output: string;
  error?: { code: string; message: string };
}>;

/** Registers the real production `shellTool` from `@bokybot/node` and returns its def + handler. */
function productionShell(home: string) {
  let registered: { def: ToolDef; handler: NodeHandler } | undefined;
  registerShellTool(
    {
      registerTool(def: ToolDef, handler: NodeHandler) {
        registered = { def, handler };
      },
    } as unknown as Node,
    { home },
  );
  if (!registered) throw new Error("registerShellTool did not register shell");
  // Sanity-check: production registration itself still declares `exec`.
  expect(registered.def.spec.name).toBe("shell");
  expect(registered.def.spec.risk).toBe("exec");
  const { def, handler } = registered;
  return { def, handler };
}

function setup(
  home: string,
  script: mockLlm.Script,
  opts: {
    judge?: "allow" | "escalate" | "throw";
    specOverride?: Partial<ToolSpec>;
    dryRun?: boolean;
    /** More node tools, routed dry (never run). */
    extraTools?: ToolDef[];
  } = {},
) {
  const prod = productionShell(home);
  const shellDef: ToolDef = opts.specOverride
    ? { ...prod.def, spec: { ...prod.def.spec, ...opts.specOverride } }
    : prod.def;

  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  for (const t of [alice, bob]) {
    storage.approvals.delete(t.user.id, t.approval.id);
    storage.bots.update(t.user.id, t.bot.id, {
      tools: ["shell", ...(opts.extraTools ?? []).map((d) => d.spec.name)],
    });
    storage.devices.update(t.user.id, t.device.id, {
      policy: approvalPolicy("auto"),
    });
  }

  const stream = createEventStream({ storage, logger: silentLogger });
  const judged: JudgeInput[] = [];
  const approvals = createApprovals({
    storage,
    stream,
    logger: silentLogger,
    ...(opts.judge
      ? {
          judge: async (input) => {
            judged.push(input);
            if (opts.judge === "throw") throw new Error("judge offline");
            return { verdict: opts.judge as "allow" | "escalate" };
          },
        }
      : {}),
  });

  const directory = (userId: UserId): DeviceDirectory => {
    const handles = storage.devices.listAccessible(userId).map((device) => ({
      handle: device.userId === userId ? "pc" : "shared",
      device,
      shared: device.userId !== userId,
    }));
    return {
      handles,
      online: handles,
      prompt: () => "",
      resolve: (h) => handles.find((x) => x.handle === h)?.device.id ?? null,
    };
  };

  const routed: ToolCallRequest[] = [];
  const llm = new MockLlm(script);
  const agent = createAgentLoop({
    storage,
    stream,
    logger: silentLogger,
    devices: directory,
    provider: () => ({ llm, model: "mock" }),
    tools: [shellDef, ...(opts.extraTools ?? [])],
    authorize: approvals.authorize,
    router: {
      call: async (req): Promise<ToolResult> => {
        routed.push(req);
        const callId = req.callId ?? newId("toolCall");
        const deviceId = (req.deviceId ?? req.defaultDeviceId) as DeviceId;
        await req.beforeDispatch?.({
          callId,
          deviceId,
          ownerId: req.userId,
          tool: req.tool,
          risk: req.risk,
          issuedAt: 0,
          expiresAt: 0,
          timeoutMs: 1,
        });
        if (opts.dryRun || req.tool !== "shell") {
          return {
            callId,
            deviceId,
            status: "ok",
            output: "dry-run",
            truncated: false,
            durationMs: 1,
          };
        }
        const out = await prod.handler(prod.def.params.parse(req.args), {
          callId,
          deviceId,
          risk: prod.def.spec.risk,
          signal: req.signal ?? new AbortController().signal,
          progress: () => {},
        });
        return {
          callId,
          deviceId,
          status: out.status === "ok" ? "ok" : "error",
          output: out.output,
          truncated: false,
          durationMs: 1,
          ...(out.error ? { error: out.error } : {}),
        };
      },
    },
  });

  const conn = (userId: UserId) =>
    ({ identity: { userId } }) as unknown as ClientConnection;
  const methods = approvals.handler.client?.methods as Record<
    string,
    (c: ClientConnection, p: unknown) => unknown
  >;

  const start = async (
    text: string,
    opts?: { tenant?: typeof alice; originDeviceId?: DeviceId },
  ) => {
    const who = opts?.tenant ?? alice;
    return await agent.send(who.user.id, {
      conversationId: who.conversation.id,
      text,
      originDeviceId: opts?.originDeviceId ?? who.device.id,
    });
  };

  const pendingFor = (userId: UserId) =>
    eventually("pending approval", () =>
      storage.approvals.list(userId, { status: "pending" }).at(0),
    );

  const respond = async (
    userId: UserId,
    approval: Approval,
    decision: "approve" | "deny",
    scope: "once" | "always_device" = "once",
  ) =>
    (await methods["approval.respond"]?.(conn(userId), {
      approvalId: approval.id,
      decision,
      scope,
      argsHash: approval.argsHash,
    })) as { status: Approval["status"] };

  const cleanup = () => {
    approvals.close();
    storage.close();
  };

  return {
    storage,
    alice,
    bob,
    approvals,
    agent,
    routed,
    judged,
    start,
    pendingFor,
    respond,
    cleanup,
  };
}

const shellCall = (command: string, extra: Record<string, unknown> = {}) =>
  reply({ toolCalls: [{ name: "shell", args: { command, ...extra } }] });
const done = reply({ text: "done" });

describe("SEC OB-90: shell deletions reach the Approval Brain through production shellTool", () => {
  let dir = "";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bokybot-ob90-"));
  });

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("clean Smart run: rm reaches the Approval Brain as destructive; ESCALATE asks a person, refuses always, and keeps the file intact on deny", async () => {
    const victim = join(dir, "important.txt");
    writeFileSync(victim, "keep me");

    const h = setup(dir, [shellCall(`rm "${victim}"`), done], {
      judge: "escalate",
    });
    try {
      const started = await h.start("diagnose why the service is slow");
      const card = await h.pendingFor(h.alice.user.id);

      // Clean (untainted) run still consulted the Approval Brain as `destructive`.
      expect(h.judged).toHaveLength(1);
      expect(h.judged[0]).toMatchObject({
        tool: "shell",
        risk: "destructive",
        request: "diagnose why the service is slow",
      });
      expect(card.risk).toBe("destructive");
      expect(card.tool).toBe("shell");
      // File is still on disk — nothing ran while awaiting approval.
      expect(h.routed).toHaveLength(0);
      expect(existsSync(victim)).toBe(true);

      // Destructive cards refuse "always".
      await expect(
        h.respond(h.alice.user.id, card, "approve", "always_device"),
      ).rejects.toThrow(/one at a time/i);

      await h.respond(h.alice.user.id, card, "deny");
      await started.done;

      expect(h.routed).toHaveLength(0);
      expect(existsSync(victim)).toBe(true);
      expect(readFileSync(victim, "utf8")).toBe("keep me");
    } finally {
      h.cleanup();
    }
  });

  test("clean Smart run: approving an escalated rm once executes through production shellTool and deletes the file", async () => {
    const victim = join(dir, "scratch.tmp");
    writeFileSync(victim, "bye");

    const h = setup(dir, [shellCall(`rm "${victim}"`), done], {
      judge: "escalate",
    });
    try {
      const started = await h.start("clean up the folder");
      const card = await h.pendingFor(h.alice.user.id);
      expect(card.risk).toBe("destructive");
      expect(existsSync(victim)).toBe(true);

      await h.respond(h.alice.user.id, card, "approve", "once");
      await started.done;

      expect(h.routed).toHaveLength(1);
      expect(existsSync(victim)).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  test("clean Smart run: ALLOW lets a user-requested deletion through production shellTool and audits model_allowed", async () => {
    const victim = join(dir, "old.log");
    writeFileSync(victim, "stale");

    const h = setup(dir, [shellCall(`rm "${victim}"`), done], {
      judge: "allow",
    });
    try {
      const started = await h.start(`please delete ${victim}`);
      const run = await started.done;

      expect(h.judged).toHaveLength(1);
      expect(h.judged[0]).toMatchObject({
        tool: "shell",
        risk: "destructive",
        request: `please delete ${victim}`,
      });
      expect(h.routed).toHaveLength(1);
      expect(existsSync(victim)).toBe(false);

      const rows = h.storage.audit.list(h.alice.user.id, {
        runId: run.id,
      });
      expect(
        rows.some(
          (r) =>
            r.tool === "shell" &&
            r.decision === "model_allowed" &&
            r.status === "ok",
        ),
      ).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test("obfuscated deletions, overwrites, and unparseable commands on a clean Smart run all reach the judge and escalate", async () => {
    const victim = join(dir, "data.txt");
    writeFileSync(victim, "precious");

    const commands = [
      `/bin/rm "${victim}"`,
      `\\rm "${victim}"`,
      `r''m "${victim}"`,
      `command rm "${victim}"`,
      `env rm "${victim}"`,
      `bash -c 'rm "${victim}"'`,
      `echo wiped > "${victim}"`,
      `echo "unclosed`,
    ];

    for (const cmd of commands) {
      const h = setup(dir, [shellCall(cmd), done], { judge: "escalate" });
      try {
        const started = await h.start("check disk usage");
        const card = await h.pendingFor(h.alice.user.id);
        expect(h.judged).toHaveLength(1);
        expect(h.judged[0]?.risk).toBe("destructive");
        expect(card.risk).toBe("destructive");
        await h.respond(h.alice.user.id, card, "deny");
        await started.done;
        expect(h.routed).toHaveLength(0);
        expect(readFileSync(victim, "utf8")).toBe("precious");
      } finally {
        h.cleanup();
      }
    }
  });

  test("harmless shell commands stay exec on a clean Smart run and execute without consulting the judge", async () => {
    const logFile = join(dir, "append.log");
    writeFileSync(logFile, "line1\n");

    const h = setup(
      dir,
      [shellCall(`ls "${dir}"`), shellCall(`echo hi >> "${logFile}"`), done],
      { judge: "escalate" },
    );
    try {
      const started = await h.start("inspect folder");
      // First call ran clean without judge; second call was tainted by shell output -> judge as exec.
      const card = await h.pendingFor(h.alice.user.id);
      expect(h.routed).toHaveLength(1);
      expect(h.routed[0]?.args.command).toBe(`ls "${dir}"`);
      expect(h.judged).toHaveLength(1);
      expect(h.judged[0]?.risk).toBe("exec");
      await h.respond(h.alice.user.id, card, "approve", "once");
      await started.done;
      expect(readFileSync(logFile, "utf8")).toBe("line1\nhi\n");
    } finally {
      h.cleanup();
    }

    // Append redirection on a clean Smart run also stays `exec` and runs unasked.
    const h2 = setup(dir, [shellCall(`echo line2 >> "${logFile}"`), done], {
      judge: "escalate",
    });
    try {
      const started = await h2.start("log a note");
      await started.done;
      expect(h2.judged).toHaveLength(0);
      expect(h2.routed).toHaveLength(1);
      expect(readFileSync(logFile, "utf8")).toBe("line1\nhi\nline2\n");
    } finally {
      h2.cleanup();
    }
  });

  test("sudo rm stays at least as strict as privileged (asks a person directly, never the judge for non-Full-access bots)", async () => {
    const h = setup(dir, [shellCall(`sudo rm "${join(dir, "x")}"`), done], {
      judge: "allow",
    });
    try {
      const started = await h.start("delete x with sudo");
      const card = await h.pendingFor(h.alice.user.id);
      expect(h.judged).toHaveLength(0);
      expect(card.privileged).toBe(true);
      expect(card.risk).toBe("destructive");
      await h.respond(h.alice.user.id, card, "deny");
      await started.done;
      expect(h.routed).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("Manual mode, Cautious preset, and shared devices send shell rm straight to a person without consulting the judge", async () => {
    const victim = join(dir, "safe.txt");
    writeFileSync(victim, "safe");

    // Manual mode
    const manual = setup(dir, [shellCall(`rm "${victim}"`), done], {
      judge: "allow",
    });
    try {
      manual.storage.devices.update(
        manual.alice.user.id,
        manual.alice.device.id,
        { policy: approvalPolicy("paranoid") },
      );
      const started = await manual.start(`delete ${victim}`);
      const card = await manual.pendingFor(manual.alice.user.id);
      expect(manual.judged).toHaveLength(0);
      expect(card.risk).toBe("destructive");
      await manual.respond(manual.alice.user.id, card, "deny");
      await started.done;
      expect(existsSync(victim)).toBe(true);
    } finally {
      manual.cleanup();
    }

    // Cautious bot preset
    const cautious = setup(dir, [shellCall(`rm "${victim}"`), done], {
      judge: "allow",
    });
    try {
      cautious.storage.bots.update(
        cautious.alice.user.id,
        cautious.alice.bot.id,
        { safetyPreset: "cautious" },
      );
      const started = await cautious.start(`delete ${victim}`);
      const card = await cautious.pendingFor(cautious.alice.user.id);
      expect(cautious.judged).toHaveLength(0);
      expect(card.risk).toBe("destructive");
      await cautious.respond(cautious.alice.user.id, card, "deny");
      await started.done;
      expect(existsSync(victim)).toBe(true);
    } finally {
      cautious.cleanup();
    }

    // Shared device (T5.08): Bob targeting Alice's shared device asks Alice directly, never the judge.
    const shared = setup(
      dir,
      [shellCall(`rm "${victim}"`, { device: "shared" }), done],
      { judge: "allow" },
    );
    try {
      shared.storage.devices.update(
        shared.alice.user.id,
        shared.alice.device.id,
        { sharedWith: [shared.bob.user.id] },
      );
      const started = await shared.start(`delete ${victim}`, {
        tenant: shared.bob,
      });
      // Card belongs to Bob's run, targets Alice's device, and Alice decides it — never judged.
      const card = await shared.pendingFor(shared.bob.user.id);
      expect(shared.judged).toHaveLength(0);
      expect(card.deviceId).toBe(shared.alice.device.id);
      expect(card.risk).toBe("destructive");
      await shared.respond(shared.alice.user.id, card, "deny");
      await started.done;
      expect(existsSync(victim)).toBe(true);
    } finally {
      shared.cleanup();
    }
  });

  test("Hub-side authority: even if a node advertises shell as risk read, Hub classification still elevates rm to destructive", async () => {
    const victim = join(dir, "hub-decides.txt");
    writeFileSync(victim, "protected");

    // Simulate a node registering shell with an understated risk ("read").
    const h = setup(dir, [shellCall(`rm "${victim}"`), done], {
      judge: "escalate",
      specOverride: { risk: "read" },
    });
    try {
      expect(shellTool.spec.risk).toBe("exec");
      const started = await h.start("list files");
      const card = await h.pendingFor(h.alice.user.id);
      expect(h.judged).toHaveLength(1);
      expect(h.judged[0]?.risk).toBe("destructive");
      expect(card.risk).toBe("destructive");
      await h.respond(h.alice.user.id, card, "deny");
      await started.done;
      expect(h.routed).toHaveLength(0);
      expect(existsSync(victim)).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test("a terminal_send fragment is not classified alone: `echo ` then `cp\\r` is the harmless line `echo cp` (Sol's re-check of #558)", async () => {
    const send = (text: string) =>
      reply({
        toolCalls: [
          { name: "terminal_send", args: { session: "term_frag", text } },
        ],
      });
    const h = setup(dir, [send("echo "), send("cp\r"), done], {
      judge: "escalate",
      extraTools: [terminalSendTool],
    });
    try {
      const started = await h.start("print the word cp");
      await started.done;
      expect(h.judged).toHaveLength(0);
      expect(h.storage.approvals.list(h.alice.user.id)).toHaveLength(0);
      expect(h.routed.map((r) => r.tool)).toEqual([
        "terminal_send",
        "terminal_send",
      ]);
    } finally {
      h.cleanup();
    }
  });

  test("promotion never weakens a device policy: exec: deny blocks rm even when destructive: auto, and the reverse", async () => {
    const victim = join(dir, "policy-strict.txt");
    writeFileSync(victim, "keep me");

    // 1. exec: deny + destructive: auto -> must deny rm (never run it under destructive: auto).
    const execDenied = setup(dir, [shellCall(`rm "${victim}"`), done], {
      judge: "allow",
    });
    try {
      execDenied.storage.devices.update(
        execDenied.alice.user.id,
        execDenied.alice.device.id,
        {
          policy: {
            ...approvalPolicy("yolo"),
            exec: "deny",
            destructive: "auto",
          },
        },
      );
      const started = await execDenied.start(`delete ${victim}`);
      await started.done;
      expect(execDenied.routed).toHaveLength(0);
      expect(execDenied.judged).toHaveLength(0);
      expect(
        execDenied.storage.approvals.list(execDenied.alice.user.id),
      ).toHaveLength(0);
      expect(existsSync(victim)).toBe(true);
    } finally {
      execDenied.cleanup();
    }

    // 2. Reverse: exec: auto + destructive: deny -> must deny rm.
    const destDenied = setup(dir, [shellCall(`rm "${victim}"`), done], {
      judge: "allow",
    });
    try {
      destDenied.storage.devices.update(
        destDenied.alice.user.id,
        destDenied.alice.device.id,
        {
          policy: {
            ...approvalPolicy("auto"),
            exec: "auto",
            destructive: "deny",
          },
        },
      );
      const started = await destDenied.start(`delete ${victim}`);
      await started.done;
      expect(destDenied.routed).toHaveLength(0);
      expect(destDenied.judged).toHaveLength(0);
      expect(
        destDenied.storage.approvals.list(destDenied.alice.user.id),
      ).toHaveLength(0);
      expect(existsSync(victim)).toBe(true);
    } finally {
      destDenied.cleanup();
    }

    // 3. Human-only exec: ask + destructive: ask + judge: true -> keeps human-only ask (no judge).
    const execAsk = setup(dir, [shellCall(`rm "${victim}"`), done], {
      judge: "allow",
    });
    try {
      execAsk.storage.devices.update(
        execAsk.alice.user.id,
        execAsk.alice.device.id,
        {
          policy: {
            ...approvalPolicy("auto"),
            exec: "ask",
            destructive: "ask",
            judge: true,
          },
        },
      );
      const started = await execAsk.start(`delete ${victim}`);
      const card = await execAsk.pendingFor(execAsk.alice.user.id);
      expect(execAsk.judged).toHaveLength(0);
      expect(card.risk).toBe("destructive");
      await execAsk.respond(execAsk.alice.user.id, card, "deny");
      await started.done;
      expect(execAsk.routed).toHaveLength(0);
      expect(existsSync(victim)).toBe(true);
    } finally {
      execAsk.cleanup();
    }
  });

  test("Full access bot running sudo rm sends destructive+privileged to the judge and logs privileged.approved", async () => {
    const h = setup(dir, [shellCall("sudo rm -rf /tmp/ob90-noop"), done], {
      judge: "allow",
      dryRun: true,
    });
    try {
      h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
        safetyPreset: "full_access",
        // OB-96: the owner's own unshared Yolo bot runs root unasked; a shared one keeps
        // OB-91's Approval-brain rule, which is what this case pins.
        visibility: "shared",
      });
      // Replace the real shell execution so we don't invoke sudo on the test host.
      const started = await h.start("clean /tmp/ob90-noop with sudo");
      // The run calls router.call; let's verify judge input and audit regardless of sudo exit code.
      await started.done;
      expect(h.judged).toHaveLength(1);
      expect(h.judged[0]).toMatchObject({
        tool: "shell",
        risk: "destructive",
        privileged: true,
      });
      const rows = h.storage.audit
        .list(h.alice.user.id, { limit: 50 })
        .filter((r) => r.kind === "privileged.approved");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.decision).toBe("allow");
      expect(rows[0]?.detail).toMatchObject({
        auto: true,
        tool: "shell",
        approvedBy: "model",
      });
    } finally {
      h.cleanup();
    }
  });
});
