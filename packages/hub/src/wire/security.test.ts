/**
 * Tests for `wireApprovals`'s resolution of Boss's brain (Auto mode, decisions.md 2026-12-16):
 * - explicit Hub-wide API Approval Brain overrides every other model and passes reasoningEffort
 * - when the explicit Approval Brain is unavailable, Boss's own brain (the user's primary bot)
 *   judges instead, then the requesting bot's own model
 * - when unset (`null`, Automatic), Boss's brain judges; with no Boss, the bot's own model
 * - with no model at all, a routine call fails open and a high-impact one asks a person
 *   with a `bossReason`.
 */
import { describe, expect, test } from "bun:test";
import {
  approvalPolicy,
  type BotId,
  type ManagedRuntimeId,
  type ModelRef,
  newId,
  type ToolCallId,
  type UserId,
} from "@bokybot/protocol";
import { mockLlm, tools } from "@bokybot/protocol/testing";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import type { CallToAuthorize, ResolvedModel } from "../agent/loop.ts";
import type {
  HarnessJudgeOptions,
  HarnessRun,
} from "../approvals/harness-judge.ts";
import { silentLogger } from "../log.ts";
import { createEventStream } from "../stream/index.ts";
import { approvalModelUsable, wireApprovals } from "./security.ts";

const { MockLlm, reply } = mockLlm;

function setup(opts: {
  botScript?: mockLlm.Script;
  /** Give alice a primary (Boss) bot whose brain answers with this script. */
  bossScript?: mockLlm.Script;
  /** `modelFor` resolves nothing for any bot. */
  noModels?: boolean;
  approvalScript?: mockLlm.Script;
  approvalAvailable?: boolean;
  harnessRun?: HarnessJudgeOptions["run"];
  managed?: (
    id: ManagedRuntimeId,
  ) => Promise<string | { path: string; version?: string } | null>;
  resolveBrainApi?: (
    userId: UserId,
    ref: ModelRef,
    botId: BotId,
  ) => ResolvedModel | null;
  harnessScan?: () => Promise<
    Array<{
      id: string;
      adapter: string;
      found?: string;
      signIn?: string;
      accounts?: Array<{
        id: string;
        ready: boolean;
        refused: boolean;
      }>;
    }>
  >;
}) {
  const storage = memoryStorage();
  const seeded = seedTenant(storage, "alice", "owner");
  // Security and Approvals: only a bot with full system access is asked about; a scoped or
  // sandboxed bot always runs in Yolo. These tests are about who judges an Auto-mode call.
  const alice = {
    ...seeded,
    bot:
      storage.bots.update(seeded.user.id, seeded.bot.id, {
        sandbox: { mode: "host" },
      }) ?? seeded.bot,
  };
  storage.approvals.delete(alice.user.id, alice.approval.id);
  storage.devices.update(alice.user.id, alice.device.id, {
    policy: approvalPolicy("auto"),
  });
  const stream = createEventStream({ storage, logger: silentLogger });
  const botLlm = new MockLlm(opts.botScript ?? [reply({ text: "ALLOW" })]);
  const approvalLlm = new MockLlm(
    opts.approvalScript ?? [reply({ text: "ALLOW" })],
  );
  const approvalRefs: ModelRef[] = [];
  const bossLlm = new MockLlm(opts.bossScript ?? [reply({ text: "ALLOW" })]);
  const boss = opts.bossScript
    ? storage.bots.create(alice.user.id, {
        id: newId("bot"),
        name: "Boss",
        avatar: "preset:boss",
        instructions: "",
        allowedDevices: "all",
        primary: true,
        createdAt: 1,
        updatedAt: 1,
      })
    : undefined;

  let invalidated = 0;
  const sec = wireApprovals({
    config: { dataDir: "/tmp/boky-test-wire-security" } as never,
    logger: silentLogger,
    now: () => 1_000_000,
    boot: {
      storage,
      vault: {} as never,
      stream,
      mcpPins: { alwaysAsk: () => false } as never,
    } as never,
    modelFor: (bot) =>
      opts.noModels
        ? null
        : bot.primary === true
          ? { llm: bossLlm, model: "boss-model" }
          : { llm: botLlm, model: "bot-model" },
    ...(opts.harnessRun ? { harnessRun: opts.harnessRun } : {}),
    ...(opts.resolveBrainApi ? { resolveBrainApi: opts.resolveBrainApi } : {}),
    resolveApprovalApi: (ref) => {
      approvalRefs.push(ref);
      if (opts.approvalAvailable === false) return null;
      if (!storage.providers.getUsable(alice.user.id, ref.providerId))
        return null;
      return { llm: approvalLlm, model: ref.model };
    },
    accounts: () =>
      ({
        recentAuth: () => true,
        isClaimed: () => true,
      }) as never,
    runtimes: () =>
      ({
        runtimeManager: {
          managed: opts.managed ?? (async () => null),
        },
        ...(opts.harnessScan
          ? {
              harnesses: {
                scan: opts.harnessScan,
                invalidate: () => {
                  invalidated++;
                },
              },
            }
          : {}),
      }) as never,
    stepUpCall: () => false,
  });

  const destructiveCall = (): CallToAuthorize => ({
    userId: alice.user.id,
    bot: alice.bot,
    runId: alice.run.id,
    tool: { ...tools.shell.spec, name: "shell", risk: "destructive" },
    args: { command: "rm old.log" },
    deviceId: alice.device.id,
    risk: "destructive",
    tainted: false,
    callId: newId("toolCall") as ToolCallId,
    signal: new AbortController().signal,
  });

  const routineCall = (): CallToAuthorize => ({
    ...destructiveCall(),
    tool: { ...tools.shell.spec, name: "shell", risk: "exec" },
    args: { command: "make build" },
    risk: "exec",
    tainted: true,
  });

  return {
    storage,
    alice,
    boss,
    bossLlm,
    routineCall,
    botLlm,
    approvalLlm,
    approvalRefs,
    sec,
    destructiveCall,
    get invalidated() {
      return invalidated;
    },
  };
}

describe("wireApprovals Approval Brain resolution", () => {
  test("explicit API Approval Brain overrides the bot model and forwards reasoningEffort", async () => {
    const h = setup({
      botScript: [reply({ text: "ESCALATE" })],
      approvalScript: [reply({ text: "ALLOW" })],
    });
    h.storage.runtimeSettings.setApprovalBrain({
      kind: "api",
      providerId: h.alice.provider.id,
      model: "judge-pro",
      reasoning: "high",
    });

    const verdict = await h.sec.approvals.authorize(h.destructiveCall());
    expect(verdict).toEqual({ decision: "allow", via: "model" });
    expect(h.approvalRefs).toEqual([
      { providerId: h.alice.provider.id, model: "judge-pro" },
    ]);
    expect(h.approvalLlm.requests).toHaveLength(1);
    expect(h.approvalLlm.requests[0]?.disableReasoning).toBe(true);
    expect(h.approvalLlm.requests[0]?.maxTokens).toBe(96);
    expect(h.approvalLlm.requests[0]?.temperature).toBe(0);
    expect(h.approvalLlm.requests[0]?.cacheControl).toBe(true);
    expect(h.approvalLlm.requests[0]?.reasoningEffort).toBeUndefined();
    expect(h.botLlm.requests).toHaveLength(0);

    h.sec.approvals.close();
    h.storage.close();
  });

  test("when the explicit Approval Brain is unavailable, Boss's own brain judges instead", async () => {
    const h = setup({
      botScript: [reply({ text: "DENY: wrong bot asked" })],
      bossScript: [reply({ text: "ALLOW" })],
      approvalAvailable: false,
    });
    h.storage.runtimeSettings.setApprovalBrain({
      kind: "api",
      providerId: h.alice.provider.id,
      model: "judge-pro",
    });

    const verdict = await h.sec.approvals.authorize(h.destructiveCall());
    expect(verdict).toEqual({ decision: "allow", via: "model" });
    expect(h.approvalRefs).toHaveLength(1);
    expect(h.bossLlm.requests).toHaveLength(1);
    expect(h.botLlm.requests).toHaveLength(0);

    h.sec.approvals.close();
    h.storage.close();
  });

  test("Auto out of the box: with no Approval Brain configured, Boss's brain (the primary bot) judges", async () => {
    const h = setup({
      botScript: [reply({ text: "DENY: wrong bot asked" })],
      bossScript: [reply({ text: "ALLOW" })],
    });
    expect(h.storage.runtimeSettings.approvalBrainRef()).toBeNull();
    expect(h.boss?.primary).toBe(true);

    const verdict = await h.sec.approvals.authorize(h.destructiveCall());
    expect(verdict).toEqual({ decision: "allow", via: "model" });
    expect(h.bossLlm.requests).toHaveLength(1);
    expect(h.botLlm.requests).toHaveLength(0);

    h.sec.approvals.close();
    h.storage.close();
  });

  test("Boss's DENY reaches the person's card as bossReason, persisted and emitted", async () => {
    const h = setup({
      bossScript: [
        reply({
          text: "DENY: This wipes your log folder, but you only asked to rotate one log.",
        }),
      ],
    });
    const waiting = h.sec.approvals.authorize(h.destructiveCall());
    await new Promise((r) => setTimeout(r, 20));
    const [pending] = h.storage.approvals.list(h.alice.user.id, {
      status: "pending",
    });
    expect(pending?.bossReason).toBe(
      "This wipes your log folder, but you only asked to rotate one log.",
    );
    h.sec.approvals.close();
    expect((await waiting).decision).toBe("deny");
    h.storage.close();
  });

  test("with no model anywhere, tainted and destructive calls both ask for a person", async () => {
    const h = setup({ noModels: true });
    const tainted = h.sec.approvals.authorize(h.routineCall());
    const waiting = h.sec.approvals.authorize(h.destructiveCall());
    await new Promise((r) => setTimeout(r, 20));
    const cards = h.storage.approvals.list(h.alice.user.id, {
      status: "pending",
    });
    expect(cards).toHaveLength(2);
    for (const pending of cards)
      expect(pending.bossReason).toContain(
        "The Approval brain wasn't available to review this automatically",
      );
    h.sec.approvals.close();
    expect((await waiting).decision).toBe("deny");
    expect((await tainted).decision).toBe("deny");
    h.storage.close();
  });

  test("Automatic mode (null Approval Brain) with no Boss bot uses the bot's own model", async () => {
    const h = setup({
      botScript: [reply({ text: "ALLOW" })],
    });
    expect(h.storage.runtimeSettings.approvalBrainRef()).toBeNull();

    const verdict = await h.sec.approvals.authorize(h.destructiveCall());
    expect(verdict).toEqual({ decision: "allow", via: "model" });
    expect(h.botLlm.requests).toHaveLength(1);
    expect(h.approvalLlm.requests).toHaveLength(0);

    h.sec.approvals.close();
    h.storage.close();
  });

  test("OB-88: deleting the selected API provider keeps the stale selection; Boss's brain judges meanwhile", async () => {
    const h = setup({
      botScript: [reply({ text: "ALLOW" })],
      bossScript: [reply({ text: "ALLOW" })],
      approvalScript: [reply({ text: "ALLOW" })],
    });
    const chosen = {
      kind: "api" as const,
      providerId: h.alice.provider.id,
      model: "judge-pro",
    };
    h.storage.runtimeSettings.setApprovalBrain(chosen);
    h.storage.providers.delete(h.alice.user.id, h.alice.provider.id);

    // Selection is preserved, never silently reset to Automatic (null).
    expect(h.storage.runtimeSettings.approvalBrainRef()).toEqual(chosen);

    const verdict = await h.sec.approvals.authorize(h.destructiveCall());
    expect(verdict).toEqual({ decision: "allow", via: "model" });
    expect(h.approvalLlm.requests).toHaveLength(0);
    expect(h.bossLlm.requests).toHaveLength(1);

    h.sec.approvals.close();
    h.storage.close();
  });

  test("OB-88: removing the selected harness account keeps the stale selection; Boss's brain judges meanwhile", async () => {
    const h = setup({
      botScript: [reply({ text: "ALLOW" })],
      bossScript: [reply({ text: "ALLOW" })],
      harnessScan: async () => [
        {
          id: "claude-code",
          adapter: "ready",
          accounts: [{ id: "default", ready: true, refused: false }],
        },
      ],
    });
    h.storage.runtimeSettings.setEnabled("claude-code", true);
    h.storage.runtimeAccounts.add("claude-code", "acct-removed", 1_000);
    const chosen = {
      kind: "harness" as const,
      runtimeId: "claude-code",
      accountId: "acct-removed",
    };
    h.storage.runtimeSettings.setApprovalBrain(chosen);
    h.storage.runtimeAccounts.remove("claude-code", "acct-removed");

    expect(h.storage.runtimeSettings.approvalBrainRef()).toEqual(chosen);

    const verdict = await h.sec.approvals.authorize(h.destructiveCall());
    expect(verdict).toEqual({ decision: "allow", via: "model" });
    expect(h.bossLlm.requests).toHaveLength(1);

    h.sec.approvals.close();
    h.storage.close();
  });

  test("OB-88: an unready selected harness account falls back to Boss before the requesting bot", async () => {
    const h = setup({
      bossScript: [reply({ text: "ALLOW" })],
      botScript: [reply({ text: "ALLOW" })],
      harnessScan: async () => [
        {
          id: "claude-code",
          adapter: "ready",
          accounts: [{ id: "default", ready: false, refused: false }],
        },
      ],
    });
    h.storage.runtimeSettings.setEnabled("claude-code", true);
    const chosen = {
      kind: "harness" as const,
      runtimeId: "claude-code",
      accountId: "default",
    };
    h.storage.runtimeSettings.setApprovalBrain(chosen);

    expect(await h.sec.approvals.authorize(h.destructiveCall())).toEqual({
      decision: "allow",
      via: "model",
    });
    expect(h.bossLlm.requests).toHaveLength(1);
    expect(h.botLlm.requests).toHaveLength(0);
    h.sec.approvals.close();
    h.storage.close();
  });
});

test("Sol's re-check of #550: an API Approval brain is usable only while its provider is enabled and its model is on", () => {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob", "member");
  const ref = { providerId: alice.provider.id, model: "judge-pro" };
  expect(approvalModelUsable(storage, alice.user.id, ref)).toBe(true);
  // Another user's provider never serves the owner's judgement.
  expect(approvalModelUsable(storage, bob.user.id, ref)).toBe(false);
  storage.providers.update(alice.user.id, alice.provider.id, {
    modelFilter: { mode: "all_except", ids: ["judge-pro"] },
  });
  expect(approvalModelUsable(storage, alice.user.id, ref)).toBe(false);
  storage.providers.update(alice.user.id, alice.provider.id, {
    modelFilter: { mode: "all_except", ids: [] },
    enabled: false,
  });
  expect(approvalModelUsable(storage, alice.user.id, ref)).toBe(false);
  storage.close();
});

describe("Option 1: multi-brain Automatic fallback, hilda repro, user-api fallback, and member isolation", () => {
  test("hilda repro: Boss on Antigravity + backup claude-code/default expired OAuth on stdout falls back to second Claude account and allows", async () => {
    const runs: HarnessRun[] = [];
    const h = setup({
      noModels: true,
      managed: async (id) => ({ path: `/managed/${id}`, version: "1.0.104" }),
      harnessRun: async (r) => {
        runs.push(r);
        if (!r.env.CLAUDE_CONFIG_DIR?.includes("a-cfbc34a5a63942178d57abe4")) {
          return {
            code: 1,
            stdout:
              "Failed to authenticate: OAuth session expired and could not be refreshed",
          };
        }
        return { code: 0, stdout: "ALLOW" };
      },
      harnessScan: async () => [
        {
          id: "claude-code",
          adapter: "ready",
          accounts: [
            { id: "default", ready: true, refused: false },
            { id: "a-cfbc34a5a63942178d57abe4", ready: true, refused: false },
          ],
        },
        {
          id: "grok",
          adapter: "ready",
          accounts: [{ id: "default", ready: true, refused: false }],
        },
      ],
    });
    h.storage.runtimeSettings.setEnabled("claude-code", true);
    h.storage.runtimeSettings.setEnabled("grok", true);
    h.storage.runtimeAccounts.add(
      "claude-code",
      "a-cfbc34a5a63942178d57abe4",
      1_000,
    );
    const boss = h.storage.bots.create(h.alice.user.id, {
      id: newId("bot"),
      name: "Boss",
      avatar: "preset:boss",
      instructions: "",
      allowedDevices: "all",
      primary: true,
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
      },
      backupBrain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
      },
      sandbox: { mode: "host" },
      createdAt: 1,
      updatedAt: 1,
    });

    const call: CallToAuthorize = {
      ...h.routineCall(),
      bot: boss,
      tainted: true,
    };
    expect(await h.sec.approvals.authorize(call)).toEqual({
      decision: "allow",
      via: "model",
    });
    expect(runs).toHaveLength(2);
    expect(runs[0]?.argv[0]).toBe("/managed/claude-code");
    expect(runs[0]?.env.CLAUDE_CONFIG_DIR).not.toContain(
      "a-cfbc34a5a63942178d57abe4",
    );
    expect(runs[1]?.argv[0]).toBe("/managed/claude-code");
    expect(runs[1]?.env.CLAUDE_CONFIG_DIR).toContain(
      "a-cfbc34a5a63942178d57abe4",
    );
    // Antigravity is never spawned, and the broken OAuth slot triggered harness cache invalidation.
    expect(runs.every((r) => !r.argv[0]?.includes("antigravity"))).toBe(true);
    expect(h.invalidated).toBe(1);

    h.sec.approvals.close();
    h.storage.close();
  });

  test("when all Claude accounts fail, Grok (grok-4.7) answers; when all harnesses fail, user's enabled API provider answers", async () => {
    const runs: HarnessRun[] = [];
    let grokWorks = true;
    const apiLlm = new MockLlm([reply({ text: "ALLOW" })]);
    const apiCalls: Array<{ userId: UserId; ref: ModelRef }> = [];
    const h = setup({
      noModels: true,
      managed: async (id) => ({ path: `/managed/${id}`, version: "1.0.104" }),
      harnessRun: async (r) => {
        runs.push(r);
        if (r.argv[0] === "/managed/grok" && grokWorks) {
          return { code: 0, stdout: "ALLOW" };
        }
        return { code: 1, stdout: "", stderr: "HTTP 429 usage limit" };
      },
      resolveBrainApi: (userId, ref) => {
        apiCalls.push({ userId, ref });
        return { llm: apiLlm, model: ref.model };
      },
    });
    h.storage.runtimeSettings.setEnabled("claude-code", true);
    h.storage.runtimeSettings.setEnabled("grok", true);
    h.storage.providers.update(h.alice.user.id, h.alice.provider.id, {
      models: ["tiny-v1", "claude-sonnet-4-5", "gpt-4o"],
      enabled: true,
    });

    // Pass 1: Claude fails -> Grok answers.
    expect(await h.sec.approvals.authorize(h.destructiveCall())).toEqual({
      decision: "allow",
      via: "model",
    });
    expect(runs.map((r) => r.argv[0])).toEqual([
      "/managed/claude-code",
      "/managed/grok",
    ]);
    expect(apiCalls).toHaveLength(0);

    // Pass 2: Grok also fails -> falls back to user's enabled API provider (preferring claude-sonnet).
    // Clear the per-run verdict cache from Pass 1 so Pass 2 exercises fallback resolution.
    h.sec.approvals.clearRun(h.alice.run.id);
    grokWorks = false;
    expect(await h.sec.approvals.authorize(h.destructiveCall())).toEqual({
      decision: "allow",
      via: "model",
    });
    expect(apiCalls).toEqual([
      {
        userId: h.alice.user.id,
        ref: { providerId: h.alice.provider.id, model: "claude-sonnet-4-5" },
      },
    ]);
    expect(apiLlm.requests).toHaveLength(1);

    h.sec.approvals.close();
    h.storage.close();
  });

  test("Boss API backupBrain is tried when Boss's primary brain fails", async () => {
    const backupLlm = new MockLlm([reply({ text: "ALLOW" })]);
    const h = setup({
      bossScript: [[{ type: "error", message: "upstream 503" }]],
      botScript: [reply({ text: "DENY: should not reach requester" })],
      resolveBrainApi: (_userId, ref) => ({ llm: backupLlm, model: ref.model }),
    });
    if (!h.boss) throw new Error("expected boss");
    h.storage.bots.update(h.alice.user.id, h.boss.id, {
      backupBrain: {
        kind: "api",
        providerId: h.alice.provider.id,
        model: "backup-model",
        reasoning: "medium",
      },
    });
    expect(await h.sec.approvals.authorize(h.destructiveCall())).toEqual({
      decision: "allow",
      via: "model",
    });
    expect(backupLlm.requests).toHaveLength(1);
    expect(backupLlm.requests[0]?.disableReasoning).toBe(true);
    expect(backupLlm.requests[0]?.maxTokens).toBe(96);
    expect(backupLlm.requests[0]?.reasoningEffort).toBeUndefined();
    expect(h.botLlm.requests).toHaveLength(0);

    h.sec.approvals.close();
    h.storage.close();
  });

  test("member isolation: owner harnesses and owner API providers never judge a member's run", async () => {
    let harnessSpawned = 0;
    const memberApiLlm = new MockLlm([reply({ text: "ALLOW" })]);
    const apiPayers: UserId[] = [];
    const h = setup({
      noModels: true,
      managed: async (id) => ({ path: `/managed/${id}`, version: "1.0.104" }),
      harnessRun: async () => {
        harnessSpawned++;
        return { code: 0, stdout: "ALLOW" };
      },
      resolveBrainApi: (userId, ref) => {
        apiPayers.push(userId);
        return { llm: memberApiLlm, model: ref.model };
      },
    });
    h.storage.runtimeSettings.setEnabled("claude-code", true);
    h.storage.runtimeSettings.setEnabled("grok", true);
    h.storage.runtimeSettings.setApprovalBrain({
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "default",
    });

    const bob = seedTenant(h.storage, "bob", "member");
    const bobBot =
      h.storage.bots.update(bob.user.id, bob.bot.id, {
        sandbox: { mode: "host" },
      }) ?? bob.bot;
    h.storage.devices.update(bob.user.id, bob.device.id, {
      policy: approvalPolicy("auto"),
    });
    h.storage.providers.update(bob.user.id, bob.provider.id, {
      models: ["gpt-4.1"],
      enabled: true,
    });

    const memberCall: CallToAuthorize = {
      userId: bob.user.id,
      bot: bobBot,
      runId: bob.run.id,
      tool: { ...tools.shell.spec, name: "shell", risk: "destructive" },
      args: { command: "rm old.log" },
      deviceId: bob.device.id,
      risk: "destructive",
      tainted: false,
      callId: newId("toolCall") as ToolCallId,
      signal: new AbortController().signal,
    };
    expect(await h.sec.approvals.authorize(memberCall)).toEqual({
      decision: "allow",
      via: "model",
    });
    // Owner's harness was NEVER spawned, and only bob's own provider was billed!
    expect(harnessSpawned).toBe(0);
    expect(apiPayers).toEqual([bob.user.id]);

    h.sec.approvals.close();
    h.storage.close();
  });

  test("progressJudge uses the same fallback chain with purpose 'progress'", async () => {
    const h = setup({
      bossScript: [reply({ text: "PROGRESS" })],
    });
    expect(h.sec.progressJudge).not.toBeNull();
    const verdict = await h.sec.progressJudge?.({
      userId: h.alice.user.id,
      bot: h.alice.bot,
      request: "build project",
      elapsedMs: 600_000,
      steps: [],
      now: 1_000_000,
      signal: new AbortController().signal,
    });
    expect(verdict).toEqual({ kind: "progress" });
    expect(h.bossLlm.requests).toHaveLength(1);
    h.sec.approvals.close();
    h.storage.close();
  });

  test("D-06 tenant & billing isolation: member run skips explicit owner API Approval brain and uses member's own provider", async () => {
    const memberApiLlm = new MockLlm([reply({ text: "ALLOW" })]);
    const apiPayers: UserId[] = [];
    const h = setup({
      noModels: true,
      approvalScript: [reply({ text: "DENY: owner approval brain called" })],
      resolveBrainApi: (userId, ref) => {
        apiPayers.push(userId);
        return { llm: memberApiLlm, model: ref.model };
      },
    });
    h.storage.runtimeSettings.setApprovalBrain({
      kind: "api",
      providerId: h.alice.provider.id,
      model: "owner-judge-pro",
    });

    const bob = seedTenant(h.storage, "bob", "member");
    const bobBot =
      h.storage.bots.update(bob.user.id, bob.bot.id, {
        sandbox: { mode: "host" },
      }) ?? bob.bot;
    h.storage.devices.update(bob.user.id, bob.device.id, {
      policy: approvalPolicy("auto"),
    });
    h.storage.providers.update(bob.user.id, bob.provider.id, {
      models: ["gpt-4.1"],
      enabled: true,
    });

    const memberCall: CallToAuthorize = {
      userId: bob.user.id,
      bot: bobBot,
      runId: bob.run.id,
      tool: { ...tools.shell.spec, name: "shell", risk: "destructive" },
      args: { command: "rm old.log" },
      deviceId: bob.device.id,
      risk: "destructive",
      tainted: false,
      callId: newId("toolCall") as ToolCallId,
      signal: new AbortController().signal,
    };
    expect(await h.sec.approvals.authorize(memberCall)).toEqual({
      decision: "allow",
      via: "model",
    });
    // Owner's explicit API Approval brain was NEVER called or billed for the member's run.
    expect(h.approvalRefs).toHaveLength(0);
    expect(h.approvalLlm.requests).toHaveLength(0);
    expect(apiPayers).toEqual([bob.user.id]);
    expect(memberApiLlm.requests).toHaveLength(1);

    h.sec.approvals.close();
    h.storage.close();
  });

  test("requesting bot's backupBrain is tried when primary is Antigravity or fails, before owner harnesses and user-api", async () => {
    const backupLlm = new MockLlm([reply({ text: "ALLOW" })]);
    const harnessRuns: HarnessRun[] = [];
    const h = setup({
      noModels: true,
      managed: async (id) => ({ path: `/managed/${id}`, version: "1.0.104" }),
      harnessRun: async (r) => {
        harnessRuns.push(r);
        return { code: 0, stdout: "ALLOW" };
      },
      resolveBrainApi: (_userId, ref) => ({ llm: backupLlm, model: ref.model }),
    });
    h.storage.runtimeSettings.setEnabled("claude-code", true);
    const worker = h.storage.bots.create(h.alice.user.id, {
      id: newId("bot"),
      name: "Coder",
      avatar: "preset:coder",
      instructions: "",
      allowedDevices: "all",
      sandbox: { mode: "host" },
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
      },
      backupBrain: {
        kind: "api",
        providerId: h.alice.provider.id,
        model: "coder-backup-model",
        reasoning: "low",
      },
      createdAt: 1,
      updatedAt: 1,
    });

    const call: CallToAuthorize = {
      ...h.destructiveCall(),
      bot: worker,
    };
    expect(await h.sec.approvals.authorize(call)).toEqual({
      decision: "allow",
      via: "model",
    });
    expect(backupLlm.requests).toHaveLength(1);
    expect(backupLlm.requests[0]?.model).toBe("coder-backup-model");
    expect(backupLlm.requests[0]?.disableReasoning).toBe(true);
    expect(backupLlm.requests[0]?.maxTokens).toBe(96);
    expect(backupLlm.requests[0]?.reasoningEffort).toBeUndefined();
    // Owner harnesses were NOT needed because worker's backupBrain answered first.
    expect(harnessRuns).toHaveLength(0);

    h.sec.approvals.close();
    h.storage.close();
  });

  test("user-api approval fallback skips non-chat/retired Gemini models and picks a working modern Gemini model", async () => {
    const geminiLlm = new MockLlm([reply({ text: "ALLOW" })]);
    const h = setup({
      noModels: true,
      resolveBrainApi: (_userId, ref) => ({ llm: geminiLlm, model: ref.model }),
    });
    h.storage.providers.update(h.alice.user.id, h.alice.provider.id, {
      models: [
        "models/antigravity-preview-05-2026",
        "models/gemini-2.5-flash",
        "models/gemini-2.5-flash-image",
        "models/gemini-4-argon",
        "models/gemini-3.5-flash-lite",
        "models/gemini-decision-2",
        "models/gemini-flash-latest",
      ],
      modelFilter: {
        mode: "only",
        ids: [
          "models/antigravity-preview-05-2026",
          "models/gemini-2.5-flash",
          "models/gemini-2.5-flash-image",
          "models/gemini-4-argon",
          "models/gemini-3.5-flash-lite",
          "models/gemini-decision-2",
          "models/gemini-flash-latest",
        ],
      },
    });

    const verdict = await h.sec.approvals.authorize(h.destructiveCall());
    expect(verdict).toEqual({ decision: "allow", via: "model" });
    expect(geminiLlm.requests).toHaveLength(1);
    expect(geminiLlm.requests[0]?.model).toBe("models/gemini-flash-latest");

    h.sec.approvals.close();
    h.storage.close();
  });

  test("explicit Google Gemini API Approval Brain judges approvals with the selected model", async () => {
    const h = setup({
      approvalScript: [reply({ text: "ALLOW" })],
      botScript: [reply({ text: "DENY: should not ask bot" })],
    });
    h.storage.providers.update(h.alice.user.id, h.alice.provider.id, {
      models: ["models/gemini-3.5-flash-lite"],
      modelFilter: { mode: "only", ids: ["models/gemini-3.5-flash-lite"] },
    });
    h.storage.runtimeSettings.setApprovalBrain({
      kind: "api",
      providerId: h.alice.provider.id,
      model: "models/gemini-3.5-flash-lite",
    });

    const verdict = await h.sec.approvals.authorize(h.destructiveCall());
    expect(verdict).toEqual({ decision: "allow", via: "model" });
    expect(h.approvalRefs).toEqual([
      {
        providerId: h.alice.provider.id,
        model: "models/gemini-3.5-flash-lite",
      },
    ]);
    expect(h.approvalLlm.requests).toHaveLength(1);
    expect(h.approvalLlm.requests[0]?.model).toBe(
      "models/gemini-3.5-flash-lite",
    );

    h.sec.approvals.close();
    h.storage.close();
  });

  test("explicit Claude Code Approval Brain passes the exact pinned model to the harness runner", async () => {
    const runs: HarnessRun[] = [];
    const h = setup({
      noModels: true,
      managed: async (id) => `/managed/${id}`,
      harnessScan: async () => [
        {
          id: "claude-code",
          adapter: "ready",
          accounts: [{ id: "default", ready: true, refused: false }],
        },
      ],
      harnessRun: async (r) => {
        runs.push(r);
        return { code: 0, stdout: "ALLOW" };
      },
    });
    h.storage.runtimeSettings.setEnabled("claude-code", true);
    h.storage.runtimeSettings.setApprovalBrain({
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "default",
      model: "haiku",
    });

    const verdict = await h.sec.approvals.authorize(h.destructiveCall());
    expect(verdict).toEqual({ decision: "allow", via: "model" });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.argv[0]).toBe("/managed/claude-code");
    expect(runs[0]?.argv[runs[0].argv.indexOf("--model") + 1]).toBe("haiku");

    h.sec.approvals.close();
    h.storage.close();
  });

  test("explicit API Approval Brain with Auto (model omitted) picks the recommended eligible chat model", async () => {
    const h = setup({
      approvalScript: [reply({ text: "ALLOW" })],
      botScript: [reply({ text: "DENY: should not ask bot" })],
    });
    h.storage.providers.update(h.alice.user.id, h.alice.provider.id, {
      models: [
        "models/gemini-4-argon",
        "models/gemini-decision-2",
        "models/gemini-flash-latest",
      ],
      modelFilter: {
        mode: "only",
        ids: [
          "models/gemini-4-argon",
          "models/gemini-decision-2",
          "models/gemini-flash-latest",
        ],
      },
    });
    h.storage.runtimeSettings.setApprovalBrain({
      kind: "api",
      providerId: h.alice.provider.id,
    });

    const verdict = await h.sec.approvals.authorize(h.destructiveCall());
    expect(verdict).toEqual({ decision: "allow", via: "model" });
    expect(h.approvalRefs).toEqual([
      {
        providerId: h.alice.provider.id,
        model: "models/gemini-flash-latest",
      },
    ]);

    h.sec.approvals.close();
    h.storage.close();
  });

  test("stale retired or decision Approval Brain model in storage is skipped fail-closed", async () => {
    const h = setup({
      noModels: true,
      approvalScript: [reply({ text: "ALLOW" })],
    });
    h.storage.runtimeSettings.setApprovalBrain({
      kind: "api",
      providerId: h.alice.provider.id,
      model: "models/gemini-4-argon",
    });

    const waiting = h.sec.approvals.authorize(h.destructiveCall());
    await new Promise((r) => setTimeout(r, 20));
    const pending = h.storage.approvals.list(h.alice.user.id, {
      status: "pending",
    });
    expect(pending).toHaveLength(1);
    expect(h.approvalRefs).toEqual([]);

    h.sec.approvals.close();
    expect((await waiting).decision).toBe("deny");
    h.storage.close();
  });

  test("Claude Code Approval Brain sets nonessential-traffic/telemetry disable env vars", async () => {
    const runs: HarnessRun[] = [];
    const h = setup({
      noModels: true,
      managed: async (id) => `/managed/${id}`,
      harnessScan: async () => [
        {
          id: "claude-code",
          adapter: "ready",
          accounts: [{ id: "default", ready: true, refused: false }],
        },
      ],
      harnessRun: async (r) => {
        runs.push(r);
        return { code: 0, stdout: "ALLOW\n" };
      },
    });
    h.storage.runtimeSettings.setEnabled("claude-code", true);
    h.storage.runtimeSettings.setApprovalBrain({
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "default",
    });

    const verdict = await h.sec.approvals.authorize(h.destructiveCall());
    expect(verdict).toEqual({ decision: "allow", via: "model" });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
    expect(runs[0]?.env.DISABLE_TELEMETRY).toBe("1");
    expect(runs[0]?.env.DISABLE_ERROR_REPORTING).toBe("1");

    h.sec.approvals.close();
    h.storage.close();
  });

  test("utility-tier routing prefers fast non-reasoning model on same provider when primary is a reasoning model, while honoring explicit Approval Brain", async () => {
    const fastLlm = new MockLlm([reply({ text: "ALLOW" })]);
    const apiCalls: Array<{ userId: UserId; ref: ModelRef }> = [];
    const h = setup({
      botScript: [
        reply({ text: "DENY: slow primary should not be called first" }),
      ],
      approvalScript: [reply({ text: "ALLOW" })],
      resolveBrainApi: (userId, ref) => {
        apiCalls.push({ userId, ref });
        return { llm: fastLlm, model: ref.model };
      },
    });
    h.storage.providers.update(h.alice.user.id, h.alice.provider.id, {
      models: ["deepseek-reasoner", "deepseek-chat"],
      enabled: true,
    });
    const reasoningBot =
      h.storage.bots.update(h.alice.user.id, h.alice.bot.id, {
        model: {
          providerId: h.alice.provider.id,
          model: "deepseek-reasoner",
        },
      }) ?? h.alice.bot;

    expect(
      await h.sec.approvals.authorize({
        ...h.destructiveCall(),
        bot: reasoningBot,
      }),
    ).toEqual({ decision: "allow", via: "model" });
    expect(apiCalls).toEqual([
      {
        userId: h.alice.user.id,
        ref: { providerId: h.alice.provider.id, model: "deepseek-chat" },
      },
    ]);
    expect(fastLlm.requests[0]?.disableReasoning).toBe(true);
    expect(fastLlm.requests[0]?.maxTokens).toBe(96);

    // Explicit Approval Brain always takes precedence over automatic utility routing.
    h.sec.approvals.clearRun(h.alice.run.id);
    h.storage.runtimeSettings.setApprovalBrain({
      kind: "api",
      providerId: h.alice.provider.id,
      model: "deepseek-reasoner",
    });
    expect(
      await h.sec.approvals.authorize({
        ...h.destructiveCall(),
        bot: reasoningBot,
      }),
    ).toEqual({ decision: "allow", via: "model" });
    expect(h.approvalRefs).toEqual([
      { providerId: h.alice.provider.id, model: "deepseek-reasoner" },
    ]);
    expect(h.approvalLlm.requests[0]?.disableReasoning).toBe(true);
    expect(h.approvalLlm.requests[0]?.maxTokens).toBe(96);

    h.sec.approvals.close();
    h.storage.close();
  });
});
