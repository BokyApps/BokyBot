import type { HubClient } from "@bokybot/client";
import {
  type ClientToHub,
  type Device,
  ErrorCode,
  FolderRootsInfo,
  type ResultOf,
} from "@bokybot/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { useBackDismiss } from "../shell/nav-layer.ts";

const button =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm disabled:opacity-60";
const input =
  "min-h-11 min-w-0 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm";

export function folderPermissionMessage(user: string) {
  return `Hub can't read this folder (permission). Hub Unix user: ${user}. An OS permission change is needed.`;
}

export function folderRequestMessage(error: unknown) {
  const e = error as { code?: number; data?: { rootInfo?: unknown } } | null;
  const info = FolderRootsInfo.safeParse(e?.data?.rootInfo);
  return e?.code === ErrorCode.PermissionDenied
    ? folderPermissionMessage(info.success ? info.data.user : "device user")
    : "Folder not found or not allowed.";
}

export function FolderPicker({
  client,
  device,
  initialPath,
  onSelect,
  onClose,
}: {
  client: Pick<HubClient, "request">;
  device: Pick<Device, "id" | "name" | "info">;
  initialPath: string;
  onSelect(path: string): void;
  onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [listing, setListing] =
    useState<ResultOf<typeof ClientToHub, "fs.listDirs">>();
  const [path, setPath] = useState(initialPath || "~");
  const [hidden, setHidden] = useState(false);
  const [name, setName] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [root, setRoot] = useState<string>();
  const [rootInfo, setRootInfo] =
    useState<ResultOf<typeof ClientToHub, "fs.listDirs">["rootInfo"]>();
  const generation = useRef(0);
  useBackDismiss(true, onClose, "folder-picker");

  const load = async (
    next: string,
    showHidden = hidden,
    selectedRoot = root,
  ) => {
    const request = ++generation.current;
    setBusy(true);
    setError(undefined);
    setPath(next);
    try {
      const result = await client.request("fs.listDirs", {
        deviceId: device.id,
        path: next,
        showHidden,
        ...(selectedRoot ? { root: selectedRoot } : {}),
      });
      if (request !== generation.current) return;
      setListing(result);
      setPath(result.path);
      setRoot(result.root);
      setRootInfo(result.rootInfo);
    } catch (error) {
      if (request === generation.current) {
        setListing(undefined);
        const info = FolderRootsInfo.safeParse(
          (error as { data?: { rootInfo?: unknown } } | null)?.data?.rootInfo,
        );
        if (info.success) {
          setRootInfo(info.data);
          setRoot(selectedRoot ?? info.data.roots[0]);
        }
        setError(folderRequestMessage(error));
      }
    } finally {
      if (request === generation.current) setBusy(false);
    }
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: the picker is remounted for a different device
  useEffect(() => {
    const previous = document.activeElement;
    dialog.current?.showModal();
    void load(initialPath || "~");
    return () => {
      generation.current++;
      if (previous instanceof HTMLElement) previous.focus();
    };
    // The picker is remounted when the device changes.
  }, []);

  const create = async () => {
    if (!listing || name === undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await client.request("fs.mkdir", {
        deviceId: device.id,
        parent: listing.path,
        name,
        ...(root ? { root } : {}),
      });
      setName(undefined);
      await load(result.path);
    } catch (error) {
      setError(folderRequestMessage(error));
    } finally {
      setBusy(false);
    }
  };
  const crumbs = listing?.path.split("/").filter(Boolean) ?? [];

  return (
    <dialog
      ref={dialog}
      aria-labelledby={title}
      onCancel={onClose}
      className="fixed inset-0 m-auto h-dvh max-h-dvh w-screen max-w-none border border-border bg-bg p-0 text-fg backdrop:bg-black/40 md:h-auto md:max-h-[80dvh] md:w-[36rem] md:max-w-[90vw] md:rounded-card"
    >
      <div className="flex h-full min-h-0 flex-col gap-3 p-4 md:max-h-[80dvh]">
        <header className="flex items-center justify-between gap-2">
          <h2 id={title} className="font-semibold">
            Choose folder on {device.name}
          </h2>
          <button type="button" className={button} onClick={onClose}>
            Cancel
          </button>
        </header>
        {rootInfo ? (
          <label className="text-sm">
            Browse root
            <select
              className={input}
              value={root ?? rootInfo.roots[0]}
              disabled={busy}
              onChange={(event) => {
                setRoot(event.target.value);
                void load(event.target.value, hidden, event.target.value);
              }}
            >
              {rootInfo.roots.map((path) => (
                <option key={path} value={path}>
                  {path === rootInfo.home ? `Home (${path})` : path}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <nav
          aria-label="Folder breadcrumbs"
          className="flex shrink-0 flex-wrap gap-1"
        >
          {crumbs.map((part, i) =>
            !root ||
            `/${crumbs.slice(0, i + 1).join("/")}`.length >= root.length ? (
              <button
                type="button"
                key={crumbs.slice(0, i + 1).join("/")}
                className={`${button} max-w-full truncate`}
                disabled={busy}
                onClick={() =>
                  void load(`/${crumbs.slice(0, i + 1).join("/")}`)
                }
              >
                {part}
              </button>
            ) : null,
          )}
        </nav>
        <div className="flex gap-2">
          <label className="min-w-0 flex-1 text-sm">
            Folder path
            <input
              className={input}
              value={path}
              maxLength={4096}
              disabled={busy}
              onChange={(e) => setPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void load(path);
                }
              }}
            />
          </label>
          <button
            type="button"
            className={button}
            disabled={busy}
            onClick={() => void load(path)}
          >
            Go
          </button>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={button}
            disabled={busy || !listing?.parent}
            onClick={() => listing?.parent && void load(listing.parent)}
          >
            Up
          </button>
          <button
            type="button"
            className={button}
            disabled={busy || !listing}
            onClick={() => setName("")}
          >
            New folder
          </button>
          <label className="flex min-h-11 items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={hidden}
              disabled={busy}
              onChange={(e) => {
                setHidden(e.target.checked);
                void load(listing?.path ?? path, e.target.checked);
              }}
            />
            Show hidden
          </label>
        </div>
        {name !== undefined ? (
          <div className="flex gap-2">
            <label className="min-w-0 flex-1 text-sm">
              New folder name
              <input
                className={input}
                value={name}
                maxLength={255}
                disabled={busy}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <button
              type="button"
              className={button}
              disabled={busy || !name}
              onClick={() => void create()}
            >
              Create folder
            </button>
          </div>
        ) : null}
        <div className="min-h-0 flex-1 overflow-y-auto" aria-busy={busy}>
          {busy ? <p role="status">Loading folders…</p> : null}
          <ul aria-label="Subfolders">
            {listing?.entries.map((entry) => (
              <li key={entry.name}>
                <button
                  type="button"
                  className={`${button} w-full text-left break-words`}
                  disabled={busy}
                  onClick={() => void load(entry.path)}
                >
                  {entry.name}
                </button>
              </li>
            ))}
          </ul>
          {listing?.entries.length === 0 ? (
            <p className="text-sm text-muted">No subfolders.</p>
          ) : null}
          {listing?.truncated ? (
            <p role="status">
              Showing a limited list of folders. Type a path to reach another
              folder.
            </p>
          ) : null}
        </div>
        {error ? (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        ) : null}
        <button
          type="button"
          className={`${button} shrink-0`}
          disabled={busy || !listing}
          onClick={() => {
            if (listing && path === listing.path) onSelect(listing.path);
            else
              void client
                .request("fs.listDirs", {
                  deviceId: device.id,
                  path,
                  showHidden: hidden,
                  ...(root ? { root } : {}),
                })
                .then(
                  (result) => onSelect(result.path),
                  (error) => setError(folderRequestMessage(error)),
                );
          }}
        >
          Select folder
        </button>
      </div>
    </dialog>
  );
}
