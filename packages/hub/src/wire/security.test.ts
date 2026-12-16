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
  type ModelRef,
  newId,
  type ToolCallId,
} from "@bokybot/protocol";
import { mockLlm, tools } from "@bokybot/protocol/testing";
import type { CallToAuthorize } from "../agent/loop.ts";
import { silentLogger } from "../log.ts";
import { memoryStorage, seedTenant } from "../storage/testing.ts";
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
        runtimeManager: { managed: async () => null },
        ...(opts.harnessScan ? { harnesses: { scan: opts.harnessScan } } : {}),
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
    expect(h.approvalLlm.requests[0]?.reasoningEffort).toBe("high");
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
    const cards=h.storage.approvals.list(h.alice.user.id,{status:"pending"});
    expect(cards).toHaveLength(2);
    for(const pending of cards)expect(pending.bossReason).toContain(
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
