import { useEffect, useId, useMemo, useRef, useState } from "react";
import { safeStorage, type TokenStorage } from "../shared/hub-config.ts";
import { useDesktopBridge } from "./desktop-bridge.ts";

export function desktopNodePromptDismissKey(hubKey: string): string {
  return `boky.desktopNodePromptDismissed:${hubKey}`;
}

function readDismissed(storage: TokenStorage, hubKey: string): boolean {
  if (!hubKey) return false;
  try {
    return storage.getItem(desktopNodePromptDismissKey(hubKey)) === "1";
  } catch {
    return false;
  }
}

function writeDismissed(storage: TokenStorage, hubKey: string): void {
  if (!hubKey) return;
  try {
    storage.setItem(desktopNodePromptDismissKey(hubKey), "1");
  } catch {
    // Storage may refuse writes in restricted contexts; local state still hides it.
  }
}

function NodeIcon({ spin = false }: { spin?: boolean }) {
  return (
    <svg
      aria-hidden="true"
      className={`size-4 shrink-0 ${spin ? "animate-spin" : ""}`}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {spin ? (
        <path d="M14 8a6 6 0 1 1-1.76-4.24" />
      ) : (
        <>
          <rect x="2" y="2.5" width="12" height="8.5" rx="1.5" />
          <path d="M5.5 13.5h5" />
          <path d="M8 11v2.5" />
        </>
      )}
    </svg>
  );
}

/**
 * Sidebar prompt encouraging desktop app users to add this computer as a
 * control node when its local node is not installed yet (or showing live
 * progress while installing). Renders nothing in plain browsers.
 */
export function DesktopNodePrompt({
  rail,
  storage,
}: {
  rail: boolean;
  storage?: TokenStorage | undefined;
}) {
  const desktop = useDesktopBridge();
  const resolvedStorage = useMemo(
    () => storage ?? safeStorage(() => localStorage),
    [storage],
  );
  const hubKey = desktop
    ? desktop.status.hubOrigin || desktop.status.hubId
    : "";

  const [dismissState, setDismissState] = useState<{
    key: string;
    storage: TokenStorage;
    value: boolean;
  } | null>(null);

  useEffect(() => {
    if (!hubKey) return;
    setDismissState({
      key: hubKey,
      storage: resolvedStorage,
      value: readDismissed(resolvedStorage, hubKey),
    });
  }, [hubKey, resolvedStorage]);

  const dismissed =
    hubKey === ""
      ? false
      : dismissState !== null &&
          dismissState.key === hubKey &&
          dismissState.storage === resolvedStorage
        ? dismissState.value
        : readDismissed(resolvedStorage, hubKey);

  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();

  const state = desktop?.status.node.state;
  const installing = state === "installing";
  // In Local Hub mode, the bundled node connects silently in the background — don't flash
  // an "Add this computer as a control node?" sidebar prompt while it auto-enrolls.
  const silentLocalConnect = desktop?.status.mode === "local" && installing;
  const visible =
    desktop !== null &&
    !silentLocalConnect &&
    (installing || (state === "not_installed" && !dismissed));

  useEffect(() => {
    if (!visible || !rail) {
      setOpen(false);
    }
  }, [visible, rail]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    const onDown = (e: MouseEvent) => {
      const node = e.target as Node | null;
      if (
        node &&
        !popoverRef.current?.contains(node) &&
        !buttonRef.current?.contains(node)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, [open]);

  if (!visible || desktop === null) return null;

  const dismiss = () => {
    writeDismissed(resolvedStorage, hubKey);
    setDismissState({
      key: hubKey,
      storage: resolvedStorage,
      value: true,
    });
    setOpen(false);
  };

  if (rail) {
    return (
      <div className="relative">
        <button
          ref={buttonRef}
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-label={
            installing ? "Installing control node…" : "Control node setup"
          }
          aria-expanded={open}
          aria-controls={popoverId}
          title={
            installing
              ? "Installing control node…"
              : "Add this computer as a control node?"
          }
          className="flex min-h-9 w-full items-center justify-center rounded-card border border-accent/40 bg-accent/10 px-2 text-xs font-medium text-accent hover:bg-accent/15"
        >
          <NodeIcon spin={installing} />
        </button>

        {open ? (
          <div
            ref={popoverRef}
            id={popoverId}
            role="dialog"
            aria-label="Control node setup"
            className="absolute bottom-full left-0 z-50 mb-2 w-64 rounded-card border border-border bg-surface p-3 text-xs text-fg shadow-lg"
          >
            <p className="font-medium text-fg">
              Add this computer as a control node?
            </p>
            {installing ? (
              <>
                <p role="status" className="mt-1.5 text-accent">
                  Installing control node…
                </p>
                <button
                  type="button"
                  disabled
                  className="mt-2 min-h-9 w-full rounded-card bg-accent px-2.5 py-1.5 text-xs font-medium text-accent-fg disabled:opacity-60"
                >
                  Installing…
                </button>
              </>
            ) : (
              <div className="mt-2.5 flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    desktop.trigger("node.install");
                  }}
                  className="min-h-9 flex-1 rounded-card bg-accent px-2.5 py-1.5 text-xs font-medium text-accent-fg"
                >
                  Install control node
                </button>
                <button
                  type="button"
                  onClick={dismiss}
                  className="min-h-9 rounded-card border border-border px-2.5 py-1.5 text-xs text-muted hover:text-fg"
                >
                  Dismiss
                </button>
              </div>
            )}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <section
      aria-label="Control node setup"
      className="rounded-card border border-border bg-surface-2/60 p-2.5 text-xs"
    >
      <div className="flex items-start justify-between gap-2">
        <p className="font-medium text-fg">
          Add this computer as a control node?
        </p>
        {installing ? null : (
          <button
            type="button"
            aria-label="Dismiss control node prompt"
            title="Dismiss"
            onClick={dismiss}
            className="-mt-0.5 -mr-0.5 flex size-6 shrink-0 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-fg"
          >
            <span aria-hidden="true">×</span>
          </button>
        )}
      </div>
      {installing ? (
        <>
          <p role="status" className="mt-1.5 text-accent">
            Installing control node…
          </p>
          <button
            type="button"
            disabled
            className="mt-2 min-h-9 w-full rounded-card bg-accent px-2.5 py-1.5 text-xs font-medium text-accent-fg disabled:opacity-60"
          >
            Installing…
          </button>
        </>
      ) : (
        <button
          type="button"
          onClick={() => {
            desktop.trigger("node.install");
          }}
          className="mt-2 min-h-9 w-full rounded-card bg-accent px-2.5 py-1.5 text-xs font-medium text-accent-fg"
        >
          Install control node
        </button>
      )}
    </section>
  );
}
