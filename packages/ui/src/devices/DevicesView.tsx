/**
 * The devices view (U-05): which machines this Hub can reach, whether they are online, what
 * they run and when they were last heard from.
 *
 * Presentational on purpose — it takes the devices as a prop, so it renders and tests without a
 * Hub, and the container that reads the client SDK stays in `App.tsx`.
 *
 * Device names, OS strings and hostnames are untrusted text from a node (source `node_info`).
 * React escapes text children, which is what keeps a hostile device name from executing
 * (INV-21): keep these as children or attributes, never `dangerouslySetInnerHTML`.
 */
import type { ConnectionState } from "@bokybot/client";
import {
  type Device,
  type DeviceUpdateErrorCode,
  type DeviceUpdateUnsupportedReason,
  type DeviceUpdateView,
  hasControlChars,
  noSpoofing,
  type Platform,
} from "@bokybot/protocol";
import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";

const DEVICE_NAME_MAX = 80;

/** The device's original default name when renamed, or undefined when already at its default. */
function resetTargetOf(device: Device): string | undefined {
  return device.defaultName !== undefined && device.defaultName !== device.name
    ? device.defaultName
    : undefined;
}

/** The trace panel's chips (PLAN.md §3): 🖥 PC · ☁ VM · 📱 Phone. */
const KIND_ICON: Record<Device["kind"], string> = {
  desktop: "🖥",
  server: "☁",
  mobile: "📱",
};

/** The chip's meaning, for the readers who get no glyph. */
const KIND_LABEL: Record<Device["kind"], string> = {
  desktop: "Desktop",
  server: "Server",
  mobile: "Mobile",
};

const OS_NAME: Record<Platform, string> = {
  linux: "Linux",
  darwin: "macOS",
  windows: "Windows",
  android: "Android",
  // iOS is client-only (PLAN.md §8): it never runs a node, but the schema allows the value.
  ios: "iOS",
};

export const CONNECTION_NOTE: Record<ConnectionState, string | undefined> = {
  connecting: "Connecting to the Hub…",
  authenticating: "Signing in…",
  syncing: "Catching up on missed events…",
  live: undefined,
  reconnecting: "Lost the Hub — reconnecting…",
  closed: "Disconnected from the Hub.",
  auth_failed: "The Hub refused this token.",
};

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * The exact time as ISO 8601, or undefined when `Date` cannot represent it.
 *
 * `Timestamp` is only `int().nonnegative()` — it has no upper bound — so a Hub can send a
 * timestamp of 9e15 that validates against the schema and still makes `toISOString()` throw
 * `RangeError`. Rendering must not die on validated data, so every use goes through here.
 */
export function isoOrUndefined(at: number | undefined): string | undefined {
  if (at === undefined) return undefined;
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * "Last seen" as prose. Locale-independent on purpose: a fixed ISO date for anything older
 * than a week, so the output is the same in every CI environment. A timestamp in the future
 * (clock skew between Hub and browser) reads as "just now" rather than a negative age. A
 * timestamp no `Date` can hold reads as "a while ago" rather than throwing.
 */
export function formatLastSeen(
  lastSeenAt: number | undefined,
  now: number,
): string {
  if (lastSeenAt === undefined) return "never seen";
  const iso = isoOrUndefined(lastSeenAt);
  // No `Date` can hold it, so it is not a real time: say something instead of inventing an age.
  if (iso === undefined) return "a while ago";
  const seconds = Math.max(0, Math.round((now - lastSeenAt) / 1000));
  if (seconds < 45) return "just now";
  // Compare the rounded unit, not the raw seconds: 3 599 s is "1 hour ago", not "60 minutes ago".
  const minutes = Math.round(seconds / MINUTE);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(seconds / HOUR);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(seconds / DAY);
  if (days < 7) return `${days} day${days === 1 ? "" : "s"} ago`;
  return `on ${iso.slice(0, 10)}`;
}

/** "macOS 14.5" from what the node reported, or undefined for a device with no report yet. */
export function describeOs(device: Device): string | undefined {
  const info = device.info;
  if (!info) return undefined;
  const name = OS_NAME[info.os];
  return info.osVersion ? `${name} ${info.osVersion}` : name;
}

const UPDATE_GUIDANCE: Record<DeviceUpdateUnsupportedReason, string> = {
  hub_managed: "Managed with Hub",
  mobile_app: "Update through the mobile app.",
  not_joined: "Pair this device to enable remote updates.",
  no_binary: "No node build is available for this system.",
  node_too_old:
    "Update once with the install command to enable remote updates.",
  not_compiled: "This node runs from source. Update it manually.",
  not_writable: "The install folder isn’t writable by this user.",
  unsupported_os: "Remote updates aren’t available for this system.",
  offline_unknown: "Connect this device to check for updates.",
};

const UPDATE_ERRORS: Record<DeviceUpdateErrorCode, string> = {
  download_failed: "The download was interrupted.",
  too_large: "The download exceeded the size limit.",
  checksum_mismatch: "The download didn’t match the signed checksum.",
  self_check_failed: "The new node failed its self-check.",
  swap_failed: "The node couldn’t replace its program file.",
  not_writable: UPDATE_GUIDANCE.not_writable,
  internal: "Try again.",
  rejected: "The node refused the update.",
  busy: "Another update is in progress.",
  timeout: "The node stopped reporting progress.",
  restart_timeout: "The node didn’t reconnect in time.",
  still_old: "The node restarted with the previous version.",
  unsupported: "This device can’t update remotely.",
};

function eligible(update?: DeviceUpdateView) {
  return (
    update?.pushSupported &&
    update.updateAvailable &&
    ["idle", "failed", "updated"].includes(update.stage)
  );
}

function updateStatus(update: DeviceUpdateView) {
  if (update.stage === "failed")
    return `Update failed. ${UPDATE_ERRORS[update.errorCode ?? "internal"]}`;
  if (update.stage === "queued") {
    return update.online
      ? "Update queued"
      : "Update queued — will update when online";
  }
  if (update.stage === "updated" && !update.updateAvailable) return "Updated";
  if (update.stage === "updated" || update.stage === "idle") {
    if (update.updateAvailable) return "Update available";
    return update.pushSupported ? "Up to date" : null;
  }
  const stage = {
    pushing: "Sending update",
    downloading: "Downloading",
    verifying: "Verifying",
    installing: "Installing",
    restarting: "Restarting",
  }[update.stage];
  return update.progressPct === undefined
    ? stage
    : `${stage} · ${update.progressPct}%`;
}

function updateSubtext(update: DeviceUpdateView): string | null {
  if (update.stage === "failed" && update.autoRetryExhausted) {
    return "Auto-update paused after repeated failures. Push update to try again.";
  }
  if (
    update.stage === "failed" &&
    update.queuedAt !== undefined &&
    !update.online
  ) {
    return "Will retry automatically when online.";
  }
  return null;
}

function pushBannerSummary(onlineCount: number, offlineCount: number): string {
  if (onlineCount > 0 && offlineCount > 0) {
    return `${onlineCount} online, ${offlineCount} offline behind. Online nodes update now; offline nodes will update automatically when they come online.`;
  }
  if (onlineCount > 0) {
    return `${onlineCount} online behind. Online nodes update now and restart; any offline nodes will update when they come online.`;
  }
  return `${offlineCount} offline behind. Offline nodes will pull and apply the update as soon as they come online.`;
}

export interface DevicesViewProps {
  devices: readonly Device[];
  updates?: Readonly<Record<string, DeviceUpdateView>>;
  updateBusy?: boolean;
  onUpdate?: (update: DeviceUpdateView) => void;
  onUpdateAll?: () => void;
  /** The client's connection state, when there is a client. Shown whenever it isn't `live`. */
  connectionState?: ConnectionState;
  /** The clock behind "last seen". Defaults to now; tests pass a fixed value. */
  now?: number;
  /**
   * Renames a device (or resets to default when `name` is `null`). Without it no Rename button
   * is shown. Returning `false` keeps the inline editor open so the user can fix or retry.
   */
  onRename?: (
    device: Device,
    name: string | null,
  ) => Promise<boolean> | boolean | undefined;
  /** Revoke a device (H-12). Without it no button is shown. */
  onRevoke?: (device: Device) => void;
  /** Permanently delete a device. Without it no button is shown. */
  onDelete?: (device: Device) => void;
  /**
   * Opens a device's sharing modal. Without it no Share button is shown.
   */
  onShare?: (device: Device) => void;
  /**
   * Opens a device's settings (U-13). Without it no button is shown, so a view that doesn't
   * manage devices stays a plain list.
   */
  onManage?: (device: Device, opener: HTMLElement) => void;
  /**
   * DF-18: the open settings for a row, rendered inside that row under its buttons. Returns
   * nothing for every other row.
   */
  editorFor?: (device: Device) => ReactNode;
  /**
   * Which rows the caller may manage. Default: all of them. A device shared with the signed-in
   * user is its owner's to set (H-13), so the caller returns false for those.
   */
  canManage?: (device: Device) => boolean;
  /** How to add one: the command to run on it. */
  addHint?: string;
}

export function DevicesView({
  devices,
  updates,
  updateBusy,
  onUpdate,
  onUpdateAll,
  connectionState,
  now,
  onRename,
  onRevoke,
  onDelete,
  onShare,
  onManage,
  canManage,
  addHint,
  editorFor,
}: DevicesViewProps) {
  const clock = now ?? Date.now();
  const mayManage = canManage ?? (() => true);
  const updateFor = (device: Device) =>
    mayManage(device) && device.revokedAt === undefined
      ? updates?.[device.id]
      : undefined;
  const eligibleDevices = devices.filter((d) => eligible(updateFor(d)));
  const eligibleOnline = eligibleDevices.filter(
    (d) => updateFor(d)?.online === true,
  ).length;
  const eligibleOffline = eligibleDevices.length - eligibleOnline;
  const count = eligibleDevices.length;
  const [renamingId, setRenamingId] = useState<Device["id"]>();
  const [initialRenameName, setInitialRenameName] = useState("");
  const [draftName, setDraftName] = useState("");
  const [renameError, setRenameError] = useState<string>();
  const [renamingBusy, setRenamingBusy] = useState(false);
  const renameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (renamingId !== undefined) {
      renameInputRef.current?.focus();
    }
  }, [renamingId]);

  // If another session renames the device while the inline editor is open and untouched,
  // refresh the draft so it does not become accidentally saveable with the stale old name.
  const liveRenamingDevice =
    renamingId !== undefined
      ? devices.find((d) => d.id === renamingId)
      : undefined;
  useEffect(() => {
    if (!liveRenamingDevice) return;
    if (
      liveRenamingDevice.name !== initialRenameName &&
      draftName === initialRenameName
    ) {
      setInitialRenameName(liveRenamingDevice.name);
      setDraftName(liveRenamingDevice.name);
    }
  }, [liveRenamingDevice, initialRenameName, draftName]);

  const startRename = (device: Device) => {
    setRenamingId(device.id);
    setInitialRenameName(device.name);
    setDraftName(device.name);
    setRenameError(undefined);
  };

  const cancelRename = () => {
    setRenamingId(undefined);
    setInitialRenameName("");
    setDraftName("");
    setRenameError(undefined);
  };

  const commitRename = async (device: Device, next: string | null) => {
    if (!onRename || renamingBusy) return;
    if (next !== null) {
      const trimmed = next.trim();
      if (trimmed.length === 0) {
        setRenameError("Enter a device name.");
        return;
      }
      if (trimmed.length > DEVICE_NAME_MAX) {
        setRenameError(
          `Device name must be ${DEVICE_NAME_MAX} characters or fewer.`,
        );
        return;
      }
      if (hasControlChars(trimmed) || !noSpoofing(trimmed)) {
        setRenameError(
          "Device name cannot include control or invisible formatting characters.",
        );
        return;
      }
      next = trimmed;
    }
    setRenamingBusy(true);
    setRenameError(undefined);
    try {
      const ok = await onRename(device, next);
      if (ok !== false) {
        setRenamingId(undefined);
        setInitialRenameName("");
        setDraftName("");
      }
    } finally {
      setRenamingBusy(false);
    }
  };

  const online = devices.filter((device) => device.status === "online").length;
  const note = connectionState ? CONNECTION_NOTE[connectionState] : undefined;
  // Statuses are what the Hub last sent. Without a live connection they may be out of date, so
  // rows must not present an online device as online now (the banner says why).
  const stale = connectionState !== undefined && connectionState !== "live";

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <header className="flex items-baseline justify-between gap-3">
        <h1 className="text-xl font-semibold">Devices</h1>
        {devices.length > 0 ? (
          <p className="text-sm text-muted">
            {online} of {devices.length}{" "}
            {stale ? "last known online" : "online"}
          </p>
        ) : null}
      </header>

      {note ? (
        <p
          className="rounded-card border border-border bg-surface-2 px-3 py-2 text-sm text-muted"
          role="status"
        >
          {note}
        </p>
      ) : null}

      {count > 0 && onUpdateAll ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-border bg-surface-2 p-3">
          <p className="min-w-0 flex-1 basis-44 text-sm">
            {pushBannerSummary(eligibleOnline, eligibleOffline)}
          </p>
          <button
            type="button"
            disabled={stale || updateBusy}
            onClick={onUpdateAll}
            className="min-h-11 max-w-full rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-50"
          >
            Push update to nodes
          </button>
        </div>
      ) : null}

      {addHint ? (
        <p className="text-sm text-muted">
          To add a device, run <code className="break-all">{addHint}</code> on
          it and follow what it says.
        </p>
      ) : null}

      {devices.length === 0 ? (
        <p className="text-muted">
          No devices yet. A device appears here after it joins the Hub.
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {devices.map((device) => {
            const lastSeen = isoOrUndefined(device.lastSeenAt);
            const isOnline = device.status === "online";
            // The last-seen line: a live online device is "Online now"; a stale online one has
            // only a last-seen time, and one with no time must not borrow "never seen".
            let seen: string;
            if (isOnline && !stale) seen = "Online now";
            else if (isOnline && device.lastSeenAt === undefined)
              seen = "time unknown";
            else seen = formatLastSeen(device.lastSeenAt, clock);
            const update = updateFor(device);
            const version = update?.nodeVersion ?? device.info?.nodeVersion;
            const commit = update?.nodeCommit ?? device.info?.nodeCommit;
            const action =
              update?.stage === "queued"
                ? "Cancel update"
                : eligible(update)
                  ? update?.stage === "failed"
                    ? "Retry update"
                    : update?.online
                      ? "Update"
                      : "Queue update"
                  : undefined;
            const showRename = onRename !== undefined && mayManage(device);
            const showShare = onShare !== undefined && mayManage(device);
            const showSettings = onManage !== undefined && mayManage(device);
            const showRevoke = onRevoke !== undefined && mayManage(device);
            const showDelete = onDelete !== undefined && mayManage(device);
            const isSharedWithMe =
              device.sharedAccess !== undefined || !mayManage(device);
            const sharedCount = mayManage(device)
              ? device.sharedWith.length
              : 0;
            const isRenaming =
              showRename &&
              device.revokedAt === undefined &&
              renamingId === device.id;
            const resetTarget = resetTargetOf(device);
            return (
              <li
                key={device.id}
                className="min-w-0 rounded-card border border-border bg-surface p-3"
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-2">
                    <span role="img" aria-label={KIND_LABEL[device.kind]}>
                      {KIND_ICON[device.kind]}
                    </span>
                    <div className="min-w-0">
                      {/* `dir="auto"` keeps a name that mixes scripts from reordering the row. */}
                      <span
                        className="block truncate font-medium [unicode-bidi:isolate]"
                        dir="auto"
                      >
                        {device.name}
                      </span>
                      <span
                        className="block truncate text-xs text-muted [unicode-bidi:isolate]"
                        dir="auto"
                      >
                        {device.defaultName &&
                        device.defaultName !== device.name
                          ? `${KIND_LABEL[device.kind]} · ${device.defaultName}`
                          : KIND_LABEL[device.kind]}
                      </span>
                    </div>
                  </div>
                  <span
                    className={`shrink-0 rounded-card px-2 py-0.5 text-xs ${
                      isOnline && !stale
                        ? "bg-surface-2 text-ok"
                        : "bg-surface-2 text-muted"
                    }`}
                  >
                    {!isOnline
                      ? "Offline"
                      : stale
                        ? "Last known: Online"
                        : "Online"}
                  </span>
                </div>

                {isSharedWithMe && device.sharedAccess ? (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <span className="rounded-card border border-border bg-surface-2 px-2 py-0.5 text-xs text-muted">
                      Shared by {device.sharedAccess.ownerName}
                    </span>
                    <span className="rounded-card border border-border bg-surface-2 px-2 py-0.5 text-xs font-medium text-fg">
                      {device.sharedAccess.level === "trusted"
                        ? "Trusted"
                        : "Read-only"}
                    </span>
                    <span className="rounded-card border border-border bg-surface-2 px-2 py-0.5 text-xs text-muted">
                      {device.sharedAccess.scope === "folders"
                        ? `${device.sharedAccess.allowedFolders?.length ?? 0} ${
                            (
                              device.sharedAccess.allowedFolders?.length ?? 0
                            ) === 1
                              ? "folder"
                              : "folders"
                          }`
                        : "Whole device"}
                    </span>
                  </div>
                ) : sharedCount > 0 && device.revokedAt === undefined ? (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <span className="rounded-card border border-border bg-surface-2 px-2 py-0.5 text-xs text-muted">
                      Shared with {sharedCount}{" "}
                      {sharedCount === 1 ? "person" : "people"}
                    </span>
                  </div>
                ) : null}

                <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-sm">
                  <dt className="text-muted">System</dt>
                  <dd className="truncate">{describeOs(device) ?? "—"}</dd>

                  {isSharedWithMe &&
                  device.sharedAccess?.scope === "folders" &&
                  device.sharedAccess.allowedFolders &&
                  device.sharedAccess.allowedFolders.length > 0 ? (
                    <>
                      <dt className="text-muted">Shared folders</dt>
                      <dd
                        className="min-w-0 break-all font-mono text-xs"
                        dir="auto"
                      >
                        {device.sharedAccess.allowedFolders.join(", ")}
                      </dd>
                    </>
                  ) : null}

                  {version &&
                  mayManage(device) &&
                  device.revokedAt === undefined ? (
                    <>
                      <dt className="text-muted">Version</dt>
                      <dd className="min-w-0 break-all">
                        <bdi>{version}</bdi>
                        {commit ? (
                          <>
                            {" "}
                            · <bdi>{commit.slice(0, 8)}</bdi>
                          </>
                        ) : null}
                      </dd>
                    </>
                  ) : null}
                  <dt className="text-muted">Last seen</dt>
                  <dd>
                    {/* `<time>` so the exact value exists for a screen reader and a machine,
                        not only in a tooltip that a touch screen never shows. */}
                    <time dateTime={lastSeen} title={lastSeen}>
                      {seen}
                    </time>
                  </dd>

                  {device.info ? (
                    <>
                      <dt className="text-muted">Shells</dt>
                      <dd className="truncate">
                        {device.info.shells.length > 0
                          ? device.info.shells.join(", ")
                          : "—"}
                      </dd>
                    </>
                  ) : null}
                </dl>
                {update ? (
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
                    <div
                      className="min-w-0 flex-1 basis-36 text-sm"
                      aria-live="polite"
                    >
                      {update.stage === "queued" ? (
                        <p className="m-0">
                          <span className="inline-flex max-w-full items-center rounded-card border border-border bg-surface-2 px-2 py-0.5 text-xs font-medium text-fg">
                            {updateStatus(update)}
                          </span>
                        </p>
                      ) : (
                        <p
                          className={
                            update.stage === "failed"
                              ? "text-danger"
                              : "font-medium"
                          }
                        >
                          {updateStatus(update)}
                        </p>
                      )}
                      {updateSubtext(update) ? (
                        <p className="mt-0.5 text-xs text-muted">
                          {updateSubtext(update)}
                        </p>
                      ) : null}
                      {update.unsupportedReason ? (
                        <p className="text-muted">
                          {UPDATE_GUIDANCE[update.unsupportedReason]}
                        </p>
                      ) : null}
                    </div>
                    {action && onUpdate ? (
                      <button
                        type="button"
                        disabled={stale || updateBusy}
                        className="min-h-11 max-w-full rounded-card border border-border px-3 py-2 text-sm font-medium disabled:opacity-50"
                        onClick={() => onUpdate(update)}
                      >
                        {action}
                      </button>
                    ) : null}
                  </div>
                ) : null}
                {device.revokedAt !== undefined ? (
                  <>
                    <p className="mt-2 text-xs text-muted">
                      Revoked: it can't connect any more.
                    </p>
                    {showDelete ? (
                      <div className="mt-2 flex flex-wrap gap-2">
                        <button
                          type="button"
                          className="min-h-11 rounded-card border border-border px-3 py-1 text-sm text-danger"
                          onClick={() => onDelete?.(device)}
                        >
                          Delete
                        </button>
                      </div>
                    ) : null}
                  </>
                ) : // The row's actions, and only when there is one to show: a wrapper with
                // nothing in it leaves a gap under the row that looks like a missing button.
                showRename ||
                  showShare ||
                  showSettings ||
                  showRevoke ||
                  showDelete ? (
                  <div className="mt-2 flex flex-wrap gap-2">
                    {showShare ? (
                      <button
                        type="button"
                        className="min-h-11 rounded-card border border-border px-3 py-1 text-sm font-medium"
                        onClick={() => onShare?.(device)}
                      >
                        Share
                      </button>
                    ) : null}
                    {showRename ? (
                      <button
                        type="button"
                        className="min-h-11 rounded-card border border-border px-3 py-1 text-sm"
                        disabled={renamingBusy}
                        onClick={() =>
                          isRenaming ? cancelRename() : startRename(device)
                        }
                      >
                        Rename
                      </button>
                    ) : null}
                    {showSettings ? (
                      <button
                        type="button"
                        className="min-h-11 rounded-card border border-border px-3 py-1 text-sm"
                        onClick={(e) => onManage?.(device, e.currentTarget)}
                      >
                        Settings
                      </button>
                    ) : null}
                    {showRevoke ? (
                      <button
                        type="button"
                        className="min-h-11 rounded-card border border-border px-3 py-1 text-sm text-danger"
                        onClick={() => onRevoke?.(device)}
                      >
                        Revoke
                      </button>
                    ) : null}
                    {showDelete ? (
                      <button
                        type="button"
                        className="min-h-11 rounded-card border border-border px-3 py-1 text-sm text-danger"
                        onClick={() => onDelete?.(device)}
                      >
                        Delete
                      </button>
                    ) : null}
                  </div>
                ) : null}
                {isRenaming ? (
                  <form
                    className="mt-3 flex flex-col gap-2 rounded-card border border-border bg-bg p-3"
                    onSubmit={(event: FormEvent) => {
                      event.preventDefault();
                      void commitRename(device, draftName);
                    }}
                  >
                    <label
                      htmlFor={`rename-device-${device.id}`}
                      className="text-xs font-medium text-muted"
                    >
                      Display name
                    </label>
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        ref={renameInputRef}
                        id={`rename-device-${device.id}`}
                        type="text"
                        value={draftName}
                        maxLength={DEVICE_NAME_MAX}
                        disabled={renamingBusy}
                        onChange={(event) => {
                          setDraftName(event.target.value);
                          if (renameError) setRenameError(undefined);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Escape") {
                            event.preventDefault();
                            cancelRename();
                          }
                        }}
                        placeholder="Device name"
                        className="min-h-11 min-w-0 flex-1 rounded-card border border-border bg-surface px-3 py-2 text-sm text-fg placeholder:text-muted disabled:opacity-60"
                      />
                      <button
                        type="submit"
                        disabled={
                          renamingBusy ||
                          draftName.trim().length === 0 ||
                          draftName.trim() === device.name
                        }
                        className="min-h-11 shrink-0 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-40"
                      >
                        {renamingBusy ? "Saving…" : "Save"}
                      </button>
                      <button
                        type="button"
                        disabled={renamingBusy}
                        onClick={cancelRename}
                        className="min-h-11 shrink-0 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60"
                      >
                        Cancel
                      </button>
                    </div>
                    {resetTarget ? (
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
                        <span className="min-w-0 truncate" dir="auto">
                          Default: {resetTarget}
                        </span>
                        <button
                          type="button"
                          disabled={renamingBusy}
                          onClick={() => void commitRename(device, null)}
                          className="min-h-11 shrink-0 rounded-card border border-border px-3 py-1 text-xs text-fg disabled:opacity-60"
                        >
                          Reset to default
                        </button>
                      </div>
                    ) : null}
                    {renameError ? (
                      <p role="alert" className="text-xs text-danger">
                        {renameError}
                      </p>
                    ) : null}
                  </form>
                ) : null}
                {editorFor?.(device)}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
