/**
 * Device settings (U-13): one device's approval policy (H-13), who it is shared with, and its
 * proxy tokens (H-18).
 *
 * Presentational on purpose, like `DevicesView`: it takes the device and callbacks as props, so
 * it renders and tests without a Hub. The container that reads the client SDK and runs the
 * step-up flow stays in `App.tsx`.
 *
 * The trust boundary is the point of this file (INV-21). A device name is text a node may own,
 * so it goes in as a React text child and nothing else — never `dangerouslySetInnerHTML`. The
 * caller also maps every Hub failure onto the fixed `message` string it passes in, so a
 * server-authored string never reaches the screen through here.
 *
 * The policy UI is four selects and three presets, deliberately. A policy edited risk by risk
 * reads as "Custom" rather than being snapped back to a preset it no longer matches, and
 * changing one risk sends the whole policy through with `autoWhenTainted` and `judge`
 * untouched, so one dropdown can't quietly drop the taint behaviour the owner chose.
 *
 * Mobile first: no fixed widths, every text box can shrink and names truncate, so a 390 px
 * screen gets a column and not a horizontal scroll.
 */
import type {
  ApprovalMode,
  DesktopBoxView,
  DesktopDeviceView,
  Device,
  DevicePolicy,
  UserId,
} from "@bokybot/protocol";
import { approvalPolicy } from "@bokybot/protocol";
import { BotAvatar } from "../bots/BotAvatar.tsx";
import { DesktopPanel } from "./DesktopPanel.tsx";

/** One member as the Hub reports them. Only the Hub owner may list members. */
export interface ShareMember {
  userId: UserId;
  loginName: string;
  avatar?: string;
  disabled: boolean;
}

/**
 * The preset a policy matches, or "custom" (H-13). It compares the four modes, the *sorted*
 * `autoWhenTainted` list and `judge ?? false`, because the Hub reads those lists as sets: a
 * policy that came back with the same risks in another order is still the Auto preset, not
 * something the user hand-made. Without the sort, a reordered list would show as "Custom" and
 * the picker would answer the wrong question.
 */
export function presetOf(policy: DevicePolicy): ApprovalMode | "custom" {
  const same = (a: DevicePolicy, b: DevicePolicy): boolean =>
    a.read === b.read &&
    a.write === b.write &&
    a.exec === b.exec &&
    a.destructive === b.destructive &&
    [...a.autoWhenTainted].sort().join() ===
      [...b.autoWhenTainted].sort().join() &&
    (a.judge ?? false) === (b.judge ?? false);
  return (
    APPROVAL_MODES.find((m) => same(policy, approvalPolicy(m))) ?? "custom"
  );
}

/** The three approval modes, strictest first (decisions.md 2026-12-16). */
export const APPROVAL_MODES = ["paranoid", "auto", "yolo"] as const;

/** How each mode is written. */
export const MODE_LABEL: Record<ApprovalMode, string> = {
  paranoid: "Paranoid",
  auto: "Auto",
  yolo: "Yolo",
};

/** What choosing Yolo asks first (H-13): it is a loosening, not a preference. */
export const YOLO_CONFIRM =
  "Yolo runs everything with no approvals at all, even destructive and root commands. Turn it on?";

/** One line per mode, in plain English, with no jargon in it. */
export const MODE_EXPLANATION: Record<ApprovalMode, string> = {
  paranoid: "Ask me before running actions (strict checks).",
  auto: "Boss approves automatically, including destructive actions; only asks you in plain English if Boss thinks it should be denied.",
  yolo: "No approvals at all.",
};

/**
 * The four risks, in increasing-damage order. The label is what the row is called in the UI:
 * "Commands" rather than the protocol's `exec`, which means nothing to the person who has to
 * decide whether a shell command may run.
 */
const RISKS = [
  { key: "read", label: "Read", help: "Listing and reading files." },
  { key: "write", label: "Write", help: "Creating and changing files." },
  { key: "exec", label: "Commands", help: "Shell commands and scripts." },
  {
    key: "destructive",
    label: "Destructive",
    help: "Deleting and overwriting.",
  },
] as const;

/**
 * PolicyMode → the option label. "Allow" rather than the protocol's `auto`: the owner is
 * choosing what happens, not naming a field, and "Run" would collide with the Commands row.
 */
const CHOICE_LABEL: Record<DevicePolicy["read"], string> = {
  auto: "Allow",
  ask: "Ask me",
  deny: "Never",
};

const input =
  "min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg disabled:opacity-60";
const button =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";

/**
 * The account-wide approval mode (H-13). It sits above the device list, not inside a device's
 * settings, because it applies to every device the user owns and to anything paired later; the
 * per-device control below is an override of it.
 */
export function ApprovalModePicker({
  mode,
  busy,
  onChange,
}: {
  mode: ApprovalMode;
  busy?: boolean;
  onChange: (mode: ApprovalMode) => void;
}) {
  return (
    <section className="flex flex-col gap-2 rounded-card border border-border bg-surface p-3">
      <h2 className="font-medium">Approval mode</h2>
      <p className="text-sm text-muted">
        This applies to every device you own and to any device paired from now
        on. Each device can then be set on its own.
      </p>
      <fieldset className="flex min-w-0 flex-col gap-2">
        <legend className="sr-only">Approval mode</legend>
        {APPROVAL_MODES.map((m) => (
          <label
            key={m}
            className="flex min-h-11 cursor-pointer items-start gap-2 text-sm"
          >
            <input
              type="radio"
              name="approval-mode"
              value={m}
              checked={mode === m}
              disabled={busy === true}
              onChange={() => onChange(m)}
              className="mt-2.5"
            />
            <span className="min-w-0">
              <span className="block font-medium">{MODE_LABEL[m]}</span>
              <span className="block text-xs text-muted">
                {MODE_EXPLANATION[m]}
              </span>
            </span>
          </label>
        ))}
      </fieldset>
    </section>
  );
}

export interface DeviceSettingsProps {
  /** The device being managed. Only ever one the signed-in user owns. */
  device: Device;
  /**
   * Who the device can be shared with, or absent when the caller may not list them (only the
   * Hub owner can). An empty list reads as absent, so a non-owner sees the note rather than an
   * empty, apparently broken sharing section.
   */
  members?: readonly ShareMember[];
  ownerId: UserId;
  busy?: boolean;
  /** One fixed status line. The caller never passes Hub error text through here. */
  message?: string;
  onSetMode: (mode: ApprovalMode) => void;
  onSetPolicy: (policy: DevicePolicy) => void;
  onShare: (userId: UserId, shared: boolean) => void;
  onRevokeProxyTokens: () => void;
  onClose: () => void;
  /** RD-02: the device's desktop side; absent means no Desktop section is shown. */
  desktop?: DesktopDeviceView;
  desktopMessage?: string;
  onDesktopRefresh?: () => void;
  onDesktopStart?: () => void;
  onDesktopStop?: (box: DesktopBoxView) => void;
  onDesktopDelete?: (box: DesktopBoxView) => void;
  onDesktopOpen?: (box: DesktopBoxView) => void;
}

export function DeviceSettings({
  device,
  members,
  ownerId,
  busy,
  message,
  onSetMode,
  onSetPolicy,
  onShare,
  onRevokeProxyTokens,
  onClose,
  desktop,
  desktopMessage,
  onDesktopRefresh,
  onDesktopStart,
  onDesktopStop,
  onDesktopDelete,
  onDesktopOpen,
}: DeviceSettingsProps) {
  // A revoked device is a tombstone. Its key no longer works, so every control here would be
  // refused by the Hub, and offering them implies the device can still do something.
  if (device.revokedAt !== undefined) {
    return (
      <section className="flex flex-col gap-3 rounded-card border border-border bg-surface p-3">
        <h2 className="min-w-0 font-medium" dir="auto">
          {device.name}
        </h2>
        <p className="text-sm text-muted">
          This device was revoked. It can only come back by pairing again, and
          there is nothing left to set.
        </p>
        <button
          type="button"
          className={`${button} self-start`}
          onClick={onClose}
        >
          Close
        </button>
      </section>
    );
  }

  const policy = device.policy;
  const preset = presetOf(policy);
  // The owner has nothing to share with themselves, and a disabled member can't use a device,
  // so neither is offered.
  const shareable = (members ?? []).filter(
    (m) => m.userId !== ownerId && !m.disabled,
  );

  return (
    <section className="flex flex-col gap-4 rounded-card border border-border bg-surface p-3">
      <header className="flex items-start justify-between gap-3">
        <h2 className="min-w-0 font-medium" dir="auto">
          {device.name}
        </h2>
        <button
          type="button"
          className={`${button} shrink-0`}
          disabled={busy === true}
          onClick={onClose}
        >
          Done
        </button>
      </header>

      {message ? (
        <p role="status" className="text-sm">
          {message}
        </p>
      ) : null}

      <fieldset className="flex min-w-0 flex-col gap-2">
        <legend className="font-medium">Preset</legend>
        <p className="text-sm text-muted">
          Pick a starting point, then change any row below. A policy changed by
          hand reads as Custom.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          {APPROVAL_MODES.map((m) => (
            <label
              key={m}
              className="flex min-h-11 min-w-0 items-start gap-2 rounded-card border border-border bg-bg px-3 py-2 text-sm"
            >
              <input
                type="radio"
                name="device-preset"
                value={m}
                checked={preset === m}
                disabled={busy === true}
                onChange={() => onSetMode(m)}
                className="mt-1"
              />
              <span className="min-w-0">
                <span className="block font-medium">{MODE_LABEL[m]}</span>
                <span className="block text-xs text-muted">
                  {MODE_EXPLANATION[m]}
                </span>
              </span>
            </label>
          ))}
          {preset === "custom" ? (
            <p className="text-sm text-muted">Custom — set row by row below.</p>
          ) : null}
        </div>
      </fieldset>

      <fieldset className="flex min-w-0 flex-col gap-2">
        <legend className="font-medium">Each kind of action</legend>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {RISKS.map((r) => (
            <label key={r.key} className="flex min-w-0 flex-col gap-1">
              <span className="text-sm font-medium">{r.label}</span>
              <span className="text-xs text-muted">{r.help}</span>
              <select
                className={input}
                aria-label={r.label}
                value={policy[r.key]}
                disabled={busy === true}
                onChange={(e) =>
                  onSetPolicy({
                    ...policy,
                    [r.key]: e.target.value as DevicePolicy["read"],
                  })
                }
              >
                {(["auto", "ask", "deny"] as const).map((v) => (
                  <option key={v} value={v}>
                    {CHOICE_LABEL[v]}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </div>
      </fieldset>

      <section className="flex flex-col gap-2">
        <h3 className="font-medium">Sharing</h3>
        {/* No `members`: the caller may not list them, and that is the owner's job rather than
            this panel's. Saying so beats showing an empty, apparently broken list. */}
        {members === undefined ? (
          <p className="text-sm text-muted">
            Sharing this device is managed by the Hub owner.
          </p>
        ) : (
          <>
            <p className="text-sm text-muted">
              Someone it&rsquo;s shared with can use it under your policy, and
              can&rsquo;t change it.
            </p>
            {shareable.length === 0 ? (
              <p className="text-sm text-muted">
                Nobody else on this Hub can be shared with yet.
              </p>
            ) : (
              <ul className="flex flex-col gap-1">
                {shareable.map((m) => (
                  <li key={m.userId}>
                    <label className="flex min-h-11 items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={device.sharedWith.includes(m.userId)}
                        disabled={busy === true}
                        onChange={(e) => onShare(m.userId, e.target.checked)}
                      />
                      {m.avatar ? (
                        <BotAvatar avatar={m.avatar} className="size-8" />
                      ) : null}
                      <span className="min-w-0 truncate">{m.loginName}</span>
                    </label>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </section>

      <section className="flex flex-col gap-2">
        <h3 className="font-medium">Proxy tokens</h3>
        <p className="text-sm text-muted">
          Ends every LLM-proxy token this device has issued, without unpairing
          it. The device can mint new ones.
        </p>
        {/* Deliberately not `text-danger`: this rotates a token and the device keeps working,
            so it must not read as the irreversible Revoke button. */}
        <button
          type="button"
          className={`${button} self-start`}
          disabled={busy === true}
          onClick={onRevokeProxyTokens}
        >
          Revoke proxy tokens
        </button>
      </section>

      {/* RD-02: a desktop box on this device. Only shown when the caller wired it up, so a
          settings panel without the SDK stays the same panel it was. */}
      {onDesktopRefresh &&
      onDesktopStart &&
      onDesktopStop &&
      onDesktopDelete &&
      onDesktopOpen ? (
        <DesktopPanel
          desktop={desktop}
          busy={busy === true}
          {...(desktopMessage ? { message: desktopMessage } : {})}
          onRefresh={onDesktopRefresh}
          onStart={onDesktopStart}
          onStop={onDesktopStop}
          onDelete={onDesktopDelete}
          onOpen={onDesktopOpen}
        />
      ) : null}
    </section>
  );
}
