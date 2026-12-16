/**
 * Settings → Security and Approvals (decisions.md 2026-12-16): the one place approval modes
 * are set, canonical on the Hub and live on every client.
 *
 * - **Default approval mode**: Paranoid / Auto / Yolo for the whole account
 *   (`user.setApprovalMode`).
 * - **Per bot, per device**: for each bot with full system access (`sandboxMode === "host"`),
 *   each device it may use gets `Default | Paranoid | Auto | Yolo`
 *   (`approval.setBotDeviceMode`). On Default the row says which mode that means.
 * - Scoped-folder and sandboxed bots always run in Yolo, so they get no controls, only a note.
 *
 * Every tap saves at once (optimistic, rolled back with a fixed sentence on failure): there
 * is no Save button and no "confirm it's you" step. `user.approvalMode.changed` and
 * `approval.botDeviceMode.changed` from any other client update the screen live.
 *
 * Bot and device names are untrusted text and only ever go in as React text children
 * (INV-21); a Hub error never reaches the screen. Mobile first: rows stack, the pills share a
 * four-column grid with 44 px targets, and nothing has a fixed width.
 */
import {
  type ApprovalSettings,
  applyApprovalSettingsEvent,
  effectiveModeFor,
  type HubClient,
  overrideFor,
  withOverride,
} from "@bokybot/client";
import {
  type ApprovalMode,
  type ApprovalSettingsBot,
  type BotId,
  type BotBrain,
  type DeviceId,
  ErrorCode,
} from "@bokybot/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { BotAvatar } from "../bots/BotAvatar.tsx";
import { useNav } from "../shell/nav-history.ts";
import {
  APPROVAL_MODES,
  MODE_EXPLANATION,
  MODE_LABEL,
  SANDBOXED_ALWAYS_YOLO,
} from "./approval-modes.ts";

export type SecurityClient = Pick<
  HubClient,
  | "getApprovalSettings"
  | "setBotDeviceApprovalMode"
  | "setApprovalMode"
  | "subscribeEvents"
> & Partial<Pick<HubClient,"request">>;

function brainSummary(brain:BotBrain|null){
  if(!brain)return "Automatic (uses your ready eligible brains; skips Antigravity)";
  if(brain.kind==="api")return brain.model?`API brain · ${brain.model}`:"API brain";
  const name=brain.runtimeId==="claude-code"?"Claude Code":brain.runtimeId==="codex"?"Codex":brain.runtimeId==="grok"?"Grok":"Unavailable";
  return [name,brain.accountId==="default"?"Default account":brain.accountId,brain.model].filter(Boolean).join(" · ");
}

function ApprovalBrainSetting({client}:{client:SecurityClient}){
  const nav=useNav();
  const [summary,setSummary]=useState<string>();
  const [member,setMember]=useState(false);
  useEffect(()=>{
    let current=true;
    if(client.request)void client.request("brain.approval.get",{}).then(({brain})=>{
      if(current)setSummary(brainSummary(brain));
    }).catch((e:unknown)=>{
      if(!current)return;
      const forbidden=(e as {code?:number})?.code===ErrorCode.Forbidden;
      setMember(forbidden);
      setSummary(forbidden?"The Hub owner manages this setting.":"Couldn’t load the current Approval brain.");
    });
    return ()=>{current=false};
  },[client]);
  return <section aria-labelledby="approval-brain-heading" className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-surface p-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 id="approval-brain-heading" className="text-base font-semibold">Approval brain</h2>
      {!member && <button type="button" className="min-h-11 rounded-card border border-border px-3 text-sm font-medium hover:bg-surface-2" onClick={()=>{
        if(nav)nav.replace({overlay:"settings",section:"brains"});
        else window.location.hash="#settings/brains";
      }}>Change in Brains</button>}
    </div>
    {summary && <p className="break-words text-sm">{summary}</p>}
    <p className="text-sm text-muted">Antigravity is skipped for approvals to avoid breaching Google&apos;s Terms of Service. Pick Claude Code, Codex, Grok, or an API brain in Brains.</p>
  </section>;
}

const LOAD_FAILED = "Couldn't load your approval settings. Try again.";
const SAVE_FAILED = "Couldn't save that. Try again.";
const SIGNED_OUT = "Your sign-in has ended. Sign in again to change this.";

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

/** The devices a bot may use, in the order the Hub lists them. */
export function devicesFor(
  bot: Pick<ApprovalSettingsBot, "allowedDevices">,
  devices: ApprovalSettings["devices"],
): ApprovalSettings["devices"] {
  if (bot.allowedDevices === "all") return devices;
  const allowed = new Set<string>(bot.allowedDevices);
  return devices.filter((d) => allowed.has(d.id));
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

export function SecurityApprovalsPanel({ client }: { client: SecurityClient }) {
  const [settings, setSettings] = useState<ApprovalSettings>();
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<string>();
  const [saving, setSaving] = useState<ReadonlySet<string>>(new Set());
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
      const fetched = await client.getApprovalSettings();
      if (!alive.current || gen !== loadGen.current) return;
      const next = pendingEvents.current.reduce(
        (acc, ev) => applyApprovalSettingsEvent(acc, ev),
        fetched,
      );
      pendingEvents.current = [];
      setSettings(next);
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

  const failed = (e: unknown) =>
    (e as { code?: number }).code === ErrorCode.ReauthRequired
      ? SIGNED_OUT
      : SAVE_FAILED;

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

  const fullAccess = settings.bots.filter((b) => b.sandboxMode === "host");
  const boxedIn = settings.bots.filter((b) => b.sandboxMode !== "host");

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <section
        aria-labelledby="security-default-heading"
        className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-3"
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

      <ApprovalBrainSetting client={client}/>
      <p className="rounded-card border border-border bg-surface-2 px-3 py-2 text-sm">
        {SANDBOXED_ALWAYS_YOLO}
      </p>

      <section
        aria-labelledby="security-bots-heading"
        className="flex min-w-0 flex-col gap-3"
      >
        <h2 id="security-bots-heading" className="text-base font-semibold">
          Bots with full system access
        </h2>
        {fullAccess.length === 0 ? (
          <p className="text-sm text-muted">
            None of your bots has full system access, so every bot runs in Yolo
            inside its sandbox.
          </p>
        ) : (
          <ul className="flex min-w-0 flex-col gap-3">
            {fullAccess.map((bot) => {
              const devices = devicesFor(bot, settings.devices);
              return (
                <li
                  key={bot.id}
                  className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-surface p-3"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <BotAvatar avatar={bot.avatar} className="size-8" />
                    <h3 className="min-w-0 truncate font-medium" dir="auto">
                      {bot.name}
                    </h3>
                  </div>
                  {devices.length === 0 ? (
                    <p className="text-sm text-muted">
                      This bot can't use any device yet.
                    </p>
                  ) : (
                    <ul className="flex min-w-0 flex-col divide-y divide-border">
                      {devices.map((device) => (
                        <DeviceRow
                          key={device.id}
                          botId={bot.id}
                          deviceName={device.name}
                          online={device.status === "online"}
                          override={overrideFor(settings, bot.id, device.id)}
                          defaultMode={settings.defaultMode}
                          effective={effectiveModeFor(settings, bot, device.id)}
                          busy={saving.has(`${bot.id}:${device.id}`)}
                          onPick={(mode) =>
                            void setOverride(bot, device.id, device.name, mode)
                          }
                        />
                      ))}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {boxedIn.length > 0 ? (
        <section
          aria-labelledby="security-boxed-heading"
          className="flex min-w-0 flex-col gap-2"
        >
          <h2 id="security-boxed-heading" className="text-base font-semibold">
            Always Yolo
          </h2>
          <p className="text-sm text-muted">
            These bots work inside a sandbox or chosen folders, so they never
            ask.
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

      {status ? (
        <p role="status" className="text-sm">
          {status}
        </p>
      ) : null}
    </div>
  );
}

function DeviceRow({
  botId,
  deviceName,
  online,
  override,
  defaultMode,
  effective,
  busy,
  onPick,
}: {
  botId: BotId;
  deviceName: string;
  online: boolean;
  override: ApprovalMode | null;
  defaultMode: ApprovalMode;
  effective: ApprovalMode;
  busy: boolean;
  onPick: (mode: ApprovalMode | null) => void;
}) {
  const choices: { mode: ApprovalMode | null; label: string }[] = [
    { mode: null, label: `Default (${MODE_LABEL[defaultMode]})` },
    ...APPROVAL_MODES.map((m) => ({ mode: m, label: MODE_LABEL[m] })),
  ];
  return (
    <li className="flex min-w-0 flex-col gap-2 py-2" data-bot={botId}>
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-2 text-sm">
          <span
            aria-hidden="true"
            className={`size-2 shrink-0 rounded-full ${online ? "bg-ok" : "bg-border"}`}
          />
          <span className="min-w-0 truncate" dir="auto">
            {deviceName}
          </span>
        </span>
        <span className="shrink-0 rounded-card bg-surface-2 px-2 py-0.5 text-xs">
          Effective: {MODE_LABEL[effective]}
        </span>
      </div>
      <div
        role="radiogroup"
        aria-label={`Approval mode on ${deviceName}`}
        className="grid grid-cols-4 gap-1 rounded-card border border-border bg-bg p-1"
      >
        {choices.map((c) => (
          // biome-ignore lint/a11y/useSemanticElements: a pill segmented control, not native radios
          <button
            key={c.mode ?? "default"}
            type="button"
            role="radio"
            aria-checked={override === c.mode}
            disabled={busy}
            onClick={() => onPick(c.mode)}
            className={pill(override === c.mode)}
          >
            {c.label}
          </button>
        ))}
      </div>
    </li>
  );
}
