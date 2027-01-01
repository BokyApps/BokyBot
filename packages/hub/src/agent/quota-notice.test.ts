import { describe, expect, test } from "bun:test";
import {
  type Bot,
  type BotBrain,
  BotId,
  ConversationId,
  type Event,
  ProviderId,
  UserId,
} from "@bokybot/protocol";
import { silentLogger } from "../log.ts";
import { openStorage } from "../storage/index.ts";
import { createEventStream } from "../stream/index.ts";
import {
  createQuotaNoticePoster,
  formatQuotaBrainLabel,
  formatQuotaNoticeText,
  formatQuotaResetPhrase,
} from "./quota-notice.ts";

const T_BASE = Date.UTC(2027, 0, 1, 12, 0, 0);

describe("quota-notice formatting", () => {
  test("formats harness and API brain labels cleanly without internal IDs", () => {
    const personal: BotBrain = {
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "default",
      model: "opus",
    };
    const work: BotBrain = {
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "a-work12345",
      model: "opus",
    };
    expect(formatQuotaBrainLabel(personal, { accountLabel: "Personal" })).toBe(
      "Claude Code – Personal",
    );
    expect(formatQuotaBrainLabel(work, { accountLabel: "Claude Work" })).toBe(
      "Claude Code – Claude Work",
    );
    expect(formatQuotaBrainLabel(work)).toBe("Claude Code (opus)");
    expect(
      formatQuotaBrainLabel(personal, {
        accountLabel: "Personal",
        includeModel: true,
      }),
    ).toBe("Claude Code – Personal (opus)");

    const apiBrain: BotBrain = {
      kind: "api",
      providerId: ProviderId.parse("prv_secret0001"),
      model: "claude-sonnet-4-6",
    };
    expect(formatQuotaBrainLabel(apiBrain, { providerName: "Anthropic" })).toBe(
      "claude-sonnet-4-6 · Anthropic",
    );
    expect(formatQuotaBrainLabel(apiBrain)).toBe("claude-sonnet-4-6");

    // Never expose raw providerId when model & provider name are both missing.
    const bareApi: BotBrain = {
      kind: "api",
      providerId: ProviderId.parse("prv_secret0001"),
    };
    const bareLabel = formatQuotaBrainLabel(bareApi);
    expect(bareLabel).toBe("API brain");
    expect(bareLabel).not.toContain("prv_");
  });

  test("formats UTC reset times cleanly and parses strict error reset hints safely", () => {
    // 16:30 UTC same day
    const resets430 = Date.UTC(2027, 0, 1, 16, 30, 0);
    expect(formatQuotaResetPhrase(resets430, T_BASE)).toBe("resets 4:30pm UTC");

    // On the hour omits :00
    const resets5pm = Date.UTC(2027, 0, 1, 17, 0, 0);
    expect(formatQuotaResetPhrase(resets5pm, T_BASE)).toBe("resets 5pm UTC");

    // More than 24h away includes short month + day
    const resetsLater = Date.UTC(2027, 0, 5, 16, 30, 0);
    expect(formatQuotaResetPhrase(resetsLater, T_BASE)).toBe(
      "resets Jan 5, 4:30pm UTC",
    );

    // Expired timestamp is ignored
    expect(formatQuotaResetPhrase(T_BASE - 1_000, T_BASE)).toBeUndefined();

    // Fallback extraction from Claude Code error text
    expect(
      formatQuotaResetPhrase(
        undefined,
        T_BASE,
        "claude-code failed: You've hit your 5-hour limit · resets 4:30pm (UTC) · out of usage credits",
      ),
    ).toBe("resets 4:30pm UTC");

    // Never echoes arbitrary untrusted text
    expect(
      formatQuotaResetPhrase(
        undefined,
        T_BASE,
        '{"error":"rate_limit_exceeded","stderr":"secret token xyz"}',
      ),
    ).toBeUndefined();
  });

  test("formats plain-English sentences for failover, queued, and failed cases", () => {
    expect(
      formatQuotaNoticeText({
        kind: "failover",
        primaryLabel: "Claude Code – Personal",
        backupLabel: "Claude Code – Claude Work",
        resetPhrase: "resets 4:30pm UTC",
      }),
    ).toBe(
      "Claude Code – Personal hit its usage limit (resets 4:30pm UTC). Switched to backup brain: Claude Code – Claude Work.",
    );

    expect(
      formatQuotaNoticeText({
        kind: "queued",
        primaryLabel: "Claude Code – Personal",
        resetPhrase: "resets 4:30pm UTC",
      }),
    ).toBe(
      "Claude Code – Personal hit its usage limit (resets 4:30pm UTC). No backup brain is available — queued to retry at reset.",
    );

    expect(
      formatQuotaNoticeText({
        kind: "failed",
        primaryLabel: "Claude Code – Personal",
        resetPhrase: "resets 4:30pm UTC",
        subject: "request",
      }),
    ).toBe(
      "Claude Code – Personal hit its usage limit (resets 4:30pm UTC). No backup brain is available, so this request could not continue.",
    );

    expect(
      formatQuotaNoticeText({
        kind: "failover",
        primaryLabel: "Claude Code – Personal",
        backupLabel: "Claude Code – Claude Work",
        resetPhrase: "resets 4:30pm UTC",
        taskTitle: "Scorsese render job",
      }),
    ).toBe(
      "Scorsese render job: Claude Code – Personal hit its usage limit (resets 4:30pm UTC). Switched to backup brain: Claude Code – Claude Work.",
    );
  });
});

describe("createQuotaNoticePoster deduplication & privacy", () => {
  function setup() {
    let clock = T_BASE;
    const storage = openStorage({ dir: ":memory:" });
    const owner = storage.users.create({
      id: UserId.parse("usr_owner00001"),
      displayName: "Owner",
      role: "owner",
      createdAt: clock,
    });
    const member = storage.users.create({
      id: UserId.parse("usr_member0001"),
      displayName: "Member",
      role: "member",
      createdAt: clock,
    });
    storage.runtimeAccounts.ensureDefault("claude-code", clock);
    storage.runtimeAccounts.rename("claude-code", "default", "Personal");
    storage.runtimeAccounts.add("claude-code", "a-work", clock, owner.id);
    storage.runtimeAccounts.rename("claude-code", "a-work", "Claude Work");
    storage.runtimeAccounts.add("claude-code", "a-alt", clock, owner.id);
    storage.runtimeAccounts.rename("claude-code", "a-alt", "Claude Backup 2");

    const bot: Bot = storage.bots.create(owner.id, {
      id: BotId.parse("bot_scorsese01"),
      name: "Scorsese",
      avatar: "bot",
      instructions: "Be helpful",
      allowedDevices: "all",
      visibility: "shared",
      sharedWith: [member.id],
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
        model: "opus",
      },
      createdAt: clock,
      updatedAt: clock,
    });
    const convA = storage.conversations.create(owner.id, {
      id: ConversationId.parse("cnv_alpha00001"),
      botId: bot.id,
      title: "Main",
      createdAt: clock,
      updatedAt: clock,
    });
    const convB = storage.conversations.create(owner.id, {
      id: ConversationId.parse("cnv_beta000001"),
      botId: bot.id,
      title: "Topic",
      createdAt: clock,
      updatedAt: clock,
    });
    const memberConv = storage.conversations.create(member.id, {
      id: ConversationId.parse("cnv_member0001"),
      botId: bot.id,
      title: "Shared",
      createdAt: clock,
      updatedAt: clock,
    });

    const emitted: Event[] = [];
    const stream = createEventStream({
      storage,
      logger: silentLogger,
      now: () => clock,
      onEvents: (_userId, events) => emitted.push(...events),
    });

    const poster = createQuotaNoticePoster({
      storage,
      stream,
      now: () => clock,
    });

    return {
      storage,
      owner,
      member,
      bot,
      convA,
      convB,
      memberConv,
      emitted,
      poster,
      advance: (ms: number) => {
        clock += ms;
      },
      now: () => clock,
    };
  }

  test("deduplicates per conversation + cooldown, re-notifies on different backup or new cooldown", () => {
    const s = setup();
    const personal: BotBrain = {
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "default",
      model: "opus",
    };
    const work: BotBrain = {
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "a-work",
      model: "opus",
    };
    const alt: BotBrain = {
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "a-alt",
      model: "opus",
    };
    const cooldown1 = Date.UTC(2027, 0, 1, 16, 30, 0);

    // 1. First notice posts & emits live message.created.
    const first = s.poster.post({
      userId: s.owner.id,
      conversationId: s.convA.id,
      bot: s.bot,
      kind: "failover",
      primaryBrain: personal,
      backupBrain: work,
      resetsAt: cooldown1,
    });
    expect(first).not.toBeNull();
    expect(first?.role).toBe("system");
    expect(first?.text).toBe("");
    expect(first?.final).toBe(true);
    expect(first?.boundary).toEqual({
      kind: "brain",
      tone: "warn",
      label:
        "Claude Code – Personal hit its usage limit (resets 4:30pm UTC). Switched to backup brain: Claude Code – Claude Work.",
    });
    expect(s.emitted.filter((e) => e.type === "message.created")).toHaveLength(
      1,
    );

    // 2. Follow-up during same cooldown in same conversation is suppressed.
    s.advance(120_000);
    const dup = s.poster.post({
      userId: s.owner.id,
      conversationId: s.convA.id,
      bot: s.bot,
      kind: "failover",
      primaryBrain: personal,
      backupBrain: work,
      resetsAt: cooldown1,
    });
    expect(dup).toBeNull();

    // 3. Different conversation still receives its own notice.
    const otherConv = s.poster.post({
      userId: s.owner.id,
      conversationId: s.convB.id,
      bot: s.bot,
      kind: "failover",
      primaryBrain: personal,
      backupBrain: work,
      resetsAt: cooldown1,
    });
    expect(otherConv).not.toBeNull();

    // 4. Different backup brain taking over in convA re-notifies immediately.
    const switchedAgain = s.poster.post({
      userId: s.owner.id,
      conversationId: s.convA.id,
      bot: s.bot,
      kind: "failover",
      primaryBrain: work,
      backupBrain: alt,
      resetsAt: cooldown1 + 3_600_000,
    });
    expect(switchedAgain?.boundary?.label).toBe(
      "Claude Code – Claude Work hit its usage limit (resets 5:30pm UTC). Switched to backup brain: Claude Code – Claude Backup 2.",
    );

    // 5. After cooldown expires and a new cooldown begins, convB re-notifies.
    s.advance(5 * 3_600_000);
    const cooldown2 = s.now() + 2 * 3_600_000;
    const afterExpiry = s.poster.post({
      userId: s.owner.id,
      conversationId: s.convB.id,
      bot: s.bot,
      kind: "failover",
      primaryBrain: personal,
      backupBrain: work,
      resetsAt: cooldown2,
    });
    expect(afterExpiry).not.toBeNull();
  });

  test("never leaks owner's private runtime account labels to another user on a shared bot", () => {
    const s = setup();
    const personal: BotBrain = {
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "default",
      model: "opus",
    };
    const work: BotBrain = {
      kind: "harness",
      runtimeId: "claude-code",
      accountId: "a-work",
      model: "opus",
    };
    const msg = s.poster.post({
      userId: s.member.id,
      conversationId: s.memberConv.id,
      bot: s.bot,
      kind: "failover",
      primaryBrain: personal,
      backupBrain: work,
      resetsAt: Date.UTC(2027, 0, 1, 16, 30, 0),
    });
    expect(msg?.boundary?.label).toBeDefined();
    expect(msg?.boundary?.label).not.toContain("Personal");
    expect(msg?.boundary?.label).not.toContain("Claude Work");
    expect(msg?.boundary?.label).not.toContain("a-work");
    expect(msg?.boundary?.label).toContain("Claude Code");
  });
});
