/**
 * "Share device": lets a device owner share one of their paired devices with other
 * Hub members at either `Read-only` or `Trusted` level, scoped to either the `Whole device`
 * or `Specific folders` (with FolderPicker browse + manual path add/remove).
 *
 * Matches `BrainShareModal` conventions: pinned header & footer, scrollable body, Escape /
 * backdrop dismiss, `useBackDismiss`, step-up `Reauth`, mobile-first 44px tap targets,
 * and untrusted labels rendered strictly as text children (INV-21).
 */
import type { HubClient } from "@bokybot/client";
import {
  DEVICE_SHARE_LIMITS,
  type Device,
  type DeviceShareLevel,
  type DeviceShareRecipient,
  type DeviceShareScope,
  type DeviceShareView,
  deviceShareFolderRefusal,
  ErrorCode,
  normalizeDeviceShareFolder,
  type UserId,
} from "@bokybot/protocol";
import {
  type FormEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { codeOf, needsReauth } from "../onboarding/onboarding";
import { Reauth } from "../settings/AccountPanel";
import type { AuthApi } from "../settings/auth-api";
import { useBackDismiss } from "../shell/nav-layer.ts";
import { FolderPicker } from "./FolderPicker.tsx";

const button =
  "min-h-11 rounded-card border border-border px-3 py-1.5 text-sm text-fg hover:bg-surface-2 disabled:opacity-60 sm:min-h-9";
const primary =
  "min-h-11 rounded-card bg-accent px-3 py-1.5 text-sm font-medium text-accent-fg disabled:opacity-60 sm:min-h-9";
const field =
  "min-h-11 w-full min-w-0 rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg disabled:opacity-60";

export type DeviceShareClient = Pick<
  HubClient,
  "request" | "deviceShareList" | "deviceShareUpsert" | "deviceShareRemove"
>;

export interface DeviceShareDraft {
  recipientUserId: string;
  level: DeviceShareLevel;
  scope: DeviceShareScope;
  folders: string[];
}

const EMPTY_DRAFT: DeviceShareDraft = {
  recipientUserId: "",
  level: "read_only",
  scope: "whole",
  folders: [],
};

function draftOf(share: DeviceShareView): DeviceShareDraft {
  return {
    recipientUserId: share.recipientUserId,
    level: share.level,
    scope: share.scope,
    folders: share.allowedFolders ? [...share.allowedFolders] : [],
  };
}

export function formatShareLevelLabel(level: DeviceShareLevel): string {
  return level === "trusted" ? "Trusted" : "Read-only";
}

export function formatShareScopeSummary(
  scope: DeviceShareScope,
  folders?: readonly string[] | null,
): string {
  if (scope !== "folders") return "Whole device";
  const count = folders?.length ?? 0;
  return count === 1 ? "1 folder" : `${count} folders`;
}

function errorMessageOf(e: unknown): string {
  return e instanceof Error ? e.message : "";
}

function why(e: unknown): string {
  switch (codeOf(e)) {
    case ErrorCode.Forbidden:
      return errorMessageOf(e).toLowerCase().includes("turned off")
        ? "Sharing is turned off right now. Turn on Sharing in Settings → Advanced → Features."
        : "You don't have permission to share this device.";
    case ErrorCode.InvalidParams:
      return "The Hub refused that. Check the person and shared folders.";
    case ErrorCode.NotFound:
      return "That device is gone or revoked. Close this and refresh.";
    case ErrorCode.Conflict:
      return "This device has too many shares already. Remove one first.";
    default:
      return needsReauth(e)
        ? "The Hub still needs you to confirm it's you."
        : "Couldn't save that right now. Try again.";
  }
}

export interface DeviceShareModalProps {
  client: DeviceShareClient;
  device: Device;
  auth?: { api: AuthApi; totp: boolean } | undefined;
  onClose: () => void;
}

export function DeviceShareModal({
  client,
  device,
  auth,
  onClose,
}: DeviceShareModalProps) {
  const titleId = useId();
  const formId = useId();
  const [shares, setShares] = useState<DeviceShareView[]>();
  const [recipients, setRecipients] = useState<DeviceShareRecipient[]>([]);
  const [draft, setDraft] = useState<DeviceShareDraft>(EMPTY_DRAFT);
  const [folderInput, setFolderInput] = useState("");
  const [folderError, setFolderError] = useState<string>();
  const [pickingFolder, setPickingFolder] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [reauth, setReauth] = useState<() => Promise<void>>();
  const loadSeq = useRef(0);
  const alive = useRef(true);
  const running = useRef(false);

  useBackDismiss(true, onClose, "device-share-modal");

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const loadShares = useCallback(() => {
    const seq = ++loadSeq.current;
    setProblem(undefined);
    setLoadFailed(false);
    void client.deviceShareList(device.id).then(
      (result) => {
        if (!alive.current || loadSeq.current !== seq) return;
        setShares(result.shares);
        setRecipients(result.recipients);
      },
      (e) => {
        if (!alive.current || loadSeq.current !== seq) return;
        setLoadFailed(true);
        setProblem(
          codeOf(e) === ErrorCode.Forbidden &&
            errorMessageOf(e).toLowerCase().includes("turned off")
            ? "Sharing is turned off right now. Turn on Sharing in Settings → Advanced → Features."
            : "Couldn't load sharing settings for this device. Try again.",
        );
      },
    );
  }, [client, device.id]);

  useEffect(() => {
    loadShares();
    return () => {
      loadSeq.current += 1;
    };
  }, [loadShares]);

  const reload = useCallback(() => {
    setShares(undefined);
    loadShares();
  }, [loadShares]);

  const runAction = useCallback(
    async (action: () => Promise<void>, afterReauth = false) => {
      if (running.current) return;
      running.current = true;
      setBusy(true);
      setProblem(undefined);
      setMessage(undefined);
      try {
        await action();
      } catch (e) {
        if (!alive.current) return;
        if (!afterReauth && needsReauth(e) && auth) {
          setReauth(() => action);
        } else {
          setProblem(why(e));
        }
      } finally {
        running.current = false;
        if (alive.current) setBusy(false);
      }
    },
    [auth],
  );

  const addFolder = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      setFolderError("Enter a folder path first.");
      return;
    }
    const refusal = deviceShareFolderRefusal(trimmed, {
      home: device.info?.homeDir,
    });
    if (refusal) {
      setFolderError(refusal);
      return;
    }
    const normalized = normalizeDeviceShareFolder(trimmed);
    if (draft.folders.includes(normalized)) {
      setFolderError("That folder is already in the list.");
      return;
    }
    if (draft.folders.length >= DEVICE_SHARE_LIMITS.maxFolders) {
      setFolderError(
        `You can share up to ${DEVICE_SHARE_LIMITS.maxFolders} folders per person.`,
      );
      return;
    }
    setFolderError(undefined);
    setFolderInput("");
    setDraft((prev) => ({
      ...prev,
      folders: [...prev.folders, normalized],
    }));
  };

  const removeFolder = (target: string) => {
    setFolderError(undefined);
    setDraft((prev) => ({
      ...prev,
      folders: prev.folders.filter((f) => f !== target),
    }));
  };

  const editing = shares?.find(
    (s) => s.recipientUserId === draft.recipientUserId,
  );

  const save = () => {
    if (!draft.recipientUserId) {
      setProblem("Pick a member to share this device with.");
      return;
    }
    if (draft.scope === "folders" && draft.folders.length === 0) {
      setProblem("Add at least one folder, or switch to Whole device.");
      return;
    }
    const payload = {
      deviceId: device.id,
      recipientUserId: draft.recipientUserId as UserId,
      level: draft.level,
      scope: draft.scope,
      ...(draft.scope === "folders"
        ? { allowedFolders: draft.folders }
        : { allowedFolders: null }),
    };
    void runAction(async () => {
      const { share } = await client.deviceShareUpsert(payload);
      if (!alive.current) return;
      setShares((prev) => {
        const list = prev ?? [];
        const idx = list.findIndex((s) => s.id === share.id);
        if (idx >= 0) {
          const next = [...list];
          next[idx] = share;
          return next;
        }
        return [...list, share];
      });
      setMessage(`Saved sharing for ${share.recipientName}.`);
      setDraft(EMPTY_DRAFT);
      setFolderInput("");
      setFolderError(undefined);
    });
  };

  const revoke = (share: DeviceShareView) => {
    void runAction(async () => {
      const res = await client.deviceShareRemove(share.id);
      if (!alive.current) return;
      if (res.removed) {
        setShares((prev) => (prev ?? []).filter((s) => s.id !== share.id));
        if (draft.recipientUserId === share.recipientUserId) {
          setDraft(EMPTY_DRAFT);
        }
        setMessage(`Revoked access for ${share.recipientName}.`);
      }
    });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" && !pickingFolder) {
      e.stopPropagation();
      onClose();
    }
  };

  if (reauth && auth) {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3">
        <div className="w-full max-w-md rounded-card border border-border bg-bg p-4 shadow-lg">
          <Reauth
            api={auth.api}
            totp={auth.totp}
            onDone={async (ok) => {
              const retry = reauth;
              setReauth(undefined);
              if (ok) await runAction(retry, true);
            }}
          />
        </div>
      </div>
    );
  }

  return (
    <>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-0 sm:items-center sm:p-4"
        onKeyDown={onKeyDown}
        onClick={(e) => {
          if (e.target === e.currentTarget && !pickingFolder) onClose();
        }}
      >
        <div className="flex max-h-[92dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-card border border-border bg-bg text-fg shadow-xl sm:max-h-[85dvh] sm:rounded-card">
          <header className="flex shrink-0 items-start justify-between gap-3 border-b border-border px-4 py-3 sm:px-5">
            <div className="min-w-0">
              <h2
                id={titleId}
                className="truncate text-base font-semibold"
                dir="auto"
              >
                Share {device.name}
              </h2>
              <p className="mt-0.5 text-xs text-muted">
                Recipients never see your secrets, vault items, or sudo
                passwords.
              </p>
            </div>
            <button
              type="button"
              className={`${button} shrink-0`}
              disabled={busy}
              onClick={onClose}
            >
              Close
            </button>
          </header>

          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-3 sm:px-5">
            {shares === undefined && !loadFailed ? (
              <p role="status" className="text-sm text-muted">
                Loading current shares…
              </p>
            ) : null}

            {shares && shares.length > 0 ? (
              <section className="flex flex-col gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">
                  Currently shared with
                </h3>
                <ul className="flex flex-col gap-2">
                  {shares.map((share) => (
                    <li
                      key={share.id}
                      className="flex flex-col gap-2 rounded-card border border-border bg-surface p-2.5 sm:flex-row sm:items-start sm:justify-between"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className="truncate text-sm font-medium"
                            dir="auto"
                          >
                            {share.recipientName}
                          </span>
                          <span className="rounded-card border border-border bg-surface-2 px-1.5 py-0.5 text-xs font-medium">
                            {formatShareLevelLabel(share.level)}
                          </span>
                          <span className="rounded-card border border-border bg-surface-2 px-1.5 py-0.5 text-xs text-muted">
                            {formatShareScopeSummary(
                              share.scope,
                              share.allowedFolders,
                            )}
                          </span>
                        </div>
                        {share.scope === "folders" &&
                        share.allowedFolders &&
                        share.allowedFolders.length > 0 ? (
                          <p
                            className="mt-1 break-all text-xs text-muted"
                            dir="auto"
                          >
                            {share.allowedFolders.join(", ")}
                          </p>
                        ) : null}
                      </div>
                      <div className="flex shrink-0 flex-wrap gap-1.5">
                        <button
                          type="button"
                          className={button}
                          disabled={busy}
                          onClick={() => {
                            setDraft(draftOf(share));
                            setFolderError(undefined);
                            setProblem(undefined);
                          }}
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          className={`${button} text-danger`}
                          disabled={busy}
                          aria-label={`Revoke access for ${share.recipientName}`}
                          onClick={() => revoke(share)}
                        >
                          Revoke
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            <form
              id={formId}
              className="flex min-w-0 flex-col gap-3"
              onSubmit={(e: FormEvent) => {
                e.preventDefault();
                save();
              }}
            >
              <label className="flex flex-col gap-1 text-sm">
                <span className="text-muted">Share with</span>
                <select
                  className={field}
                  value={draft.recipientUserId}
                  disabled={busy || shares === undefined}
                  onChange={(e) => {
                    const recipientUserId = e.currentTarget.value;
                    const existing = shares?.find(
                      (s) => s.recipientUserId === recipientUserId,
                    );
                    setFolderError(undefined);
                    setProblem(undefined);
                    setDraft(
                      existing
                        ? draftOf(existing)
                        : { ...draft, recipientUserId },
                    );
                  }}
                >
                  <option value="">Pick someone</option>
                  {recipients.map((p) => (
                    <option key={p.userId} value={p.userId}>
                      {p.displayName}
                    </option>
                  ))}
                </select>
                {shares !== undefined && recipients.length === 0 ? (
                  <span className="text-xs text-muted">
                    Add another member in Settings → Users to share this device.
                  </span>
                ) : null}
              </label>

              <fieldset className="flex min-w-0 flex-col gap-2">
                <legend className="text-sm text-muted">Access level</legend>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <label
                    className={`flex min-h-11 cursor-pointer items-start gap-2 rounded-card border p-2.5 text-sm ${
                      draft.level === "read_only"
                        ? "border-accent bg-surface-2"
                        : "border-border bg-surface"
                    }`}
                  >
                    <input
                      type="radio"
                      name="device-share-level"
                      value="read_only"
                      className="mt-1 shrink-0"
                      checked={draft.level === "read_only"}
                      disabled={busy || shares === undefined}
                      onChange={() =>
                        setDraft((prev) => ({ ...prev, level: "read_only" }))
                      }
                    />
                    <span className="min-w-0">
                      <span className="block font-medium">Read-only</span>
                      <span className="block text-xs text-muted">
                        Inspect &amp; read files only. Writes, shell, terminals,
                        GUI &amp; secrets blocked.
                      </span>
                    </span>
                  </label>
                  <label
                    className={`flex min-h-11 cursor-pointer items-start gap-2 rounded-card border p-2.5 text-sm ${
                      draft.level === "trusted"
                        ? "border-accent bg-surface-2"
                        : "border-border bg-surface"
                    }`}
                  >
                    <input
                      type="radio"
                      name="device-share-level"
                      value="trusted"
                      className="mt-1 shrink-0"
                      checked={draft.level === "trusted"}
                      disabled={busy || shares === undefined}
                      onChange={() =>
                        setDraft((prev) => ({ ...prev, level: "trusted" }))
                      }
                    />
                    <span className="min-w-0">
                      <span className="block font-medium">Trusted</span>
                      <span className="block text-xs text-muted">
                        Recipient&apos;s bots operate using their own approval
                        mode.
                      </span>
                    </span>
                  </label>
                </div>
              </fieldset>

              <fieldset className="flex min-w-0 flex-col gap-2">
                <legend className="text-sm text-muted">Scope</legend>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <label
                    className={`flex min-h-11 cursor-pointer items-start gap-2 rounded-card border p-2.5 text-sm ${
                      draft.scope === "whole"
                        ? "border-accent bg-surface-2"
                        : "border-border bg-surface"
                    }`}
                  >
                    <input
                      type="radio"
                      name="device-share-scope"
                      value="whole"
                      className="mt-1 shrink-0"
                      checked={draft.scope === "whole"}
                      disabled={busy || shares === undefined}
                      onChange={() => {
                        setFolderError(undefined);
                        setDraft((prev) => ({ ...prev, scope: "whole" }));
                      }}
                    />
                    <span className="min-w-0">
                      <span className="block font-medium">Whole device</span>
                      <span className="block text-xs text-muted">
                        Full device reach, capped by the chosen access level.
                      </span>
                    </span>
                  </label>
                  <label
                    className={`flex min-h-11 cursor-pointer items-start gap-2 rounded-card border p-2.5 text-sm ${
                      draft.scope === "folders"
                        ? "border-accent bg-surface-2"
                        : "border-border bg-surface"
                    }`}
                  >
                    <input
                      type="radio"
                      name="device-share-scope"
                      value="folders"
                      className="mt-1 shrink-0"
                      checked={draft.scope === "folders"}
                      disabled={busy || shares === undefined}
                      onChange={() =>
                        setDraft((prev) => ({ ...prev, scope: "folders" }))
                      }
                    />
                    <span className="min-w-0">
                      <span className="block font-medium">
                        Specific folders
                      </span>
                      <span className="block text-xs text-muted">
                        File tools confined to chosen folders. Shell, terminals
                        &amp; GUI denied.
                      </span>
                    </span>
                  </label>
                </div>
              </fieldset>

              {draft.scope === "folders" ? (
                <div className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-surface p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-medium">Shared folders</span>
                    <button
                      type="button"
                      className={button}
                      disabled={
                        busy ||
                        shares === undefined ||
                        device.status !== "online"
                      }
                      onClick={() => setPickingFolder(true)}
                    >
                      Browse folders
                    </button>
                  </div>
                  {device.status !== "online" ? (
                    <p className="text-xs text-muted">
                      Device is offline — type folder paths manually below, or
                      bring it online to browse.
                    </p>
                  ) : null}

                  <div className="flex min-w-0 gap-2">
                    <input
                      type="text"
                      className={`${field} flex-1`}
                      placeholder="/path/to/folder or C:\Users\Name\Folder"
                      aria-label="Folder path to share"
                      value={folderInput}
                      disabled={busy || shares === undefined}
                      onChange={(e) => {
                        setFolderInput(e.currentTarget.value);
                        if (folderError) setFolderError(undefined);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          addFolder(folderInput);
                        }
                      }}
                    />
                    <button
                      type="button"
                      className={`${button} shrink-0`}
                      disabled={busy || shares === undefined}
                      onClick={() => addFolder(folderInput)}
                    >
                      Add
                    </button>
                  </div>

                  {folderError ? (
                    <p role="alert" className="text-xs text-danger">
                      {folderError}
                    </p>
                  ) : null}

                  {draft.folders.length === 0 ? (
                    <p className="text-xs text-muted">
                      No folders added yet. Add at least one folder to confine
                      access.
                    </p>
                  ) : (
                    <ul className="flex flex-col gap-1.5">
                      {draft.folders.map((folder) => (
                        <li
                          key={folder}
                          className="flex min-w-0 items-center justify-between gap-2 rounded-card border border-border bg-bg px-2.5 py-1.5 text-xs"
                        >
                          <span
                            className="min-w-0 flex-1 break-all font-mono"
                            dir="auto"
                          >
                            {folder}
                          </span>
                          <button
                            type="button"
                            className="min-h-9 shrink-0 rounded-card border border-border px-2 py-1 text-xs text-danger hover:bg-surface-2 disabled:opacity-60"
                            disabled={busy}
                            aria-label={`Remove folder ${folder}`}
                            onClick={() => removeFolder(folder)}
                          >
                            Remove
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ) : null}
            </form>
          </div>

          <footer className="flex shrink-0 flex-col gap-2 border-t border-border bg-bg px-4 py-3 sm:px-5">
            {problem ? (
              <p role="alert" className="text-sm text-danger">
                {problem}
              </p>
            ) : null}
            {message ? (
              <p role="status" className="text-sm text-muted">
                {message}
              </p>
            ) : (
              <p role="status" className="sr-only">
                {message}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="submit"
                form={formId}
                className={primary}
                disabled={busy || shares === undefined}
              >
                {busy ? "Saving…" : editing ? "Save changes" : "Share device"}
              </button>
              {loadFailed ? (
                <button
                  type="button"
                  className={button}
                  disabled={busy}
                  onClick={reload}
                >
                  Try again
                </button>
              ) : null}
            </div>
          </footer>
        </div>
      </div>

      {pickingFolder ? (
        <FolderPicker
          client={client}
          device={device}
          initialPath={folderInput || "~"}
          onSelect={(selectedPath) => {
            setPickingFolder(false);
            addFolder(selectedPath);
          }}
          onClose={() => setPickingFolder(false)}
        />
      ) : null}
    </>
  );
}
