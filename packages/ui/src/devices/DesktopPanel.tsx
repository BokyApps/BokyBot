/**
 * RD-02: a device's desktop section in Settings → Devices.
 *
 * Presentational on purpose (like `DeviceSettings`): it takes the device's desktop side and
 * callbacks, so it renders and tests without a Hub. The container that reads the client
 * SDK and runs the cookie mint stays in `App.tsx`.
 *
 * Every string here is either fixed UI text or a `detail` the Hub built from a fixed
 * sentence; a box's state is one of the protocol's five values, never free text. A device
 * with no container runtime says so in one line with the one command to install one, which
 * is the whole point of not asking anyone to open a terminal.
 */
import type { DesktopBoxView, DesktopDeviceView } from "@bokybot/protocol";
import { DESKTOP_FIRST_PULL_MB, type DesktopBoxState } from "@bokybot/protocol";

/** How each state reads, in a person's words. */
export const DESKTOP_STATE_LABEL: Record<DesktopBoxState, string> = {
  pulling: "Downloading",
  starting: "Starting",
  running: "Running",
  stopped: "Stopped",
  error: "Needs attention",
};

/** "Downloading 42%" (or just "Downloading" when the runtime said no number). */
export function desktopStateText(box: DesktopBoxView): string {
  if (box.state === "pulling") {
    return box.progress === undefined
      ? DESKTOP_STATE_LABEL.pulling
      : `${DESKTOP_STATE_LABEL.pulling} ${box.progress}%`;
  }
  return DESKTOP_STATE_LABEL[box.state];
}

/** The size the first start downloads, in the words the card asks for. */
export const FIRST_PULL_NOTE = `The first start downloads about ${(DESKTOP_FIRST_PULL_MB / 1000).toFixed(1)} GB. The desktop keeps anything you sign in to, even after it stops.`;

/** RD-03: a node too old to have the desktop box says so in one sentence, not as a failure. */
export const DESKTOP_UNSUPPORTED_TEXT =
  "This device’s BokyBot is too old for a desktop box. Update BokyBot on this device, then try again.";

/** RD-03: no container runtime: one plain sentence with the one command to install one. */
export const DESKTOP_NO_RUNTIME_TEXT =
  "This device can’t run a desktop box: it has no Podman or Docker. Install one on it — on Linux, sudo apt install podman — and it will appear here.";

export interface DesktopPanelProps {
  /** The device's desktop side; undefined until `desktop.list` answers. */
  desktop: DesktopDeviceView | undefined;
  busy?: boolean;
  /** One fixed status line from the container; never Hub error text. */
  message?: string;
  onRefresh: () => void;
  onStart: () => void;
  onStop: (box: DesktopBoxView) => void;
  onDelete: (box: DesktopBoxView) => void;
  onOpen: (box: DesktopBoxView) => void;
}

const button =
  "min-h-11 rounded-card border border-border px-3 py-1 text-sm disabled:opacity-50";

export function DesktopPanel({
  desktop,
  busy,
  message,
  onRefresh,
  onStart,
  onStop,
  onDelete,
  onOpen,
}: DesktopPanelProps) {
  const offline = desktop !== undefined && !desktop.online;
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="font-medium">Desktop</h3>
        <button
          type="button"
          className={button}
          disabled={busy === true}
          onClick={onRefresh}
        >
          Refresh
        </button>
      </div>

      {message ? (
        <p role="status" className="text-sm">
          {message}
        </p>
      ) : null}

      {desktop === undefined ? (
        <p className="text-sm text-muted">Checking what this device can run…</p>
      ) : desktop.supported === false ? (
        <p className="text-sm text-muted">{DESKTOP_UNSUPPORTED_TEXT}</p>
      ) : desktop.runtime === null ? (
        <p className="text-sm text-muted">{DESKTOP_NO_RUNTIME_TEXT}</p>
      ) : (
        <>
          <p className="text-sm text-muted">
            A desktop box is a small Linux desktop in a container on this
            device. Open it in its own tab to finish a CAPTCHA or a sign-in
            yourself, or let a bot work it.
          </p>
          {offline ? (
            <p className="text-sm text-muted">
              This device is offline. These controls work when it&rsquo;s back.
            </p>
          ) : null}
          {desktop.boxes.length === 0 ? (
            <>
              <p className="text-sm text-muted">{FIRST_PULL_NOTE}</p>
              <button
                type="button"
                className={`${button} self-start`}
                disabled={busy === true || offline}
                onClick={onStart}
              >
                Start desktop
              </button>
            </>
          ) : (
            <ul className="flex flex-col gap-2">
              {desktop.boxes.map((box) => {
                const running = box.state === "running";
                const settling =
                  box.state === "pulling" || box.state === "starting";
                return (
                  <li
                    key={box.id}
                    className="flex flex-col gap-2 rounded-card border border-border bg-surface-2 p-3"
                  >
                    <div className="flex items-baseline justify-between gap-3">
                      <span className="min-w-0 truncate" dir="auto">
                        {box.name}
                      </span>
                      <span className="shrink-0 text-sm text-muted">
                        {desktopStateText(box)}
                      </span>
                    </div>
                    {box.detail ? (
                      <p className="text-sm text-muted">{box.detail}</p>
                    ) : null}
                    {box.state === "error" ? (
                      <p className="text-sm text-muted">{FIRST_PULL_NOTE}</p>
                    ) : null}
                    <div className="flex flex-wrap gap-2">
                      {running ? (
                        <button
                          type="button"
                          className={button}
                          disabled={busy === true}
                          onClick={() => onOpen(box)}
                        >
                          Open desktop
                        </button>
                      ) : settling ? null : (
                        // Nothing to retry while it downloads or starts: no greyed
                        // "Try again" beside the progress.
                        <button
                          type="button"
                          className={button}
                          disabled={busy === true || offline}
                          onClick={onStart}
                        >
                          {box.state === "stopped" ? "Start" : "Try again"}
                        </button>
                      )}
                      <button
                        type="button"
                        className={button}
                        disabled={busy === true || !running}
                        onClick={() => onStop(box)}
                      >
                        Stop
                      </button>
                      <button
                        type="button"
                        className={`${button} text-danger`}
                        disabled={busy === true || settling}
                        onClick={() => onDelete(box)}
                      >
                        Delete
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
