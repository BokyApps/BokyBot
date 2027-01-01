/**
 * Direct one-tap "Open desktop (<device>)" action cards rendered inside an assistant
 * chat message (and delivered background task completion reports) whenever a run starts
 * or opens a running desktop box.
 *
 * Non-blocking (unlike `DesktopHelpCard` / `ask_person`): tapping mints a short-lived,
 * owner-scoped `HttpOnly` cookie via `POST /desktop/session` and opens the box in a new
 * tab (or surfaces a direct link if a mobile browser blocks `window.open` after await).
 */
import { DesktopOpenError, openDesktop } from "@bokybot/client";
import type { Device, MessageDesktop } from "@bokybot/protocol";
import { useState } from "react";
import { visible } from "../shared/text.ts";

export type OpenDesktopBoxFn = (ref: {
  deviceId?: MessageDesktop["deviceId"];
  boxId: MessageDesktop["boxId"];
}) => Promise<{ url: string }>;

export type OpenDesktopWindowFn = (url: string) => Window | null;

const defaultOpenWindow: OpenDesktopWindowFn = (url) =>
  window.open(url, "_blank", "noopener,noreferrer");

function DesktopLinkCard({
  desktop,
  device,
  openBox,
  openWindow,
}: {
  desktop: MessageDesktop;
  device: Device | undefined;
  openBox: OpenDesktopBoxFn;
  openWindow: OpenDesktopWindowFn;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [fallbackUrl, setFallbackUrl] = useState<string | undefined>();

  const isSandbox = desktop.sandbox === true;
  const rawName = isSandbox ? undefined : (device?.name ?? desktop.deviceName);
  const label = rawName ? visible(rawName).trim() : "";
  const heading = isSandbox
    ? "Sandbox desktop"
    : label
      ? `Desktop on ${label}`
      : "Desktop";
  const buttonText = isSandbox
    ? "Open sandbox desktop"
    : label
      ? `Open desktop (${label})`
      : "Open desktop";
  const offline =
    !isSandbox && device !== undefined && device.status !== "online";

  const handleOpen = async () => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    setFallbackUrl(undefined);
    try {
      const { url } = await openBox({
        ...(desktop.deviceId !== undefined
          ? { deviceId: desktop.deviceId }
          : {}),
        boxId: desktop.boxId,
      });
      const tab = openWindow(url);
      if (!tab) {
        setFallbackUrl(url);
      }
    } catch (err) {
      if (err instanceof DesktopOpenError && err.message.length <= 200) {
        setError(err.message);
      } else {
        setError("Could not open the desktop right now.");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-testid="message-desktop-card"
      className="flex min-w-0 max-w-full flex-col gap-1.5 rounded-card border border-border bg-surface-2 px-3 py-2 text-fg"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span aria-hidden="true" className="text-lg leading-none">
            🖥️
          </span>
          <div className="min-w-0">
            <div className="truncate text-sm font-medium" dir="auto">
              {heading}
            </div>
            <div className="text-xs text-muted">
              {offline ? "Device offline" : "Opens in a new tab"}
            </div>
          </div>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleOpen()}
          className="flex min-h-11 shrink-0 cursor-pointer items-center rounded-card border border-accent bg-surface px-3 text-sm font-medium text-accent disabled:opacity-50"
        >
          {busy ? "Opening…" : buttonText}
        </button>
      </div>
      {fallbackUrl ? (
        <p role="status" className="text-xs text-muted">
          Browser blocked the new tab —{" "}
          <a
            href={fallbackUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-accent underline"
          >
            tap here to open desktop
          </a>
          .
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function DesktopLinkList({
  desktops,
  devices,
  openBox = openDesktop,
  openWindow = defaultOpenWindow,
}: {
  desktops: readonly MessageDesktop[];
  devices: readonly Device[];
  /** Injectable cookie-mint helper for tests. */
  openBox?: OpenDesktopBoxFn | undefined;
  /** Injectable `window.open` helper for tests. */
  openWindow?: OpenDesktopWindowFn | undefined;
}) {
  if (desktops.length === 0) return null;
  const byId = new Map(devices.map((d) => [d.id, d]));
  return (
    <ul aria-label="Desktops" className="flex max-w-full flex-col gap-2">
      {desktops.map((desktop) => (
        <li
          key={`${desktop.deviceId ?? "sandbox"}:${desktop.boxId}`}
          className="min-w-0 max-w-full"
        >
          <DesktopLinkCard
            desktop={desktop}
            device={
              desktop.deviceId !== undefined
                ? byId.get(desktop.deviceId)
                : undefined
            }
            openBox={openBox}
            openWindow={openWindow}
          />
        </li>
      ))}
    </ul>
  );
}
