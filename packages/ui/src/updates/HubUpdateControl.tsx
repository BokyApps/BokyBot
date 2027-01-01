import type { ConnectionState, HubClient } from "@bokybot/client";
import {
  type HubUpdateStatus,
  shouldNotifyInAppForUpdate,
} from "@bokybot/protocol";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { needsReauth } from "../onboarding/onboarding.ts";
import { Reauth } from "../settings/AccountPanel.tsx";
import type { AuthApi } from "../settings/auth-api.ts";
import type { ShellAuth } from "../shell/types.ts";
import {
  consumeSoftwareUpdatesScroll,
  fetchHubUpdateStatus,
  SOFTWARE_UPDATES_SCROLL_EVENT,
  SOFTWARE_UPDATES_SECTION_ID,
} from "./HubVersionIndicator.tsx";
import {
  deriveDisplayProgress,
  UpdateProgressBar,
} from "./UpdateProgressBar.tsx";

const NOOP_UNSUB = () => {};

function subscribeStoreStatus(client: HubClient, listener: () => void) {
  const store = (client as { store?: HubClient["store"] }).store;
  if (!store || typeof store.subscribe !== "function") return NOOP_UNSUB;
  return store.subscribe(listener);
}

function readStoreStatus(client: HubClient): HubUpdateStatus | undefined {
  const store = (client as { store?: HubClient["store"] }).store;
  if (!store || typeof store.getState !== "function") return undefined;
  return store.getState().hubUpdate;
}

function subscribeConnState(client: HubClient, listener: () => void) {
  if (typeof client.subscribeConnection !== "function") return NOOP_UNSUB;
  return client.subscribeConnection(listener);
}

function readConnState(client: HubClient): ConnectionState | "unknown" {
  return typeof client.state === "string" ? client.state : "unknown";
}

async function callUpdateRpc<T>(
  client: HubClient,
  method:
    | "hub.update.status"
    | "hub.update.check"
    | "hub.update.apply"
    | "hub.update.dismiss",
  params: Record<string, unknown> = {},
): Promise<T | null> {
  if (method === "hub.update.status") {
    if (typeof client.hubUpdateStatus === "function") {
      return (await client.hubUpdateStatus()) as T;
    }
  } else if (method === "hub.update.check") {
    if (typeof client.hubUpdateCheck === "function") {
      return (await client.hubUpdateCheck()) as T;
    }
  } else if (method === "hub.update.apply") {
    if (typeof client.hubUpdateApply === "function") {
      return (await client.hubUpdateApply(params as { version?: string })) as T;
    }
  } else if (method === "hub.update.dismiss") {
    if (typeof client.hubUpdateDismiss === "function") {
      return (await client.hubUpdateDismiss(
        params as { version?: string },
      )) as T;
    }
  }
  if (typeof client.request === "function") {
    return (await client.request(method, params as never)) as T;
  }
  return null;
}

export function updateTargetLabel(
  status: HubUpdateStatus | undefined,
): string | null {
  if (!status) return null;
  if (status.latestVersion) return status.latestVersion;
  if (status.latestCommit) return status.latestCommit.slice(0, 7);
  return null;
}

export function isUpdateDismissed(
  status: HubUpdateStatus | undefined,
): boolean {
  if (!status) return false;
  const target = updateTargetLabel(status);
  if (!target || !status.dismissedVersion) return false;
  return status.dismissedVersion === target;
}

/**
 * True when an available update should surface passive in-app reminders
 * (sidebar button, badge, auto-open dialog). False for `a`-only maintenance
 * updates, which remain discoverable and installable via Settings -> Updates.
 */
export function shouldShowUpdateReminder(
  status: HubUpdateStatus | undefined,
): boolean {
  return shouldNotifyInAppForUpdate(status);
}

/**
 * True when an update is available to install manually, but passive in-app
 * reminders are suppressed (an `a`-level maintenance update).
 */
export function isOptionalMaintenanceUpdate(
  status: HubUpdateStatus | undefined,
): boolean {
  return Boolean(
    status &&
      status.state === "available" &&
      !shouldNotifyInAppForUpdate(status),
  );
}

function defaultReload(): void {
  if (
    typeof window !== "undefined" &&
    typeof window.location?.reload === "function"
  ) {
    window.location.reload();
  }
}

export function useHubUpdate(
  client: HubClient,
  isOwner: boolean,
  auth?: ShellAuth | undefined,
  onReload?: (() => void) | undefined,
) {
  const getStoreStatus = useCallback(() => readStoreStatus(client), [client]);
  const storeStatus = useSyncExternalStore(
    useCallback((cb) => subscribeStoreStatus(client, cb), [client]),
    getStoreStatus,
    getStoreStatus,
  );
  const getConnState = useCallback(() => readConnState(client), [client]);
  const connState = useSyncExternalStore(
    useCallback((cb) => subscribeConnState(client, cb), [client]),
    getConnState,
    getConnState,
  );

  const [status, setStatus] = useState<HubUpdateStatus | undefined>(
    () => storeStatus,
  );
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const [reauthPending, setReauthPending] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [wasUpdating, setWasUpdating] = useState(false);
  const [sawDisconnect, setSawDisconnect] = useState(false);
  const [reconnectNudge, setReconnectNudge] = useState(0);
  const [floor, setFloor] = useState<{
    requestId: string | null;
    percent: number;
  }>({ requestId: null, percent: 0 });

  const wasUpdatingRef = useRef(false);
  const sawDisconnectRef = useRef(false);
  const preUpdateBuildRef = useRef<string | null>(null);
  const reloadedRef = useRef(false);

  // When a live `hub.update.changed` event arrives, sync local mirror & clear stale errors.
  useEffect(() => {
    if (!storeStatus) return;
    setStatus(storeStatus);
    if (
      storeStatus.state === "applying" ||
      storeStatus.state === "restarting"
    ) {
      setActionError(undefined);
    }
  }, [storeStatus]);

  const refresh = useCallback(async () => {
    if (!isOwner) return;
    try {
      const next = await fetchHubUpdateStatus(client);
      if (next) setStatus(next);
    } catch {
      // Older Hub or transient network error: stay silent.
    }
  }, [client, isOwner]);

  // Refresh whenever the owner is live (initial connect and reconnect after restart).
  useEffect(() => {
    if (!isOwner) return;
    if (connState === "live" || connState === "unknown") {
      void refresh();
    }
  }, [isOwner, connState, refresh]);

  // Track active update transitions and trigger clean page reload once updated Hub returns.
  const currentBuildId =
    status?.currentCommit ?? status?.currentVersion ?? "__unknown__";
  const buildChanged =
    wasUpdating &&
    preUpdateBuildRef.current !== null &&
    currentBuildId !== preUpdateBuildRef.current &&
    status?.state !== "applying" &&
    status?.state !== "restarting";

  useEffect(() => {
    const buildId =
      status?.currentCommit ?? status?.currentVersion ?? "__unknown__";
    if (status?.state === "applying" || status?.state === "restarting") {
      wasUpdatingRef.current = true;
      setWasUpdating(true);
      if (!preUpdateBuildRef.current) preUpdateBuildRef.current = buildId;
    }
    if (
      wasUpdatingRef.current &&
      (connState === "reconnecting" || connState === "syncing")
    ) {
      sawDisconnectRef.current = true;
      setSawDisconnect(true);
    }
    if (wasUpdatingRef.current && status?.state === "failed") {
      wasUpdatingRef.current = false;
      setWasUpdating(false);
      sawDisconnectRef.current = false;
      setSawDisconnect(false);
      preUpdateBuildRef.current = null;
      setFloor({ requestId: null, percent: 0 });
      setReconnectNudge(0);
      return;
    }
    if (!wasUpdatingRef.current || reloadedRef.current || !status) return;

    const finishedUpdated = status.state === "updated";
    const reconnectedIdle =
      connState === "live" &&
      sawDisconnectRef.current &&
      status.state !== "applying" &&
      status.state !== "restarting";
    const didBuildChange =
      preUpdateBuildRef.current !== null &&
      buildId !== preUpdateBuildRef.current &&
      status.state !== "applying" &&
      status.state !== "restarting";

    if (finishedUpdated || reconnectedIdle || didBuildChange) {
      reloadedRef.current = true;
      setReloading(true);
      return;
    }

    // If an update expired or aborted back to idle/available/checking without disconnecting
    // or changing builds, clear active tracking so the owner isn't falsely shown 100%.
    if (
      connState === "live" &&
      status.state !== "applying" &&
      status.state !== "restarting"
    ) {
      wasUpdatingRef.current = false;
      setWasUpdating(false);
      sawDisconnectRef.current = false;
      setSawDisconnect(false);
      preUpdateBuildRef.current = null;
      setFloor({ requestId: null, percent: 0 });
      setReconnectNudge(0);
    }
  }, [status, connState]);

  // Smoothly keep progress alive during Hub container restart/reconnect (capped at 97%).
  const isRestartingOrReconnecting =
    !reloading &&
    (status?.state === "restarting" ||
      (wasUpdating &&
        (connState === "reconnecting" || connState === "syncing")));

  useEffect(() => {
    if (!isRestartingOrReconnecting) return;
    const id = setInterval(() => {
      setReconnectNudge((n) => (n < 9 ? n + 1 : n));
    }, 1500);
    return () => clearInterval(id);
  }, [isRestartingOrReconnecting]);

  // Synchronously key floor to the active requestId so a new update never flashes stale %.
  const activeReqId = status?.requestId ?? null;
  const effectiveFloorPercent =
    activeReqId !== null && floor.requestId !== activeReqId ? 0 : floor.percent;

  const displayProgress = deriveDisplayProgress({
    status,
    connState,
    reloading,
    wasUpdating,
    sawDisconnect,
    buildChanged,
    reconnectNudge,
    floorPercent: effectiveFloorPercent,
  });

  // Maintain monotonic client-side high-water mark so visual progress never moves backwards.
  useEffect(() => {
    const active =
      reloading ||
      displayProgress.complete ||
      status?.state === "applying" ||
      status?.state === "restarting" ||
      status?.state === "updated" ||
      isRestartingOrReconnecting;
    if (!active) {
      if (floor.percent !== 0 || floor.requestId !== null) {
        setFloor({ requestId: null, percent: 0 });
      }
      return;
    }
    if (
      displayProgress.percent > effectiveFloorPercent ||
      (activeReqId !== null && floor.requestId !== activeReqId)
    ) {
      setFloor({
        requestId: activeReqId ?? floor.requestId,
        percent: displayProgress.percent,
      });
    }
  }, [
    reloading,
    displayProgress.complete,
    status?.state,
    isRestartingOrReconnecting,
    displayProgress.percent,
    effectiveFloorPercent,
    activeReqId,
    floor.percent,
    floor.requestId,
  ]);

  useEffect(() => {
    if (!reloading) return;
    const timer = setTimeout(() => {
      (onReload ?? defaultReload)();
    }, 150);
    return () => clearTimeout(timer);
  }, [reloading, onReload]);

  const checkNow = useCallback(async () => {
    if (!isOwner || checking) return;
    setChecking(true);
    setActionError(undefined);
    try {
      const next = await callUpdateRpc<HubUpdateStatus>(
        client,
        "hub.update.check",
      );
      if (next) setStatus(next);
    } catch (e) {
      setActionError(
        e instanceof Error ? e.message : "Couldn't check for updates.",
      );
    } finally {
      setChecking(false);
    }
  }, [client, isOwner, checking]);

  const applyUpdate = useCallback(async () => {
    if (!isOwner || busy) return;
    setBusy(true);
    setActionError(undefined);
    try {
      const target = updateTargetLabel(status);
      const next = await callUpdateRpc<HubUpdateStatus>(
        client,
        "hub.update.apply",
        target ? { version: target } : {},
      );
      if (next) setStatus(next);
    } catch (e) {
      if (needsReauth(e)) {
        if (auth) {
          setReauthPending(true);
        } else {
          setActionError(
            "Confirm it's you in Settings first to apply an update.",
          );
        }
      } else {
        setActionError(
          e instanceof Error ? e.message : "Could not start update.",
        );
      }
    } finally {
      setBusy(false);
    }
  }, [isOwner, busy, status, client, auth]);

  const dismiss = useCallback(async () => {
    if (!isOwner) return;
    const target = updateTargetLabel(status);
    try {
      const next = await callUpdateRpc<HubUpdateStatus>(
        client,
        "hub.update.dismiss",
        target ? { version: target } : {},
      );
      if (next) setStatus(next);
    } catch {
      // Non-fatal: still closes the prompt locally.
    }
  }, [client, isOwner, status]);

  const completeReauth = useCallback(
    async (ok: boolean) => {
      setReauthPending(false);
      if (ok) await applyUpdate();
    },
    [applyUpdate],
  );

  return {
    status,
    connState,
    wasUpdating,
    displayProgress,
    busy,
    checking,
    actionError,
    reauthPending,
    reloading,
    checkNow,
    applyUpdate,
    dismiss,
    completeReauth,
  };
}

function UpdateIcon({ spin = false }: { spin?: boolean }) {
  return (
    <svg
      aria-hidden="true"
      className={`size-4 shrink-0 ${spin ? "animate-spin" : ""}`}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {spin ? (
        <path d="M14 8a6 6 0 1 1-1.76-4.24" />
      ) : (
        <>
          <path d="M8 11V3" />
          <path d="m4.5 6.5 3.5-3.5 3.5 3.5" />
          <path d="M3 13h10" />
        </>
      )}
    </svg>
  );
}

/**
 * Compact update trigger + prompt in the sidebar footer for the Hub owner.
 * Hidden when up to date or for non-owner users.
 */
export function HubUpdateButton({
  client,
  isOwner,
  rail,
  auth,
  onReload,
}: {
  client: HubClient;
  isOwner: boolean;
  rail: boolean;
  auth?: ShellAuth | undefined;
  onReload?: (() => void) | undefined;
}) {
  const {
    status,
    displayProgress,
    busy,
    actionError,
    reauthPending,
    reloading,
    applyUpdate,
    dismiss,
    completeReauth,
  } = useHubUpdate(client, isOwner, auth, onReload);

  const [open, setOpen] = useState(false);
  const [hiddenTarget, setHiddenTarget] = useState<string | null>(null);
  const autoOpenedForRef = useRef<string | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();

  const target = updateTargetLabel(status);
  const dismissed = isUpdateDismissed(status);
  const showReminder = shouldShowUpdateReminder(status);

  // Prompt the owner once per newly discovered update unless they dismissed it
  // or passive reminders are suppressed (e.g. `a`-level maintenance updates).
  useEffect(() => {
    if (!showReminder || !target) return;
    if (dismissed || hiddenTarget === target) return;
    if (autoOpenedForRef.current === target) return;
    autoOpenedForRef.current = target;
    setOpen(true);
  }, [showReminder, target, dismissed, hiddenTarget]);

  useEffect(() => {
    if (!open || reauthPending) return;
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
  }, [open, reauthPending]);

  if (!isOwner || !status) return null;
  if (
    !reloading &&
    !displayProgress.complete &&
    !displayProgress.reconnecting &&
    (status.state === "idle" ||
      status.state === "checking" ||
      (status.state === "available" && !showReminder))
  ) {
    return null;
  }

  const inProgress =
    reloading ||
    displayProgress.complete ||
    displayProgress.reconnecting ||
    status.state === "applying" ||
    status.state === "restarting" ||
    status.state === "updated";
  const failed = status.state === "failed";
  const label = reloading
    ? "Reloading…"
    : status.state === "restarting" || displayProgress.reconnecting
      ? "Restarting…"
      : status.state === "applying"
        ? "Updating…"
        : status.state === "updated"
          ? "Updated!"
          : failed
            ? "Update failed"
            : dismissed
              ? "Update"
              : "Update ready";

  return (
    <div className="relative">
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label={inProgress ? `${label} ${displayProgress.percent}%` : label}
        aria-expanded={open}
        aria-controls={popoverId}
        title={
          inProgress
            ? `${label} (${displayProgress.percent}%)`
            : target
              ? `${label} (${target})`
              : label
        }
        className={`sidebar-update-btn relative flex min-h-9 md:min-h-8 w-full items-center gap-2 overflow-hidden rounded-card px-2 text-xs font-medium transition-[color,background-color,border-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] enabled:active:scale-[0.98] motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${
          rail ? "justify-center" : "justify-between"
        } ${
          failed
            ? "border border-danger/40 bg-danger/10 text-danger"
            : inProgress
              ? displayProgress.stalled
                ? "border border-warning/40 bg-warning/10 text-warning"
                : displayProgress.complete
                  ? "border border-ok/40 bg-ok/10 text-ok"
                  : "border border-accent/40 bg-accent/10 text-accent"
              : dismissed
                ? "text-muted hover:bg-surface-2 hover:text-fg"
                : "border border-accent/40 bg-accent/10 text-accent hover:bg-accent/15"
        }`}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <UpdateIcon
            spin={
              inProgress &&
              !displayProgress.complete &&
              !displayProgress.stalled
            }
          />
          {rail ? null : <span className="truncate">{label}</span>}
        </span>
        {!rail && inProgress ? (
          <span className="shrink-0 tabular-nums text-[11px] font-semibold opacity-90">
            {displayProgress.percent}%
          </span>
        ) : !rail && target && status.state === "available" && !dismissed ? (
          <span className="max-w-24 truncate text-[11px] opacity-80">
            {target}
          </span>
        ) : null}
        {inProgress ? (
          <span
            aria-hidden="true"
            className={`update-progress-fill pointer-events-none absolute inset-x-0 bottom-0 h-0.5 ${
              displayProgress.complete
                ? "bg-ok"
                : displayProgress.stalled
                  ? "bg-warning"
                  : "bg-accent"
            }`}
            style={{
              transform: `scaleX(${Math.max(0.02, Math.min(1, displayProgress.percent / 100))})`,
            }}
          />
        ) : null}
      </button>

      {open ? (
        <div
          ref={popoverRef}
          id={popoverId}
          role="dialog"
          aria-label="BokyBot update"
          className="absolute bottom-full left-0 z-50 mb-2 w-[min(21rem,calc(100vw-2rem))] rounded-card border border-border bg-surface p-3 text-sm text-fg shadow-lg"
        >
          <div className="flex items-start justify-between gap-2">
            <h3 className="font-semibold text-fg">
              {reloading || status.state === "updated"
                ? "Update complete"
                : status.state === "restarting" || displayProgress.reconnecting
                  ? "Restarting BokyBot…"
                  : status.state === "applying"
                    ? "Updating BokyBot…"
                    : failed
                      ? "Update failed"
                      : "Update available"}
            </h3>
            {target ? (
              <span className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-xs text-muted">
                {target}
              </span>
            ) : null}
          </div>

          {status.currentVersion && status.state === "available" ? (
            <p className="mt-1 text-xs text-muted">
              Installed: {status.currentVersion}
            </p>
          ) : null}

          {status.releaseNotes && status.state === "available" ? (
            <p className="mt-2 line-clamp-3 text-xs text-muted">
              {status.releaseNotes}
            </p>
          ) : null}

          {inProgress ? (
            <div className="mt-2.5">
              <UpdateProgressBar display={displayProgress} compact />
            </div>
          ) : null}

          {actionError || status.error ? (
            <p role="alert" className="mt-2 text-xs text-danger">
              {actionError ?? status.error}
            </p>
          ) : null}

          {!inProgress && !status.canApply ? (
            <p className="mt-2 text-xs text-muted">
              1-click updates aren't enabled on this host yet. Run{" "}
              <code className="rounded bg-bg px-1 py-0.5 text-[11px]">
                sudo sh deploy/install.sh --ui-updates on
              </code>{" "}
              on your server to turn them on.
            </p>
          ) : null}

          <div className="mt-3 flex flex-wrap items-center gap-2">
            {!inProgress && status.canApply ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void applyUpdate()}
                className="min-h-9 rounded-card bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg disabled:opacity-60"
              >
                {failed ? "Try again" : "Update now"}
              </button>
            ) : null}
            {status.state === "available" ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setHiddenTarget(target);
                  setOpen(false);
                  void dismiss();
                }}
                className="min-h-9 rounded-card border border-border px-3 py-1.5 text-xs text-muted hover:text-fg"
              >
                Later
              </button>
            ) : null}
            {status.releaseUrl?.startsWith("https://") ? (
              <a
                href={status.releaseUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="ml-auto text-xs text-accent underline"
              >
                Details
              </a>
            ) : null}
          </div>
        </div>
      ) : null}

      {reauthPending && auth ? (
        <Reauth
          api={auth.api}
          totp={auth.totp}
          reason="Confirm it's you before updating BokyBot."
          onDone={completeReauth}
        />
      ) : null}
    </div>
  );
}

/** Settings > Advanced: check Hub version and apply 1-click updates manually. */
export function HubUpdatesPanel({
  client,
  api,
  totp,
  onReload,
}: {
  client: HubClient;
  api?: AuthApi | undefined;
  totp: boolean;
  onReload?: (() => void) | undefined;
}) {
  const auth: ShellAuth = api ? { api, totp } : undefined;
  const sectionRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const scrollIfRequested = () => {
      if (!consumeSoftwareUpdatesScroll()) return;
      const el = sectionRef.current;
      if (!el || typeof el.scrollIntoView !== "function") return;
      const reduced =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      el.scrollIntoView({
        block: "nearest",
        behavior: reduced ? "auto" : "smooth",
      });
    };
    scrollIfRequested();
    if (typeof window === "undefined") return;
    window.addEventListener(SOFTWARE_UPDATES_SCROLL_EVENT, scrollIfRequested);
    return () => {
      window.removeEventListener(
        SOFTWARE_UPDATES_SCROLL_EVENT,
        scrollIfRequested,
      );
    };
  }, []);
  const {
    status,
    displayProgress,
    busy,
    checking,
    actionError,
    reauthPending,
    reloading,
    checkNow,
    applyUpdate,
    completeReauth,
  } = useHubUpdate(client, true, auth, onReload);

  const target = updateTargetLabel(status);
  const optionalUpdate = isOptionalMaintenanceUpdate(status);
  const activeUpdate =
    reloading ||
    displayProgress.reconnecting ||
    status?.state === "applying" ||
    status?.state === "restarting";
  const inProgress =
    activeUpdate || displayProgress.complete || status?.state === "updated";
  const checkedText = status?.checkedAt
    ? new Date(status.checkedAt).toLocaleString()
    : "Not checked yet";

  const badgeText = reloading
    ? "Reloading…"
    : status?.state === "restarting" || displayProgress.reconnecting
      ? "Restarting…"
      : status?.state === "applying"
        ? "Updating…"
        : status?.state === "updated"
          ? "Updated"
          : status?.state === "available"
            ? optionalUpdate
              ? "Optional update"
              : "Update available"
            : status?.state === "failed"
              ? "Attention needed"
              : checking || status?.state === "checking"
                ? "Checking…"
                : "Up to date";

  return (
    <section
      ref={sectionRef}
      id={SOFTWARE_UPDATES_SECTION_ID}
      aria-label="Software updates"
      className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold">Software updates</h2>
          <p className="text-sm text-muted">
            BokyBot scans for new updates every hour and installs them safely
            from the host without exposing Docker inside the app.
          </p>
        </div>
        <span
          className={`rounded-card px-2.5 py-1 text-xs font-medium ${
            status?.state === "failed"
              ? "bg-danger/10 text-danger"
              : inProgress && displayProgress.stalled
                ? "border border-warning/40 bg-warning/15 text-fg"
                : inProgress && displayProgress.complete
                  ? "border border-ok/40 bg-ok/15 text-fg"
                  : (status?.state === "available" && !optionalUpdate) ||
                      inProgress
                    ? "bg-accent/15 text-accent"
                    : "bg-surface-2 text-muted"
          }`}
        >
          {badgeText}
        </span>
      </div>

      <dl className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-2">
        <div className="rounded-card bg-bg p-2.5">
          <dt className="text-xs text-muted">Current version</dt>
          <dd className="font-medium text-fg">
            {(() => {
              const ver = status?.currentVersion?.trim() || "dev";
              const shortSha = status?.currentCommit?.trim().slice(0, 7) || "";
              const cleanVer =
                shortSha && ver.endsWith(`+${shortSha}`)
                  ? ver.slice(0, -(shortSha.length + 1))
                  : ver;
              const alreadyHasSha =
                Boolean(shortSha) &&
                cleanVer.toLowerCase().endsWith(`-${shortSha.toLowerCase()}`);
              return shortSha && !alreadyHasSha
                ? `${cleanVer} (${shortSha})`
                : cleanVer;
            })()}
          </dd>
        </div>
        <div className="rounded-card bg-bg p-2.5">
          <dt className="text-xs text-muted">Last checked</dt>
          <dd className="font-medium text-fg">{checkedText}</dd>
        </div>
      </dl>

      {status?.state === "available" && target ? (
        <div
          className={
            optionalUpdate
              ? "rounded-card border border-border bg-bg p-3 text-sm"
              : "rounded-card border border-accent/30 bg-accent/10 p-3 text-sm"
          }
        >
          <p className="font-medium text-fg">
            {optionalUpdate
              ? `Optional maintenance update: ${target}`
              : `New version ready: ${target}`}
          </p>
          {optionalUpdate ? (
            <p className="mt-1 text-xs text-muted">
              Small maintenance update — no need to install right away. It will
              be included automatically in the next regular update, or you can
              install it now.
            </p>
          ) : null}
          {status.releaseNotes ? (
            <p className="mt-1 text-xs text-muted">{status.releaseNotes}</p>
          ) : null}
          {status.releaseUrl?.startsWith("https://") ? (
            <a
              href={status.releaseUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-1 inline-block text-xs text-accent underline"
            >
              View release details
            </a>
          ) : null}
        </div>
      ) : null}

      {inProgress ? <UpdateProgressBar display={displayProgress} /> : null}

      {actionError || status?.error ? (
        <p role="alert" className="text-sm text-danger">
          {actionError ?? status?.error}
        </p>
      ) : null}

      {status && !status.canApply ? (
        <p className="text-xs text-muted">
          Host 1-click updates are not enabled for this container yet. On the
          server running Docker Compose, run{" "}
          <code className="rounded bg-bg px-1 py-0.5 text-[11px]">
            sudo sh deploy/install.sh --ui-updates on
          </code>
          .
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={checking || activeUpdate}
          onClick={() => void checkNow()}
          className="min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-surface-2 enabled:active:scale-[0.97] motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60"
        >
          {checking ? "Checking…" : "Check for updates"}
        </button>
        {(status?.state === "available" || status?.state === "failed") &&
        status.canApply ? (
          <button
            type="button"
            disabled={busy || inProgress}
            onClick={() => void applyUpdate()}
            className="min-h-11 rounded-card bg-accent px-4 py-2 text-sm font-medium text-accent-fg transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] enabled:active:scale-[0.97] motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-60"
          >
            {status.state === "failed" ? "Try again" : "Update now"}
          </button>
        ) : null}
      </div>

      {reauthPending && auth ? (
        <Reauth
          api={auth.api}
          totp={auth.totp}
          reason="Confirm it's you before updating BokyBot."
          onDone={completeReauth}
        />
      ) : null}
    </section>
  );
}
