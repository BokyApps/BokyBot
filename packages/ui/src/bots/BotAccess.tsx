import type { HubClient } from "@bokybot/client";
/**
 * The bot editor's Access section (SB-08): what a bot's tools may reach.
 *
 * Three modes, each with a badge the owner reads at a glance: 🔒 Sandboxed (a container with
 * its own scratch folder — the default, and what every bot the migration moved lands on), 📁
 * Folders (the container plus the folders the owner names, each read-only or read-write) and ⚠
 * Full access (the node's own user: everything that user can read, and every command it runs).
 *
 * A folder is an absolute path on one of the owner's *own* devices (SB-02: a device shared
 * with someone else is not the owner's to mount). The Hub refuses the paths that hold
 * credentials or sit above a home folder; the protocol's `sandboxPathRefusal` runs here too,
 * so the owner reads the rule before the save instead of after it, and the Hub still has the
 * last word.
 *
 * A device name, a path and a model id are all text that came off a socket or off a device:
 * they go in as text children and nothing else.
 */
import type {
  Bot,
  BotSandbox,
  Device,
  ModelRef,
  SandboxPath,
} from "@bokybot/protocol";
import { LIMITS, sandboxPathRefusal } from "@bokybot/protocol";
import { useRef, useState } from "react";
import {
  FolderPicker,
  folderRequestMessage,
} from "../devices/FolderPicker.tsx";
import { WhenFeature } from "../shared/features.tsx";

const input =
  "min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg placeholder:text-muted disabled:opacity-60";
const secondary =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";
const danger =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-danger disabled:opacity-60";

/** The mode a bot runs in: a container, the container plus folders, or the device's own user. */
export type AccessMode = BotSandbox["mode"];

/** The badge each mode wears. Decorative: the label beside it says the same thing. */
export const ACCESS_BADGE: Record<AccessMode, string> = {
  sandboxed: "🔒",
  scoped: "📁",
  host: "⚠",
};

/** The mode as the owner reads it. */
export const ACCESS_LABEL: Record<AccessMode, string> = {
  sandboxed: "Sandboxed",
  scoped: "Folders",
  host: "Full access",
};

/** What each mode means, in one line, in the owner's words. */
export const ACCESS_HELP: Record<AccessMode, string> = {
  sandboxed:
    "Runs in its own isolated sandbox (container shell, browser, and desktop box) with a private /work scratch folder. No paired device access needed.",
  scoped: "The container, plus the folders you list below.",
  host: "Runs as the device's own user: everything it can read, and its commands.",
};

const MODES: readonly AccessMode[] = ["sandboxed", "scoped", "host"];

/** The mode every bot starts as, and what a bot without one means. */
export const SANDBOXED: BotSandbox = { mode: "sandboxed" };

/** What a change to a bot's sandbox reaches that it did not reach before. */
export interface Widening {
  /** The bot runs as the device's own user now, and did not before. */
  host: boolean;
  /** Folders it reaches that it did not reach before (new ones, or ones turned rw). */
  folders: SandboxPath[];
  /** The mode itself reached further: the container became the container plus folders. */
  mode: boolean;
}

/**
 * What a new sandbox reaches that the old one didn't (SB-02's widening rule, mirrored from
 * the Hub's `widensSandbox`, so the owner is asked exactly when the Hub will ask again for
 * a recent sign-in): a wider mode, the folders that are new or turned from read-only to
 * read-write. A narrower or equal sandbox widens nothing.
 */
export function wideningSandbox(from: BotSandbox, to: BotSandbox): Widening {
  const rank = { sandboxed: 0, scoped: 1, host: 2 } as const;
  const before = from.mode === "scoped" ? from.paths : [];
  const after = to.mode === "scoped" ? to.paths : [];
  const mode = rank[to.mode] > rank[from.mode];
  // A changed mode decides on its own: a wider mode widens whatever folders it lists, a
  // narrower one reaches less whatever it lists.
  if (rank[to.mode] !== rank[from.mode]) {
    return {
      host: to.mode === "host" && from.mode !== "host",
      folders: mode ? after : [],
      mode,
    };
  }
  const folders = after.filter(
    (p) =>
      !before.some(
        (q) => q.device === p.device && q.path === p.path && (p.ro || !q.ro),
      ),
  );
  return { host: false, folders, mode: false };
}

/** A device's name, or its id when the Hub doesn't know one. Both are text. */
export function deviceName(
  devices: readonly Device[],
  deviceId: string,
): string {
  return devices.find((d) => d.id === deviceId)?.name ?? deviceId;
}

/** The devices a bot may target, named, as the owner reads them. */
export function deviceNames(
  devices: readonly Device[],
  allowedDevices: Bot["allowedDevices"],
): string {
  const named =
    allowedDevices === "all"
      ? devices.map((d) => d.name)
      : allowedDevices.map((d) => deviceName(devices, d));
  return named.length === 0 ? "no device yet" : named.join(", ");
}

/** A folder, its device and how it is mounted, as one piece of text. */
export function pathSummary(
  paths: readonly SandboxPath[],
  devices: readonly Device[],
): string {
  return paths
    .map(
      (p) =>
        `${p.path} on ${deviceName(devices, p.device)} (${p.ro ? "read-only" : "read and write"})`,
    )
    .join(", ");
}

/**
 * Where a shared bot may act on the devices the people it is shared with inherit (multi-user
 * S3), as the owner reads it: never wider than the bot's own sandbox.
 */
export function sandboxScopeSummary(
  sandbox: BotSandbox,
  devices: readonly Device[],
): string {
  if (sandbox.mode === "scoped") {
    return sandbox.paths.length > 0
      ? `only inside ${pathSummary(sandbox.paths, devices)}`
      : "only inside its own sandbox folder";
  }
  if (sandbox.mode === "sandboxed") {
    return "only inside its own sandbox, with none of the device's folders";
  }
  return "nowhere: a bot with full access can't be shared";
}

export interface BotAccessProps {
  client?: Pick<HubClient, "request"> | undefined;
  /** The bot's sandbox as the form holds it. */
  sandbox: BotSandbox;
  /** The owner's own devices: a folder may only be on one of them (SB-02). */
  devices: readonly Device[];
  /**
   * The bot is shared with members. The Hub refuses full access on a shared bot (SB-02:
   * its runs would belong to everyone it is shared with), so the choice is not offered.
   */
  shared?: boolean;
  /**
   * The bot was moved into a sandbox by the migration and the owner has not picked a mode
   * yet (SB-02). The editor flags it once, until they save a mode.
   */
  migrated?: boolean;
  busy?: boolean;
  onChange: (sandbox: BotSandbox) => void;
}

export function BotAccess({
  sandbox,
  client,
  devices,
  shared = false,
  migrated = false,
  busy = false,
  onChange,
}: BotAccessProps) {
  const [browsing, setBrowsing] = useState(false);
  const [validating, setValidating] = useState(false);
  const [deviceId, setDeviceId] = useState("");
  const [path, setPath] = useState("");
  const [ro, setRo] = useState(true);
  const [error, setError] = useState<string>();

  /** The folders on the list, empty unless the mode keeps them. */
  const paths = sandbox.mode === "scoped" ? sandbox.paths : [];

  /** The device a new folder goes on: the one picked, or the owner's first. */
  const target = devices.find((d) => d.id === deviceId) ?? devices[0];

  /**
   * The folders the owner had listed, kept while another mode is in force: only the
   * "Folders" mode mounts them, but the owner may look at another mode and come back, and
   * the list should still be there.
   */
  const kept = useRef<SandboxPath[]>([]);

  /** Switching mode keeps the folders on the list for the way back. */
  const pick = (mode: AccessMode): BotSandbox => {
    if (mode === "scoped") {
      return {
        mode: "scoped",
        paths: sandbox.mode === "scoped" ? sandbox.paths : kept.current,
      };
    }
    if (sandbox.mode === "scoped") kept.current = sandbox.paths;
    return { mode };
  };

  const setPaths = (next: SandboxPath[]) =>
    onChange({ mode: "scoped", paths: next });

  const add = async () => {
    if (!target) {
      setError("Pick one of your own devices.");
      return;
    }
    let canonical = path;
    if (!client) {
      setError("Folder browsing is unavailable.");
      return;
    }
    setValidating(true);
    try {
      canonical = (
        await client.request("fs.listDirs", { deviceId: target.id, path })
      ).path;
    } catch (error) {
      setError(folderRequestMessage(error));
      return;
    } finally {
      setValidating(false);
    }
    const refused = sandboxPathRefusal(canonical, {
      home: target.info?.homeDir,
    });
    if (refused) {
      setError(`That folder can't be used: ${refused}.`);
      return;
    }
    if (paths.length >= LIMITS.list) {
      setError("That's as many folders as a bot may have.");
      return;
    }
    if (paths.some((p) => p.device === target.id && p.path === canonical)) {
      setError("That folder is already on the list.");
      return;
    }
    setPaths([...paths, { device: target.id, path: canonical, ro }]);
    setPath("");
    setError(undefined);
  };

  return (
    <section className="flex min-w-0 flex-col gap-2">
      <fieldset className="flex min-w-0 flex-col gap-2">
        <legend className="font-medium">Access</legend>
        <p className="text-sm text-muted">
          What this bot&rsquo;s tools may reach.
        </p>
        {migrated ? (
          <p className="rounded-card border border-border bg-surface p-2 text-sm text-muted">
            This bot was moved into a sandbox when sandbox modes arrived. Pick
            the access it should have; the choice is saved with it.
          </p>
        ) : null}
        {MODES.map((m) => (
          <label
            key={m}
            className="flex min-h-11 cursor-pointer items-start gap-2 text-sm"
          >
            <input
              type="radio"
              name="bot-access"
              value={m}
              checked={sandbox.mode === m}
              disabled={busy || (m === "host" && shared)}
              onChange={() => onChange(pick(m))}
              className="mt-2.5"
            />
            <span className="min-w-0">
              <span className="block font-medium">
                <span aria-hidden="true">{ACCESS_BADGE[m]}</span>{" "}
                {ACCESS_LABEL[m]}
              </span>
              <span className="block text-xs text-muted">{ACCESS_HELP[m]}</span>
              {m === "host" && shared ? (
                <span className="block text-xs text-muted">
                  A shared bot can&rsquo;t have full access: everyone it is
                  shared with runs it.
                </span>
              ) : null}
            </span>
          </label>
        ))}
      </fieldset>

      {sandbox.mode === "scoped" ? (
        <section className="flex min-w-0 flex-col gap-2">
          <h4 className="font-medium">Folders</h4>
          {devices.length === 0 ? (
            <p className="text-sm text-muted">
              No device of yours yet. Pair one first; a folder lives on a
              device.
            </p>
          ) : paths.length === 0 ? (
            <p className="text-sm text-muted">
              No folders yet. The bot stays in its container.
            </p>
          ) : (
            <ul className="flex min-w-0 flex-col gap-1">
              {paths.map((p) => (
                <li
                  key={`${p.device}:${p.path}`}
                  className="flex min-w-0 flex-wrap items-center gap-2 rounded-card border border-border bg-bg px-3 py-2 text-sm"
                >
                  <span className="min-w-0 truncate" title={p.path}>
                    {p.path}
                  </span>
                  <span className="text-xs text-muted">
                    on {deviceName(devices, p.device)}
                  </span>
                  <select
                    aria-label={`Access to ${p.path} on ${deviceName(devices, p.device)}`}
                    className="min-h-11 rounded-card border border-border bg-bg px-2 py-1 text-xs text-fg disabled:opacity-60"
                    value={p.ro ? "ro" : "rw"}
                    disabled={busy}
                    onChange={(e) =>
                      setPaths(
                        paths.map((q) =>
                          q === p ? { ...q, ro: e.target.value === "ro" } : q,
                        ),
                      )
                    }
                  >
                    <option value="ro">Read-only</option>
                    <option value="rw">Read and write</option>
                  </select>
                  <button
                    type="button"
                    className={danger}
                    // Two rows can hold the same path on two devices, so the button says
                    // which one it removes.
                    aria-label={`Remove ${p.path} on ${deviceName(devices, p.device)}`}
                    disabled={busy}
                    onClick={() => setPaths(paths.filter((q) => q !== p))}
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          )}

          <WhenFeature feature="devices">
            <div className="flex min-w-0 flex-col gap-2">
              <label className="flex min-w-0 flex-col gap-1 text-sm">
                <span className="text-muted">Device</span>
                <select
                  className={input}
                  value={target?.id ?? ""}
                  disabled={busy || devices.length === 0}
                  onChange={(e) => {
                    setDeviceId(e.target.value);
                    setPath("");
                    setBrowsing(false);
                  }}
                >
                  {devices.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex min-w-0 flex-col gap-1 text-sm">
                <span className="text-muted">Folder</span>
                <input
                  className={input}
                  value={path}
                  maxLength={LIMITS.sandboxPath}
                  placeholder="/home/you/projects"
                  disabled={busy}
                  onChange={(e) => {
                    setPath(e.target.value);
                    setError(undefined);
                  }}
                />
              </label>
              <button
                type="button"
                className={secondary}
                disabled={busy || !target || !client}
                onClick={() => setBrowsing(true)}
              >
                Browse folders
              </button>
              {browsing && target && client ? (
                <FolderPicker
                  key={target.id}
                  client={client}
                  device={target}
                  initialPath={path}
                  onClose={() => setBrowsing(false)}
                  onSelect={(selected) => {
                    setPath(selected);
                    setBrowsing(false);
                    setError(undefined);
                  }}
                />
              ) : null}
              <label className="flex min-h-11 items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={ro}
                  disabled={busy}
                  onChange={(e) => setRo(e.target.checked)}
                />
                <span>Read-only</span>
              </label>
              <button
                type="button"
                className={secondary}
                disabled={busy || validating || devices.length === 0}
                onClick={() => void add()}
              >
                Add folder
              </button>
              {error ? (
                <p role="alert" className="text-sm text-danger">
                  {error}
                </p>
              ) : null}
            </div>
          </WhenFeature>
        </section>
      ) : null}
    </section>
  );
}

/**
 * The confirmation before a bot is given more reach than it had (SB-08): what it is, which
 * model steers it, which devices it may touch and which paths it may reach. The Hub asks for
 * a recent sign-in on top of this (SB-02); this is the owner's own say-so.
 */
export function AccessConfirm({
  botName,
  model,
  devices,
  allowedDevices,
  sandbox,
  widening,
  busy = false,
  onConfirm,
  onCancel,
}: {
  botName: string;
  model?: ModelRef | undefined;
  devices: readonly Device[];
  allowedDevices: Bot["allowedDevices"];
  /** The sandbox being saved, as it will be. */
  sandbox: BotSandbox;
  /** What this change adds: the host mode, the new folders, or both. */
  widening: Widening;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const folders = sandbox.mode === "scoped" ? sandbox.paths : [];
  const named = deviceNames(devices, allowedDevices);
  const devicesText =
    allowedDevices === "all" && named !== "no device yet"
      ? `every device you can reach (${named})`
      : named;

  return (
    <fieldset
      aria-label={`Confirm access for ${botName}`}
      className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-surface-2 p-3"
    >
      <h4 className="font-medium">
        {widening.host
          ? `Give "${botName}" full access?`
          : `Let "${botName}" reach these folders?`}
      </h4>
      <p className="text-sm text-muted">
        {widening.host
          ? "Full access runs this bot's tools as the device's own user: it can read every file that user can read, and run its commands."
          : "These folders are mounted into the bot's container, each read-only or read-write."}
      </p>
      <dl className="grid grid-cols-1 gap-1 text-xs text-muted md:grid-cols-2">
        <div className="flex gap-1">
          <dt>Bot</dt>
          <dd className="text-fg">{botName}</dd>
        </div>
        <div className="flex gap-1">
          <dt>Model</dt>
          <dd className="text-fg">{model?.model ?? "no model picked"}</dd>
        </div>
        <div className="flex gap-1">
          <dt>Devices</dt>
          <dd className="text-fg">{devicesText}</dd>
        </div>
        <div className="flex gap-1">
          <dt>Paths</dt>
          <dd className="text-fg">
            {widening.host
              ? "every file the device's user can reach — nothing is off limits"
              : pathSummary(folders, devices) || "none"}
          </dd>
        </div>
      </dl>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={danger}
          disabled={busy}
          onClick={onConfirm}
        >
          {widening.host ? "Give it full access" : "Let it reach them"}
        </button>
        <button type="button" className={secondary} onClick={onCancel}>
          Keep it sandboxed
        </button>
      </div>
    </fieldset>
  );
}
