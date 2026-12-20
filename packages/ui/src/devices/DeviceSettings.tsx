/**
 * Device settings (U-13): who one device is shared with, its proxy tokens (H-18) and its
 * desktop side (RD-02).
 *
 * Security and Approvals (decisions.md 2026-12-16): approval modes are no longer set here.
 * The old risk-by-risk policy grid and the per-device mode picker are gone; the default
 * mode and each full-access bot's mode on each device live in Settings → Security and
 * Approvals, and this panel only links there (`onOpenSecurity`).
 *
 * Presentational on purpose, like `DevicesView`: it takes the device and callbacks as props, so
 * it renders and tests without a Hub. The container that reads the client SDK and runs the
 * step-up flow stays in `DevicesTab.tsx`.
 *
 * The trust boundary is the point of this file (INV-21). A device name is text a node may own,
 * so it goes in as a React text child and nothing else — never `dangerouslySetInnerHTML`. The
 * caller also maps every Hub failure onto the fixed `message` string it passes in, so a
 * server-authored string never reaches the screen through here.
 *
 * Mobile first: no fixed widths, every text box can shrink and names truncate, so a 390 px
 * screen gets a column and not a horizontal scroll.
 */
import type {
  DesktopBoxView,
  DesktopDeviceView,
  Device,
  UserId,
} from "@bokybot/protocol";
import { BotAvatar } from "../bots/BotAvatar.tsx";
import { DesktopPanel } from "./DesktopPanel.tsx";

/** One member as the Hub reports them. Only the Hub owner may list members. */
export interface ShareMember {
  userId: UserId;
  loginName: string;
  avatar?: string;
  disabled: boolean;
}

const button =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";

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
  /** Opens Settings → Security and Approvals, where approval modes are set. */
  onOpenSecurity?: () => void;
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
  onOpenSecurity,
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

      {onOpenSecurity ? (
        <section className="flex flex-col gap-2">
          <h3 className="font-medium">Approvals</h3>
          <p className="text-sm text-muted">
            Approval modes for your bots on this device are set in Security and
            Approvals.
          </p>
          <button
            type="button"
            className={`${button} self-start`}
            onClick={onOpenSecurity}
          >
            Manage approval modes in Security and Approvals
          </button>
        </section>
      ) : null}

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
              Someone it&rsquo;s shared with can use it under your approval
              mode, and can&rsquo;t change it.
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
