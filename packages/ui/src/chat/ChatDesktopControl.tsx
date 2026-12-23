/**
 * Persistent Desktop controls in the bot chat window header.
 *
 * Shows a monitor icon button alongside New chat, Restart, Brain, and More:
 * - Unmistakable live active indicator (glowing green dot + highlighted state) when a
 *   desktop is running on one of this bot's eligible devices.
 * - Tapping opens a compact popover with:
 *   - When running: "Open Desktop" and "Turn Off Desktop".
 *   - When not running: "Turn on desktop" (with live progress while downloading/starting).
 * - Multi-device setups show a clean device selector at the top of the popover without
 *   cluttering the single-device default.
 */
import { DesktopOpenError, openDesktop } from "@bokybot/client";
import {
  type Bot,
  type DesktopBoxId,
  type DesktopDeviceView,
  type Device,
  type DeviceId,
  ErrorCode,
  type UserId,
} from "@bokybot/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  OpenDesktopBoxFn,
  OpenDesktopWindowFn,
} from "./DesktopLinkList.tsx";
import {
  DESKTOP_NO_RUNTIME_TEXT,
  DESKTOP_UNSUPPORTED_TEXT,
  type DesktopTarget,
  desktopStateText,
  FIRST_PULL_NOTE,
  selectBotDesktopTargets,
  summarizeDesktopTargets,
} from "./desktop-control.ts";

const defaultOpenWindow: OpenDesktopWindowFn = (url) =>
  window.open(url, "_blank", "noopener,noreferrer");

const NEEDS_ACCOUNT = "Sign in with your account to open the desktop.";
const START_FAILED = "Couldn’t turn on the desktop. Try again.";
const STOP_FAILED = "Couldn’t turn off the desktop. Try again.";
const OPEN_FAILED = "Couldn’t open the desktop right now. Try again.";

/** 16x16 desktop monitor icon matching HeaderButton's stroke weight and geometry. */
const MONITOR_ICON = (
  <>
    <rect x="2" y="2.5" width="12" height="8.5" rx="1.5" />
    <path d="M5.5 13.5h5" />
    <path d="M8 11v2.5" />
  </>
);

function statusBadge(
  target: DesktopTarget,
  pendingAction: "starting" | "stopping" | undefined,
): { label: string; tone: string } {
  if (pendingAction === "stopping") {
    return { label: "Turning off…", tone: "bg-surface-2 text-muted" };
  }
  if (pendingAction === "starting" && target.status !== "running") {
    return {
      label:
        target.box &&
        (target.status === "pulling" || target.status === "starting")
          ? desktopStateText(target.box)
          : "Starting…",
      tone: "bg-accent/15 text-accent",
    };
  }
  switch (target.status) {
    case "running":
      return { label: "Running", tone: "bg-ok/15 text-ok" };
    case "pulling":
    case "starting":
      return {
        label: target.box ? desktopStateText(target.box) : "Starting…",
        tone: "bg-accent/15 text-accent",
      };
    case "checking":
      return { label: "Checking…", tone: "bg-surface-2 text-muted" };
    case "error":
      return { label: "Needs attention", tone: "bg-danger/15 text-danger" };
    case "no_runtime":
    case "unsupported":
      return { label: "Unavailable", tone: "bg-surface-2 text-muted" };
    default:
      return { label: "Off", tone: "bg-surface-2 text-muted" };
  }
}

export interface ChatDesktopControlProps {
  bot: Bot;
  me: UserId | undefined;
  devices: readonly Device[];
  desktops: Readonly<Record<string, DesktopDeviceView>>;
  onStart: (deviceId: DeviceId) => Promise<void>;
  onStop: (deviceId: DeviceId, boxId: DesktopBoxId) => Promise<void>;
  onRefresh?: ((deviceId: DeviceId) => Promise<void>) | undefined;
  openBox?: OpenDesktopBoxFn | undefined;
  openWindow?: OpenDesktopWindowFn | undefined;
  /** Conversation or draft key; switching chats closes the popover cleanly. */
  resetKey?: string | undefined;
  /** Starts the popover open (used in tests and visual proofs). */
  initialOpen?: boolean | undefined;
}

export function ChatDesktopControl({
  bot,
  me,
  devices,
  desktops,
  onStart,
  onStop,
  onRefresh,
  openBox = openDesktop,
  openWindow = defaultOpenWindow,
  resetKey,
  initialOpen = false,
}: ChatDesktopControlProps) {
  const targets = useMemo(
    () => selectBotDesktopTargets({ bot, me, devices, desktops }),
    [bot, me, devices, desktops],
  );
  const summary = useMemo(() => summarizeDesktopTargets(targets), [targets]);

  const [open, setOpen] = useState(initialOpen);
  const [pickedDeviceId, setPickedDeviceId] = useState<DeviceId | undefined>(
    undefined,
  );
  const [busy, setBusy] = useState<
    | { deviceId: DeviceId; kind: "starting" | "stopping" | "opening" }
    | undefined
  >(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [fallbackUrl, setFallbackUrl] = useState<string | undefined>(undefined);

  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const busyRef = useRef(false);

  // Switching conversations or bots closes the popover and clears transient errors.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentionally reset on chat switch
  useEffect(() => {
    setOpen(initialOpen);
    setPickedDeviceId(undefined);
    setError(undefined);
    setFallbackUrl(undefined);
  }, [resetKey, bot.id]);

  // Close on outside click or Escape, returning focus to the trigger button.
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      if (containerRef.current?.contains(event.target as Node)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (targets.length === 0) return null;

  const activeTarget =
    (pickedDeviceId !== undefined
      ? targets.find((t) => t.device.id === pickedDeviceId)
      : undefined) ?? targets[0];

  if (!activeTarget) return null;

  const isMulti = targets.length > 1;
  const activeBusy =
    busy?.deviceId === activeTarget.device.id ? busy.kind : undefined;
  const isActionPending = busy !== undefined;
  const isStartingNow =
    activeTarget.status === "pulling" ||
    activeTarget.status === "starting" ||
    activeBusy === "starting";
  const badge = statusBadge(
    activeTarget,
    activeBusy === "starting" || activeBusy === "stopping"
      ? activeBusy
      : undefined,
  );

  const triggerLabel = summary.hasRunning
    ? summary.runningCount > 1
      ? `Desktop (${summary.runningCount} running)`
      : "Desktop (running)"
    : summary.hasSettling
      ? "Desktop (starting)"
      : "Desktop";

  const triggerTitle = summary.hasRunning
    ? "Desktop running — Open Desktop or Turn Off Desktop"
    : summary.hasSettling
      ? "Desktop starting…"
      : "Turn on desktop";

  const toggleOpen = () => {
    setError(undefined);
    setFallbackUrl(undefined);
    setOpen((prev) => {
      const next = !prev;
      if (next && activeTarget.status === "checking" && onRefresh) {
        void onRefresh(activeTarget.device.id).catch(() => undefined);
      }
      return next;
    });
  };

  const handleOpenDesktop = async () => {
    const box = activeTarget.box;
    if (!box || busyRef.current) return;
    busyRef.current = true;
    setBusy({ deviceId: activeTarget.device.id, kind: "opening" });
    setError(undefined);
    setFallbackUrl(undefined);
    try {
      const { url } = await openBox({
        deviceId: activeTarget.device.id,
        boxId: box.id,
      });
      const tab = openWindow(url);
      if (!tab) {
        setFallbackUrl(url);
      } else {
        setOpen(false);
      }
    } catch (err) {
      if (err instanceof DesktopOpenError) {
        setError(
          err.code === "signed_out"
            ? NEEDS_ACCOUNT
            : err.message.length <= 200
              ? err.message
              : OPEN_FAILED,
        );
      } else {
        setError(OPEN_FAILED);
      }
    } finally {
      busyRef.current = false;
      setBusy(undefined);
    }
  };

  const handleTurnOn = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy({ deviceId: activeTarget.device.id, kind: "starting" });
    setError(undefined);
    setFallbackUrl(undefined);
    try {
      await onStart(activeTarget.device.id);
    } catch (err) {
      if (
        (err as { code?: number } | undefined)?.code ===
        ErrorCode.MethodNotFound
      ) {
        setError(DESKTOP_UNSUPPORTED_TEXT);
      } else {
        setError(START_FAILED);
      }
    } finally {
      busyRef.current = false;
      setBusy(undefined);
    }
  };

  const handleTurnOff = async () => {
    const box = activeTarget.box;
    if (!box || busyRef.current) return;
    busyRef.current = true;
    setBusy({ deviceId: activeTarget.device.id, kind: "stopping" });
    setError(undefined);
    setFallbackUrl(undefined);
    try {
      await onStop(activeTarget.device.id, box.id);
    } catch {
      setError(STOP_FAILED);
    } finally {
      busyRef.current = false;
      setBusy(undefined);
    }
  };

  const triggerTone = summary.hasRunning
    ? "border-ok/40 bg-ok/10 text-ok hover:bg-ok/15 @md/chathead:border-ok/60 @md/chathead:bg-ok/10 @md/chathead:hover:border-ok"
    : summary.hasSettling
      ? "border-transparent bg-transparent text-accent hover:bg-surface-2 @md/chathead:border-accent/60 @md/chathead:bg-surface @md/chathead:shadow-sm @md/chathead:hover:border-accent"
      : "border-transparent bg-transparent hover:bg-surface-2 @md/chathead:border-border @md/chathead:bg-surface @md/chathead:shadow-sm @md/chathead:hover:border-accent";

  return (
    <div ref={containerRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        data-testid="chat-desktop-button"
        data-desktop-state={
          summary.hasRunning
            ? "running"
            : summary.hasSettling
              ? "starting"
              : "idle"
        }
        title={triggerTitle}
        aria-label={triggerLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={toggleOpen}
        className={`chat-header-btn flex min-h-11 min-w-11 md:min-h-9 md:min-w-9 shrink-0 items-center justify-center gap-1.5 rounded-card border px-2 text-sm shadow-none transition-colors active:translate-y-px active:shadow-none @2xl/chathead:px-2.5 ${triggerTone}`}
      >
        <span className="relative inline-flex shrink-0 items-center justify-center">
          <svg
            viewBox="0 0 16 16"
            aria-hidden="true"
            className="size-4 shrink-0"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            {MONITOR_ICON}
          </svg>
          {summary.hasRunning ? (
            <span
              aria-hidden="true"
              data-testid="chat-desktop-live-dot"
              className="live-dot absolute -right-1 -top-1 ring-2 ring-surface"
            />
          ) : summary.hasSettling ? (
            <span
              aria-hidden="true"
              data-testid="chat-desktop-starting-dot"
              className="absolute -right-1 -top-1 inline-block size-2 rounded-full bg-warning ring-2 ring-surface motion-safe:animate-pulse"
            />
          ) : null}
        </span>
        <span className="hidden @2xl/chathead:inline">Desktop</span>
      </button>

      {open ? (
        <div
          role="dialog"
          aria-label="Desktop controls"
          data-testid="chat-desktop-popover"
          className="fixed inset-x-3 top-[max(3.75rem,calc(env(safe-area-inset-top)+3.25rem))] z-30 flex max-h-[calc(100dvh-5rem)] flex-col gap-2.5 overflow-y-auto overscroll-contain rounded-card border border-border bg-surface p-3 text-fg shadow-lg md:absolute md:inset-x-auto md:right-0 md:top-full md:mt-1 md:w-72"
        >
          <div className="flex min-w-0 items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="text-sm font-semibold">Desktop</span>
              {!isMulti ? (
                <span
                  className="min-w-0 truncate text-xs text-muted"
                  dir="auto"
                >
                  · {activeTarget.device.name}
                </span>
              ) : null}
            </div>
            <span
              data-testid="chat-desktop-status"
              className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${badge.tone}`}
            >
              {badge.label}
            </span>
          </div>

          {isMulti ? (
            <fieldset className="m-0 flex flex-wrap gap-1.5 border-0 p-0">
              <legend className="sr-only">Choose device</legend>
              {targets.map((target) => {
                const selected = target.device.id === activeTarget.device.id;
                return (
                  <button
                    key={target.device.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => {
                      setPickedDeviceId(target.device.id);
                      setError(undefined);
                      setFallbackUrl(undefined);
                      if (target.status === "checking" && onRefresh) {
                        void onRefresh(target.device.id).catch(() => undefined);
                      }
                    }}
                    className={`flex min-h-11 max-w-full items-center gap-1.5 rounded-card border px-2.5 text-xs transition-colors ${
                      selected
                        ? "border-accent bg-surface-2 font-medium text-fg"
                        : "border-border bg-surface text-muted hover:bg-surface-2 hover:text-fg"
                    }`}
                  >
                    {target.status === "running" ? (
                      <>
                        <span
                          aria-hidden="true"
                          className="size-2 shrink-0 rounded-full bg-ok"
                        />
                        <span className="sr-only">Running on </span>
                      </>
                    ) : target.status === "pulling" ||
                      target.status === "starting" ? (
                      <span
                        aria-hidden="true"
                        className="size-2 shrink-0 rounded-full bg-warning motion-safe:animate-pulse"
                      />
                    ) : null}
                    <span className="min-w-0 truncate" dir="auto">
                      {target.device.name}
                    </span>
                  </button>
                );
              })}
            </fieldset>
          ) : null}

          {activeTarget.status === "running" && activeTarget.box ? (
            <div className="flex flex-col gap-2">
              <button
                type="button"
                disabled={isActionPending}
                onClick={() => void handleOpenDesktop()}
                className="flex min-h-11 w-full items-center justify-center rounded-card bg-accent px-3 text-sm font-medium text-accent-fg transition-opacity hover:opacity-95 disabled:opacity-50"
              >
                {activeBusy === "opening" ? "Opening…" : "Open Desktop"}
              </button>
              <button
                type="button"
                disabled={isActionPending}
                onClick={() => void handleTurnOff()}
                className="flex min-h-11 w-full items-center justify-center rounded-card border border-border bg-surface px-3 text-sm font-medium text-fg transition-colors hover:bg-surface-2 disabled:opacity-50"
              >
                {activeBusy === "stopping"
                  ? "Turning off…"
                  : "Turn Off Desktop"}
              </button>
            </div>
          ) : isStartingNow ? (
            <div className="flex flex-col gap-2" role="status">
              <p className="text-sm text-fg">
                {activeTarget.status === "pulling" && activeTarget.box
                  ? desktopStateText(activeTarget.box)
                  : "Starting desktop…"}
              </p>
              {activeTarget.status === "pulling" &&
              activeTarget.box?.progress !== undefined ? (
                <div
                  aria-hidden="true"
                  className="h-1.5 w-full overflow-hidden rounded-full bg-surface-2"
                >
                  <div
                    className="h-full rounded-full bg-accent transition-[width]"
                    style={{ width: `${activeTarget.box.progress}%` }}
                  />
                </div>
              ) : null}
              {activeTarget.status === "pulling" ||
              activeTarget.desktop?.boxes.length === 0 ? (
                <p className="text-xs text-muted">{FIRST_PULL_NOTE}</p>
              ) : null}
            </div>
          ) : activeTarget.status === "checking" ? (
            <p role="status" className="text-xs text-muted">
              Checking desktop status…
            </p>
          ) : activeTarget.status === "unsupported" ? (
            <p className="text-xs text-muted">{DESKTOP_UNSUPPORTED_TEXT}</p>
          ) : activeTarget.status === "no_runtime" ? (
            <p className="text-xs text-muted">{DESKTOP_NO_RUNTIME_TEXT}</p>
          ) : (
            <div className="flex flex-col gap-2">
              {activeTarget.status === "error" && activeTarget.box?.detail ? (
                <p className="text-xs text-danger">{activeTarget.box.detail}</p>
              ) : null}
              <button
                type="button"
                disabled={isActionPending}
                onClick={() => void handleTurnOn()}
                className="flex min-h-11 w-full items-center justify-center rounded-card bg-accent px-3 text-sm font-medium text-accent-fg transition-opacity hover:opacity-95 disabled:opacity-50"
              >
                Turn on desktop
              </button>
              {activeTarget.desktop?.boxes.length === 0 ||
              activeTarget.status === "error" ? (
                <p className="text-xs text-muted">{FIRST_PULL_NOTE}</p>
              ) : null}
            </div>
          )}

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
      ) : null}
    </div>
  );
}
