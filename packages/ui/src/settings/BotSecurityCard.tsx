/**
 * One bot's unified Security & Approvals card inside Settings → Security and Approvals.
 *
 * Combines:
 * - Access level (`Sandboxed`, `Folders` with full folder list / Browse / Read-only / Add & Remove,
 *   or `Full access`), with widening confirmation (`AccessConfirm`) before saving wider reach.
 * - Device access (`All devices` or specific devices).
 * - Per-device approval modes (`Default` / `Paranoid` / `Auto` / `Yolo`) cleanly inline for each
 *   allowed device when `Full access` is active (saved instantly on tap).
 * - Repository access (`BotRepos`: GitHub / Forgejo per-repo permissions, Add / Remove / Sync).
 *
 * Mobile-first: no fixed widths, 44 px minimum tap targets, 2x2 → 4-col approval pill grid,
 * and every untrusted bot/device/repo string is rendered strictly as text children.
 */
import {
  type ApprovalSettings,
  effectiveModeFor,
  type HubClient,
  overrideFor,
} from "@bokybot/client";
import type {
  ApprovalMode,
  ApprovalSettingsBot,
  Bot,
  BotId,
  BotRepoAccess,
  BotSandbox,
  Device,
  DeviceId,
  DeviceShareAccess,
} from "@bokybot/protocol";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ACCESS_LABEL,
  AccessConfirm,
  BotAccess,
  SANDBOXED,
  wideningSandbox,
} from "../bots/BotAccess.tsx";
import { BotAvatar } from "../bots/BotAvatar.tsx";
import { BotRepos, type BotReposClient } from "../bots/BotRepos.tsx";
import { apiModelOf, brainOfBot } from "../brains/BrainPicker";
import { APPROVAL_MODES, MODE_LABEL } from "./approval-modes.ts";

const primaryBtn =
  "min-h-11 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";
const secondaryBtn =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg hover:bg-surface-2 disabled:opacity-60";
const HOST_SANDBOX: BotSandbox = { mode: "host" };
const EMPTY_SCOPED_SANDBOX: BotSandbox = { mode: "scoped", paths: [] };
const EMPTY_REPOS: readonly BotRepoAccess[] = [];
const pill = (active: boolean) =>
  `flex min-h-11 min-w-0 items-center justify-center rounded-card px-2 py-1 text-center text-xs font-medium sm:text-sm ${
    active
      ? "bg-accent text-accent-fg shadow-sm"
      : "text-muted hover:bg-surface-2 hover:text-fg"
  } disabled:opacity-60`;

/** The devices a bot may use, in the order the Hub lists them. */
export function devicesFor(
  bot: Pick<ApprovalSettingsBot, "allowedDevices">,
  devices: ApprovalSettings["devices"],
): ApprovalSettings["devices"] {
  if (bot.allowedDevices === "all") return devices;
  const allowed = new Set<string>(bot.allowedDevices);
  return devices.filter((d) => allowed.has(d.id));
}

function sandboxEqual(a: BotSandbox, b: BotSandbox): boolean {
  if (a.mode !== b.mode) return false;
  if (a.mode !== "scoped" || b.mode !== "scoped") return true;
  if (a.paths.length !== b.paths.length) return false;
  return a.paths.every(
    (p, i) =>
      p.device === b.paths[i]?.device &&
      p.path === b.paths[i]?.path &&
      Boolean(p.ro) === Boolean(b.paths[i]?.ro),
  );
}

function allowedDevicesEqual(
  a: Bot["allowedDevices"],
  b: Bot["allowedDevices"],
): boolean {
  if (a === "all" || b === "all") return a === b;
  if (a.length !== b.length) return false;
  const setA = new Set<string>(a);
  return b.every((id) => setA.has(id));
}

function reposEqual(
  a: readonly BotRepoAccess[],
  b: readonly BotRepoAccess[],
): boolean {
  if (a.length !== b.length) return false;
  return a.every(
    (r, i) =>
      r.accountId === b[i]?.accountId &&
      r.owner === b[i]?.owner &&
      r.name === b[i]?.name &&
      r.permission === b[i]?.permission,
  );
}

function accessSummaryBadge(
  sandboxMode: ApprovalSettingsBot["sandboxMode"],
  fullBot: Bot | undefined,
): string {
  if (sandboxMode === "host") return ACCESS_LABEL.host;
  if (sandboxMode === "scoped") {
    const count =
      fullBot?.sandbox.mode === "scoped" ? fullBot.sandbox.paths.length : 0;
    return count > 0
      ? `${ACCESS_LABEL.scoped} (${count}) · Always Yolo`
      : `${ACCESS_LABEL.scoped} · Always Yolo`;
  }
  return `${ACCESS_LABEL.sandboxed} · Always Yolo`;
}

function deviceSummaryText(
  allowedDevices: Bot["allowedDevices"],
  allDevicesCount: number,
): string {
  if (allowedDevices === "all") return "All devices";
  if (allowedDevices.length === 0) return "No devices";
  if (allowedDevices.length === 1) return "1 device";
  if (allDevicesCount > 0 && allowedDevices.length === allDevicesCount) {
    return `${allowedDevices.length} devices`;
  }
  return `${allowedDevices.length} devices`;
}

export interface BotSecurityPatch {
  sandbox?: BotSandbox;
  allowedDevices?: Bot["allowedDevices"];
  repos?: BotRepoAccess[];
}

export interface BotSecurityCardProps {
  bot: ApprovalSettingsBot;
  fullBot?: Bot | undefined;
  settings: ApprovalSettings;
  ownedDevices: readonly Device[];
  canEdit: boolean;
  expanded: boolean;
  onToggleExpand: () => void;
  savingKeys: ReadonlySet<string>;
  onSetOverride: (
    deviceId: DeviceId,
    deviceName: string,
    mode: ApprovalMode | null,
  ) => Promise<void>;
  onSaveSecurity: (botId: BotId, patch: BotSecurityPatch) => Promise<boolean>;
  client: Partial<Pick<HubClient, "request">> & Partial<BotReposClient>;
}

export function BotSecurityCard({
  bot,
  fullBot,
  settings,
  ownedDevices,
  canEdit,
  expanded,
  onToggleExpand,
  savingKeys,
  onSetOverride,
  onSaveSecurity,
  client,
}: BotSecurityCardProps) {
  const detailsId = useId();
  const savedSandbox: BotSandbox =
    fullBot?.sandbox ??
    (bot.sandboxMode === "host"
      ? HOST_SANDBOX
      : bot.sandboxMode === "scoped"
        ? EMPTY_SCOPED_SANDBOX
        : SANDBOXED);
  const savedAllowedDevices: Bot["allowedDevices"] =
    fullBot?.allowedDevices ?? bot.allowedDevices;
  const savedRepos: readonly BotRepoAccess[] = fullBot?.repos ?? EMPTY_REPOS;

  const [sandbox, setSandbox] = useState<BotSandbox>(savedSandbox);
  const [allowedDevices, setAllowedDevices] =
    useState<Bot["allowedDevices"]>(savedAllowedDevices);
  const [repos, setRepos] = useState<BotRepoAccess[]>(() => [...savedRepos]);
  const [reposTouched, setReposTouched] = useState(false);
  const [asking, setAsking] = useState(false);
  const [savingBot, setSavingBot] = useState(false);

  const sandboxChanged = !sandboxEqual(sandbox, savedSandbox);
  const devicesChanged = !allowedDevicesEqual(
    allowedDevices,
    savedAllowedDevices,
  );
  const reposChanged = reposTouched && !reposEqual(repos, savedRepos);
  const dirty = sandboxChanged || devicesChanged || reposChanged;

  const savedSignature = useMemo(
    () =>
      JSON.stringify({
        sandbox: savedSandbox,
        allowedDevices: savedAllowedDevices,
        repos: savedRepos,
      }),
    [savedSandbox, savedAllowedDevices, savedRepos],
  );
  const lastSyncedSignature = useRef(savedSignature);

  // Keep draft synchronized with live Hub snapshots when the saved state actually changed
  // and the user has no unsaved edits.
  useEffect(() => {
    if (lastSyncedSignature.current === savedSignature) return;
    if (dirty) return;
    lastSyncedSignature.current = savedSignature;
    setSandbox(savedSandbox);
    setAllowedDevices(savedAllowedDevices);
    setRepos([...savedRepos]);
    setReposTouched(false);
    setAsking(false);
  }, [dirty, savedSignature, savedSandbox, savedAllowedDevices, savedRepos]);

  const widening = useMemo(
    () => wideningSandbox(savedSandbox, sandbox),
    [savedSandbox, sandbox],
  );

  // Use accessible devices (owned + shared) for device access toggles, carrying `sharedAccess`
  // from either the live store or approval settings. Folder mounting stays owned-only.
  const editableDevices = useMemo(() => {
    const shareById = new Map(
      settings.devices.map((d) => [d.id, d.sharedAccess] as const),
    );
    if (ownedDevices.length > 0) {
      return ownedDevices.map((d) => {
        const sharedAccess = d.sharedAccess ?? shareById.get(d.id);
        return sharedAccess ? { ...d, sharedAccess } : d;
      });
    }
    return settings.devices.map(
      (d) =>
        ({
          id: d.id,
          name: d.name,
          status: d.status,
          ...(d.sharedAccess ? { sharedAccess: d.sharedAccess } : {}),
          userId: fullBot?.userId ?? ("usr_self" as Device["userId"]),
          kind: "desktop",
          createdAt: 0,
        }) as Device,
    );
  }, [ownedDevices, settings.devices, fullBot?.userId]);

  const folderMountDevices = useMemo(
    () => editableDevices.filter((d) => d.sharedAccess === undefined),
    [editableDevices],
  );

  const statusByDeviceId = useMemo(
    () => new Map(settings.devices.map((d) => [d.id, d.status] as const)),
    [settings.devices],
  );

  const allowedOnSaved = devicesFor(bot, settings.devices);
  const shared = (fullBot?.sharedWith?.length ?? 0) > 0;
  const apiModel = fullBot
    ? (apiModelOf(brainOfBot(fullBot)) ?? undefined)
    : undefined;
  const repoCount = savedRepos.length;

  const commitSave = async () => {
    setSavingBot(true);
    try {
      const patch: BotSecurityPatch = {
        ...(sandboxChanged ? { sandbox } : {}),
        ...(devicesChanged ? { allowedDevices } : {}),
        ...(reposChanged ? { repos } : {}),
      };
      const ok = await onSaveSecurity(bot.id, patch);
      if (ok) {
        setReposTouched(false);
        setAsking(false);
      }
    } finally {
      setSavingBot(false);
    }
  };

  const handleSaveClick = () => {
    if (!dirty || savingBot) return;
    if (widening.host || widening.folders.length > 0) {
      setAsking(true);
      return;
    }
    void commitSave();
  };

  const handleReset = () => {
    setSandbox(savedSandbox);
    setAllowedDevices(savedAllowedDevices);
    setRepos([...savedRepos]);
    setReposTouched(false);
    setAsking(false);
  };

  const isDeviceAllowedInDraft = (deviceId: DeviceId): boolean =>
    allowedDevices === "all" || allowedDevices.includes(deviceId);
  const isDeviceAllowedInSaved = (deviceId: DeviceId): boolean =>
    savedAllowedDevices === "all" || savedAllowedDevices.includes(deviceId);

  return (
    <li
      id={`security-bot-${bot.id}`}
      className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-2.5 sm:p-3"
    >
      <div className="flex min-w-0 items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <BotAvatar avatar={bot.avatar} className="size-9 shrink-0" />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <h3 className="min-w-0 truncate font-medium text-fg" dir="auto">
              {bot.name}
            </h3>
            <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted">
              <span className="font-medium text-fg">
                {accessSummaryBadge(bot.sandboxMode, fullBot)}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {deviceSummaryText(
                  savedAllowedDevices,
                  settings.devices.length,
                )}
              </span>
              {repoCount > 0 ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>
                    {repoCount} {repoCount === 1 ? "repo" : "repos"}
                  </span>
                </>
              ) : null}
            </p>
          </div>
        </div>
        {canEdit ? (
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={detailsId}
            aria-label={`${expanded ? "Close" : "Configure"} ${bot.name} security`}
            onClick={onToggleExpand}
            className="flex min-h-11 shrink-0 items-center gap-1 rounded-card border border-border px-3 py-1.5 text-xs font-medium text-fg hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:text-sm"
          >
            <span>{expanded ? "Done" : "Configure"}</span>
            <span aria-hidden="true">{expanded ? "▴" : "▾"}</span>
          </button>
        ) : null}
      </div>

      {/* Collapsed quick view: Full access bots show instant 1-tap per-device approval modes. */}
      {!expanded && bot.sandboxMode === "host" ? (
        allowedOnSaved.length === 0 ? (
          <p className="text-sm text-muted">
            This bot can&apos;t use any device yet.
          </p>
        ) : (
          <ul className="flex min-w-0 flex-col divide-y divide-border">
            {allowedOnSaved.map((device) => (
              <DeviceApprovalRow
                key={device.id}
                botId={bot.id}
                deviceName={device.name}
                online={device.status === "online"}
                sharedAccess={device.sharedAccess}
                override={overrideFor(settings, bot.id, device.id)}
                defaultMode={settings.defaultMode}
                effective={effectiveModeFor(settings, bot, device.id)}
                busy={savingKeys.has(`${bot.id}:${device.id}`)}
                onPick={(mode) =>
                  void onSetOverride(device.id, device.name, mode)
                }
              />
            ))}
          </ul>
        )
      ) : null}

      {/* Expanded full security editor (owner only). */}
      {expanded && canEdit ? (
        <div
          id={detailsId}
          className="flex min-w-0 flex-col gap-4 border-t border-border pt-3"
        >
          <BotAccess
            client={
              client.request
                ? { request: client.request.bind(client) }
                : undefined
            }
            sandbox={sandbox}
            devices={folderMountDevices}
            shared={shared}
            migrated={fullBot?.sandboxMigrated === true}
            busy={savingBot}
            onChange={(next) => {
              setAsking(false);
              setSandbox(next);
            }}
          />

          {sandbox.mode !== "host" ? (
            <p className="rounded-card border border-border bg-surface-2 px-3 py-2 text-xs text-muted">
              {sandbox.mode === "scoped"
                ? "Folders bots always run in Yolo mode inside their allowed folders — no approval prompts needed."
                : "Sandboxed bots always run in Yolo mode inside their container — no approval prompts needed."}
            </p>
          ) : null}

          <fieldset className="flex min-w-0 flex-col gap-2">
            <legend className="text-sm font-medium">
              {sandbox.mode === "host"
                ? "Device access & approval modes"
                : "Device access"}
            </legend>
            <label className="flex min-h-11 items-center gap-2 text-sm">
              <input
                type="checkbox"
                className="size-4 shrink-0"
                aria-label={`All devices for ${bot.name}`}
                checked={allowedDevices === "all"}
                disabled={savingBot}
                onChange={(e) =>
                  setAllowedDevices(e.currentTarget.checked ? "all" : [])
                }
              />
              <span>All devices</span>
            </label>

            {editableDevices.length === 0 ? (
              <p className="text-sm text-muted">
                No devices of yours yet. Pair one first.
              </p>
            ) : (
              <ul className="flex min-w-0 flex-col gap-2">
                {editableDevices.map((d) => {
                  const allowed = isDeviceAllowedInDraft(d.id);
                  const savedAllowed = isDeviceAllowedInSaved(d.id);
                  const online =
                    (statusByDeviceId.get(d.id) ?? d.status) === "online";
                  // Live per-device approval modes mutate immediately, so show them only
                  // when the saved bot is already Full access and already allows this device.
                  const showApprovals =
                    savedSandbox.mode === "host" &&
                    sandbox.mode === "host" &&
                    savedAllowed &&
                    allowed &&
                    d.sharedAccess?.level !== "read_only";
                  const pendingApprovals =
                    sandbox.mode === "host" &&
                    allowed &&
                    !showApprovals &&
                    d.sharedAccess?.level !== "read_only";
                  return (
                    <li
                      key={d.id}
                      className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-bg/60 p-2.5"
                    >
                      <label className="flex min-h-11 min-w-0 items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          className="size-4 shrink-0"
                          checked={allowed}
                          disabled={savingBot || allowedDevices === "all"}
                          onChange={(e) => {
                            const on = e.currentTarget.checked;
                            setAllowedDevices((prev) =>
                              on
                                ? [
                                    ...new Set([
                                      ...(prev === "all" ? [] : prev),
                                      d.id,
                                    ]),
                                  ]
                                : prev === "all"
                                  ? []
                                  : prev.filter((id) => id !== d.id),
                            );
                          }}
                        />
                        <span
                          aria-hidden="true"
                          className={`size-2 shrink-0 rounded-full ${
                            online ? "bg-accent" : "bg-muted"
                          }`}
                        />
                        <span
                          className="min-w-0 flex-1 truncate font-medium text-fg"
                          dir="auto"
                        >
                          {d.name}
                        </span>
                        <span className="sr-only">
                          {online ? "online" : "offline"}
                        </span>
                      </label>

                      {d.sharedAccess ? (
                        <SharedDeviceBadges sharedAccess={d.sharedAccess} />
                      ) : null}

                      {d.sharedAccess?.level === "read_only" && allowed ? (
                        <p className="text-xs text-muted">
                          Read-only share — writes, edits, shell, terminals, and
                          GUI are blocked even in Full access or Yolo.
                        </p>
                      ) : showApprovals ? (
                        <>
                          {d.sharedAccess?.scope === "folders" ? (
                            <p className="text-xs text-muted">
                              Restricted to shared folders — shell, terminals,
                              and GUI are blocked.
                            </p>
                          ) : null}
                          <DeviceApprovalControls
                            botId={bot.id}
                            deviceName={d.name}
                            override={overrideFor(settings, bot.id, d.id)}
                            defaultMode={settings.defaultMode}
                            effective={effectiveModeFor(settings, bot, d.id)}
                            busy={savingKeys.has(`${bot.id}:${d.id}`)}
                            onPick={(mode) =>
                              void onSetOverride(d.id, d.name, mode)
                            }
                          />
                        </>
                      ) : pendingApprovals ? (
                        <p className="text-xs text-muted">
                          Save changes to configure per-device approval modes.
                        </p>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </fieldset>

          <BotRepos
            botId={bot.id}
            repos={repos}
            busy={savingBot}
            client={client}
            onChange={(next) => {
              setRepos(next);
              setReposTouched(true);
            }}
          />

          {asking ? (
            <AccessConfirm
              botName={bot.name}
              model={apiModel}
              devices={editableDevices}
              allowedDevices={allowedDevices}
              sandbox={sandbox}
              widening={widening}
              busy={savingBot}
              onConfirm={() => void commitSave()}
              onCancel={() => setAsking(false)}
            />
          ) : null}

          {dirty ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-accent/40 bg-surface-2 p-2.5">
              <span className="text-xs font-medium text-fg">
                Unsaved security changes
              </span>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={savingBot}
                  onClick={handleReset}
                  className={secondaryBtn}
                >
                  Reset
                </button>
                <button
                  type="button"
                  disabled={savingBot}
                  onClick={handleSaveClick}
                  className={primaryBtn}
                >
                  {savingBot ? "Saving…" : "Save changes"}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function SharedDeviceBadges({
  sharedAccess,
}: {
  sharedAccess: DeviceShareAccess;
}) {
  const folderCount = sharedAccess.allowedFolders?.length ?? 0;
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs">
      <span className="rounded-card border border-border bg-surface-2 px-1.5 py-0.5 text-muted">
        Shared by {sharedAccess.ownerName}
      </span>
      <span className="rounded-card border border-border bg-surface-2 px-1.5 py-0.5 font-medium text-fg">
        {sharedAccess.level === "trusted" ? "Trusted" : "Read-only"}
      </span>
      <span className="rounded-card border border-border bg-surface-2 px-1.5 py-0.5 text-muted">
        {sharedAccess.scope === "folders"
          ? `${folderCount} ${folderCount === 1 ? "folder" : "folders"}`
          : "Whole device"}
      </span>
    </div>
  );
}

export function DeviceApprovalRow({
  botId,
  deviceName,
  online,
  sharedAccess,
  override,
  defaultMode,
  effective,
  busy,
  onPick,
}: {
  botId: BotId;
  deviceName: string;
  online: boolean;
  sharedAccess?: DeviceShareAccess | undefined;
  override: ApprovalMode | null;
  defaultMode: ApprovalMode;
  effective: ApprovalMode;
  busy: boolean;
  onPick: (mode: ApprovalMode | null) => void;
}) {
  return (
    <li
      data-bot-id={botId}
      className="flex min-w-0 flex-col gap-2 py-2.5 first:pt-1 last:pb-0"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-2 text-sm">
          <span
            aria-hidden="true"
            className={`size-2 shrink-0 rounded-full ${
              online ? "bg-accent" : "bg-muted"
            }`}
          />
          <span className="min-w-0 truncate" dir="auto">
            {deviceName}
          </span>
          <span className="sr-only">{online ? "online" : "offline"}</span>
        </span>
        <span className="shrink-0 text-xs text-muted">
          {sharedAccess?.level === "read_only"
            ? "Read-only share"
            : `Effective: ${MODE_LABEL[effective]}`}
        </span>
      </div>
      {sharedAccess ? <SharedDeviceBadges sharedAccess={sharedAccess} /> : null}
      {sharedAccess?.level === "read_only" ? (
        <p className="text-xs text-muted">
          Read-only share — writes, edits, shell, terminals, and GUI are
          blocked.
        </p>
      ) : (
        <DeviceApprovalControls
          botId={botId}
          deviceName={deviceName}
          override={override}
          defaultMode={defaultMode}
          effective={effective}
          busy={busy}
          onPick={onPick}
          showEffective={false}
        />
      )}
    </li>
  );
}

function DeviceApprovalControls({
  botId,
  deviceName,
  override,
  defaultMode,
  effective,
  busy,
  onPick,
  showEffective = true,
}: {
  botId: BotId;
  deviceName: string;
  override: ApprovalMode | null;
  defaultMode: ApprovalMode;
  effective: ApprovalMode;
  busy: boolean;
  onPick: (mode: ApprovalMode | null) => void;
  showEffective?: boolean;
}) {
  const choices: readonly {
    value: ApprovalMode | null;
    label: string;
  }[] = [
    { value: null, label: `Default (${MODE_LABEL[defaultMode]})` },
    ...APPROVAL_MODES.map((m) => ({ value: m, label: MODE_LABEL[m] })),
  ];

  return (
    <div className="flex min-w-0 flex-col gap-1" data-bot-id={botId}>
      {showEffective ? (
        <div className="flex items-center justify-between gap-2 text-xs text-muted">
          <span>Approval mode</span>
          <span>Effective: {MODE_LABEL[effective]}</span>
        </div>
      ) : null}
      <div
        role="radiogroup"
        aria-label={`Approval mode on ${deviceName}`}
        className="grid grid-cols-2 gap-1 rounded-card border border-border bg-bg p-1 sm:grid-cols-4"
      >
        {choices.map((c) => (
          // biome-ignore lint/a11y/useSemanticElements: a pill segmented control, not native radios
          <button
            key={c.value ?? "default"}
            type="button"
            role="radio"
            aria-checked={override === c.value}
            disabled={busy}
            onClick={() => onPick(c.value)}
            className={pill(override === c.value)}
          >
            {c.label}
          </button>
        ))}
      </div>
    </div>
  );
}
