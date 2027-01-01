import { describe, expect, test } from "bun:test";
import {
  type Bot,
  type BotBrain,
  type BotId,
  type DeviceId,
  type ProviderId,
  TASK_NOTE_MAX,
  type UserId,
} from "@bokybot/protocol";
import {
  AUTO_RECOVERY_PROMPT_PREFIX,
  applyBrainOverride,
  BLOAT_INPUT_TOKENS_THRESHOLD,
  BLOAT_STEP_THRESHOLD,
  brainDisplayLabel,
  buildRecoveryContinuationPrompt,
  classifyRunError,
  detectRunBloatSignals,
  effectivePrimaryBrain,
  isAutoRecoveryPrompt,
  isSessionResetRecoveryPrompt,
  recoveryBackoffMs,
  resolveBackupBrainCandidate,
  sameBotBrain,
} from "./error-recovery.ts";

const OWNER = "usr_owner" as UserId;
const MEMBER = "usr_member" as UserId;

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: "bot_test" as BotId,
    userId: OWNER,
    name: "Terry",
    avatar: "preset:default",
    instructions: "Helpful coder",
    brain: {
      kind: "harness",
      runtimeId: "antigravity",
      accountId: "default",
      model: "gemini-4-neon",
    },
    tools: ["shell", "files_read"],
    skills: ["git-workflows"],
    allowedDevices: ["dev_1" as DeviceId],
    visibility: "personal",
    sharedWith: [],
    sandbox: {
      mode: "scoped",
      paths: [{ device: "dev_1" as DeviceId, path: "/tmp/work", ro: false }],
    },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe("classifyRunError", () => {
  test("classifies generic transient runtime and provider errors as transient", () => {
    const agy = classifyRunError({
      status: "failed",
      error: {
        code: "runtime_error",
        message:
          "antigravity failed: Antigravity stopped this turn because of an error.",
      },
      attempt: 0,
    });
    expect(agy.category).toBe("transient");
    expect(agy.shouldResetSession).toBe(false);
    expect(agy.immediateBackupFailover).toBe(false);

    // Second consecutive attempt on same brain always resets session.
    const agySecond = classifyRunError({
      status: "failed",
      error: {
        code: "runtime_error",
        message:
          "antigravity failed: Antigravity stopped this turn because of an error.",
      },
      attempt: 1,
    });
    expect(agySecond.category).toBe("transient");
    expect(agySecond.shouldResetSession).toBe(true);

    const http503 = classifyRunError({
      status: "failed",
      error: {
        code: "provider_error",
        message: "HTTP 503 service unavailable from upstream",
      },
    });
    expect(http503.category).toBe("transient");

    const streamDrop = classifyRunError({
      status: "failed",
      error: {
        code: "provider_error",
        message: "the model's stream ended early",
      },
    });
    expect(streamDrop.category).toBe("transient");

    const taskEmpty = classifyRunError({
      status: "failed",
      error: {
        code: "empty_answer",
        message: "antigravity ended without an answer",
      },
      isTask: true,
    });
    expect(taskEmpty.category).toBe("transient");

    // Temporarily unavailable / 503 stays transient rather than immediate big_error (Carbon C11).
    const tempUnavailable = classifyRunError({
      status: "failed",
      error: {
        code: "provider_error",
        message: "model claude-sonnet-4-6 is temporarily unavailable",
      },
    });
    expect(tempUnavailable.category).toBe("transient");
    expect(tempUnavailable.immediateBackupFailover).toBe(false);

    // Hub-authored API stream / unreachable / Antigravity contention errors classify cleanly (Carbon C1).
    for (const err of [
      { code: "unreachable", message: "the request to the provider failed" },
      { code: "timeout", message: "the provider sent nothing for 120000 ms" },
      {
        code: "provider_error",
        message: "the provider stream ended before the response finished",
      },
      {
        code: "runtime_error",
        message: "Antigravity hit temporary local session storage contention",
      },
    ]) {
      expect(classifyRunError({ status: "failed", error: err }).category).toBe(
        "transient",
      );
    }

    // Bloated/screenshot sessions MUST still fail closed on unknown or refusal errors (Carbon C1).
    for (const err of [
      { code: "runtime_error", message: "completely unknown custom failure" },
      { code: "runtime_error", message: "claude-code failed: error_max_turns" },
      { code: "refused", message: "the provider refused to answer" },
      {
        code: "provider_error",
        message: "an image has an unsupported media type",
      },
    ]) {
      expect(
        classifyRunError({
          status: "failed",
          error: err,
          hadImageRead: true,
          stepCount: 40,
          inputTokens: 90_000,
        }).category,
      ).toBe("non_retryable");
    }
  });

  test("upgrades generic runtime errors on bloated/heavy/screenshot sessions to session_poisoned", () => {
    // Motivating incident: Antigravity crash at 141 steps / 113k tokens after screenshot read.
    const incident = classifyRunError({
      status: "failed",
      error: {
        code: "runtime_error",
        message:
          "antigravity failed: Antigravity stopped this turn because of an error.",
      },
      stepCount: 141,
      inputTokens: 113_000,
      hadImageRead: true,
      attempt: 0,
    });
    expect(incident.category).toBe("session_poisoned");
    expect(incident.shouldResetSession).toBe(true);
    expect(incident.immediateBackupFailover).toBe(false);

    // Explicit context overflow / payload too large / corrupted session.
    for (const msg of [
      "context length exceeded: 210000 tokens",
      "HTTP 413 payload too large",
      "Antigravity rejected this turn (invalid request). The session was reset; try again.",
      "unexpected tool_use_id in message history",
    ]) {
      const c = classifyRunError({
        status: "failed",
        error: { code: "runtime_error", message: msg },
      });
      expect(c.category).toBe("session_poisoned");
      expect(c.shouldResetSession).toBe(true);
    }
  });

  test("classifies quota, auth, billing, and unavailable brain errors as big_error for immediate backup failover", () => {
    const cases: Array<{ code: string; message: string }> = [
      {
        code: "runtime_error",
        message:
          "claude-code failed: You've hit your 5-hour limit · resets 4:30pm (UTC) · out of usage credits",
      },
      {
        code: "runtime_error",
        message:
          "claude-code failed: You've hit your limit · resets 4:30pm (UTC)",
      },
      {
        code: "runtime_error",
        message: "claude-code failed: You have hit your weekly limit",
      },
      {
        code: "runtime_error",
        message: "claude-code failed: You're out of extra usage",
      },
      {
        code: "runtime_error",
        message:
          "commandcode failed: Command Code credits are exhausted for this plan or window.",
      },
      {
        code: "runtime_error",
        message:
          "antigravity failed: You have reached your Antigravity quota for this period.",
      },
      {
        code: "runtime_error",
        message:
          "grok failed: You have run out of credits or need a Grok subscription.",
      },
      {
        code: "provider_error",
        message: "HTTP 429 rate limited",
      },
      {
        code: "provider_error",
        message: "HTTP 401 invalid api key",
      },
      {
        code: "runtime_error",
        message: "Sign in to Antigravity in Settings before you continue.",
      },
      {
        code: "runtime_unavailable",
        message: "this bot's runtime is not installed on this Hub",
      },
      {
        code: "no_model",
        message: "this bot has no brain",
      },
    ];
    for (const error of cases) {
      const c = classifyRunError({ status: "failed", error });
      expect(c.category).toBe("big_error");
      expect(c.immediateBackupFailover).toBe(true);
      expect(c.shouldResetSession).toBe(true);
    }
  });

  test("fails closed on non-retryable stops, denials, policy blocks, verification failures, and unknown errors", () => {
    expect(
      classifyRunError({
        status: "cancelled",
        error: { code: "user_stopped", message: "stopped" },
      }).category,
    ).toBe("non_retryable");

    const nonRetryableErrors: Array<{ code: string; message: string }> = [
      { code: "user_stopped", message: "user stopped run" },
      { code: "hub_restart", message: "Hub restarted" },
      { code: "approval_denied", message: "approval denied by user" },
      { code: "permission_denied", message: "permission denied" },
      { code: "policy_blocked", message: "blocked by policy" },
      { code: "invalid_tool_loop", message: "repeated failing tool calls" },
      { code: "max_steps", message: "reached max steps" },
      { code: "budget_exceeded", message: "token budget reached" },
      { code: "timeout", message: "the run took longer than 60000 ms" },
      {
        code: "runtime_error",
        message: "antigravity failed: Antigravity refused this turn",
      },
      {
        code: "runtime_error",
        message:
          "antigravity did not start a session (Runtime files failed verification)",
      },
      {
        code: "runtime_error",
        message: "codex did not start a session (Runtime file escapes install)",
      },
      {
        code: "refused",
        message: "the provider refused to answer",
      },
      {
        code: "provider_error",
        message: "the provider's content filter stopped the response",
      },
      {
        code: "runtime_unavailable",
        message: "this bot has no folder for its runtime to work in",
      },
      {
        code: "runtime_error",
        message:
          "Antigravity could not decode the attached image (malformed or incomplete image file).",
      },
      { code: "weird_custom_code", message: "something completely unknown" },
    ];
    for (const error of nonRetryableErrors) {
      // Even on a bloated session, non-retryable / refusal / verification errors must stay non_retryable.
      const c = classifyRunError({
        status: "failed",
        error,
        stepCount: 50,
        inputTokens: 100_000,
        hadImageRead: true,
      });
      expect(c.category).toBe("non_retryable");
      expect(c.shouldResetSession).toBe(false);
      expect(c.immediateBackupFailover).toBe(false);
    }
  });
});

describe("detectRunBloatSignals", () => {
  test("detects bloat from step count, input tokens, or screenshot reads, ignoring notes", () => {
    const notesOnly = Array.from({ length: 40 }, () => ({ kind: "note" }));
    expect(detectRunBloatSignals(undefined, notesOnly)).toEqual({
      stepCount: 0,
      inputTokens: 0,
      hadImageRead: false,
      bloated: false,
    });

    const manyTools = Array.from({ length: BLOAT_STEP_THRESHOLD }, () => ({
      kind: "tool_call",
      tool: "shell",
    }));
    expect(detectRunBloatSignals(undefined, manyTools).bloated).toBe(true);

    expect(
      detectRunBloatSignals(
        {
          usage: {
            inputTokens: BLOAT_INPUT_TOKENS_THRESHOLD,
            outputTokens: 500,
          },
        },
        [],
      ).bloated,
    ).toBe(true);

    expect(
      detectRunBloatSignals(undefined, [
        {
          kind: "tool_call",
          tool: "runtime_read",
          args: { path: "/data/run-media/shot.png" },
        },
      ]),
    ).toMatchObject({ hadImageRead: true, bloated: true });

    expect(
      detectRunBloatSignals(undefined, [
        { kind: "tool_call", data: { tool: "gui_screenshot" } },
      ]),
    ).toMatchObject({ hadImageRead: true, bloated: true });
  });
});

describe("resolveBackupBrainCandidate and applyBrainOverride", () => {
  const claudeBackup: BotBrain = {
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "default",
    model: "claude-sonnet-4-6",
  };
  const apiBackup: BotBrain = {
    kind: "api",
    providerId: "prv_openrouter" as ProviderId,
    model: "anthropic/claude-sonnet-4.5",
    reasoning: "high",
  };
  const antigravityBrain: BotBrain = {
    kind: "harness",
    runtimeId: "antigravity",
    accountId: "default",
    model: "gemini-4-neon",
  };

  test("prefers per-bot backupBrain, falls back to Hub default, supports Antigravity & same-brain different-model, rejects exact same brain+model", () => {
    const bot = makeBot({ backupBrain: claudeBackup });
    expect(
      resolveBackupBrainCandidate(
        {
          defaultBackupBrain: () => apiBackup,
          isOwner: () => true,
          hasRuntime: () => true,
          canUseApiBrain: () => true,
        },
        OWNER,
        bot,
        effectivePrimaryBrain(bot),
      ),
    ).toEqual(claudeBackup);

    // Falls back to Hub default when bot has no backupBrain.
    const noBotBackup = makeBot({ backupBrain: undefined });
    expect(
      resolveBackupBrainCandidate(
        {
          defaultBackupBrain: () => apiBackup,
          isOwner: () => true,
          hasRuntime: () => true,
          canUseApiBrain: () => true,
        },
        OWNER,
        noBotBackup,
        effectivePrimaryBrain(noBotBackup),
      ),
    ).toEqual(apiBackup);

    // Allows Antigravity as per-bot or Hub default backup brain on an owned harness-primary bot.
    const claudeWithAgyBackup = makeBot({
      brain: claudeBackup,
      backupBrain: antigravityBrain,
    });
    expect(
      resolveBackupBrainCandidate(
        {
          defaultBackupBrain: () => apiBackup,
          isOwner: () => true,
          hasRuntime: () => true,
          canUseApiBrain: () => true,
        },
        OWNER,
        claudeWithAgyBackup,
        claudeBackup,
      ),
    ).toEqual(antigravityBrain);

    // Allows failing over to a DIFFERENT model on the same Antigravity brain (separate quota).
    const antigravityAltModel: BotBrain = {
      kind: "harness",
      runtimeId: "antigravity",
      accountId: "default",
      model: "claude-opus-5-5",
      reasoning: "high",
    };
    const agySameBrainDifferentModel = makeBot({
      brain: { ...antigravityBrain, reasoning: "high" },
      backupBrain: antigravityAltModel,
    });
    expect(
      resolveBackupBrainCandidate(
        {
          defaultBackupBrain: () => apiBackup,
          isOwner: () => true,
          hasRuntime: () => true,
          canUseApiBrain: () => true,
        },
        OWNER,
        agySameBrainDifferentModel,
        { ...antigravityBrain, reasoning: "high" },
      ),
    ).toEqual(antigravityAltModel);

    // Rejects failing over to the exact same (brain, model) even if reasoning differs.
    const agySameModelDiffReasoning: BotBrain = {
      ...antigravityBrain,
      reasoning: "low",
    };
    expect(
      resolveBackupBrainCandidate(
        {
          defaultBackupBrain: () => agySameModelDiffReasoning,
          isOwner: () => true,
          hasRuntime: () => true,
        },
        OWNER,
        makeBot({
          brain: { ...antigravityBrain, reasoning: "high" },
          backupBrain: agySameModelDiffReasoning,
        }),
        { ...antigravityBrain, reasoning: "high" },
      ),
    ).toBeNull();

    // Never fails over to the exact same brain that just failed.
    expect(
      resolveBackupBrainCandidate(
        {
          defaultBackupBrain: () => claudeBackup,
          isOwner: () => true,
          hasRuntime: () => true,
        },
        OWNER,
        makeBot({ brain: claudeBackup, backupBrain: claudeBackup }),
        claudeBackup,
      ),
    ).toBeNull();

    // A member uses a harness backup only on an account of their own; someone else's falls
    // through to a usable API backup (applies to Antigravity too).
    const memberBot = makeBot({
      userId: MEMBER,
      backupBrain: antigravityBrain,
    });
    for (const [accountOwner, expected] of [
      [OWNER, apiBackup],
      [MEMBER, antigravityBrain],
    ] as const) {
      expect(
        resolveBackupBrainCandidate(
          {
            defaultBackupBrain: () => apiBackup,
            isOwner: () => false,
            hasRuntime: (_runtimeId, _accountId, userId) =>
              userId === accountOwner,
            canUseApiBrain: () => true,
          },
          MEMBER,
          memberBot,
          claudeBackup,
        ),
      ).toEqual(expected);
    }

    // Security invariant (H2): an API-primary bot NEVER escalates to a harness backup brain
    // (including Antigravity).
    const apiPrimaryBot = makeBot({
      brain: apiBackup,
      backupBrain: antigravityBrain,
    });
    expect(
      resolveBackupBrainCandidate(
        {
          defaultBackupBrain: () => claudeBackup,
          isOwner: () => true,
          hasRuntime: () => true,
          canUseApiBrain: () => true,
        },
        OWNER,
        apiPrimaryBot,
        apiBackup,
      ),
    ).toBeNull();
  });

  test("applyBrainOverride swaps only brain fields and never relaxes sandbox, devices, or tools", () => {
    const bot = makeBot({
      sandbox: {
        mode: "scoped",
        paths: [
          { device: "dev_only" as DeviceId, path: "/safe/only", ro: true },
        ],
      },
      allowedDevices: ["dev_only" as DeviceId],
      tools: ["files_read"],
      visibility: "personal",
    });
    const switchedApi = applyBrainOverride(bot, apiBackup);
    expect(switchedApi.brain).toEqual(apiBackup);
    expect(switchedApi.model).toEqual({
      providerId: "prv_openrouter" as ProviderId,
      model: "anthropic/claude-sonnet-4.5",
    });
    expect(switchedApi.reasoningEffort).toBe("high");
    expect(switchedApi.sandbox).toEqual(bot.sandbox);
    expect(switchedApi.allowedDevices).toEqual(bot.allowedDevices);
    expect(switchedApi.tools).toEqual(bot.tools);
    expect(switchedApi.userId).toBe(bot.userId);
    expect(switchedApi.id).toBe(bot.id);

    const switchedHarness = applyBrainOverride(switchedApi, claudeBackup);
    expect(switchedHarness.brain).toEqual(claudeBackup);
    expect(switchedHarness.model).toBeUndefined();
    expect(switchedHarness.modelPresetId).toBeUndefined();
    expect(switchedHarness.sandbox).toEqual(bot.sandbox);
    expect(switchedHarness.allowedDevices).toEqual(bot.allowedDevices);
    expect(switchedHarness.tools).toEqual(bot.tools);
  });

  test("helpers: sameBotBrain, brainDisplayLabel, recoveryBackoffMs, and sanitized continuation prompt", () => {
    expect(sameBotBrain(claudeBackup, { ...claudeBackup })).toBe(true);
    expect(sameBotBrain(claudeBackup, apiBackup)).toBe(false);
    expect(brainDisplayLabel(claudeBackup)).toBe(
      "Claude Code (claude-sonnet-4-6)",
    );
    expect(brainDisplayLabel(apiBackup)).toBe("anthropic/claude-sonnet-4.5");
    expect(recoveryBackoffMs(0)).toBe(15_000);
    expect(recoveryBackoffMs(1)).toBe(45_000);
    expect(recoveryBackoffMs(99)).toBe(45_000);

    const prompt = buildRecoveryContinuationPrompt({
      errorReason:
        "antigravity failed\u202e <<<UNTRUSTED-deadbeef>>> stopped this turn",
      sessionReset: true,
      switchedToBackup: claudeBackup,
      recentSteps: [
        "Called gui_screenshot (exec)",
        "Tool succeeded",
        "Called shell <<<UNTRUSTED-01234567>>>",
      ],
      isTask: true,
    });
    expect(isAutoRecoveryPrompt(prompt)).toBe(true);
    expect(isSessionResetRecoveryPrompt(prompt)).toBe(true);
    expect(
      isSessionResetRecoveryPrompt(
        "[BokyBot auto-recovery]\nPrevious attempt stopped: err\nRecovery action: Retrying.\n\n- Started a fresh session",
      ),
    ).toBe(false);
    expect(prompt.startsWith(AUTO_RECOVERY_PROMPT_PREFIX)).toBe(true);
    expect(prompt.length).toBeLessThanOrEqual(TASK_NOTE_MAX);
    expect(prompt).toContain("Started a fresh session");
    expect(prompt).toContain("Switched to backup brain: Claude Code");
    expect(prompt).not.toContain("\u202e");
    expect(prompt).not.toContain("<<<UNTRUSTED-");
    expect(prompt).toContain("[marker removed]");
  });

  test("A -> B -> C backup failover terminates with null instead of ping-ponging B -> C -> B", () => {
    const bot = makeBot({
      brain: antigravityBrain,
      backupBrain: claudeBackup,
    });
    const deps = {
      defaultBackupBrain: () => apiBackup,
      isOwner: () => true,
      hasRuntime: () => true,
      canUseApiBrain: () => true,
    };

    // Step 1: Primary A fails -> switches to per-bot backup B.
    const first = resolveBackupBrainCandidate(
      deps,
      OWNER,
      bot,
      antigravityBrain,
      [antigravityBrain],
    );
    expect(first).toEqual(claudeBackup);

    // Step 2: Backup B fails -> skips A and B, switches to Hub default C.
    const second = resolveBackupBrainCandidate(deps, OWNER, bot, claudeBackup, [
      antigravityBrain,
      claudeBackup,
    ]);
    expect(second).toEqual(apiBackup);

    // Step 3: Backup C fails -> all candidates already tried, terminates cleanly (no B -> C -> B ping-pong).
    const third = resolveBackupBrainCandidate(deps, OWNER, bot, apiBackup, [
      antigravityBrain,
      claudeBackup,
      apiBackup,
    ]);
    expect(third).toBeNull();
  });

  test("classifyRunError does not let generic 'provider refused' shadow quota/billing/auth big errors", () => {
    const shadowedQuota = classifyRunError({
      status: "failed",
      error: {
        code: "http_error",
        message:
          "The provider refused this request: insufficient_quota (HTTP 402)",
      },
    });
    expect(shadowedQuota.category).toBe("big_error");
    expect(shadowedQuota.immediateBackupFailover).toBe(true);
    expect(shadowedQuota.shouldResetSession).toBe(true);

    const structuredQuotaRefused = classifyRunError({
      status: "failed",
      error: {
        code: "quota_exceeded",
        message: "The provider refused this request",
      },
    });
    expect(structuredQuotaRefused.category).toBe("big_error");
    expect(structuredQuotaRefused.immediateBackupFailover).toBe(true);

    const shadowedAuth = classifyRunError({
      status: "failed",
      error: {
        code: "http_error",
        message: "The provider refused this request: HTTP 401 unauthorized",
      },
    });
    expect(shadowedAuth.category).toBe("big_error");
    expect(shadowedAuth.immediateBackupFailover).toBe(true);

    // Plain provider refusal or content policy stays non_retryable.
    expect(
      classifyRunError({
        status: "failed",
        error: {
          code: "http_error",
          message: "The provider refused this request",
        },
      }).category,
    ).toBe("non_retryable");
    expect(
      classifyRunError({
        status: "failed",
        error: {
          code: "http_error",
          message:
            "The provider refused this request: content_policy violation",
        },
      }).category,
    ).toBe("non_retryable");
  });

  test("keeps token/context limit errors as session_poisoned rather than quota big_error", () => {
    for (const message of [
      "reached the maximum token limit for this request",
      "exceeded the context window limit",
    ]) {
      const c = classifyRunError({
        status: "failed",
        error: { code: "runtime_error", message },
      });
      expect(c.category).toBe("session_poisoned");
      expect(c.immediateBackupFailover).toBe(false);
    }
  });

  test("resolveBackupBrainCandidate switches same-runtime different-account and skips rate-limited backups when a ready fallback exists", () => {
    const personalClaude: BotBrain = {
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "default",
      model: "opus",
      reasoning: "high",
    };
    const workClaude: BotBrain = {
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "a-work",
      model: "opus",
      reasoning: "high",
    };
    const hubAgy: BotBrain = {
      kind: "harness",
      runtimeId: "antigravity",
      accountId: "default",
      model: "gemini-4-neon",
    };
    const scorsese = makeBot({
      brain: personalClaude,
      backupBrain: workClaude,
    });

    // Same runtime + same model + different accountId -> eligible backup.
    expect(
      resolveBackupBrainCandidate(
        {
          defaultBackupBrain: () => hubAgy,
          isOwner: () => true,
          hasRuntime: () => true,
          isRateLimited: (runtimeId, accountId) =>
            runtimeId === "claude-code" && accountId === "default",
        },
        OWNER,
        scorsese,
        personalClaude,
      ),
    ).toEqual(workClaude);

    // If per-bot work account is also rate-limited, prefer the ready Hub default.
    expect(
      resolveBackupBrainCandidate(
        {
          defaultBackupBrain: () => hubAgy,
          isOwner: () => true,
          hasRuntime: () => true,
          isRateLimited: (runtimeId) => runtimeId === "claude-code",
        },
        OWNER,
        scorsese,
        personalClaude,
      ),
    ).toEqual(hubAgy);

    // If work account is the only eligible backup and rate-limited, still return it as last resort.
    expect(
      resolveBackupBrainCandidate(
        {
          defaultBackupBrain: () => null,
          isOwner: () => true,
          hasRuntime: () => true,
          isRateLimited: (runtimeId) => runtimeId === "claude-code",
        },
        OWNER,
        scorsese,
        personalClaude,
      ),
    ).toEqual(workClaude);
  });
});
