/**
 * Tests for `wireApprovals`'s Approval Brain resolution:
 * - explicit Hub-wide API Approval Brain overrides the bot's own model and passes reasoningEffort
 * - when an explicit Approval Brain is unavailable, it fails closed (escalates to human) and
 *   never falls back to the bot's own model
 * - when unset (`null`, Automatic), it falls back to `modelFor(bot, userId)`.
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
        pooled?: boolean;
      }>;
    }>
  >;
}) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  storage.approvals.delete(alice.user.id, alice.approval.id);
  storage.devices.update(alice.user.id, alice.device.id, {
    policy: approvalPolicy("smart"),
  });
  const stream = createEventStream({ storage, logger: silentLogger });
  const botLlm = new MockLlm(opts.botScript ?? [reply({ text: "ALLOW" })]);
  const approvalLlm = new MockLlm(
    opts.approvalScript ?? [reply({ text: "ALLOW" })],
  );
  const approvalRefs: ModelRef[] = [];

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
    modelFor: () => ({ llm: botLlm, model: "bot-model" }),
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
        poolable: () => false,
        poolRoute: () => async () => null,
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

  return {
    storage,
    alice,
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

  test("when the explicit Approval Brain is unavailable, fails closed to human without falling back to the bot model", async () => {
    const h = setup({
      botScript: [reply({ text: "ALLOW" })],
      approvalAvailable: false,
    });
    h.storage.runtimeSettings.setApprovalBrain({
      kind: "api",
      providerId: h.alice.provider.id,
      model: "judge-pro",
    });

    const waiting = h.sec.approvals.authorize(h.destructiveCall());
    // Wait a tick for the approval card to be created.
    await new Promise((r) => setTimeout(r, 20));
    const pending = h.storage.approvals.list(h.alice.user.id, {
      status: "pending",
    });
    expect(pending).toHaveLength(1);
    expect(h.approvalRefs).toHaveLength(1);
    expect(h.botLlm.requests).toHaveLength(0);

    h.sec.approvals.close();
    expect((await waiting).decision).toBe("deny");
    h.storage.close();
  });

  test("Automatic mode (null Approval Brain) uses the bot's own model", async () => {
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

  test("OB-88: deleting the selected API provider keeps the stale selection and asks a person even with an ALLOW-capable fallback judge", async () => {
    const h = setup({
      botScript: [reply({ text: "ALLOW" })],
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

    const waiting = h.sec.approvals.authorize(h.destructiveCall());
    await new Promise((r) => setTimeout(r, 20));
    const pending = h.storage.approvals.list(h.alice.user.id, {
      status: "pending",
    });
    expect(pending).toHaveLength(1);
    expect(h.botLlm.requests).toHaveLength(0);
    expect(h.approvalLlm.requests).toHaveLength(0);

    h.sec.approvals.close();
    expect((await waiting).decision).toBe("deny");
    h.storage.close();
  });

  test("OB-88: removing the selected harness account keeps the stale selection and asks a person even with an ALLOW-capable fallback judge", async () => {
    const h = setup({
      botScript: [reply({ text: "ALLOW" })],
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

    const waiting = h.sec.approvals.authorize(h.destructiveCall());
    await new Promise((r) => setTimeout(r, 20));
    const pending = h.storage.approvals.list(h.alice.user.id, {
      status: "pending",
    });
    expect(pending).toHaveLength(1);
    expect(h.botLlm.requests).toHaveLength(0);

    h.sec.approvals.close();
    expect((await waiting).decision).toBe("deny");
    h.storage.close();
  });

  test("OB-88: an unready selected harness account fails closed to a person without falling back", async () => {
    const h = setup({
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

    const waiting = h.sec.approvals.authorize(h.destructiveCall());
    await new Promise((r) => setTimeout(r, 20));
    const pending = h.storage.approvals.list(h.alice.user.id, {
      status: "pending",
    });
    expect(pending).toHaveLength(1);
    expect(h.botLlm.requests).toHaveLength(0);

    h.sec.approvals.close();
    expect((await waiting).decision).toBe("deny");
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
