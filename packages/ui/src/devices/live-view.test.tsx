/**
 * U-30: the live view for GUI-control and browser sessions. The pure helpers pick the newest
 * frame of a session out of the trace; the panel renders it fetched by id (never base64 from
 * tool text, INV-06) while the run can still be stopped, and the Stop button cancels the run.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type Attachment,
  AttachmentId,
  type Run,
  type TraceStep,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { TracePanel, type TraceView } from "../chat/TracePanel.tsx";
import type { LiveFrame } from "./LiveView.tsx";
import {
  hasLiveSession,
  isLiveTool,
  isRunActive,
  LiveView,
  liveFrame,
} from "./LiveView.tsx";

withDom();
afterEach(() => rtl.cleanup());

const { finishedAt: _finishedAt, ...activeRun } = f.run;
const inactiveRun: Run = f.run;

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

const browserCall = (index: number, callId = f.ids.call1): TraceStep =>
  step(index, {
    kind: "tool_call",
    callId,
    tool: "browser",
    args: { action: "screenshot" },
    deviceId: f.vm.id,
    risk: "read",
  });

const browserResult = (
  index: number,
  attachments = [f.attachment],
  callId = f.ids.call1,
): TraceStep =>
  step(index, {
    kind: "tool_result",
    callId,
    deviceId: f.vm.id,
    status: "ok",
    output: "screenshot saved",
    truncated: false,
    trust: "untrusted",
    source: "screen",
    attachments,
    startedAt: f.run.startedAt + index * 100,
    endedAt: f.run.startedAt + index * 100 + 50,
  });

const guiCall = (index: number, callId = f.ids.call1): TraceStep =>
  step(index, {
    kind: "tool_call",
    callId,
    tool: "gui_screenshot",
    args: {},
    deviceId: f.vm.id,
    risk: "exec",
  });

const guiResult = (
  index: number,
  attachments = [f.attachment],
  callId = f.ids.call1,
): TraceStep =>
  step(index, {
    kind: "tool_result",
    callId,
    deviceId: f.vm.id,
    status: "ok",
    output: "screenshot of the primary display (1920×1080)",
    truncated: false,
    trust: "untrusted",
    source: "screen",
    attachments,
    startedAt: f.run.startedAt + index * 100,
    endedAt: f.run.startedAt + index * 100 + 50,
  });

function panel(
  view: Partial<TraceView> = {},
  props: {
    onStop?: (runId: string) => void;
    stopping?: boolean;
    stopError?: string;
  } = {},
) {
  const trace: TraceView = {
    runId: f.run.id,
    run: activeRun,
    steps: [browserCall(0), browserResult(1)],
    ...view,
  };
  return rtl.render(
    <TracePanel
      trace={trace}
      devices={[f.vm, f.pc]}
      onClose={() => {}}
      onStop={props.onStop ?? (() => {})}
      stopping={props.stopping ?? false}
      stopError={props.stopError}
    />,
  );
}

describe("U-30: picking the live session out of a trace", () => {
  test("the browser, desktop box, and GUI-control tools are live tools, a files call is not", () => {
    expect(isLiveTool("browser")).toBe(true);
    expect(isLiveTool("desktop")).toBe(true);
    expect(isLiveTool("gui_screenshot")).toBe(true);
    expect(isLiveTool("gui_mouse")).toBe(true);
    expect(isLiveTool("gui_keyboard")).toBe(true);
    expect(isLiveTool("gui_windows")).toBe(true);
    expect(isLiveTool("files_list")).toBe(false);
    expect(isLiveTool("")).toBe(false);
    // The guessed name of the GUI tool (N-20 landed as `gui_*`), so it is gone.
    expect(isLiveTool("screen")).toBe(false);
  });

  test("a trace with a desktop tool call has a live session and renders its latest frame", () => {
    const call = step(0, {
      kind: "tool_call",
      callId: f.ids.call1,
      tool: "desktop",
      args: { action: "screenshot" },
      deviceId: f.vm.id,
      risk: "exec",
    });
    const result = step(1, {
      kind: "tool_result",
      callId: f.ids.call1,
      deviceId: f.vm.id,
      status: "ok",
      output: "screenshot of the desktop (1280×720)",
      truncated: false,
      trust: "untrusted",
      source: "screen",
      attachments: [f.attachment],
      startedAt: f.run.startedAt + 100,
      endedAt: f.run.startedAt + 150,
    });
    expect(hasLiveSession([call])).toBe(true);
    expect(liveFrame([call, result])?.attachment.id).toBe(f.attachment.id);
    const view = panel({ steps: [call, result] });
    expect(view.getByText("Live view")).toBeTruthy();
  });

  test("a trace with a live tool call has a session, one without does not", () => {
    expect(hasLiveSession([browserCall(0)])).toBe(true);
    expect(hasLiveSession(f.traceSteps)).toBe(false);
    expect(hasLiveSession([])).toBe(false);
  });

  test("a run is active until it has a finished time", () => {
    expect(isRunActive(activeRun)).toBe(true);
    expect(isRunActive(inactiveRun)).toBe(false);
    expect(isRunActive(undefined)).toBe(false);
  });

  test("the newest frame of the newest live result wins", () => {
    const older: LiveFrame | undefined = liveFrame([
      browserCall(0),
      browserResult(1),
    ]);
    expect(older?.attachment.id).toBe(f.attachment.id);

    const second = AttachmentId.parse("att_shot00002");
    const newest = liveFrame([
      browserCall(0),
      browserResult(1),
      browserCall(2, f.ids.call2),
      browserResult(3, [{ ...f.attachment, id: second }], f.ids.call2),
    ]);
    expect(newest?.attachment.id).toBe(second);
    expect(newest?.deviceId).toBe(f.vm.id);
  });

  test("a live session with no frame yet, or only other tools, has no frame", () => {
    expect(liveFrame([browserCall(0)])).toBeUndefined();
    expect(liveFrame([browserResult(1)])).toBeUndefined();
    expect(liveFrame([])).toBeUndefined();
  });

  test("a non-image last attachment never becomes the frame", () => {
    const notAnImage = {
      ...f.attachment,
      id: AttachmentId.parse("att_shot00002"),
      mediaType: "application/pdf",
    } as unknown as Attachment;
    const frame = liveFrame([
      browserCall(0),
      browserResult(1, [f.attachment, notAnImage]),
    ]);
    expect(frame?.attachment.id).toBe(f.attachment.id);
  });

  test("a result with no timestamps keys on its index, never undefined", () => {
    const noClock = step(5, {
      kind: "tool_result",
      callId: f.ids.call1,
      deviceId: f.vm.id,
      status: "ok",
      output: "",
      truncated: false,
      trust: "untrusted",
      attachments: [f.attachment],
      startedAt: undefined,
    });
    const frame = liveFrame([browserCall(0), noClock]);
    expect(frame?.at).toBe(5);
  });
});

describe("U-30: the live view panel", () => {
  const frame = { attachment: f.attachment, deviceId: f.vm.id, at: 1 };

  test("shows the latest frame fetched by id and a stop button", () => {
    const view = rtl.render(
      <LiveView
        frame={frame}
        deviceName="VM"
        stopping={false}
        error={undefined}
        onStop={() => {}}
      />,
    );
    expect(view.getByText("Live view")).toBeTruthy();
    expect(view.getByRole("button", { name: "Stop" })).toBeTruthy();
    expect(view.getByText(/untrusted content/)).toBeTruthy();
    const img = view.container.querySelector("img");
    expect(img?.getAttribute("src")).toBe(
      `/api/attachments/${f.attachment.id}`,
    );
    expect(img?.getAttribute("alt")).toBe("shot.png");
  });

  test("before the first frame it says so instead of showing an empty image", () => {
    const view = rtl.render(
      <LiveView
        frame={undefined}
        deviceName="VM"
        stopping={false}
        error={undefined}
        onStop={() => {}}
      />,
    );
    expect(view.getByRole("status").textContent).toContain(
      "Waiting for the first frame",
    );
    expect(view.container.querySelector("img")).toBeNull();
  });

  test("while stopping the button says so and is disabled", () => {
    const view = rtl.render(
      <LiveView
        frame={frame}
        deviceName={undefined}
        stopping={true}
        error={undefined}
        onStop={() => {}}
      />,
    );
    const button = view.getByRole("button", { name: "Stopping…" });
    expect(button.hasAttribute("disabled")).toBe(true);
  });

  test("a stop failure is shown as an alert, not thrown", () => {
    const view = rtl.render(
      <LiveView
        frame={frame}
        deviceName={undefined}
        stopping={false}
        error="Could not stop the run."
        onStop={() => {}}
      />,
    );
    expect(view.getByRole("alert").textContent).toBe("Could not stop the run.");
  });
});

describe("U-30: the live view inside the trace", () => {
  test("an active browser run shows the live view and cancels on Stop", () => {
    const stopped: string[] = [];
    const view = panel({}, { onStop: (id) => stopped.push(id) });
    expect(view.getByText("Live view")).toBeTruthy();
    rtl.fireEvent.click(view.getByRole("button", { name: "Stop" }));
    expect(stopped).toEqual([f.run.id]);
  });

  test("a GUI-control run shows the bot's screenshot in the live view", () => {
    const view = panel({ steps: [guiCall(0), guiResult(1)] });
    expect(view.getByText("Live view")).toBeTruthy();
    const imgs = view.container.querySelectorAll("img");
    // The live view and the trace row, both fetched by id (INV-06).
    expect(imgs).toHaveLength(2);
    for (const img of imgs) {
      expect(img.getAttribute("src")).toBe(
        `/api/attachments/${f.attachment.id}`,
      );
    }
  });

  test("the newest GUI screenshot replaces the older one", () => {
    const second = AttachmentId.parse("att_shot00002");
    const view = panel({
      steps: [
        guiCall(0),
        guiResult(1),
        guiCall(2, f.ids.call2),
        guiResult(3, [{ ...f.attachment, id: second }], f.ids.call2),
      ],
    });
    const live = view.container.querySelector(
      "section[aria-label='Live view'] img",
    );
    expect(live?.getAttribute("src")).toBe(`/api/attachments/${second}`);
  });

  test("a read-only trace shows the live frame but offers no Stop", () => {
    const view = rtl.render(
      <TracePanel
        trace={{
          runId: f.run.id,
          run: activeRun,
          steps: [browserCall(0), browserResult(1)],
        }}
        devices={[f.vm, f.pc]}
        onClose={() => {}}
      />,
    );
    expect(view.getByText("Live view")).toBeTruthy();
    expect(view.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  test("an ended run has no live view, only the ordinary trace image (U-23)", () => {
    const view = panel({ run: inactiveRun });
    expect(view.queryByText("Live view")).toBeNull();
    expect(view.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(view.container.querySelector("img")).not.toBeNull();
  });

  test("an active non-session run has no live view", () => {
    const view = panel({ steps: f.traceSteps });
    expect(view.queryByText("Live view")).toBeNull();
    expect(view.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  test("a frame's name with markup stays an escaped attribute", () => {
    const hostile = {
      ...f.attachment,
      name: '"><script>alert(1)</script>',
    };
    const view = panel({
      steps: [browserCall(0), browserResult(1, [hostile])],
    });
    // No element is created from the name, and the browser reads the whole string back as
    // the attribute's value: it is data, never markup.
    expect(view.container.querySelector("script")).toBeNull();
    const img = view.container.querySelector("img");
    expect(img?.getAttribute("alt")).toBe(hostile.name);
  });

  test("a data: image URL in tool output never becomes the frame's source", () => {
    const view = panel({
      steps: [
        browserCall(0),
        step(1, {
          kind: "tool_result",
          callId: f.ids.call1,
          deviceId: f.vm.id,
          status: "ok",
          output: 'screenshot saved\n<img src="data:image/png;base64,PRETEND">',
          truncated: false,
          trust: "untrusted",
          source: "screen",
          attachments: [f.attachment],
          startedAt: f.run.startedAt,
          endedAt: f.run.startedAt + 1,
        }),
      ],
    });
    const imgs = view.container.querySelectorAll("img");
    // Two typed images (the live view and the U-23 trace row), both fetched by id.
    expect(imgs).toHaveLength(2);
    for (const img of imgs) {
      expect(img.getAttribute("src")).toBe(
        `/api/attachments/${f.attachment.id}`,
      );
    }
    expect(view.container.textContent).toContain("data:image/png;base64");
  });

  test("renders ephemeral live preview frame and pauses cleanly on protected or override statuses", () => {
    const fallbackFrame: LiveFrame = {
      attachment: f.attachment,
      deviceId: f.ids.vm,
      at: f.run.startedAt + 1,
    };
    const view = rtl.render(
      <LiveView
        frame={undefined}
        streamFrame={{
          deviceId: f.ids.vm,
          conversationId: f.ids.conversation,
          seq: 1,
          ts: 1000,
          status: "frame",
          mediaType: "image/png",
          data: "aGVsbG8=",
          width: 640,
          height: 360,
        }}
        deviceName="Laptop"
        stopping={false}
        error={undefined}
        onStop={() => {}}
      />,
    );
    expect(view.container.querySelector("img")?.getAttribute("src")).toBe(
      "data:image/png;base64,aGVsbG8=",
    );

    view.rerender(
      <LiveView
        frame={fallbackFrame}
        streamFrame={{
          deviceId: f.ids.vm,
          conversationId: f.ids.conversation,
          seq: 2,
          ts: 2000,
          status: "paused_protected",
        }}
        deviceName="Laptop"
        stopping={false}
        error={undefined}
        onStop={() => {}}
      />,
    );
    expect(view.container.querySelector("img")).toBeNull();
    expect(view.getByRole("status").textContent).toContain(
      "password manager or banking app",
    );

    view.rerender(
      <LiveView
        frame={fallbackFrame}
        streamFrame={{
          deviceId: f.ids.vm,
          conversationId: f.ids.conversation,
          seq: 3,
          ts: 3000,
          status: "stopped_override",
        }}
        deviceName="Laptop"
        stopping={false}
        error={undefined}
        onStop={() => {}}
      />,
    );
    expect(view.container.querySelector("img")).toBeNull();
    expect(view.getByRole("status").textContent).toContain(
      "physical override or kill switch",
    );
  });
});
