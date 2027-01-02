import { describe, expect, test } from "bun:test";
import {
  defineTool,
  ErrorCode,
  type Routine,
  RpcError,
  type Run,
  type RunId,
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
import type { Authorization, CallToAuthorize } from "../agent/loop.ts";
import { createAgentLoop } from "../agent/loop.ts";
import type { ClientConnection } from "../connection.ts";
import { createEventStream } from "../stream/index.ts";
import type { HubTool, HubToolContext } from "../tools/types.ts";
import { createRoutines } from "./index.ts";
import { ROUTINE_MISSED_AFTER_MS } from "./service.ts";

const { MockLlm, reply } = mockLlm;

/** A Hub tool that writes, so the policy is asked about it. */
const touch: HubTool = {
  def: defineTool({
    name: "touch",
    description: "test",
    params: z.object({}),
    targetable: false,
    risk: "write",
  }),
  source: "hub",
  run: async () => ({ status: "ok", output: "touched", truncated: false }),
};

// 2026-10-09 is a Friday; 08:00 UTC.
const FRIDAY_8 = Date.parse("2026-10-09T08:00:00Z");

function setup(
  script: mockLlm.Script = [reply({ text: "Disk is fine." })],
  switches: { routines: boolean } = { routines: true },
) {
  let clock = FRIDAY_8;
  const now = () => clock;
  const storage = memoryStorage(now);
  const owner = seedTenant(storage, "Sarel", "owner");
  storage.bots.update(owner.user.id, owner.bot.id, { tools: ["touch"] });
  const other = seedTenant(storage, "Anna");
  // The seeded runs are "running"; finish them so they don't look like work in progress.
  for (const t of [owner, other]) {
    storage.runs.update(t.user.id, t.run.id, {
      status: "succeeded",
      finishedAt: T0 + 10,
    });
  }
  const { logger, lines } = captureLogs();
  const stream = createEventStream({ storage, logger });
  const calls: CallToAuthorize[] = [];
  const results: { userId: UserId; routine: Routine; run: Run }[] = [];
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
    hubTools: [touch],
    authorize: (call): Authorization => {
      calls.push(call);
      return { decision: "allow" };
    },
    logger,
    now,
  });
  const routines = createRoutines({
    storage,
    stream,
    send: (u, p, o) => agent.send(u, p, o),
    cancel: (u, r) => agent.cancel(u, r),
    onResult: (userId, routine, run) => results.push({ userId, routine, run }),
    active: () => switches.routines,
    logger,
    now,
  });
  const conn = (userId: UserId) =>
    ({ identity: { userId } }) as unknown as ClientConnection;
  // biome-ignore lint/suspicious/noExplicitAny: test-only dispatch across method types
  type Dispatch = (conn: ClientConnection, params: unknown) => any;
  const methods = (routines.handler.client.methods ?? {}) as Record<
    string,
    Dispatch
  >;
  const call = (userId: UserId, method: string, params: unknown) => {
    const handle = methods[method];
    if (!handle) throw new Error(`no ${method}`);
    return handle(conn(userId), params);
  };
  const settle = async () => {
    await routines.close();
  };
  return {
    storage,
    owner,
    other,
    routines,
    agent,
    llm,
    calls,
    results,
    lines,
    call,
    settle,
    setClock: (t: number) => {
      clock = t;
    },
  };
}

const morning = (botId: string) => ({
  botId,
  title: "Morning VM check",
  prompt: "Check the VM's disk space.",
  cron: "0 7 * * MON-FRI",
  timezone: "Africa/Johannesburg",
});

describe("routine methods (H-30)", () => {
  test("create gives a routine its own conversation and its next run in its zone", () => {
    const h = setup();
    const { routine } = h.call(
      h.owner.user.id,
      "routine.create",
      morning(h.owner.bot.id),
    );
    expect(routine.enabled).toBe(true);
    // Monday 2026-10-12 07:00 in Johannesburg.
    expect(routine.nextRunAt).toBe(Date.parse("2026-10-12T05:00:00Z"));
    const conversation = h.storage.conversations.get(
      h.owner.user.id,
      routine.conversationId,
    );
    expect(conversation?.title).toBe("Routine: Morning VM check");
    expect(conversation?.botId).toBe(h.owner.bot.id);
    expect(h.call(h.owner.user.id, "routine.list", {}).routines).toEqual([
      routine,
    ]);
  });

  test("pause clears the next run, resume sets it again, edit reschedules", () => {
    const h = setup();
    const { routine } = h.call(
      h.owner.user.id,
      "routine.create",
      morning(h.owner.bot.id),
    );
    const paused = h.call(h.owner.user.id, "routine.update", {
      routineId: routine.id,
      enabled: false,
    }).routine;
    expect(paused.enabled).toBe(false);
    expect(paused.nextRunAt).toBeUndefined();
    const resumed = h.call(h.owner.user.id, "routine.update", {
      routineId: routine.id,
      enabled: true,
      cron: "30 18 * * *",
    }).routine;
    // Friday 18:30 in Johannesburg, today.
    expect(resumed.nextRunAt).toBe(Date.parse("2026-10-09T16:30:00Z"));
    expect(resumed.cron).toBe("30 18 * * *");
    expect(
      h.call(h.owner.user.id, "routine.delete", { routineId: routine.id }),
    ).toEqual({ deleted: true });
    expect(h.call(h.owner.user.id, "routine.list", {}).routines).toEqual([]);
  });

  test("an unreadable schedule is refused by field, before anything is stored", () => {
    const h = setup();
    const bad = [
      { cron: "61 7 * * *", field: "minute" },
      { timezone: "Mars/Olympus_Mons", field: "timezone" },
      { cron: "*/2 * * * *", field: "every 5 minutes" },
      { cron: "0 0 31 2 *", field: "never runs" },
    ];
    for (const { field, ...change } of bad) {
      try {
        h.call(h.owner.user.id, "routine.create", {
          ...morning(h.owner.bot.id),
          ...change,
        });
        throw new Error("accepted");
      } catch (e) {
        expect(e).toBeInstanceOf(RpcError);
        expect((e as RpcError).code).toBe(ErrorCode.InvalidParams);
        expect((e as RpcError).message).toContain(field);
      }
    }
    expect(h.routines.repo.count(h.owner.user.id)).toBe(0);
    expect(h.storage.conversations.list(h.owner.user.id)).toHaveLength(1);
  });

  test("a conversation with another bot can't hold the routine", () => {
    const h = setup();
    const second = h.storage.bots.create(h.owner.user.id, {
      id: "bot_second0001" as never,
      name: "Second",
      avatar: "preset:boss",
      instructions: "",
      allowedDevices: "all",
      createdAt: T0,
      updatedAt: T0,
    });
    expect(() =>
      h.call(h.owner.user.id, "routine.create", {
        ...morning(second.id),
        conversationId: h.owner.conversation.id,
      }),
    ).toThrow("conversationId");
  });
});

describe("the scheduler (H-30)", () => {
  async function dueRoutine(h: ReturnType<typeof setup>) {
    const { routine } = h.call(h.owner.user.id, "routine.create", {
      ...morning(h.owner.bot.id),
      cron: "0 10 * * *",
    });
    // 10:00 Johannesburg is 08:00 UTC tomorrow; jump there.
    const due = routine.nextRunAt as number;
    h.setClock(due + 20_000);
    return routine as Routine;
  }

  test("a due routine posts its prompt, runs as its bot, and records the result", async () => {
    const h = setup();
    const routine = await dueRoutine(h);
    h.routines.tick();
    await h.settle();
    const [run] = h.storage.runs.list(h.owner.user.id, {
      routineId: routine.id,
    });
    expect(run?.trigger).toBe("routine");
    expect(run?.routineId).toBe(routine.id);
    expect(run?.botId).toBe(h.owner.bot.id);
    expect(run?.status).toBe("succeeded");
    const messages = h.storage.messages.listByConversation(
      h.owner.user.id,
      routine.conversationId,
    );
    expect(messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "Check the VM's disk space."],
      ["assistant", "Disk is fine."],
    ]);
    const after = h.routines.repo.get(h.owner.user.id, routine.id);
    expect(after?.lastRunId).toBe(run?.id);
    expect(after?.lastStatus).toBe("succeeded");
    expect(after?.nextRunAt).toBe((routine.nextRunAt as number) + 86_400_000);
    expect(h.results.map((r) => r.run.id)).toEqual([run?.id as RunId]);
    expect(
      h.call(h.owner.user.id, "routine.runs", { routineId: routine.id }).runs,
    ).toEqual([run]);
  });

  test("a tick that runs twice at the same moment starts one run", async () => {
    const h = setup();
    const routine = await dueRoutine(h);
    h.routines.tick();
    h.routines.tick();
    await h.settle();
    expect(
      h.storage.runs.list(h.owner.user.id, { routineId: routine.id }),
    ).toHaveLength(1);
  });

  test("a run the Hub was down for is missed, not made up later", async () => {
    const h = setup();
    const routine = await dueRoutine(h);
    h.setClock((routine.nextRunAt as number) + ROUTINE_MISSED_AFTER_MS + 1);
    h.routines.tick();
    await h.settle();
    const after = h.routines.repo.get(h.owner.user.id, routine.id);
    expect(after?.lastStatus).toBe("missed");
    expect(after?.nextRunAt).toBeGreaterThan(routine.nextRunAt as number);
    expect(
      h.storage.runs.list(h.owner.user.id, { routineId: routine.id }),
    ).toHaveLength(0);
  });

  // DF-65: the scope cut's `routines` switch.
  test("with routines turned off a due routine does not fire and its row is left exactly as it was", async () => {
    const switches = { routines: false };
    const h = setup(undefined, switches);
    const routine = await dueRoutine(h);
    const before = h.routines.repo.get(h.owner.user.id, routine.id);
    h.routines.tick();
    h.routines.tick();
    expect(
      h.storage.runs.list(h.owner.user.id, { routineId: routine.id }),
    ).toHaveLength(0);
    expect(h.routines.repo.get(h.owner.user.id, routine.id)).toEqual(before);
    // On again, the same tick runs it once.
    switches.routines = true;
    h.routines.tick();
    await h.settle();
    expect(
      h.storage.runs.list(h.owner.user.id, { routineId: routine.id }),
    ).toHaveLength(1);
  });

  test("routines turned back on after a long pause record the time they slept through as missed, not a burst of runs", async () => {
    const switches = { routines: false };
    const h = setup(undefined, switches);
    const routine = await dueRoutine(h);
    h.setClock((routine.nextRunAt as number) + 3 * 86_400_000);
    h.routines.tick();
    switches.routines = true;
    h.routines.tick();
    h.routines.tick();
    await h.settle();
    const after = h.routines.repo.get(h.owner.user.id, routine.id);
    expect(after?.lastStatus).toBe("missed");
    expect(after?.nextRunAt).toBeGreaterThan(
      (routine.nextRunAt as number) + 3 * 86_400_000,
    );
    expect(
      h.storage.runs.list(h.owner.user.id, { routineId: routine.id }),
    ).toHaveLength(0);
  });

  test("a paused routine never runs, and a disabled user's routines don't either", async () => {
    const h = setup();
    const routine = await dueRoutine(h);
    h.call(h.owner.user.id, "routine.update", {
      routineId: routine.id,
      enabled: false,
    });
    h.routines.tick();
    const other = h.call(h.other.user.id, "routine.create", {
      ...morning(h.other.bot.id),
      cron: "0 10 * * *",
    }).routine as Routine;
    h.setClock((other.nextRunAt as number) + 1000);
    h.storage.users.update(h.other.user.id, { disabled: true });
    h.routines.tick();
    await h.settle();
    expect(
      h.storage.runs.list(h.owner.user.id, { routineId: routine.id }),
    ).toHaveLength(0);
    expect(
      h.storage.runs.list(h.other.user.id, { routineId: other.id }),
    ).toHaveLength(0);
    expect(h.routines.repo.get(h.other.user.id, other.id)?.lastStatus).toBe(
      "skipped",
    );
  });

  test("a routine whose conversation is busy is skipped, not queued", async () => {
    const h = setup([
      // The user's own run never answers until cancelled.
      () => new Promise(() => {}),
    ]);
    const routine = await dueRoutine(h);
    await h.agent.send(h.owner.user.id, {
      conversationId: routine.conversationId,
      text: "hello",
    });
    h.routines.tick();
    await h.routines.close();
    expect(h.routines.repo.get(h.owner.user.id, routine.id)?.lastStatus).toBe(
      "skipped",
    );
    await h.agent.close();
  });

  test("a routine's calls reach the policy marked unattended; a user's never are", async () => {
    const h = setup([
      reply({ toolCalls: [{ name: "touch", args: {} }] }),
      reply({ text: "done" }),
      reply({ toolCalls: [{ name: "touch", args: {} }] }),
      reply({ text: "done" }),
    ]);
    const routine = await dueRoutine(h);
    h.routines.tick();
    await h.settle();
    const sent = await h.agent.send(h.owner.user.id, {
      conversationId: h.owner.conversation.id,
      text: "touch it",
    });
    await sent.done;
    expect(h.calls.map((c) => c.unattended === true)).toEqual([true, false]);
    expect(h.routines.repo.get(h.owner.user.id, routine.id)?.lastStatus).toBe(
      "succeeded",
    );
  });
});

describe("the routines tool (H-30)", () => {
  const ctx = (
    h: ReturnType<typeof setup>,
    extra: Partial<HubToolContext> = {},
  ): HubToolContext => ({
    userId: h.owner.user.id,
    bot: h.owner.bot,
    runId: h.owner.run.id,
    tainted: false,
    taintSources: [],
    signal: new AbortController().signal,
    ...extra,
  });

  test("the model's cron is checked like a client's, and the routine records the run that made it", async () => {
    const h = setup();
    const out = await h.routines.tool.run(
      {
        action: "create",
        title: "Backups",
        prompt: "Check last night's backup.",
        cron: "0 7 * * MON-FRI",
        timezone: "Europe/Amsterdam",
      },
      ctx(h),
    );
    expect(out.status).toBe("ok");
    expect(out.output).toContain("Monday");
    const [routine] = h.routines.repo.list(h.owner.user.id);
    expect(routine?.createdInRunId).toBe(h.owner.run.id);
    const bad = await h.routines.tool.run(
      { action: "create", title: "x", prompt: "y", cron: "* * * * *" },
      ctx(h),
    );
    expect(bad.status).toBe("error");
    expect(bad.output).toContain("every 5 minutes");
  });

  test("without a timezone it uses the user's last one, or asks for it", async () => {
    const h = setup();
    const asked = await h.routines.tool.run(
      { action: "create", title: "x", prompt: "y", cron: "0 7 * * *" },
      ctx(h),
    );
    expect(asked.output).toContain("ask the user");
    h.call(h.owner.user.id, "routine.create", morning(h.owner.bot.id));
    const ok = await h.routines.tool.run(
      { action: "create", title: "x", prompt: "y", cron: "0 8 * * *" },
      ctx(h),
    );
    expect(ok.status).toBe("ok");
    expect(ok.output).toContain("Africa/Johannesburg");
  });

  test("list, pause and delete see only this bot's routines", async () => {
    const h = setup();
    const { routine } = h.call(
      h.owner.user.id,
      "routine.create",
      morning(h.owner.bot.id),
    );
    const list = await h.routines.tool.run({ action: "list" }, ctx(h));
    expect(list.output).toContain(routine.id);
    const paused = await h.routines.tool.run(
      { action: "update", routineId: routine.id, enabled: false },
      ctx(h),
    );
    expect(paused.output).toContain("paused");
    const elsewhere = { ...h.owner.bot, id: "bot_elsewhere01" as never };
    const hidden = await h.routines.tool.run(
      { action: "delete", routineId: routine.id },
      ctx(h, { bot: elsewhere }),
    );
    expect(hidden.status).toBe("error");
    expect(h.routines.repo.count(h.owner.user.id)).toBe(1);
  });

  test("deliverTo main_chat creates or reuses the bot's main conversation", async () => {
    const h = setup();
    const first = await h.routines.tool.run(
      {
        action: "create",
        title: "Main check",
        prompt: "Report status",
        cron: "0 9 * * *",
        timezone: "UTC",
        deliverTo: "main_chat",
      },
      ctx(h),
    );
    expect(first.status).toBe("ok");
    const [routine] = h.routines.repo.list(h.owner.user.id);
    const main = h.storage.conversations.main(h.owner.user.id, h.owner.bot.id);
    expect(main).not.toBeNull();
    expect(routine?.conversationId).toBe(main?.id);
  });

  test("main_chat routine hitting transient Conflict retries with backoff and runs once free, and routine.runNow executes without advancing cron schedule", async () => {
    let releaseChat!: () => void;
    const chatGate = new Promise<void>((res) => {
      releaseChat = res;
    });
    const h = setup([
      async () => {
        await chatGate;
        return reply({ text: "User chat finished" });
      },
      reply({ text: "Morning digest ran after retry!" }),
      reply({ text: "Manual runNow reply!" }),
    ]);

    // Create a main_chat routine.
    await h.routines.tool.run(
      {
        action: "create",
        title: "Daily digest",
        prompt: "Summarize overnight alerts",
        cron: "0 10 * * *",
        timezone: "Africa/Johannesburg",
        deliverTo: "main_chat",
      },
      ctx(h),
    );
    const [routine] = h.routines.repo.list(h.owner.user.id);
    if (!routine || routine.nextRunAt === undefined)
      throw new Error("no routine");
    const dueAt = routine.nextRunAt;
    h.setClock(dueAt + 5_000);

    // Block main_chat with an active user message.
    const activeSend = await h.agent.send(h.owner.user.id, {
      conversationId: routine.conversationId,
      text: "working in main chat",
    });

    // Tick while busy -> sets lastStatus = "skipped" and schedules backoff retry (not tomorrow!).
    h.routines.tick();
    await new Promise((r) => setTimeout(r, 20));
    const afterBusy = h.routines.repo.get(h.owner.user.id, routine.id);
    expect(afterBusy?.lastStatus).toBe("skipped");
    expect(afterBusy?.nextRunAt).toBe(dueAt + 5_000 + 30_000);

    // Finish the user chat, advance 30s to retry time, and tick again -> routine runs and advances to tomorrow!
    releaseChat();
    await activeSend.done;
    h.setClock(dueAt + 35_000);
    h.routines.tick();
    await new Promise((r) => setTimeout(r, 40));

    const afterRetry = h.routines.repo.get(h.owner.user.id, routine.id);
    expect(afterRetry?.lastStatus).toBe("succeeded");
    expect(afterRetry?.nextRunAt).toBe(dueAt + 86_400_000);

    // routine.runNow starts an immediate run without advancing nextRunAt, and scopes to owner.
    await expect(
      h.call(h.other.user.id, "routine.runNow", { routineId: routine.id }),
    ).rejects.toThrow(RpcError);

    const ranNow = await h.call(h.owner.user.id, "routine.runNow", {
      routineId: routine.id,
    });
    expect(ranNow.conversationId).toBe(routine.conversationId);
    expect(typeof ranNow.runId).toBe("string");
    await h.settle();
    const afterRunNow = h.routines.repo.get(h.owner.user.id, routine.id);
    expect(afterRunNow?.lastRunId).toBe(ranNow.runId);
    expect(afterRunNow?.nextRunAt).toBe(dueAt + 86_400_000);
    await h.agent.close();
  });

  test("config-only taint (pinned wiki: tainted=true, outsideTaint=false) allows routine create/update/delete, while outside taint refuses them", async () => {
    const h = setup();
    const configOnly = ctx(h, {
      tainted: true,
      outsideTaint: false,
      taintSources: ["memory"],
    });
    const created = await h.routines.tool.run(
      {
        action: "create",
        title: "Pinned-safe digest",
        prompt: "Check alerts",
        cron: "0 8 * * *",
        timezone: "UTC",
      },
      configOnly,
    );
    expect(created.status).toBe("ok");
    const [routine] = h.routines.repo.list(h.owner.user.id);
    if (!routine) throw new Error("expected created routine");

    const updated = await h.routines.tool.run(
      { action: "update", routineId: routine.id, enabled: false },
      configOnly,
    );
    expect(updated.status).toBe("ok");

    // Outside taint (explicit or omitted outsideTaint with tainted=true) still refuses writes!
    const refusedExplicit = await h.routines.tool.run(
      { action: "delete", routineId: routine.id },
      ctx(h, { tainted: true, outsideTaint: true, taintSources: ["web"] }),
    );
    expect(refusedExplicit.error?.code).toBe("refused_tainted");

    const refusedFailClosed = await h.routines.tool.run(
      { action: "delete", routineId: routine.id },
      ctx(h, { tainted: true, taintSources: ["memory"] }),
    );
    expect(refusedFailClosed.error?.code).toBe("refused_tainted");

    const deleted = await h.routines.tool.run(
      { action: "delete", routineId: routine.id },
      configOnly,
    );
    expect(deleted.status).toBe("ok");
  });

  test("routines tool supports action run, riskFor read/write split, approvalFor on outside taint, and approvedByUser unlock", async () => {
    const h = setup([reply({ text: "Ran on demand!" })]);
    expect(
      h.routines.tool.riskFor?.(
        { action: "list" },
        { userId: h.owner.user.id, bot: h.owner.bot },
      ),
    ).toBe("read");
    expect(
      h.routines.tool.riskFor?.(
        { action: "create" },
        { userId: h.owner.user.id, bot: h.owner.bot },
      ),
    ).toBe("write");
    expect(
      h.routines.tool.riskFor?.(
        { action: "run" },
        { userId: h.owner.user.id, bot: h.owner.bot },
      ),
    ).toBe("write");

    const createArgs = {
      action: "create",
      title: "Comic reminder",
      prompt: "Remind me about the issue drop",
      cron: "0 9 3 2 *",
      timezone: "Asia/Phnom_Penh",
      deliverTo: "main_chat",
    };

    // Clean, config-only, hub-only, list, and unattended never force a human card via approvalFor.
    expect(
      h.routines.tool.approvalFor?.(createArgs, {
        userId: h.owner.user.id,
        bot: h.owner.bot,
        tainted: false,
        outsideTaint: false,
        taintSources: [],
      }),
    ).toBeNull();
    expect(
      h.routines.tool.approvalFor?.(createArgs, {
        userId: h.owner.user.id,
        bot: h.owner.bot,
        tainted: true,
        outsideTaint: false,
        taintSources: ["memory"],
      }),
    ).toBeNull();
    expect(
      h.routines.tool.approvalFor?.(createArgs, {
        userId: h.owner.user.id,
        bot: h.owner.bot,
        tainted: true,
        outsideTaint: true,
        taintSources: ["hub"],
      }),
    ).toBeNull();
    expect(
      h.routines.tool.approvalFor?.(
        { action: "list" },
        {
          userId: h.owner.user.id,
          bot: h.owner.bot,
          tainted: true,
          outsideTaint: true,
          taintSources: ["file"],
        },
      ),
    ).toBeNull();
    expect(
      h.routines.tool.approvalFor?.(createArgs, {
        userId: h.owner.user.id,
        bot: h.owner.bot,
        unattended: true,
        tainted: false,
        outsideTaint: false,
        taintSources: [],
      }),
    ).toBeNull();
    // Unattended tainted, email, external app, room, and tainted cross-user shared bot are hard-blocked.
    expect(
      h.routines.tool.approvalFor?.(createArgs, {
        userId: h.owner.user.id,
        bot: h.owner.bot,
        unattended: true,
        tainted: true,
        outsideTaint: true,
        taintSources: ["file"],
      }),
    ).toMatchObject({ code: "refused_unattended" });
    expect(
      h.routines.tool.approvalFor?.(createArgs, {
        userId: h.owner.user.id,
        bot: h.owner.bot,
        emailRun: true,
        tainted: true,
        outsideTaint: true,
        taintSources: ["email"],
      }),
    ).toMatchObject({ code: "refused_unattended" });
    expect(
      h.routines.tool.approvalFor?.(createArgs, {
        userId: h.owner.user.id,
        bot: h.owner.bot,
        externalApp: true,
        tainted: true,
        outsideTaint: true,
        taintSources: ["model"],
      }),
    ).toMatchObject({ code: "refused_unattended" });
    expect(
      h.routines.tool.approvalFor?.(createArgs, {
        userId: h.owner.user.id,
        bot: h.owner.bot,
        roomRun: true,
        tainted: true,
        outsideTaint: true,
        taintSources: ["other_user"],
      }),
    ).toMatchObject({ code: "refused_tainted" });
    const sharedBot = { ...h.owner.bot, userId: h.other.user.id };
    expect(
      h.routines.tool.approvalFor?.(createArgs, {
        userId: h.owner.user.id,
        bot: sharedBot,
        tainted: true,
        outsideTaint: true,
        taintSources: ["web"],
      }),
    ).toMatchObject({ code: "forbidden" });

    // Outside-tainted mutating call requires direct human approval displaying bot, schedule, and full prompt.
    const req = h.routines.tool.approvalFor?.(createArgs, {
      userId: h.owner.user.id,
      bot: h.owner.bot,
      tainted: true,
      outsideTaint: true,
      taintSources: ["file", "memory"],
    });
    expect(req).toEqual({
      alwaysAsk: true,
      summary: [
        `Create routine "Comic reminder" for ${h.owner.bot.name}`,
        "Schedule: 0 9 3 2 * (Asia/Phnom_Penh) · Main chat",
        "Prompt: Remind me about the issue drop",
      ].join("\n"),
    });

    // Defense-in-depth: direct run without approvedByUser still fails closed on outside taint.
    const unapproved = await h.routines.tool.run(
      createArgs,
      ctx(h, { tainted: true, outsideTaint: true, taintSources: ["file"] }),
    );
    expect(unapproved.status).toBe("error");
    expect(unapproved.error?.code).toBe("refused_tainted");

    // Once explicitly approved by the user, create/update/run/delete succeed on a tainted turn.
    const approvedCtx = ctx(h, {
      tainted: true,
      outsideTaint: true,
      taintSources: ["file", "memory"],
      approvedByUser: true,
    });
    const created = await h.routines.tool.run(
      { ...createArgs, deliverTo: "routine_chat" },
      approvedCtx,
    );
    expect(created.status).toBe("ok");
    const [routine] = h.routines.repo.list(h.owner.user.id);
    if (!routine) throw new Error("expected created routine");

    const runReq = h.routines.tool.approvalFor?.(
      { action: "run", routineId: routine.id },
      {
        userId: h.owner.user.id,
        bot: h.owner.bot,
        tainted: true,
        outsideTaint: true,
        taintSources: ["file"],
      },
    );
    expect(runReq).toEqual({
      alwaysAsk: true,
      summary: [
        `Run routine "Comic reminder" for ${h.owner.bot.name} now`,
        "Schedule: 0 9 3 2 * (Asia/Phnom_Penh)",
        "Prompt: Remind me about the issue drop",
      ].join("\n"),
    });

    const ran = await h.routines.tool.run(
      { action: "run", routineId: routine.id },
      approvedCtx,
    );
    expect(ran.status).toBe("ok");
    expect(ran.output).toContain(routine.id);
    await h.settle();
    expect(h.routines.repo.get(h.owner.user.id, routine.id)?.lastStatus).toBe(
      "succeeded",
    );

    // Scoped to this bot only: another bot cannot run this routine.
    const otherBot = { ...h.owner.bot, id: "bot_other000001" as never };
    const foreignRun = await h.routines.tool.run(
      { action: "run", routineId: routine.id },
      ctx(h, { bot: otherBot }),
    );
    expect(foreignRun.status).toBe("error");
    expect(foreignRun.error?.code).toBe("not_found");

    // Unattended, routine-descended, external app, room, and tainted shared-bot runs are hard-blocked even if approvedByUser were passed.
    const unattendedRun = await h.routines.tool.run(
      { action: "run", routineId: routine.id },
      ctx(h, { unattended: true, approvedByUser: true }),
    );
    expect(unattendedRun.status).toBe("error");
    expect(unattendedRun.error?.code).toBe("refused_unattended");
    const fromRoutineRun = await h.routines.tool.run(
      { action: "run", routineId: routine.id },
      ctx(h, { fromRoutine: true, approvedByUser: true }),
    );
    expect(fromRoutineRun.error?.code).toBe("refused_unattended");
    const externalRun = await h.routines.tool.run(
      { action: "run", routineId: routine.id },
      ctx(h, { externalApp: true, approvedByUser: true }),
    );
    expect(externalRun.error?.code).toBe("refused_unattended");
    const roomBlocked = await h.routines.tool.run(
      { action: "run", routineId: routine.id },
      ctx(h, { roomRun: true, approvedByUser: true }),
    );
    expect(roomBlocked.error?.code).toBe("refused_tainted");
    const sharedTaintedBlocked = await h.routines.tool.run(
      createArgs,
      ctx(h, {
        bot: sharedBot,
        tainted: true,
        outsideTaint: true,
        taintSources: ["web"],
        approvedByUser: true,
      }),
    );
    expect(sharedTaintedBlocked.error?.code).toBe("forbidden");

    const deleted = await h.routines.tool.run(
      { action: "delete", routineId: routine.id },
      approvedCtx,
    );
    expect(deleted.status).toBe("ok");
    await h.agent.close();
  });

  test("any non-Boss bot manages only its own routines, fails closed on other bots/users, and shared-bot guests are refused even when untainted", async () => {
    const h = setup();
    const coder = h.storage.bots.create(h.owner.user.id, {
      id: "bot_coder0000001" as never,
      name: "Coder",
      avatar: "preset:coder",
      instructions: "Write code.",
      allowedDevices: "all",
      createdAt: T0,
      updatedAt: T0,
    });
    const sysadmin = h.storage.bots.create(h.owner.user.id, {
      id: "bot_sysadm000001" as never,
      name: "SysAdmin",
      avatar: "preset:sysadmin",
      instructions: "Manage servers.",
      allowedDevices: "all",
      createdAt: T0,
      updatedAt: T0,
    });
    const boss = h.storage.bots.create(h.owner.user.id, {
      id: "bot_boss00000001" as never,
      name: "Boss",
      primary: true,
      avatar: "preset:boss",
      instructions: "Manage BokyBot.",
      allowedDevices: "all",
      createdAt: T0,
      updatedAt: T0,
    });

    // 1. Coder (non-Boss) can create, list, pause, resume, update, and delete its own routine.
    const created = await h.routines.tool.run(
      {
        action: "create",
        title: "Nightly lint check",
        prompt: "Run checks.",
        cron: "0 2 * * *",
        timezone: "UTC",
      },
      ctx(h, { bot: coder }),
    );
    expect(created.status).toBe("ok");
    const coderRoutines = h.routines.repo
      .list(h.owner.user.id)
      .filter((r) => r.botId === coder.id);
    expect(coderRoutines).toHaveLength(1);
    const coderRoutine = coderRoutines[0];
    if (!coderRoutine) throw new Error("coder routine missing");

    const listedSelf = await h.routines.tool.run(
      { action: "list" },
      ctx(h, { bot: coder }),
    );
    expect(listedSelf.status).toBe("ok");
    expect(listedSelf.output).toContain("Nightly lint check");

    const paused = await h.routines.tool.run(
      { action: "update", routineId: coderRoutine.id, enabled: false },
      ctx(h, { bot: coder }),
    );
    expect(paused.status).toBe("ok");
    expect(h.routines.repo.get(h.owner.user.id, coderRoutine.id)?.enabled).toBe(
      false,
    );

    const resumed = await h.routines.tool.run(
      { action: "update", routineId: coderRoutine.id, enabled: true },
      ctx(h, { bot: coder }),
    );
    expect(resumed.status).toBe("ok");
    expect(h.routines.repo.get(h.owner.user.id, coderRoutine.id)?.enabled).toBe(
      true,
    );

    // 2. SysAdmin has a separate routine; Coder MUST fail closed trying to target SysAdmin by name, botId, or routineId.
    const sysCreated = await h.routines.tool.run(
      {
        action: "create",
        title: "Server disk watch",
        prompt: "Check disk space.",
        cron: "0 6 * * *",
        timezone: "UTC",
      },
      ctx(h, { bot: sysadmin }),
    );
    expect(sysCreated.status).toBe("ok");
    const sysRoutine = h.routines.repo
      .list(h.owner.user.id)
      .find((r) => r.botId === sysadmin.id);
    if (!sysRoutine) throw new Error("sysadmin routine missing");

    for (const crossCall of [
      { action: "list", bot: "SysAdmin" },
      { action: "list", botId: sysadmin.id },
      {
        action: "create",
        bot: "SysAdmin",
        title: "Hijack",
        prompt: "Bad",
        cron: "0 3 * * *",
        timezone: "UTC",
      },
      {
        action: "create",
        botId: sysadmin.id,
        title: "Hijack 2",
        prompt: "Bad",
        cron: "0 3 * * *",
        timezone: "UTC",
      },
    ]) {
      expect(
        h.routines.tool.approvalFor?.(crossCall, {
          userId: h.owner.user.id,
          bot: coder,
        }),
      ).toMatchObject({ code: "forbidden" });
      const res = await h.routines.tool.run(crossCall, ctx(h, { bot: coder }));
      expect(res.status).toBe("error");
      expect(res.error?.code).toBe("forbidden");
    }

    // Foreign routineId fails closed in BOTH approvalFor (never leaking title/prompt!) and run.
    for (const action of ["update", "delete", "run"] as const) {
      const payload =
        action === "update"
          ? { action, routineId: sysRoutine.id, enabled: false }
          : { action, routineId: sysRoutine.id };
      const pre = h.routines.tool.approvalFor?.(payload, {
        userId: h.owner.user.id,
        bot: coder,
        tainted: true,
        outsideTaint: true,
        taintSources: ["web"],
      });
      expect(pre).toMatchObject({ code: "not_found" });
      expect(JSON.stringify(pre)).not.toContain("Server disk watch");
      expect(JSON.stringify(pre)).not.toContain("Check disk space.");
      const res = await h.routines.tool.run(payload, ctx(h, { bot: coder }));
      expect(res.status).toBe("error");
      expect(res.error?.code).toBe("not_found");
    }
    expect(h.routines.repo.get(h.owner.user.id, sysRoutine.id)?.enabled).toBe(
      true,
    );

    // Spoofed userId argument is refused fail-closed.
    const spoofed = await h.routines.tool.run(
      { action: "list", userId: h.other.user.id },
      ctx(h, { bot: coder }),
    );
    expect(spoofed.status).toBe("error");
    expect(spoofed.error?.code).toBe("forbidden");

    // 3. Shared-bot guest is denied even when completely untainted and never offered the tool.
    h.storage.bots.update(h.owner.user.id, coder.id, {
      visibility: "shared",
      sharedWith: [h.other.user.id],
    });
    const sharedCoder = h.storage.bots.getVisible(h.other.user.id, coder.id);
    if (!sharedCoder) throw new Error("shared coder missing");
    expect(h.routines.tool.offeredTo?.(h.other.user.id, sharedCoder)).toBe(
      false,
    );
    expect(h.routines.tool.offeredTo?.(h.owner.user.id, coder)).toBe(true);
    for (const guestArgs of [
      { action: "list" },
      {
        action: "create",
        title: "Guest plant",
        prompt: "Run on owner bot",
        cron: "0 4 * * *",
        timezone: "UTC",
      },
      { action: "update", routineId: coderRoutine.id, enabled: false },
      { action: "delete", routineId: coderRoutine.id },
    ]) {
      expect(
        h.routines.tool.approvalFor?.(guestArgs, {
          userId: h.other.user.id,
          bot: sharedCoder,
        }),
      ).toMatchObject({ code: "forbidden" });
      const res = await h.routines.tool.run(
        guestArgs,
        ctx(h, { userId: h.other.user.id, bot: sharedCoder }),
      );
      expect(res.status).toBe("error");
      expect(res.error?.code).toBe("forbidden");
    }

    // 4. Boss retains full cross-bot routine management for the owner's bots (with approval required for cross-bot power mutations).
    const bossListCoder = await h.routines.tool.run(
      { action: "list", bot: "Coder" },
      ctx(h, { bot: boss }),
    );
    expect(bossListCoder.status).toBe("ok");
    expect(bossListCoder.output).toContain("Nightly lint check");

    const bossCreateForSys = {
      action: "create",
      bot: "SysAdmin",
      title: "Boss-created backup",
      prompt: "Run backup.",
      cron: "0 3 * * *",
      timezone: "UTC",
    };
    const crossApproval = h.routines.tool.approvalFor?.(bossCreateForSys, {
      userId: h.owner.user.id,
      bot: boss,
    });
    expect(crossApproval).toMatchObject({ alwaysAsk: true });
    expect((crossApproval as { summary?: string } | null)?.summary).toContain(
      'Create routine "Boss-created backup" for SysAdmin',
    );

    const unapprovedCross = await h.routines.tool.run(
      bossCreateForSys,
      ctx(h, { bot: boss }),
    );
    expect(unapprovedCross.status).toBe("error");
    expect(unapprovedCross.error?.code).toBe("refused_unapproved");

    const approvedCross = await h.routines.tool.run(
      bossCreateForSys,
      ctx(h, { bot: boss, approvedByUser: true }),
    );
    expect(approvedCross.status).toBe("ok");
    expect(
      h.routines.repo
        .list(h.owner.user.id)
        .filter((r) => r.botId === sysadmin.id),
    ).toHaveLength(2);

    // Boss pausing another bot's routine is a narrowing change (no alwaysAsk when untainted).
    expect(
      h.routines.tool.approvalFor?.(
        { action: "update", routineId: sysRoutine.id, enabled: false },
        { userId: h.owner.user.id, bot: boss },
      ),
    ).toBeNull();
    const bossPausedSys = await h.routines.tool.run(
      { action: "update", routineId: sysRoutine.id, enabled: false },
      ctx(h, { bot: boss }),
    );
    expect(bossPausedSys.status).toBe("ok");
    expect(h.routines.repo.get(h.owner.user.id, sysRoutine.id)?.enabled).toBe(
      false,
    );

    // Boss still cannot target another user's bot.
    const bossOtherUser = await h.routines.tool.run(
      { action: "list", botId: h.other.bot.id },
      ctx(h, { bot: boss }),
    );
    expect(bossOtherUser.status).toBe("error");
    expect(bossOtherUser.error?.code).toBe("not_found");

    // Coder deletes its own routine cleanly.
    const coderDeleted = await h.routines.tool.run(
      { action: "delete", routineId: coderRoutine.id },
      ctx(h, { bot: coder }),
    );
    expect(coderDeleted.status).toBe("ok");
    expect(h.routines.repo.get(h.owner.user.id, coderRoutine.id)).toBeNull();
    await h.agent.close();
  });
});
