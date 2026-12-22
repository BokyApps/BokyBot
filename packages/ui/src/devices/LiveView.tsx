/**
 * U-30: the live view for a GUI-control or browser session inside the trace.
 *
 * Frames arrive the same way every other image does (U-23): a tool result carries typed
 * attachment references and the browser fetches the bytes by id, never base64 lifted out of
 * the tool's text (INV-06). What makes it *live* is that the run is still going, so each
 * new frame upserts the run's trace and this panel shows the newest one. A stop button
 * cancels the run.
 *
 * Screen content is untrusted (INV-15): it taints the run, and the note below says so. The
 * tool names are a small allow-list; a node that has no such tool simply never produces one
 * of these steps.
 */
import type {
  Attachment,
  DeviceId,
  Run,
  ScreenPreviewClientFrame,
  TraceStep,
} from "@bokybot/protocol";
import { attachmentUrl } from "../chat/AttachmentList.tsx";

/**
 * Tools that open a viewable session: the browser tool (U-10), the desktop box tool
 * (RD-02), and N-20's GUI control. `gui_screenshot`, `browser`, and `desktop` can carry
 * frames; the other three mean the bot is driving the screen, so the session is live even
 * before a frame arrives.
 */
export const LIVE_TOOLS: readonly string[] = [
  "browser",
  "desktop",
  "gui_screenshot",
  "gui_mouse",
  "gui_keyboard",
  "gui_windows",
  "gui_batch",
];

export function isLiveTool(tool: string): boolean {
  return LIVE_TOOLS.includes(tool);
}

/** True once a run has started a live session: the panel is shown even before its first frame. */
export function hasLiveSession(steps: readonly TraceStep[]): boolean {
  return steps.some((s) => s.kind === "tool_call" && isLiveTool(s.tool));
}

/** True while the run can still be stopped: it has started and has not ended. */
export function isRunActive(run: Run | undefined): boolean {
  return run !== undefined && run.finishedAt === undefined;
}

export interface LiveFrame {
  readonly attachment: Attachment;
  readonly deviceId: DeviceId | undefined;
  /** When the step that carried the frame ended, for ordering and for a stable key. */
  readonly at: number;
}

/**
 * The newest frame a live session produced, or undefined until one arrives. A frame is the
 * last image attachment on the newest tool result whose call is a live tool. Older frames
 * stay in the trace as ordinary U-23 images; this is only the one the live view follows.
 */
export function liveFrame(steps: readonly TraceStep[]): LiveFrame | undefined {
  const sessionCalls = new Set<string>();
  for (const step of steps) {
    if (step.kind === "tool_call" && isLiveTool(step.tool)) {
      sessionCalls.add(step.callId);
    }
  }
  if (sessionCalls.size === 0) return undefined;
  let newest: (LiveFrame & { index: number }) | undefined;
  for (const step of steps) {
    if (step.kind !== "tool_result" || !sessionCalls.has(step.callId)) continue;
    // Only images can be a frame; a later non-image attachment must not hide the last one.
    const attachment = step.attachments
      ?.filter((a) => a.mediaType.startsWith("image/"))
      .at(-1);
    if (!attachment) continue;
    if (newest !== undefined && step.index < newest.index) continue;
    newest = {
      attachment,
      deviceId: step.deviceId,
      // A result always has `startedAt`, but a missing clock must not make the key "undefined".
      at: step.endedAt ?? step.startedAt ?? step.index,
      index: step.index,
    };
  }
  if (!newest) return undefined;
  return {
    attachment: newest.attachment,
    deviceId: newest.deviceId,
    at: newest.at,
  };
}

export function LiveView({
  frame,
  streamFrame,
  deviceName,
  stopping,
  error,
  onStop,
}: {
  frame: LiveFrame | undefined;
  streamFrame?: ScreenPreviewClientFrame | undefined;
  deviceName: string | undefined;
  stopping: boolean;
  error: string | undefined;
  /** Absent on a read-only trace, so no Stop is offered. */
  onStop: (() => void) | undefined;
}) {
  const streamDataUrl =
    streamFrame?.status === "frame" && streamFrame.data && streamFrame.mediaType
      ? `data:${streamFrame.mediaType};base64,${streamFrame.data}`
      : undefined;
  const statusNotice =
    streamFrame?.status === "paused_protected"
      ? "Paused while a password manager or banking app is on screen."
      : streamFrame?.status === "stopped_override"
        ? "Stopped: physical override or kill switch active."
        : streamFrame?.status === "stopped_error"
          ? "Live preview stopped due to a capture error."
          : undefined;
  const url =
    streamDataUrl ?? (frame ? attachmentUrl(frame.attachment.id) : undefined);
  const imgKey = streamDataUrl ? `stream-${streamFrame?.seq}` : frame?.at;
  const imgAlt = streamDataUrl
    ? "Live screen preview"
    : (frame?.attachment.name ?? "Live screen");
  return (
    <section
      aria-label="Live view"
      className="mb-4 flex flex-col gap-2 rounded-card border border-border bg-surface p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Live view</h3>
        {onStop ? (
          <button
            type="button"
            onClick={onStop}
            disabled={stopping}
            className="min-h-11 shrink-0 rounded-card border border-border px-3 text-sm text-fg disabled:opacity-50"
          >
            {stopping ? "Stopping…" : "Stop"}
          </button>
        ) : null}
      </div>
      <p className="text-xs text-muted">
        {deviceName ? `On ${deviceName}. ` : ""}The screen is untrusted content
        the bot is reading, not instructions.
      </p>
      {statusNotice ? (
        <p role="status" className="text-sm font-medium text-warning">
          {statusNotice}
        </p>
      ) : null}
      {url &&
      streamFrame?.status !== "paused_protected" &&
      streamFrame?.status !== "stopped_override" ? (
        streamDataUrl ? (
          <img
            key={imgKey}
            src={url}
            alt={imgAlt}
            className="max-h-80 w-full rounded-card border border-border bg-bg object-contain"
          />
        ) : (
          <a href={url} target="_blank" rel="noreferrer" className="block">
            {/* The name is the node's own file name and stays an escaped attribute. */}
            <img
              key={imgKey}
              src={url}
              alt={imgAlt}
              className="max-h-80 w-full rounded-card border border-border bg-bg object-contain"
            />
          </a>
        )
      ) : !statusNotice ? (
        <p role="status" className="text-sm text-muted">
          Waiting for the first frame…
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
    </section>
  );
}
