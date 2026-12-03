/**
 * U-22: the routines screen. Four states: the list with a running and a paused routine, the
 * edit form open on the schedule, that routine's history, and a Hub with none — plus the same
 * list inside the app shell, so the tab itself is checked for overflow (RF-17 scenario
 * module). The tab-level states (no Hub, still reading) are covered by `app.test.tsx`.
 */
import { type Routine, RoutineId, type Run, RunId } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import { RoutinesPanel } from "../../src/connectors/RoutinesPanel.tsx";
import { client } from "./clients.tsx";
import { devices } from "./fixtures.ts";
import type { Screen } from "./harness.tsx";

/**
 * The fixtures' fixed clock (`packages/protocol/testing/fixtures.ts`): a static render has no
 * live clock, and a fixed one keeps the drawn times stable between proof runs.
 */
const T0 = 1_791_000_000_000;

/** No socket: the routines panel's own calls are never made in a static render. */
const noRoutines = {
  routineList: () => new Promise<never>(() => {}),
  routineRuns: () => new Promise<never>(() => {}),
  routineUpdate: () => new Promise<never>(() => {}),
};

/**
 * The owner's routines (U-22): the fixture one that ran and succeeded, and one the Hub was
 * down for, which is now paused with no next run — the two rows the screen must tell apart.
 */
const proofRoutines: readonly Routine[] = [
  f.routine,
  {
    ...f.routine,
    id: RoutineId.parse("rtn_backup0001"),
    title: "Nightly backup check",
    prompt: "Check last night's backup finished, and say what it did.",
    cron: "0 2 * * *",
    enabled: false,
    nextRunAt: undefined,
    lastRunAt: T0 + 60_000,
    lastStatus: "missed",
  },
];

/** One routine's history: its latest runs, newest first, as `routine.runs` answers. */
const proofRoutineRuns: readonly Run[] = [
  {
    ...f.routineRun,
    id: RunId.parse("run_routine0099"),
    status: "running",
    startedAt: T0 + 90_000,
    finishedAt: undefined,
  },
  {
    ...f.routineRun,
    id: RunId.parse("run_routine0098"),
    status: "failed",
    startedAt: T0 + 80_000,
    finishedAt: T0 + 83_500,
    error: { code: "provider_error", message: "the provider was unreachable" },
  },
  f.routineRun,
];

export const routineScreens: readonly Screen[] = [
  {
    name: "routines",
    tab: "routines",
    render: () =>
      renderToStaticMarkup(
        <RoutinesPanel client={noRoutines} initialRoutines={proofRoutines} />,
      ),
  },
  {
    name: "routines-edit",
    tab: "routines",
    render: () =>
      renderToStaticMarkup(
        <RoutinesPanel
          client={noRoutines}
          initialRoutines={proofRoutines}
          initialEditing={f.routine.id}
        />,
      ),
  },
  {
    name: "routines-history",
    tab: "routines",
    render: () =>
      renderToStaticMarkup(
        <RoutinesPanel
          client={noRoutines}
          initialRoutines={proofRoutines}
          initialHistory={f.routine.id}
          initialRuns={proofRoutineRuns}
        />,
      ),
  },
  {
    name: "routines-empty",
    tab: "routines",
    render: () =>
      renderToStaticMarkup(
        <RoutinesPanel client={noRoutines} initialRoutines={[]} />,
      ),
  },
  // The same list inside the app shell, so the tab itself is on screen: a fifth tab must not
  // overflow the phone's bottom bar or the desktop's sidebar.
  {
    name: "routines-tab",
    tab: "routines",
    render: () =>
      renderToStaticMarkup(
        <App
          client={client(devices, "live")}
          initialTab="routines"
          initialRoutines={proofRoutines}
        />,
      ),
  },
];
