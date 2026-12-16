/**
 * U-30: the live view's Stop button, through the real `App`. `live-view.test.tsx` pins the
 * panel and its selectors; this proves the glue — Stop calls `run.cancel` for the run whose
 * trace is open, and a failed stop shows a fixed sentence instead of the Hub's error text
 * (which can quote the run).
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  createStore,
  type HubClient,
  type HubState,
  initialState,
} from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { TraceStep } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { App } from "../App.tsx";

withDom();
afterEach(() => rtl.cleanup());

const { finishedAt: _finishedAt, ...activeRun } = f.run;

function step(index: number, extra: Record<string, unknown>): TraceStep {
  return {
    id: f.ids.step(100 + index),
    userId: f.ids.owner,
    runId: f.ids.run,
    conversationId: f.ids.conversation,
    index,
    startedAt: f.run.startedAt,
    ...extra,
  } as TraceStep;
}

/** An active run whose trace has a browser call and a screenshot to follow. */
const liveSteps: TraceStep[] = [
  step(0, {
    kind: "tool_call",
    callId: f.ids.call1,
    tool: "browser",
    args: { action: "screenshot" },
    deviceId: f.vm.id,
    risk: "read",
  }),
  step(1, {
    kind: "tool_result",
    callId: f.ids.call1,
    deviceId: f.vm.id,
    status: "ok",
    output: "screenshot saved",
    truncated: false,
    trust: "untrusted",
    attachments: [f.attachment],
    endedAt: f.run.startedAt + 50,
  }),
];

/** The trace fixture state the real store is seeded with; overridable for a bad run id. */
function traceState(runId: string = f.run.id): HubState {
  return {
    ...initialState,
    lastSeq: 1,
    conversations: { [f.conversation.id]: f.conversation },
    messages: {
      [f.conversation.id]: { all: [f.userMessage], final: [f.userMessage] },
    },
    runs: { [runId]: { ...activeRun, status: "running" } },
    runIds: { [f.conversation.id]: [runId] },
    steps: { [runId]: liveSteps },
    devices: { [f.vm.id]: f.vm, [f.pc.id]: f.pc },
  } as unknown as HubState;
}

/** The real store and selectors; only the socket, the clock and `run.cancel` are stubbed. */
function clientWith(
  runCancel: (id: string) => Promise<unknown>,
  state: HubState = traceState(),
): HubClient {
  return {
    store: createStore(state),
    connection: {
      state: "live",
      attempt: 0,
      retryAt: undefined,
      error: undefined,
      user: f.owner,
      headSeq: 1,
    },
    subscribeConnection: () => () => {},
    connect: () => Promise.resolve(),
    close: () => Promise.resolve(),
    runCancel,
  } as unknown as HubClient;
}

function traceApp(
  runCancel: (id: string) => Promise<unknown>,
  runId: string = f.run.id,
) {
  return rtl.render(
    <App
      client={clientWith(runCancel, traceState(runId))}
      initialTab="chats"
      initialConversationId={f.conversation.id}
      initialTraceRunId={runId}
      initialBots={[]}
    />,
  );
}

describe("U-30: stopping a run from its live view", () => {
  test("Stop cancels the run whose trace is open", async () => {
    const cancelled: string[] = [];
    const view = traceApp(async (id) => {
      cancelled.push(id);
      return { cancelled: true };
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl
          .within(view.getByRole("region", { name: "Live view" }))
          .getByRole("button", { name: "Stop" }),
      );
    });
    expect(cancelled).toEqual([f.run.id]);
  });

  test("a failed stop stays a fixed sentence, never the Hub's error text", async () => {
    const view = traceApp(() =>
      Promise.reject(
        new Error("run run_abc123 was not running: do not show me"),
      ),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl
          .within(view.getByRole("region", { name: "Live view" }))
          .getByRole("button", { name: "Stop" }),
      );
    });
    const alert = view.getByRole("alert");
    expect(alert.textContent).toBe(
      "Could not stop the run. It may have already finished.",
    );
    expect(view.container.textContent).not.toContain("run_abc123");
  });

  test("an unparseable run id fails closed and clears the waiting state", async () => {
    let called = false;
    const view = traceApp(async () => {
      called = true;
      return { cancelled: true };
    }, "not-a-run-id");
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl
          .within(view.getByRole("region", { name: "Live view" }))
          .getByRole("button", { name: "Stop" }),
      );
    });
    // The bad id never reaches the Hub, and the fixed sentence is shown, not a crash.
    expect(called).toBe(false);
    expect(view.getByRole("alert").textContent).toBe(
      "Could not stop the run. It may have already finished.",
    );
    // The wait cleared even though `RunId.parse` threw before the request: Stop is usable again.
    expect(
      rtl
        .within(view.getByRole("region", { name: "Live view" }))
        .getByRole("button", { name: "Stop" }),
    ).toBeTruthy();
  });
});
