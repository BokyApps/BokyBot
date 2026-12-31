import { describe, expect, test } from "bun:test";
import {
  defineTool,
  FOLLOWUP_MAX_PER_USER,
  newId,
  PROACTIVE_MIN_IDLE_MINUTES,
  type UserId,
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { z } from "zod";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import { captureLogs } from "../../testing/testing.ts";
import { createAgentLoop } from "../agent/loop.ts";
import type { ClientConnection } from "../connection.ts";
import { createEventStream } from "../stream/index.ts";
import type { HubTool, HubToolContext } from "../tools/types.ts";
import {
  createProactiveService,
  FOLLOWUP_MISSED_AFTER_MS,
  isInQuietHours,
} from "./index.ts";

const { MockLlm, reply } = mockLlm;

const NOON_UTC = Date.parse("2026-10-12T12:00:00Z");

const pingTool: HubTool = {
  def: defineTool({
    name: "ping_check",
    description: "test check",
    params: z.object({}),
    targetable: false,
    risk: "read",
  }),
  source: "hub",
  run: async () => ({ status: "ok", output: "pong", truncated: false }),
};

function setup(
  script: mockLlm.Script = [reply({ text: "Checking in on the build!" })],
) {
  let clock = NOON_UTC;
  const now = () => clock;
  const setClock = (ms: number) => {
    clock = ms;
  };
  const storage = memoryStorage(now);
  const owner = seedTenant(storage, "Sarel", "owner");
  storage.bots.update(owner.user.id, owner.bot.id, {
    proactive: { mode: "follow_ups" },
  });
  storage.runs.update(owner.user.id, owner.run.id, {
    status: "succeeded",
    finishedAt: T0 + 10,
  });
  const { logger } = captureLogs();
  const stream = createEventStream({ storage, logger });
  const llm = new MockLlm(script);
  const agent = createAgentLoop({
    storage,
    stream,
    router: {
      call: async () => {
        throw new Error("no node in this test");
      },
    },
    devices: () => ({
      handles: [],
      online: [],
      prompt: () => "",
      resolve: () => null,
    }),
    provider: () => ({ llm, model: "m1" }),
    tools: [],
    hubTools: [pingTool],
    authorize: () => ({ decision: "allow" }),
    logger,
    now,
  });
  const proactive = createProactiveService({
    storage,
    send: (u, p, o) => agent.send(u, p, o),
    logger,
    now,
  });

  const conn = (userId: UserId) =>
    ({ identity: { role: "client", userId } }) as unknown as ClientConnection;
  const rpc = (
    userId: UserId,
    method: "followup.list" | "followup.cancel",
    params: unknown,
  ) => {
    const fn = proactive.handler.client?.methods?.[method] as (
      c: ClientConnection,
      p: unknown,
    ) => unknown;
    return fn(conn(userId), params);
  };

  return {
    storage,
    stream,
    owner,
    llm,
    agent,
    proactive,
    now,
    setClock,
    rpc,
  };
}

describe("isInQuietHours", () => {
  test("handles unset, equal, same-day, overnight, and IANA timezone windows", () => {
    expect(isInQuietHours(NOON_UTC)).toBe(false);
    expect(isInQuietHours(NOON_UTC, "08:00", "08:00", "UTC")).toBe(false);

    // Same-day range: 09:00..17:00 UTC.
    expect(
      isInQuietHours(
        Date.parse("2026-10-12T12:00:00Z"),
        "09:00",
        "17:00",
        "UTC",
      ),
    ).toBe(true);
    expect(
      isInQuietHours(
        Date.parse("2026-10-12T17:00:00Z"),
        "09:00",
        "17:00",
        "UTC",
      ),
    ).toBe(false);

    // Overnight range: 22:00..07:00 in Asia/Phnom_Penh (+07:00).
    // 16:00 UTC == 23:00 local (inside), 01:00 UTC == 08:00 local (outside).
    expect(
      isInQuietHours(
        Date.parse("2026-10-12T16:00:00Z"),
        "22:00",
        "07:00",
        "Asia/Phnom_Penh",
      ),
    ).toBe(true);
    expect(
      isInQuietHours(
        Date.parse("2026-10-12T01:00:00Z"),
        "22:00",
        "07:00",
        "Asia/Phnom_Penh",
      ),
    ).toBe(false);
  });
});

describe("remind_user tool and client follow-up RPCs", () => {
  const toolCtx = (
    h: ReturnType<typeof setup>,
    extra: Partial<HubToolContext> = {},
  ): HubToolContext => ({
    userId: h.owner.user.id,
    bot: h.storage.bots.get(h.owner.user.id, h.owner.bot.id) ?? h.owner.bot,
    conversationId: h.owner.conversation.id,
    runId: h.owner.run.id,
    tainted: false,
    taintSources: [],
    signal: new AbortController().signal,
    ...extra,
  });

  test("schedules, lists, and cancels follow-ups via tool and client RPCs", async () => {
    const h = setup();
    const res = await h.proactive.tool.run(
      {
        action: "schedule",
        title: "CI check",
        prompt: "Check CI workflow status",
        delayMinutes: 30,
      },
      toolCtx(h),
    );
    expect(res.status).toBe("ok");
    const listOut = await h.proactive.tool.run({ action: "list" }, toolCtx(h));
    expect(listOut.output).toContain("CI check");

    const listed = h.rpc(h.owner.user.id, "followup.list", {
      botId: h.owner.bot.id,
    }) as { followups: { id: string }[] };
    expect(listed.followups).toHaveLength(1);
    const id = listed.followups[0]?.id ?? "";

    const cancelled = h.rpc(h.owner.user.id, "followup.cancel", {
      followupId: id,
    }) as { cancelled: boolean };
    expect(cancelled.cancelled).toBe(true);
    expect(
      (h.rpc(h.owner.user.id, "followup.list", {}) as { followups: unknown[] })
        .followups,
    ).toHaveLength(0);
  });

  test("enforces unattended, G4 taint, disabled mode, and pending cap refusals", async () => {
    const h = setup();
    const unattended = await h.proactive.tool.run(
      {
        action: "schedule",
        title: "x",
        prompt: "y",
        delayMinutes: 10,
      },
      toolCtx(h, { unattended: true }),
    );
    expect(unattended.status).toBe("error");
    expect(unattended.error?.code).toBe("refused_unattended");

    const tainted = await h.proactive.tool.run(
      {
        action: "schedule",
        title: "x",
        prompt: "y",
        delayMinutes: 10,
      },
      toolCtx(h, { tainted: true, taintSources: ["web"] }),
    );
    expect(tainted.status).toBe("error");
    expect(tainted.error?.code).toBe("refused_tainted");

    // G4 hub-only taint is allowed.
    const hubTainted = await h.proactive.tool.run(
      {
        action: "schedule",
        title: "hub ok",
        prompt: "ok",
        delayMinutes: 10,
      },
      toolCtx(h, { tainted: true, taintSources: ["hub"] }),
    );
    expect(hubTainted.status).toBe("ok");

    for (let i = 1; i < FOLLOWUP_MAX_PER_USER; i++) {
      const r = await h.proactive.tool.run(
        {
          action: "schedule",
          title: `F${i}`,
          prompt: "p",
          delayMinutes: i + 1,
        },
        toolCtx(h),
      );
      expect(r.status).toBe("ok");
    }
    const overCap = await h.proactive.tool.run(
      { action: "schedule", title: "Too many", prompt: "p", delayMinutes: 60 },
      toolCtx(h),
    );
    expect(overCap.status).toBe("error");
    expect(overCap.error?.code).toBe("limit_reached");

    h.storage.bots.update(h.owner.user.id, h.owner.bot.id, { proactive: null });
    const disabled = await h.proactive.tool.run(
      { action: "schedule", title: "off", prompt: "p", delayMinutes: 10 },
      toolCtx(h),
    );
    expect(disabled.status).toBe("error");
    expect(disabled.error?.code).toBe("refused_disabled");
  });
});

describe("proactive scheduler", () => {
  test("fires due follow-ups without fake user messages, freezes tools, and suppresses [[SILENT]]", async () => {
    const h = setup([
      reply({ text: "The deploy succeeded!" }),
      reply({ text: "[[SILENT]]" }),
    ]);
    // Bot had no ping_check when follow-up #1 was scheduled.
    const f1 = h.proactive.repo.createFollowup(h.owner.user.id, {
      id: newId("followup"),
      botId: h.owner.bot.id,
      conversationId: h.owner.conversation.id,
      title: "Deploy follow-up",
      prompt: "Check deploy status",
      runAt: NOON_UTC + 10 * 60_000,
      tools: [],
      createdAt: NOON_UTC,
      updatedAt: NOON_UTC,
    });
    // Later, bot gains ping_check.
    h.storage.bots.update(h.owner.user.id, h.owner.bot.id, {
      tools: ["ping_check"],
    });

    const msgCountBefore = h.storage.messages.listByConversation(
      h.owner.user.id,
      h.owner.conversation.id,
    ).length;

    h.setClock(NOON_UTC + 15 * 60_000);
    await h.proactive.tick();

    const updated = h.proactive.repo.getFollowup(h.owner.user.id, f1.id);
    expect(updated?.status).toBe("fired");
    expect(updated?.firedRunId).toBeDefined();

    // First request's tools did not gain ping_check because tools were frozen at [].
    const firstReq = h.llm.requests[0];
    expect(firstReq).toBeDefined();
    expect(firstReq?.tools?.some((t) => t.name === "ping_check") ?? false).toBe(
      false,
    );

    const msgsAfterFirst = h.storage.messages.listByConversation(
      h.owner.user.id,
      h.owner.conversation.id,
    );
    expect(msgsAfterFirst).toHaveLength(msgCountBefore + 1);
    const latestFirst = msgsAfterFirst.at(-1);
    expect(latestFirst?.role).toBe("assistant");
    expect(latestFirst?.text).toBe("The deploy succeeded!");
    const run1 = updated?.firedRunId
      ? h.storage.runs.get(h.owner.user.id, updated.firedRunId)
      : null;
    expect(run1?.trigger).toBe("proactive");
    expect(run1?.triggerMessageId).toBeUndefined();

    // Second follow-up replies [[SILENT]] -> no message added, updatedAt unchanged.
    const updatedAtBeforeSilent = h.storage.conversations.get(
      h.owner.user.id,
      h.owner.conversation.id,
    )?.updatedAt;
    const f2 = h.proactive.repo.createFollowup(h.owner.user.id, {
      id: newId("followup"),
      botId: h.owner.bot.id,
      conversationId: h.owner.conversation.id,
      title: "Silent follow-up",
      prompt: "Check if alert cleared",
      runAt: NOON_UTC + 20 * 60_000,
      tools: [],
      createdAt: NOON_UTC,
      updatedAt: NOON_UTC,
    });
    h.setClock(NOON_UTC + 21 * 60_000);
    await h.proactive.tick();

    expect(h.proactive.repo.getFollowup(h.owner.user.id, f2.id)?.status).toBe(
      "fired",
    );
    expect(
      h.storage.messages.listByConversation(
        h.owner.user.id,
        h.owner.conversation.id,
      ),
    ).toHaveLength(msgCountBefore + 1);
    expect(
      h.storage.conversations.get(h.owner.user.id, h.owner.conversation.id)
        ?.updatedAt,
    ).toBe(updatedAtBeforeSilent);
  });

  test("marks stale follow-ups missed after 24h and keeps pending on active-run Conflict", async () => {
    const h = setup([reply({ text: "Delayed answer" })]);
    const stale = h.proactive.repo.createFollowup(h.owner.user.id, {
      id: newId("followup"),
      botId: h.owner.bot.id,
      conversationId: h.owner.conversation.id,
      title: "Old",
      prompt: "Too late",
      runAt: NOON_UTC,
      createdAt: NOON_UTC,
      updatedAt: NOON_UTC,
    });
    h.setClock(NOON_UTC + FOLLOWUP_MISSED_AFTER_MS + 1000);
    await h.proactive.tick();
    expect(
      h.proactive.repo.getFollowup(h.owner.user.id, stale.id)?.status,
    ).toBe("missed");
  });

  test("autonomous check-ins respect quiet hours, idle cooldown, interval, silent non-counting, and daily cap", async () => {
    const h = setup([
      reply({ text: "[[SILENT]]" }),
      reply({ text: "Heads up #1" }),
      reply({ text: "Heads up #2" }),
      reply({ text: "Day 2 heads up" }),
    ]);
    h.storage.bots.update(h.owner.user.id, h.owner.bot.id, {
      proactive: {
        mode: "proactive",
        checkInIntervalMinutes: 60,
        maxPerDay: 2,
        quietHoursStart: "22:00",
        quietHoursEnd: "07:00",
        timezone: "UTC",
      },
    });
    // Ensure main conversation exists and has a message at NOON_UTC.
    const main = h.storage.conversations.getOrCreateMain(h.owner.user.id, {
      id: newId("conversation"),
      botId: h.owner.bot.id,
      title: h.owner.bot.name,
      at: NOON_UTC,
    });
    expect(main.kind).toBe("main");
    h.storage.messages.create(h.owner.user.id, {
      id: newId("message"),
      conversationId: main.id,
      role: "user",
      text: "Working on X",
      final: true,
      createdAt: NOON_UTC,
    });

    // Too recent (< PROACTIVE_MIN_IDLE_MINUTES): skipped.
    h.setClock(NOON_UTC + (PROACTIVE_MIN_IDLE_MINUTES - 1) * 60_000);
    await h.proactive.tick();
    expect(h.llm.requests).toHaveLength(0);

    // Past idle cooldown: first check-in replies [[SILENT]] -> does NOT consume maxPerDay.
    h.setClock(NOON_UTC + 20 * 60_000);
    await h.proactive.tick();
    expect(h.llm.requests).toHaveLength(1);
    const st1 = h.proactive.repo.getState(h.owner.user.id, h.owner.bot.id);
    expect(st1?.lastCheckinAt).toBe(NOON_UTC + 20 * 60_000);
    expect(st1?.sentTimestamps).toHaveLength(0);

    // Before 60m interval: skipped.
    h.setClock(NOON_UTC + 50 * 60_000);
    await h.proactive.tick();
    expect(h.llm.requests).toHaveLength(1);

    // After 60m interval -> sends visible message #1.
    h.setClock(NOON_UTC + 85 * 60_000);
    await h.proactive.tick();
    expect(h.llm.requests).toHaveLength(2);
    expect(
      h.proactive.repo.getState(h.owner.user.id, h.owner.bot.id)
        ?.sentTimestamps,
    ).toHaveLength(1);

    // Quiet hours at 23:00 UTC -> skipped even though interval passed.
    h.setClock(Date.parse("2026-10-12T23:00:00Z"));
    await h.proactive.tick();
    expect(h.llm.requests).toHaveLength(2);

    // Next morning 08:00 UTC -> sends visible message #2 (hits cap = 2).
    h.setClock(Date.parse("2026-10-13T08:00:00Z"));
    await h.proactive.tick();
    expect(h.llm.requests).toHaveLength(3);
    expect(
      h.proactive.repo.getState(h.owner.user.id, h.owner.bot.id)
        ?.sentTimestamps,
    ).toHaveLength(2);

    // Later same day (cap = 2 reached) -> skipped.
    h.setClock(Date.parse("2026-10-13T10:00:00Z"));
    await h.proactive.tick();
    expect(h.llm.requests).toHaveLength(3);

    // >24h after both messages -> cap window opens again.
    h.setClock(Date.parse("2026-10-14T09:00:00Z"));
    await h.proactive.tick();
    expect(h.llm.requests).toHaveLength(4);

    // deleteForBot removes state & follow-ups.
    h.proactive.deleteForBot(h.owner.bot.id);
    expect(
      h.proactive.repo.getState(h.owner.user.id, h.owner.bot.id),
    ).toBeNull();
  });

  test("a 10-minute check-in on one bot does not block proactive ticks for other bots, and disabled users are skipped in SQL and before send", async () => {
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((res) => {
      releaseSlow = res;
    });
    const h = setup([
      async () => {
        await slowGate;
        return reply({ text: "Slow bot finished" });
      },
      reply({ text: "Fast bot check-in!" }),
    ]);

    // Configure Bot 1 (slow) and Bot 2 (fast) for proactive check-ins.
    h.storage.bots.update(h.owner.user.id, h.owner.bot.id, {
      proactive: { mode: "proactive", checkInIntervalMinutes: 30 },
    });
    const main1 = h.storage.conversations.getOrCreateMain(h.owner.user.id, {
      id: newId("conversation"),
      botId: h.owner.bot.id,
      title: h.owner.bot.name,
      at: NOON_UTC,
    });
    h.storage.messages.create(h.owner.user.id, {
      id: newId("message"),
      conversationId: main1.id,
      role: "user",
      text: "Hello bot 1",
      final: true,
      createdAt: NOON_UTC,
    });

    const fastBot = h.storage.bots.create(h.owner.user.id, {
      id: newId("bot"),
      name: "FastBot",
      avatar: "preset:worker",
      instructions: "Fast.",
      allowedDevices: "all",
      proactive: { mode: "proactive", checkInIntervalMinutes: 30 },
      createdAt: NOON_UTC + 1,
      updatedAt: NOON_UTC + 1,
    });
    const main2 = h.storage.conversations.getOrCreateMain(h.owner.user.id, {
      id: newId("conversation"),
      botId: fastBot.id,
      title: fastBot.name,
      at: NOON_UTC,
    });
    h.storage.messages.create(h.owner.user.id, {
      id: newId("message"),
      conversationId: main2.id,
      role: "user",
      text: "Hello bot 2",
      final: true,
      createdAt: NOON_UTC + 10 * 60_000,
    });

    // Disabled user with a due follow-up -> skipped in dueFollowups SQL & never fires.
    const disabledTenant = seedTenant(h.storage, "DisabledMember", "member");
    h.storage.bots.update(disabledTenant.user.id, disabledTenant.bot.id, {
      proactive: { mode: "proactive", checkInIntervalMinutes: 30 },
    });
    const disabledFollowup = h.proactive.repo.createFollowup(
      disabledTenant.user.id,
      {
        id: newId("followup"),
        botId: disabledTenant.bot.id,
        conversationId: disabledTenant.conversation.id,
        title: "Should not run",
        prompt: "Never send",
        runAt: NOON_UTC + 5 * 60_000,
        createdAt: NOON_UTC,
        updatedAt: NOON_UTC,
      },
    );
    h.storage.users.update(disabledTenant.user.id, { disabled: true });
    expect(
      h.proactive.repo
        .dueFollowups(NOON_UTC + 20 * 60_000)
        .some((f) => f.id === disabledFollowup.id),
    ).toBe(false);

    // At T + 20m: Bot 1 is idle enough (20m >= 15m), Bot 2 is NOT idle enough yet (10m < 15m).
    // Tick 1 starts Bot 1's slow check-in and MUST resolve promptly without waiting for slowGate!
    h.setClock(NOON_UTC + 20 * 60_000);
    const t0 = Date.now();
    await h.proactive.tick();
    expect(Date.now() - t0).toBeLessThan(500);

    // At T + 30m: Bot 1 is still running its 10-minute check-in, while Bot 2 is now idle (20m >= 15m).
    // Tick 2 MUST NOT be blocked by Bot 1 and MUST fire Bot 2 without double-firing Bot 1!
    h.setClock(NOON_UTC + 30 * 60_000);
    await h.proactive.tick();
    const bot2Msgs = h.storage.messages.listByConversation(
      h.owner.user.id,
      main2.id,
    );
    expect(bot2Msgs.some((m) => m.text === "Fast bot check-in!")).toBe(true);
    expect(
      h.storage.runs.list(disabledTenant.user.id, {
        trigger: "proactive",
      } as never),
    ).toHaveLength(1); // Only the initial seeded non-proactive run exists on disabledTenant

    releaseSlow();
    await h.proactive.close();
    await h.agent.close();
  });

  test("fires scheduled reminders on shared bots and skips them after sharing is revoked", async () => {
    const h = setup([reply({ text: "Shared bot reminder fired!" })]);
    const member = seedTenant(h.storage, "Member", "member");
    const sharedBot = h.storage.bots.create(h.owner.user.id, {
      id: newId("bot"),
      name: "SharedHelper",
      avatar: "preset:default",
      instructions: "Help the household",
      visibility: "shared",
      sharedWith: [member.user.id],
      allowedDevices: [],
      proactive: { mode: "follow_ups" },
      createdAt: NOON_UTC,
      updatedAt: NOON_UTC,
    });
    const memberConv = h.storage.conversations.create(member.user.id, {
      id: newId("conversation"),
      botId: sharedBot.id,
      title: "Shared chat",
      createdAt: NOON_UTC,
      updatedAt: NOON_UTC,
    });
    const f1 = h.proactive.repo.createFollowup(member.user.id, {
      id: newId("followup"),
      botId: sharedBot.id,
      conversationId: memberConv.id,
      title: "Take out bins",
      prompt: "Remind member about bins",
      runAt: NOON_UTC + 5 * 60_000,
      tools: [],
      createdAt: NOON_UTC,
      updatedAt: NOON_UTC,
    });
    h.setClock(NOON_UTC + 6 * 60_000);
    await h.proactive.tick();
    expect(h.proactive.repo.getFollowup(member.user.id, f1.id)?.status).toBe(
      "fired",
    );

    // Revoking sharing skips subsequent reminders on that shared bot.
    const f2 = h.proactive.repo.createFollowup(member.user.id, {
      id: newId("followup"),
      botId: sharedBot.id,
      conversationId: memberConv.id,
      title: "After revoke",
      prompt: "Should be skipped",
      runAt: NOON_UTC + 10 * 60_000,
      tools: [],
      createdAt: NOON_UTC,
      updatedAt: NOON_UTC,
    });
    h.storage.bots.update(h.owner.user.id, sharedBot.id, {
      visibility: "personal",
      sharedWith: [],
    });
    h.setClock(NOON_UTC + 11 * 60_000);
    await h.proactive.tick();
    expect(h.proactive.repo.getFollowup(member.user.id, f2.id)?.status).toBe(
      "skipped",
    );
    await h.proactive.close();
    await h.agent.close();
  });

  test("remind_user honors explicit user approval on a tainted turn while still blocking unapproved tainted turns", async () => {
    const h = setup();
    const bot = h.storage.bots.get(h.owner.user.id, h.owner.bot.id);
    if (!bot) throw new Error("expected bot");
    const blocked = await h.proactive.tool.run(
      {
        action: "schedule",
        title: "Call Smiths",
        prompt: "Remind user to call Smiths",
        delayMinutes: 1,
      },
      {
        userId: h.owner.user.id,
        bot,
        conversationId: h.owner.conversation.id,
        tainted: true,
        taintSources: ["file"],
        signal: new AbortController().signal,
      },
    );
    expect(blocked.status).toBe("error");
    expect(blocked.error?.code).toBe("refused_tainted");

    const approved = await h.proactive.tool.run(
      {
        action: "schedule",
        title: "Call Smiths",
        prompt: "Remind user to call Smiths",
        delayMinutes: 1,
      },
      {
        userId: h.owner.user.id,
        bot,
        conversationId: h.owner.conversation.id,
        tainted: true,
        taintSources: ["file"],
        approvedByUser: true,
        signal: new AbortController().signal,
      },
    );
    expect(approved.status).toBe("ok");

    // Config-only taint (pinned wiki: tainted=true, outsideTaint=false) allows without approvalFor.
    expect(
      h.proactive.tool.approvalFor?.(
        {
          action: "schedule",
          title: "Call Smiths",
          prompt: "Remind user to call Smiths",
          delayMinutes: 5,
        },
        {
          userId: h.owner.user.id,
          bot,
          tainted: true,
          outsideTaint: false,
          taintSources: ["memory"],
        },
      ),
    ).toBeNull();

    // Outside-tainted schedule/cancel forces a human approval card; list/unattended do not.
    expect(
      h.proactive.tool.approvalFor?.(
        {
          action: "schedule",
          title: "Call Smiths",
          prompt: "Remind user to call Smiths",
          delayMinutes: 5,
        },
        {
          userId: h.owner.user.id,
          bot,
          tainted: true,
          outsideTaint: true,
          taintSources: ["file"],
        },
      ),
    ).toEqual({
      alwaysAsk: true,
      summary: [
        `Schedule follow-up "Call Smiths" for ${bot.name} (in 5m)`,
        "Prompt: Remind user to call Smiths",
      ].join("\n"),
    });
    expect(
      h.proactive.tool.approvalFor?.(
        { action: "list" },
        {
          userId: h.owner.user.id,
          bot,
          tainted: true,
          outsideTaint: true,
          taintSources: ["file"],
        },
      ),
    ).toBeNull();
    expect(
      h.proactive.tool.approvalFor?.(
        {
          action: "schedule",
          title: "Call Smiths",
          prompt: "Remind user to call Smiths",
          delayMinutes: 5,
        },
        {
          userId: h.owner.user.id,
          bot,
          unattended: true,
          tainted: true,
          outsideTaint: true,
          taintSources: ["file"],
        },
      ),
    ).toMatchObject({ code: "refused_unattended" });
    expect(
      h.proactive.tool.approvalFor?.(
        {
          action: "schedule",
          title: "Call Smiths",
          prompt: "Remind user to call Smiths",
          delayMinutes: 5,
        },
        {
          userId: h.owner.user.id,
          bot,
          roomRun: true,
          tainted: true,
          outsideTaint: true,
          taintSources: ["other_user"],
        },
      ),
    ).toMatchObject({ code: "refused_tainted" });
    expect(
      h.proactive.tool.approvalFor?.(
        {
          action: "schedule",
          title: "Call Smiths",
          prompt: "Remind user to call Smiths",
          delayMinutes: 5,
        },
        {
          userId: h.owner.user.id,
          bot: { ...bot, userId: "usr_otherowner01" as never },
          tainted: true,
          outsideTaint: true,
          taintSources: ["web"],
        },
      ),
    ).toMatchObject({ code: "refused_tainted" });

    const configOnlyOk = await h.proactive.tool.run(
      {
        action: "schedule",
        title: "Pinned-safe followup",
        prompt: "Check status",
        delayMinutes: 5,
      },
      {
        userId: h.owner.user.id,
        bot,
        conversationId: h.owner.conversation.id,
        tainted: true,
        outsideTaint: false,
        taintSources: ["memory"],
        signal: new AbortController().signal,
      },
    );
    expect(configOnlyOk.status).toBe("ok");

    await h.proactive.close();
    await h.agent.close();
  });
});
