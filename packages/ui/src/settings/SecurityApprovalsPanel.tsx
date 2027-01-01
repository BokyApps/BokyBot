/**
 * Settings → Security and Approvals (decisions.md 2026-12-16): the single unified place
 * where bot access, folders, repositories, device access, account-wide default approval
 * mode, Approval brain summary, and per-device approval overrides are configured.
 *
 * - **Default approval mode**: Paranoid / Auto / Yolo for the whole account
 *   (`user.setApprovalMode`), saved immediately on tap.
 * - **Approval brain**: shows which brain reviews high-risk actions in Auto mode
 *   (`brain.approval.get`) with a 1-tap link to Brains and the Antigravity ToS note.
 * - **Bot access & approvals**: for every bot, owners can configure Access (`Sandboxed`,
 *   `Folders` with Browse folders + Read-only + Add/Remove, `Full access`), Device access
 *   (`All devices` or chosen devices), Repository access (GitHub/Forgejo per-repo
 *   permissions), and per-device approval modes (`Default` / `Paranoid` / `Auto` / `Yolo`)
 *   inline when `Full access` is active.
 * - Scoped-folder and sandboxed bots always run in Yolo mode.
 *
 * Bot and device names are untrusted text and only ever go in as React text children
 * (INV-21); raw Hub error text never reaches the screen. Mobile-first: rows stack cleanly
 * on 360 px / 390 px viewports with 44 px targets and no fixed widths.
 */
import {
  type ApprovalSettings,
  applyApprovalSettingsEvent,
  type HubClient,
  overrideFor,
  withOverride,
} from "@bokybot/client";
import { useConnection, useDevices } from "@bokybot/client/react";
import {
  type ApprovalMode,
  type ApprovalSettingsBot,
  type Bot,
  type BotBrain,
  type BotId,
  type Device,
  type DeviceId,
  ErrorCode,
  type HarnessId,
  isApprovalChatModel,
  type UserId,
} from "@bokybot/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BotAvatar } from "../bots/BotAvatar.tsx";
import type { BotReposClient } from "../bots/BotRepos.tsx";
import { HARNESS_NAMES } from "../brains/BrainCards.tsx";
import { useNav } from "../shell/nav-history.ts";
import {
  APPROVAL_MODES,
  MODE_EXPLANATION,
  MODE_LABEL,
  SANDBOXED_ALWAYS_YOLO,
} from "./approval-modes.ts";
import {
  BotSecurityCard,
  type BotSecurityPatch,
  devicesFor,
} from "./BotSecurityCard.tsx";
import { SandboxHostSection } from "./SandboxHostSection.tsx";
import {
  SECURITY_BOT_REQUESTED,
  takeSecurityBotRequest,
} from "./security-bot-request.ts";

export { devicesFor };

export type SecurityClient = Pick<
  HubClient,
  | "getApprovalSettings"
  | "setBotDeviceApprovalMode"
  | "setApprovalMode"
  | "subscribeEvents"
> &
  Partial<Pick<HubClient, "request" | "botList" | "botUpdate">> &
  Partial<BotReposClient>;

const LOAD_FAILED = "Couldn't load your approval settings. Try again.";
const SAVE_FAILED = "Couldn't save that. Try again.";
const SIGNED_OUT = "Your sign-in has ended. Sign in again to change this.";
const FORBIDDEN_SAVE = "Only a bot's owner can change its access.";
const INVALID_SAVE =
  "The Hub refused that: check the access mode, folders, devices, or repositories.";
const BOTS_LOAD_FAILED = "Couldn't load full bot access details. Try again.";

/** Events after which the bot or device list itself may have changed. */
const REFETCH_ON = new Set([
  "bot.changed",
  "bot.deleted",
  "device.updated",
  "device.deleted",
]);

const pill = (active: boolean) =>
  `flex min-h-11 min-w-0 items-center justify-center rounded-card px-2 py-1 text-center text-xs font-medium sm:text-sm ${
    active
      ? "bg-accent text-accent-fg shadow-sm"
      : "text-muted hover:bg-surface-2 hover:text-fg"
  } disabled:opacity-60`;

function brainSummary(brain: BotBrain | null): string {
  if (!brain) {
    return "Automatic (uses your ready eligible brains; skips Antigravity)";
  }
  if (brain.kind === "api") {
    return brain.model
      ? `API brain · ${brain.model}`
      : "API brain · Auto (recommended)";
  }
  const name = HARNESS_NAMES[brain.runtimeId as HarnessId] ?? brain.runtimeId;
  return [
    name,
    brain.accountId === "default" ? "Default account" : brain.accountId,
    brain.model,
  ]
    .filter(Boolean)
    .join(" · ");
}

function ApprovalBrainSetting({ client }: { client: SecurityClient }) {
  const nav = useNav();
  const [summary, setSummary] = useState<string>();
  const [member, setMember] = useState(false);

  useEffect(() => {
    let current = true;
    if (client.request) {
      void client
        .request("brain.approval.get", {})
        .then(async ({ brain }) => {
          if (!current) return;
          const base = brainSummary(brain);
          setSummary(base);
          if (!brain || !client.request) return;
          const listed = await client
            .request("brain.list", {})
            .catch(() => undefined);
          if (!current || !Array.isArray(listed?.brains)) return;
          const targetId =
            brain.kind === "api"
              ? `api:${brain.providerId}`
              : `harness:${brain.runtimeId}:${brain.accountId}`;
          const match = listed.brains.find((b) => b.id === targetId);
          const modelLabel = brain.model
            ? (match?.models.find((m) => m.id === brain.model)?.label ??
              brain.model)
            : "Auto (recommended)";
          const display = match ? `${match.label} · ${modelLabel}` : base;
          const available =
            Boolean(match?.ready) &&
            (brain.kind === "api"
              ? brain.model
                ? isApprovalChatModel(brain.model) &&
                  ((match?.models.length ?? 0) === 0 ||
                    match?.models.some((m) => m.id === brain.model) === true)
                : (match?.models.length ?? 0) === 0 ||
                  match?.models.some((m) => isApprovalChatModel(m.id)) === true
              : !brain.model || isApprovalChatModel(brain.model));
          setSummary(
            available
              ? display
              : `${display} (unavailable — using Automatic fallback)`,
          );
        })
        .catch((e: unknown) => {
          if (!current) return;
          const forbidden =
            (e as { code?: number })?.code === ErrorCode.Forbidden;
          setMember(forbidden);
          setSummary(
            forbidden
              ? "The Hub owner manages this setting."
              : "Couldn't load the current Approval brain.",
          );
        });
    }
    return () => {
      current = false;
    };
  }, [client]);

  if (!client.request) return null;

  return (
    <section
      aria-labelledby="approval-brain-heading"
      className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-surface p-2.5 sm:p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="approval-brain-heading" className="text-base font-semibold">
          Approval brain
        </h2>
        {!member ? (
          <button
            type="button"
            className="min-h-11 rounded-card border border-border px-3 text-sm font-medium hover:bg-surface-2"
            onClick={() => {
              if (nav) nav.replace({ overlay: "settings", section: "brains" });
              else window.location.hash = "#settings/brains";
            }}
          >
            Change in Brains
          </button>
        ) : null}
      </div>
      {summary ? <p className="break-words text-sm">{summary}</p> : null}
      <p className="text-sm text-muted">
        Antigravity is skipped for approvals to avoid breaching Google&apos;s
        Terms of Service. Pick Claude Code, Codex, Grok, or an API brain in
        Brains.
      </p>
    </section>
  );
}

/** Writes the address to Settings → Security and Approvals; a 1-tap link from anywhere. */
export function useOpenSecuritySettings(): () => void {
  const nav = useNav();
  return useCallback(() => {
    if (nav) {
      nav.replace({ overlay: "settings", section: "security" });
      return;
    }
    try {
      window.location.hash = "#settings/security";
    } catch {
      // No location to write to; nothing to open.
    }
  }, [nav]);
}

export interface SecurityApprovalsPanelProps {
  client: SecurityClient;
  /** The Hub owner, whose full bot list is all theirs. */
  owner?: boolean;
  /** The signed-in user, who may edit access, folders, devices and repos of their own bots. */
  userId?: UserId | undefined;
  /** The caller's own non-revoked devices (for folder mounting and device access). */
  devices?: readonly Device[];
  /** Optional bot id to expand initially (for tests). */
  initialExpandedBotId?: BotId;
}

/**
 * Settings → Security and Approvals wired to the live Hub connection so owned devices stay
 * current for folder mounting and device access.
 */
export function SecurityApprovalsSection(
  props: Omit<SecurityApprovalsPanelProps, "devices">,
) {
  const devices = useDevices();
  const user = useConnection().user;
  return (
    <SecurityApprovalsPanel
      {...props}
      userId={user?.id}
      devices={devices.filter(
        (d) => d.userId === user?.id && d.revokedAt === undefined,
      )}
    />
  );
}

export function SecurityApprovalsPanel({
  client,
  owner = false,
  userId,
  devices = [],
  initialExpandedBotId,
}: SecurityApprovalsPanelProps) {
  const [settings, setSettings] = useState<ApprovalSettings>();
  const [fullBots, setFullBots] = useState<readonly Bot[]>();
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<string>();
  const [saving, setSaving] = useState<ReadonlySet<string>>(new Set());
  const [expandedBots, setExpandedBots] = useState<ReadonlySet<string>>(() =>
    initialExpandedBotId ? new Set([initialExpandedBotId]) : new Set(),
  );
  const alive = useRef(true);
  const loadGen = useRef(0);
  // Events received while a snapshot fetch is in flight are replayed on top of the
  // resolved snapshot so a slow load never rolls back a newer live update.
  const pendingEvents = useRef<
    Array<Parameters<typeof applyApprovalSettingsEvent>[1]>
  >([]);

  const load = useCallback(async () => {
    const gen = ++loadGen.current;
    pendingEvents.current = [];
    try {
      const [fetched, botsOutcome] = await Promise.all([
        client.getApprovalSettings(),
        client.botList
          ? client.botList().then(
              (value) => ({ ok: true as const, value }),
              () => ({ ok: false as const }),
            )
          : Promise.resolve(undefined),
      ]);
      if (!alive.current || gen !== loadGen.current) return;
      const next = pendingEvents.current.reduce(
        (acc, ev) => applyApprovalSettingsEvent(acc, ev),
        fetched,
      );
      pendingEvents.current = [];
      setSettings(next);
      if (botsOutcome !== undefined) {
        if (botsOutcome.ok) {
          setFullBots(botsOutcome.value.bots);
        } else {
          // Clear any stale bot snapshot so cards never compare or save against outdated state.
          setFullBots(undefined);
          setStatus(BOTS_LOAD_FAILED);
        }
      }
      setError(undefined);
    } catch {
      if (alive.current && gen === loadGen.current) setError(LOAD_FAILED);
    }
  }, [client]);

  useEffect(() => {
    alive.current = true;
    void load();
    const stop = client.subscribeEvents((event) => {
      if (REFETCH_ON.has(event.type)) {
        void load();
        return;
      }
      pendingEvents.current.push(event);
      setSettings((current) =>
        current ? applyApprovalSettingsEvent(current, event) : current,
      );
    });
    return () => {
      alive.current = false;
      stop();
    };
  }, [client, load]);

  // Honor deep-links from Bot Settings ("Manage access & approvals in Security and Approvals →").
  const openRequested = useCallback(() => {
    if (!settings) return;
    const id = takeSecurityBotRequest((botId) =>
      settings.bots.some((b) => b.id === botId),
    );
    if (id === undefined) return;
    setExpandedBots((prev) => new Set(prev).add(id));
    if (typeof document !== "undefined") {
      requestAnimationFrame(() => {
        const el = document.getElementById(`security-bot-${id}`);
        el?.scrollIntoView?.({ block: "nearest" });
      });
    }
  }, [settings]);

  useEffect(() => {
    openRequested();
    if (typeof window === "undefined") return;
    window.addEventListener(SECURITY_BOT_REQUESTED, openRequested);
    return () =>
      window.removeEventListener(SECURITY_BOT_REQUESTED, openRequested);
  }, [openRequested]);

  const fullBotById = useMemo(
    () =>
      new Map(
        (fullBots ?? [])
          .filter((b) => userId === undefined || b.userId === userId)
          .map((b) => [b.id, b] as const),
      ),
    [fullBots, userId],
  );

  const failed = (e: unknown) => {
    const code = (e as { code?: number })?.code;
    if (code === ErrorCode.ReauthRequired) return SIGNED_OUT;
    if (code === ErrorCode.Forbidden) return FORBIDDEN_SAVE;
    if (code === ErrorCode.InvalidParams) return INVALID_SAVE;
    return SAVE_FAILED;
  };

  const track = (key: string, on: boolean) =>
    setSaving((prev) => {
      const next = new Set(prev);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });

  const setDefault = async (mode: ApprovalMode) => {
    if (!settings || settings.defaultMode === mode || saving.has("default"))
      return;
    const before = settings.defaultMode;
    setSettings((s) => (s ? { ...s, defaultMode: mode } : s));
    setStatus(undefined);
    track("default", true);
    try {
      await client.setApprovalMode(mode);
      if (alive.current)
        setStatus(`Saved: your default is now ${MODE_LABEL[mode]}.`);
    } catch (e) {
      if (!alive.current) return;
      setSettings((s) => (s ? { ...s, defaultMode: before } : s));
      setStatus(failed(e));
    } finally {
      if (alive.current) track("default", false);
    }
  };

  const setOverride = async (
    bot: ApprovalSettingsBot,
    deviceId: DeviceId,
    deviceName: string,
    mode: ApprovalMode | null,
  ) => {
    if (!settings) return;
    const key = `${bot.id}:${deviceId}`;
    if (saving.has(key) || overrideFor(settings, bot.id, deviceId) === mode)
      return;
    const before = overrideFor(settings, bot.id, deviceId);
    const put = (m: ApprovalMode | null) =>
      setSettings((s) =>
        s
          ? { ...s, overrides: withOverride(s.overrides, bot.id, deviceId, m) }
          : s,
      );
    put(mode);
    setStatus(undefined);
    track(key, true);
    try {
      await client.setBotDeviceApprovalMode(bot.id, deviceId, mode);
      if (alive.current)
        setStatus(
          `Saved: ${bot.name} on ${deviceName} is ${
            mode === null ? "back to Default" : `now ${MODE_LABEL[mode]}`
          }.`,
        );
    } catch (e) {
      if (!alive.current) return;
      put(before);
      setStatus(failed(e));
    } finally {
      if (alive.current) track(key, false);
    }
  };

  const saveBotSecurity = async (
    botId: BotId,
    patch: BotSecurityPatch,
  ): Promise<boolean> => {
    if (!client.botUpdate) return false;
    setStatus(undefined);
    try {
      const res = await client.botUpdate({
        botId,
        ...(patch.sandbox !== undefined ? { sandbox: patch.sandbox } : {}),
        ...(patch.allowedDevices !== undefined
          ? { allowedDevices: patch.allowedDevices }
          : {}),
        ...(patch.repos !== undefined ? { repos: patch.repos } : {}),
      });
      await load();
      if (alive.current) {
        if (res.warnings?.length) {
          setStatus(res.warnings.join(" "));
        } else {
          setStatus(`Saved security settings for ${res.bot.name}.`);
        }
      }
      return true;
    } catch (e) {
      if (alive.current) setStatus(failed(e));
      return false;
    }
  };

  const toggleExpand = (botId: BotId) => {
    setExpandedBots((prev) => {
      const next = new Set(prev);
      if (next.has(botId)) next.delete(botId);
      else next.add(botId);
      return next;
    });
  };

  if (!settings) {
    return error ? (
      <div className="flex flex-col items-start gap-2">
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
        <button
          type="button"
          onClick={() => void load()}
          className="min-h-11 rounded-card border border-border px-3 py-2 text-sm"
        >
          Try again
        </button>
      </div>
    ) : (
      <p className="text-sm text-muted">Loading approval settings…</p>
    );
  }

  const canManageBots =
    (owner || userId !== undefined) &&
    Boolean(client.botUpdate) &&
    fullBots !== undefined;
  const fullAccess = settings.bots.filter((b) => b.sandboxMode === "host");
  const boxedIn = settings.bots.filter((b) => b.sandboxMode !== "host");

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <section
        aria-labelledby="security-default-heading"
        className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-2.5 sm:p-3"
      >
        <h2 id="security-default-heading" className="text-base font-semibold">
          Default approval mode
        </h2>
        <div
          role="radiogroup"
          aria-label="Default approval mode"
          className="grid grid-cols-3 gap-1 rounded-card border border-border bg-bg p-1"
        >
          {APPROVAL_MODES.map((m) => (
            // biome-ignore lint/a11y/useSemanticElements: a pill segmented control, not native radios
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={settings.defaultMode === m}
              disabled={saving.has("default")}
              onClick={() => void setDefault(m)}
              className={pill(settings.defaultMode === m)}
            >
              {MODE_LABEL[m]}
            </button>
          ))}
        </div>
        <ul className="flex flex-col gap-1 text-sm">
          {APPROVAL_MODES.map((m) => (
            <li
              key={m}
              className={settings.defaultMode === m ? "text-fg" : "text-muted"}
            >
              <span className="font-medium">{MODE_LABEL[m]}:</span>{" "}
              {MODE_EXPLANATION[m]}
            </li>
          ))}
        </ul>
      </section>

      <ApprovalBrainSetting client={client} />
      {owner ? <SandboxHostSection client={client} /> : null}
      <p className="rounded-card border border-border bg-surface-2 px-3 py-2 text-sm">
        {SANDBOXED_ALWAYS_YOLO}
      </p>

      {canManageBots ? (
        <section
          aria-labelledby="security-bots-heading"
          className="flex min-w-0 flex-col gap-3"
        >
          <div className="flex flex-col gap-0.5">
            <h2 id="security-bots-heading" className="text-base font-semibold">
              Bot access &amp; approvals
            </h2>
            <p className="text-xs text-muted">
              Choose each bot&apos;s access level, folders, devices,
              repositories, and per-device approval modes.
            </p>
          </div>
          {fullAccess.length === 0 ? (
            <p className="text-sm text-muted">
              None of your bots has full system access, so every bot runs in
              Yolo inside its sandbox.
            </p>
          ) : null}
          {settings.bots.length === 0 ? (
            <p className="text-sm text-muted">No bots yet.</p>
          ) : (
            <ul className="flex min-w-0 flex-col gap-3">
              {settings.bots.map((bot) => (
                <BotSecurityCard
                  key={bot.id}
                  bot={bot}
                  fullBot={fullBotById.get(bot.id)}
                  settings={settings}
                  ownedDevices={devices}
                  canEdit={Boolean(fullBotById.get(bot.id))}
                  expanded={expandedBots.has(bot.id)}
                  onToggleExpand={() => toggleExpand(bot.id)}
                  savingKeys={saving}
                  onSetOverride={(deviceId, deviceName, mode) =>
                    setOverride(bot, deviceId, deviceName, mode)
                  }
                  onSaveSecurity={saveBotSecurity}
                  client={client}
                />
              ))}
            </ul>
          )}
        </section>
      ) : (
        <>
          <section
            aria-labelledby="security-bots-heading"
            className="flex min-w-0 flex-col gap-3"
          >
            <h2 id="security-bots-heading" className="text-base font-semibold">
              Bots with full system access
            </h2>
            {fullAccess.length === 0 ? (
              <p className="text-sm text-muted">
                None of your bots has full system access, so every bot runs in
                Yolo inside its sandbox.
              </p>
            ) : (
              <ul className="flex min-w-0 flex-col gap-3">
                {fullAccess.map((bot) => (
                  <BotSecurityCard
                    key={bot.id}
                    bot={bot}
                    fullBot={fullBotById.get(bot.id)}
                    settings={settings}
                    ownedDevices={devices}
                    canEdit={false}
                    expanded={false}
                    onToggleExpand={() => {}}
                    savingKeys={saving}
                    onSetOverride={(deviceId, deviceName, mode) =>
                      setOverride(bot, deviceId, deviceName, mode)
                    }
                    onSaveSecurity={saveBotSecurity}
                    client={client}
                  />
                ))}
              </ul>
            )}
          </section>

          {boxedIn.length > 0 ? (
            <section
              aria-labelledby="security-boxed-heading"
              className="flex min-w-0 flex-col gap-2"
            >
              <h2
                id="security-boxed-heading"
                className="text-base font-semibold"
              >
                Always Yolo
              </h2>
              <p className="text-sm text-muted">
                These bots work inside a sandbox or chosen folders, so they
                never ask.
              </p>
              <ul className="flex min-w-0 flex-wrap gap-2">
                {boxedIn.map((bot) => (
                  <li
                    key={bot.id}
                    className="flex min-h-11 min-w-0 max-w-full items-center gap-2 rounded-card border border-border bg-surface px-3 py-1 text-sm"
                  >
                    <BotAvatar avatar={bot.avatar} className="size-6" />
                    <span className="min-w-0 truncate" dir="auto">
                      {bot.name}
                    </span>
                    <span className="shrink-0 text-xs text-muted">
                      {bot.sandboxMode === "scoped" ? "Folders" : "Sandboxed"} ·
                      Yolo
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      )}

      {status ? (
        <p role="status" className="text-sm">
          {status}
        </p>
      ) : null}
    </div>
  );
}
