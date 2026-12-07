import type { HubClient } from "@bokybot/client";
import { type ClientToHub, ErrorCode, type ResultOf } from "@bokybot/protocol";
import { useEffect, useState } from "react";
import { Reauth } from "../settings/AccountPanel";
import type { AuthApi } from "../settings/auth-api";
import { FolderPicker, folderPermissionMessage } from "./FolderPicker.tsx";

const button =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm disabled:opacity-60";
const input =
  "min-h-11 min-w-0 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm";

export function FolderRootsPanel({
  client,
  api,
  totp,
}: {
  client: Pick<HubClient, "request">;
  api: AuthApi;
  totp: boolean;
}) {
  const [settings, setSettings] =
    useState<ResultOf<typeof ClientToHub, "folder.roots.get">>();
  const [path, setPath] = useState("");
  const [browse, setBrowse] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  const [pending, setPending] = useState<string[]>();
  useEffect(() => {
    let active = true;
    void client.request("folder.roots.get", {}).then(
      (s) => {
        if (active) setSettings(s);
      },
      () => {
        if (active) setMessage("Could not load Hub folder roots.");
      },
    );
    return () => {
      active = false;
    };
  }, [client]);
  const save = async (roots: string[]) => {
    setBusy(true);
    setMessage(undefined);
    try {
      setSettings(await client.request("folder.roots.set", { roots }));
      setPath("");
      setPending(undefined);
    } catch (error) {
      if (
        (error as { code?: number } | null)?.code === ErrorCode.ReauthRequired
      )
        setPending(roots);
      else {
        setPending(undefined);
        setMessage(
          "Root could not be saved. Use an existing absolute directory outside protected locations.",
        );
      }
    } finally {
      setBusy(false);
    }
  };
  if (!settings?.deviceId) return null;
  return (
    <section
      className="flex min-w-0 flex-col gap-3"
      aria-label="Hub folder roots"
    >
      <h2 className="text-lg font-semibold">Hub folder roots</h2>
      <p className="text-sm text-muted">
        Folders available to browse on Hub (this server). Bots still need a
        specific folder added in Access.
      </p>
      <ul className="flex flex-col gap-2">
        {settings?.roots.map((root) => (
          <li
            key={root}
            className="flex min-w-0 flex-wrap items-center gap-2 rounded-card border border-border p-3"
          >
            <span className="min-w-0 flex-1 break-all">
              {root === settings.home ? `Home (${root})` : root}
            </span>
            <button
              type="button"
              className={button}
              disabled={busy || settings.roots.length === 1}
              aria-label={`Remove root ${root}`}
              onClick={() =>
                void save(settings.roots.filter((r) => r !== root))
              }
            >
              Remove
            </button>
            {settings.unreadable.includes(root) ? (
              <p className="w-full text-sm text-danger">
                {folderPermissionMessage(settings.user)}
              </p>
            ) : null}
          </li>
        ))}
      </ul>
      <form
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (settings && path) void save([...settings.roots, path]);
        }}
      >
        <label className="text-sm">
          Absolute root path
          <input
            className={input}
            value={path}
            maxLength={4096}
            disabled={busy}
            onChange={(e) => setPath(e.target.value)}
          />
        </label>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={button}
            disabled={busy || !settings?.deviceId}
            onClick={() => setBrowse(true)}
          >
            Browse for root
          </button>
          <button
            type="submit"
            className={button}
            disabled={
              busy ||
              !settings ||
              !path ||
              settings.roots.includes(path) ||
              settings.roots.length >= 32
            }
          >
            Add root
          </button>
        </div>
      </form>
      {message ? (
        <p role="alert" className="text-sm text-danger">
          {message}
        </p>
      ) : null}
      {pending ? (
        <Reauth
          api={api}
          totp={totp}
          reason="Changing Hub folder roots needs a recent sign-in."
          onDone={async (ok) => {
            const roots = pending;
            setPending(undefined);
            if (ok) await save(roots);
          }}
        />
      ) : null}
      {browse && settings?.deviceId ? (
        <FolderPicker
          client={client}
          device={{ id: settings.deviceId, name: "Hub (this server)" }}
          initialPath="~"
          onClose={() => setBrowse(false)}
          onSelect={(p) => {
            setPath(p);
            setBrowse(false);
          }}
        />
      ) : null}
    </section>
  );
}
