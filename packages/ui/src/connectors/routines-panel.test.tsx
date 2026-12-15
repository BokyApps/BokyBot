/**
 * U-22: the routines screen. The markup tests pin what a routine's row promises (its schedule,
 * its next run in the routine's own timezone, its last outcome) and what the edit form offers;
 * the DOM tests click History and Save, because what the panel sends to the Hub, and what the
 * Hub's refusal leaves on screen, only show once it is asked for.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  ErrorCode,
  LIMITS,
  ROUTINE_PROMPT_MAX,
  type Routine,
  RoutineId,
  type Run,
  type RunId,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { History, RoutinesPanel } from "./RoutinesPanel.tsx";

withDom();

const never = () => new Promise<never>(() => {});
type Panel = Pick<HubClient, "routineList" | "routineRuns" | "routineUpdate">;

/** The panel's Hub calls, recorded; `list` is what it reads back, and may be swapped. */
function stub(
  options: { list?: readonly Routine[]; runs?: readonly Run[] } = {},
) {
  let list = options.list ?? [f.routine];
  const calls: { method: string; params: unknown }[] = [];
  const client: Panel = {
    routineList: async () => {
      calls.push({ method: "routine.list", params: {} });
      return { routines: [...list] };
    },
    routineRuns: async (routineId: RoutineId) => {
      calls.push({ method: "routine.runs", params: { routineId } });
      return { runs: [...(options.runs ?? [f.routineRun])] };
    },
    routineUpdate: async (params) => {
      calls.push({ method: "routine.update", params });
      const current = list.find((r) => r.id === params.routineId) ?? f.routine;
      // Only the fields sent: `exactOptionalPropertyTypes` keeps undefined out.
      const saved: Routine = {
        ...current,
        ...(params.title !== undefined ? { title: params.title } : {}),
        ...(params.prompt !== undefined ? { prompt: params.prompt } : {}),
        ...(params.cron !== undefined ? { cron: params.cron } : {}),
        ...(params.timezone !== undefined ? { timezone: params.timezone } : {}),
        ...(params.enabled !== undefined ? { enabled: params.enabled } : {}),
      };
      list = list.map((r) => (r.id === params.routineId ? saved : r));
      return { routine: saved };
    },
  };
  return {
    client,
    calls,
    setList: (next: readonly Routine[]) => {
      list = [...next];
    },
  };
}

function panel(
  client: Panel,
  options: {
    routines?: readonly Routine[];
    editing?: RoutineId;
    history?: RoutineId;
  } = {},
) {
  return (
    <RoutinesPanel
      client={client}
      {...(options.routines ? { initialRoutines: options.routines } : {})}
      {...(options.editing ? { initialEditing: options.editing } : {})}
      {...(options.history ? { initialHistory: options.history } : {})}
    />
  );
}

const markup = (routines: readonly Routine[], client: Panel = stub().client) =>
  renderToStaticMarkup(panel(client, { routines }));

describe("the routines list", () => {
  test("shows each routine's schedule in plain English, and when it next runs in its own timezone", () => {
    const html = markup([f.routine]);
    expect(html).toContain("Morning VM check");
    expect(html).toContain("Weekdays (Mon–Fri) at 07:00");
    expect(html).toContain("Africa/Johannesburg");
    // The next run is an absolute time read in the routine's zone, not the browser's.
    expect(html).toContain("Next run:");
    expect(html).toContain("Sunday, 4 October 2026 at 06:00");
    expect(html).toContain("Last run succeeded at 03 Oct 2026, 06:00 GMT+2");
    // A `<time>` element, so the exact value is there for a machine and a screen reader.
    expect(html).toContain('dateTime="');
  });

  test("a paused routine says so, and never claims a next run", () => {
    const paused: Routine = {
      ...f.routine,
      enabled: false,
      nextRunAt: undefined,
    };
    const html = markup([paused]);
    expect(html).toContain("Paused");
    expect(html).toContain("It will not run until you resume it.");
    expect(html).not.toContain("Next run:");
  });

  test("a routine that has not run says so", () => {
    const fresh: Routine = {
      ...f.routine,
      lastRunAt: undefined,
      lastRunId: undefined,
      lastStatus: undefined,
    };
    expect(markup([fresh])).toContain("Never run yet.");
  });

  test("a run that started but never recorded an outcome says exactly that", () => {
    // The Hub sets `lastRunAt` when a run starts and `lastStatus` only when it ends, so a
    // run still going (or one the Hub died in) has a time and no status.
    const started: Routine = {
      ...f.routine,
      lastRunId: undefined,
      lastStatus: undefined,
    };
    const html = markup([started]);
    expect(html).toContain("Last run started at 03 Oct 2026, 06:00 GMT+2");
    expect(html).toContain("outcome not recorded");
    // The old code fell back to "succeeded", which claimed a result that does not exist.
    expect(html).not.toContain("succeeded");
  });

  test("a missed or skipped run is explained, not left as a bare word", () => {
    for (const [status, words] of [
      ["missed", "was missed (the Hub was down)"],
      ["skipped", "was skipped (the previous run was still going)"],
    ] as const) {
      expect(markup([{ ...f.routine, lastStatus: status }])).toContain(
        `Last run ${words}`,
      );
    }
  });

  test("says so when nothing is scheduled yet", () => {
    expect(markup([])).toContain("No routines yet.");
  });

  test("a routine's model-written title renders as text, never as markup", () => {
    // A bot writes the title (H-30), so it is untrusted model text (INV-21).
    const html = markup([
      { ...f.routine, title: '<img src=x onerror="alert(1)">' },
    ]);
    expect(html).toContain("&lt;img");
    expect(html).not.toContain("<img");
  });
});

describe("a routine's history", () => {
  const row = (over: Partial<Run> = {}) =>
    ({
      ...f.routineRun,
      ...over,
    }) as Run;

  test("lists its latest runs with their outcome, when they ran and how long they took", () => {
    const runs: readonly Run[] = [
      row({
        id: "run_newer000001" as RunId,
        startedAt: f.routineRun.startedAt + 60_000,
        finishedAt: f.routineRun.startedAt + 61_000,
      }),
      row({
        id: "run_failed0001" as RunId,
        status: "failed",
        finishedAt: f.routineRun.startedAt + 125_000,
      }),
    ];
    const html = renderToStaticMarkup(
      <History runs={runs} timeZone={f.routine.timezone} />,
    );
    // Newest first, exactly as `routine.runs` answers.
    expect(html.indexOf("succeeded")).toBeLessThan(html.indexOf("failed"));
    expect(html).toContain("03 Oct 2026, 06:01 GMT+2");
    expect(html).toContain("took 1 s");
    expect(html).toContain("took 2 m 5 s");
  });

  test("an empty history says the routine has not run, rather than showing a blank list", () => {
    const html = renderToStaticMarkup(
      <History runs={[]} timeZone={f.routine.timezone} />,
    );
    expect(html).toContain("This routine has not run yet.");
    expect(html).not.toContain("<li");
  });

  test("a run that has not ended says nothing about how long it took", () => {
    const html = renderToStaticMarkup(
      <History
        runs={[row({ finishedAt: undefined, status: "running" })]}
        timeZone={f.routine.timezone}
      />,
    );
    expect(html).toContain("running");
    expect(html).not.toContain("took");
  });

  test("a run waiting for approval says so, in words", () => {
    const html = renderToStaticMarkup(
      <History
        runs={[row({ finishedAt: undefined, status: "awaiting_approval" })]}
        timeZone={f.routine.timezone}
      />,
    );
    expect(html).toContain("waiting for approval");
  });
});

describe("editing a routine", () => {
  afterEach(() => rtl.cleanup());

  test("the form starts on the routine's own schedule without raw cron, and stops at the schema's lengths", () => {
    const html = renderToStaticMarkup(
      panel(stub().client, { routines: [f.routine], editing: f.routine.id }),
    );
    expect(html).toContain("Edit &quot;Morning VM check&quot;");
    expect(html).toContain(`maxLength="${LIMITS.name}"`);
    expect(html).toContain(`maxLength="${ROUTINE_PROMPT_MAX}"`);
    expect(html).toContain("Weekdays (Mon–Fri) at 07:00");
    expect(html).not.toContain("Schedule (cron)");
    expect(html).toContain("Africa/Johannesburg");
    expect(html).toContain("Running on its schedule");
  });

  test("saving sends the change, and the row shows the routine the Hub answered with", async () => {
    const { client, calls } = stub();
    const view = rtl.render(
      panel(client, { routines: [f.routine], editing: f.routine.id }),
    );
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Schedule"), {
        target: { value: "daily" },
      });
      rtl.fireEvent.change(q.getByLabelText("Time"), {
        target: { value: "06:30" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Save" }));
    });
    // Only the field the user changed is sent: `routine.update` keeps what is omitted, so
    // resending the untouched fields would revert a change made since the form opened.
    expect(calls.find((c) => c.method === "routine.update")?.params).toEqual({
      routineId: f.routine.id,
      cron: "30 6 * * *",
    });
    // The saved record is what the row now reads, not a guess and not a second read.
    expect(
      q.getByText("Every day at 06:30 · Africa/Johannesburg"),
    ).toBeTruthy();
    // Only the list read that happens when the screen opens.
    expect(calls.filter((c) => c.method === "routine.list")).toHaveLength(1);
  });

  test("pausing sends enabled: false, and the row stops offering a next run", async () => {
    const { client, calls } = stub();
    const view = rtl.render(
      panel(client, { routines: [f.routine], editing: f.routine.id }),
    );
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByLabelText("Running on its schedule"));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Save" }));
    });
    expect(
      calls.find((c) => c.method === "routine.update")?.params,
    ).toMatchObject({ routineId: f.routine.id, enabled: false });
    expect(q.getByText("It will not run until you resume it.")).toBeTruthy();
    expect(q.queryByText(/Next run:/)).toBeNull();
  });

  test("a field left blank is refused before the Hub is asked, and says which", async () => {
    const { client, calls } = stub();
    const view = rtl.render(
      panel(client, { routines: [f.routine], editing: f.routine.id }),
    );
    const q = rtl.within(view.container);
    // `required` accepts whitespace, and the Hub reads a blank prompt as a bad cron.
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("What it does at each run"), {
        target: { value: "   " },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Save" }));
    });
    const status = q.getByRole("status");
    expect(status.textContent).toContain("Fill in the name");
    expect(status.textContent).toContain("the schedule and the timezone");
    // Nothing was sent, so a blank prompt never comes back as a schedule to fix.
    expect(calls.filter((c) => c.method === "routine.update")).toHaveLength(0);
    expect(q.getByRole("button", { name: "Save" })).toBeTruthy();
  });

  test("a title changed by the bot while the form was open survives the save", async () => {
    const { client, calls, setList } = stub();
    const view = rtl.render(
      panel(client, { routines: [f.routine], editing: f.routine.id }),
    );
    const q = rtl.within(view.container);
    // The bot's `routines` tool renamed it while this form sat open on the old title.
    setList([{ ...f.routine, title: "VM check, now with swap" }]);
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Schedule"), {
        target: { value: "daily" },
      });
      rtl.fireEvent.change(q.getByLabelText("Time"), {
        target: { value: "06:30" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Save" }));
    });
    // `routine.update` keeps what is omitted, so sending the whole snapshot would revert it.
    const params = calls.find((c) => c.method === "routine.update")?.params;
    expect(Object.keys(params as Record<string, unknown>).sort()).toEqual([
      "cron",
      "routineId",
    ]);
    expect(q.getByText("VM check, now with swap")).toBeTruthy();
    expect(
      q.getByText("Every day at 06:30 · Africa/Johannesburg"),
    ).toBeTruthy();
  });

  test("a schedule the Hub refuses is reported in one sentence, without quoting it", async () => {
    const client: Panel = {
      routineList: async () => ({ routines: [f.routine] }),
      routineRuns: never,
      routineUpdate: async () => {
        throw {
          code: ErrorCode.InvalidParams,
          message: "cron: internal detail",
        };
      },
    };
    const view = rtl.render(
      panel(client, { routines: [f.routine], editing: f.routine.id }),
    );
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Save" }));
    });
    const status = q.getByRole("status");
    expect(status.textContent).toContain("The Hub refused that");
    expect(status.textContent).toContain("five fields");
    // All four fields are named, so a blank prompt is not sent to fix the cron.
    expect(status.textContent).toContain(
      "the timezone (e.g. Africa/Johannesburg)",
    );
    // The Hub's own wording is untrusted text and never shown (INV-21).
    expect(status.textContent).not.toContain("internal detail");
    // The form stays open, so the change can be corrected rather than retyped.
    expect(q.getByRole("button", { name: "Save" })).toBeTruthy();
  });

  test("a routine that someone else removed is reported as gone, not as a broken Hub", async () => {
    const client: Panel = {
      routineList: async () => ({ routines: [] }),
      routineRuns: never,
      routineUpdate: async () => {
        const e = new Error("not found") as Error & { code: number };
        e.code = ErrorCode.NotFound;
        throw e;
      },
    };
    const view = rtl.render(
      panel(client, { routines: [f.routine], editing: f.routine.id }),
    );
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Save" }));
    });
    expect(q.getByRole("status").textContent).toContain("That routine is gone");
  });
});

describe("the history button", () => {
  afterEach(() => rtl.cleanup());

  test("asks the Hub for that routine's runs, and can be closed again", async () => {
    const { client, calls } = stub();
    const view = rtl.render(panel(client, { routines: [f.routine] }));
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "History" }));
    });
    expect(
      calls.find((c) => c.method === "routine.runs")?.params,
    ).toMatchObject({ routineId: f.routine.id });
    const past = () => q.getByRole("list", { name: "Past runs" });
    expect(rtl.within(past()).getByText("succeeded")).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Hide history" }));
    });
    expect(q.queryByRole("list", { name: "Past runs" })).toBeNull();
  });

  test("a history that answers after another row was opened is shown under neither", async () => {
    const second: Routine = {
      ...f.routine,
      id: RoutineId.parse("rtn_second0001"),
      title: "Nightly backup check",
    };
    /** Each row's answer, held back until the test lets it go. */
    const answer = new Map<RoutineId, (runs: Run[]) => void>();
    const client: Panel = {
      routineList: async () => ({ routines: [f.routine, second] }),
      routineRuns: (routineId) =>
        new Promise((resolve) => {
          answer.set(routineId, (runs) => resolve({ runs }));
        }),
      routineUpdate: never,
    };
    const view = rtl.render(panel(client, { routines: [f.routine, second] }));
    const q = rtl.within(view.container);
    /** The still-closed History buttons, in row order; the clicked row's becomes "Hide". */
    const closed = () => q.getAllByRole("button", { name: "History" });
    await rtl.act(async () => {
      rtl.fireEvent.click(closed()[0] as HTMLElement);
    });
    // The second row is now the only closed one, so this opens it, not the first row again.
    await rtl.act(async () => {
      rtl.fireEvent.click(closed()[0] as HTMLElement);
    });
    await rtl.act(async () => {
      answer.get(second.id)?.([]);
    });
    await rtl.act(async () => {
      answer.get(f.routine.id)?.([
        {
          ...f.routineRun,
          id: "run_late_0000001" as RunId,
          status: "cancelled",
        },
      ]);
    });
    // The second row keeps its own answer, and the first row's late one is dropped: it
    // belonged to a routine that is no longer open.
    expect(q.getByText("This routine has not run yet.")).toBeTruthy();
    expect(q.queryByText("cancelled")).toBeNull();
    expect(q.queryByText("Reading history…")).toBeNull();
  });

  test("a history the Hub cannot give is reported without leaving a spinner", async () => {
    const client: Panel = {
      routineList: async () => ({ routines: [f.routine] }),
      routineRuns: async () => {
        throw new Error("connection closed");
      },
      routineUpdate: never,
    };
    const view = rtl.render(panel(client, { routines: [f.routine] }));
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "History" }));
    });
    expect(q.getByRole("status").textContent).toContain("history couldn");
    expect(q.queryByText("Reading history…")).toBeNull();
  });
});

describe("schedule picker, timezone selector, create and delete", () => {
  afterEach(() => rtl.cleanup());

  test("friendly schedule picker supports weekly checkboxes, monthly, custom cron, and Run now", async () => {
    const { client, calls } = stub();
    const runNowCalls: RoutineId[] = [];
    const clientWithRunNow = {
      ...client,
      routineRunNow: async (routineId: RoutineId) => {
        runNowCalls.push(routineId);
        return {
          runId: "run_manual0001" as RunId,
          conversationId: f.routine.conversationId,
        };
      },
    };
    const view = rtl.render(
      <RoutinesPanel
        client={clientWithRunNow}
        initialRoutines={[f.routine]}
        initialEditing={f.routine.id}
      />,
    );
    const q = rtl.within(view.container);

    const tz = q.getByLabelText("Timezone") as HTMLSelectElement;
    expect(tz.tagName).toBe("SELECT");
    expect(tz.value).toBe("Africa/Johannesburg");

    const schedule = q.getByLabelText("Schedule") as HTMLSelectElement;
    expect(schedule.value).toBe("weekdays");
    // Raw cron input is hidden for friendly presets.
    expect(q.queryByLabelText("Schedule (cron)")).toBeNull();

    // Weekly multi-day checkboxes.
    await rtl.act(async () => {
      rtl.fireEvent.change(schedule, { target: { value: "weekly" } });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByLabelText("Wednesday"));
    });
    expect(view.container.textContent).toContain(
      "Every Monday, Wednesday at 07:00",
    );

    // Monthly preset.
    await rtl.act(async () => {
      rtl.fireEvent.change(schedule, { target: { value: "monthly" } });
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Day of month"), {
        target: { value: "15" },
      });
    });
    expect(view.container.textContent).toContain("Monthly on day 15 at 07:00");

    // Custom reveals raw cron input.
    await rtl.act(async () => {
      rtl.fireEvent.change(schedule, { target: { value: "custom" } });
    });
    const cron = q.getByLabelText("Schedule (cron)") as HTMLInputElement;
    await rtl.act(async () => {
      rtl.fireEvent.change(cron, { target: { value: "0 14 * * *" } });
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(tz, { target: { value: "UTC" } });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Save" }));
    });
    expect(calls.find((c) => c.method === "routine.update")?.params).toEqual({
      routineId: f.routine.id,
      cron: "0 14 * * *",
      timezone: "UTC",
    });

    // Run now triggers routineRunNow without altering schedule.
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Run now" }));
    });
    expect(runNowCalls).toEqual([f.routine.id]);
    expect(q.getByRole("status").textContent).toContain("Started");
  });

  test("+ New routine creates a routine and Delete removes one after inline confirmation", async () => {
    const base = stub({ list: [] });
    const createdCalls: unknown[] = [];
    const deletedIds: string[] = [];
    const client = {
      ...base.client,
      botList: async () => ({ bots: [f.boss], primaryBotId: f.boss.id }),
      routineCreate: async (params: {
        botId: typeof f.boss.id;
        title: string;
        prompt: string;
        cron: string;
        timezone: string;
        enabled?: boolean;
      }) => {
        createdCalls.push(params);
        return {
          routine: {
            ...f.routine,
            id: "rtn_created1" as RoutineId,
            botId: params.botId,
            title: params.title,
            prompt: params.prompt,
            cron: params.cron,
            timezone: params.timezone,
            enabled: params.enabled ?? true,
          },
        };
      },
      routineDelete: async (routineId: RoutineId) => {
        deletedIds.push(routineId);
        return { deleted: true };
      },
    };
    const view = rtl.render(<RoutinesPanel client={client} />);
    const q = rtl.within(view.container);
    await rtl.waitFor(() => q.getByText("No routines yet."));

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "+ New routine" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Name"), {
        target: { value: "Daily digest" },
      });
      rtl.fireEvent.change(q.getByLabelText("What it does at each run"), {
        target: { value: "Summarize updates" },
      });
      rtl.fireEvent.click(q.getByRole("button", { name: "Create routine" }));
    });

    await rtl.waitFor(() => q.getByText("Daily digest"));
    expect(createdCalls).toHaveLength(1);
    expect(createdCalls[0]).toMatchObject({
      botId: f.boss.id,
      title: "Daily digest",
      prompt: "Summarize updates",
      cron: "0 9 * * *",
    });

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Delete" }));
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Confirm delete" }));
    });
    await rtl.waitFor(() => expect(q.queryByText("Daily digest")).toBeNull());
    expect(deletedIds).toEqual(["rtn_created1"]);
  });
});
