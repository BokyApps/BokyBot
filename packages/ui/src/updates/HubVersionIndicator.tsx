/**
 * Subtle bottom-left version indicator for the Hub owner.
 *
 * Displays the running BokyBot version (e.g. `v0.8.3.0`, or `dev-<sha>` / `dev` on
 * untagged commits) using muted `tabular-nums` typography and navigates straight to
 * Settings → Software updates when clicked or tapped.
 */
import type { ConnectionState, HubClient } from "@bokybot/client";
import {
  type HubUpdateStatus,
  shouldNotifyInAppForUpdate,
} from "@bokybot/protocol";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

export const SOFTWARE_UPDATES_SECTION_ID = "hub-software-updates";
export const SOFTWARE_UPDATES_SCROLL_EVENT = "bokybot:scroll-software-updates";

let pendingUpdatesScroll = false;

/**
 * Signals `HubUpdatesPanel` to scroll smoothly into view on mount or immediately if
 * Settings → Features & labs is already open.
 */
export function requestSoftwareUpdatesScroll(): void {
  pendingUpdatesScroll = true;
  if (typeof window !== "undefined") {
    try {
      window.dispatchEvent(new CustomEvent(SOFTWARE_UPDATES_SCROLL_EVENT));
    } catch {
      // Minimal test environments may disallow synthetic CustomEvent dispatch.
    }
  }
}

export function consumeSoftwareUpdatesScroll(): boolean {
  if (!pendingUpdatesScroll) return false;
  pendingUpdatesScroll = false;
  return true;
}

const NOOP_UNSUB = () => {};

interface SharedUpdateEntry {
  status: HubUpdateStatus | undefined;
  inflight: Promise<HubUpdateStatus | null> | null;
  listeners: Set<() => void>;
}

const sharedByClient = new WeakMap<HubClient, SharedUpdateEntry>();

function entryFor(client: HubClient): SharedUpdateEntry {
  let entry = sharedByClient.get(client);
  if (!entry) {
    entry = { status: undefined, inflight: null, listeners: new Set() };
    sharedByClient.set(client, entry);
  }
  return entry;
}

export function publishHubUpdateStatus(
  client: HubClient,
  status: HubUpdateStatus,
): void {
  const entry = entryFor(client);
  entry.status = status;
  for (const listener of entry.listeners) listener();
}

export function readCachedHubUpdateStatus(
  client: HubClient,
): HubUpdateStatus | undefined {
  const store = (client as { store?: HubClient["store"] }).store;
  const fromStore =
    store && typeof store.getState === "function"
      ? store.getState().hubUpdate
      : undefined;
  return fromStore ?? sharedByClient.get(client)?.status;
}

export function subscribeCachedHubUpdateStatus(
  client: HubClient,
  listener: () => void,
): () => void {
  const entry = entryFor(client);
  entry.listeners.add(listener);
  const store = (client as { store?: HubClient["store"] }).store;
  const unsubStore =
    store && typeof store.subscribe === "function"
      ? store.subscribe(listener)
      : NOOP_UNSUB;
  return () => {
    entry.listeners.delete(listener);
    unsubStore();
  };
}

/**
 * Fetches `hub.update.status` while coalescing concurrent in-flight requests for the same
 * `HubClient` (for example when `HubUpdateButton` and `HubVersionIndicator` mount together).
 */
export async function fetchHubUpdateStatus(
  client: HubClient,
): Promise<HubUpdateStatus | null> {
  const entry = entryFor(client);
  if (entry.inflight) return entry.inflight;
  const run = (async (): Promise<HubUpdateStatus | null> => {
    try {
      let next: HubUpdateStatus | null = null;
      if (typeof client.hubUpdateStatus === "function") {
        next = await client.hubUpdateStatus();
      } else if (typeof client.request === "function") {
        next = (await client.request(
          "hub.update.status",
          {} as never,
        )) as HubUpdateStatus;
      }
      if (next) publishHubUpdateStatus(client, next);
      return next;
    } catch {
      return null;
    }
  })();
  entry.inflight = run;
  void run.finally(() => {
    if (entry.inflight === run) entry.inflight = null;
  });
  return run;
}

function subscribeConnState(client: HubClient, listener: () => void) {
  if (typeof client.subscribeConnection !== "function") return NOOP_UNSUB;
  return client.subscribeConnection(listener);
}

function readConnState(client: HubClient): ConnectionState | "unknown" {
  return typeof client.state === "string" ? client.state : "unknown";
}

const SEMVER_LIKE_RE =
  /^v?(\d+\.\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?)(?:\+([0-9A-Za-z.-]+))?$/;
const DEV_SHA_RE = /^dev-([0-9a-f]{7,40})$/i;

export interface HubVersionDisplay {
  /** Compact visible label, e.g. `v0.8.3.0`, `dev-1ff44ce`, or `dev`. */
  readonly label: string;
  /** Full build info for hover tooltip. */
  readonly tooltip: string;
  /** Accessible name starting with the visible label (WCAG 2.5.3). */
  readonly ariaLabel: string;
}

/**
 * Formats Hub version metadata into a clean display label, tooltip, and accessible name.
 * Returns `null` when version metadata has not loaded yet or is empty.
 */
export function formatHubVersionDisplay(
  status: HubUpdateStatus | undefined,
): HubVersionDisplay | null {
  if (!status) return null;
  const rawVersion = status.currentVersion?.trim() || null;
  const rawCommit = status.currentCommit?.trim() || null;
  const shortCommit = rawCommit ? rawCommit.slice(0, 7) : null;

  let label: string | null = null;
  let detail: string | null = null;

  if (rawVersion) {
    const devSha = DEV_SHA_RE.exec(rawVersion);
    const semver = SEMVER_LIKE_RE.exec(rawVersion);
    if (devSha?.[1]) {
      const sha = devSha[1].slice(0, 7);
      label = `dev-${sha}`;
      detail = `BokyBot dev (${sha})`;
    } else if (rawVersion === "dev" || rawVersion === "0.0.0") {
      label = shortCommit ? `dev-${shortCommit}` : "dev";
      detail = shortCommit ? `BokyBot dev (${shortCommit})` : "BokyBot dev";
    } else if (semver?.[1]) {
      const buildMeta = semver[2]?.slice(0, 7) ?? null;
      const effectiveCommit = shortCommit ?? buildMeta;
      label = `v${semver[1]}`;
      detail = effectiveCommit
        ? `BokyBot ${label} (${effectiveCommit})`
        : `BokyBot ${label}`;
    } else {
      label = rawVersion;
      detail = shortCommit
        ? `BokyBot ${rawVersion} (${shortCommit})`
        : `BokyBot ${rawVersion}`;
    }
  } else if (shortCommit) {
    label = `dev-${shortCommit}`;
    detail = `BokyBot dev (${shortCommit})`;
  }

  if (!label || !detail) return null;

  const target =
    status.latestVersion?.trim() ||
    (status.latestCommit ? status.latestCommit.trim().slice(0, 7) : null);
  const hasVisibleUpdate =
    status.state === "available" &&
    Boolean(target) &&
    shouldNotifyInAppForUpdate(status);

  const tooltip = hasVisibleUpdate
    ? `${detail} · Update ${target} available — Open Software updates`
    : `${detail} — Open Software updates`;
  const ariaLabel = hasVisibleUpdate
    ? `${label} (${target} available) — Open Software updates`
    : `${label} — Open Software updates`;

  return { label, tooltip, ariaLabel };
}

/**
 * Unobtrusive bottom-left version indicator for the Hub owner.
 * Renders nothing for non-owners or before version metadata loads.
 */
export function HubVersionIndicator({
  client,
  isOwner,
  rail = false,
  phone = false,
  onOpenUpdates,
}: {
  client: HubClient;
  isOwner: boolean;
  rail?: boolean;
  phone?: boolean;
  onOpenUpdates: () => void;
}) {
  const getCached = useCallback(
    () => readCachedHubUpdateStatus(client),
    [client],
  );
  const cachedStatus = useSyncExternalStore(
    useCallback((cb) => subscribeCachedHubUpdateStatus(client, cb), [client]),
    getCached,
    getCached,
  );
  const getConnState = useCallback(() => readConnState(client), [client]);
  const connState = useSyncExternalStore(
    useCallback((cb) => subscribeConnState(client, cb), [client]),
    getConnState,
    getConnState,
  );
  const [status, setStatus] = useState<HubUpdateStatus | undefined>(
    () => cachedStatus,
  );

  useEffect(() => {
    if (cachedStatus) setStatus(cachedStatus);
  }, [cachedStatus]);

  useEffect(() => {
    if (!isOwner) return;
    if (connState !== "live" && connState !== "unknown") return;
    let active = true;
    void fetchHubUpdateStatus(client).then((next) => {
      if (active && next) setStatus(next);
    });
    return () => {
      active = false;
    };
  }, [client, isOwner, connState]);

  if (!isOwner) return null;
  const display = formatHubVersionDisplay(status);
  if (!display) return null;

  return (
    <button
      type="button"
      data-testid="hub-version-indicator"
      onClick={onOpenUpdates}
      aria-label={display.ariaLabel}
      title={display.tooltip}
      className={`sidebar-version-btn inline-flex max-w-full items-center rounded-card font-medium leading-tight tabular-nums text-muted transition-colors hover:bg-surface-2 hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${
        rail
          ? "min-h-6 justify-center self-center px-1 py-0.5 text-[10px]"
          : phone
            ? "min-h-7 justify-start self-start px-2 py-1 text-start text-[11px]"
            : "min-h-6 justify-start self-start px-2 py-0.5 text-start text-[11px]"
      }`}
    >
      <span className="min-w-0 truncate">{display.label}</span>
    </button>
  );
}
