import { DesktopOpenError, openDesktop } from "@bokybot/client";
import {
  useConnection,
  useDesktop,
  useDevices,
  useDeviceUpdates,
  useHubClient,
} from "@bokybot/client/react";
import {
  type DesktopBoxView,
  type Device,
  type DeviceId,
  ErrorCode,
  UserId,
} from "@bokybot/protocol";
import { useEffect, useRef, useState } from "react";
import { DESKTOP_UNSUPPORTED_TEXT } from "../devices/DesktopPanel.tsx";
import { DeviceApprove } from "../devices/DeviceApprove.tsx";
import { DeviceBotsEditor } from "../devices/DeviceBots.tsx";
import { DeviceFactsPanel } from "../devices/DeviceFacts.tsx";
import {
  DeviceSettings,
  type ShareMember,
} from "../devices/DeviceSettings.tsx";
import { DevicesView } from "../devices/DevicesView";
import { InstallNodePanel } from "../devices/InstallNodePanel.tsx";
import { Reauth } from "../settings/AccountPanel";
import type { Member } from "../settings/auth-api";
import { useOpenSecuritySettings } from "../settings/SecurityApprovalsPanel.tsx";
import { useInlineEditor } from "../shared/inline-editor.ts";
import type { ShellAuth } from "./types.ts";

/**
 * A failed action, as prose. Never the Hub's own wording: it is untrusted text and may describe
 * the server's internals (INV-21).
 */
const ACTION_FAILED = "Couldn't do that. Try again.";

/**
 * A session with no sign-in (token only) cannot step up at all, so the advice is to open the
 * account rather than to try the same thing again.
 */
const NEEDS_ACCOUNT = "Sign in with your account to change this.";

/**
 * The devices tab (U-05, U-13): the list and one device's settings (sharing, proxy tokens,
 * desktop). Approval modes live in Settings → Security and Approvals (decisions.md
 * 2026-12-16); this tab only links there.
 *
 * The container reads the client SDK and runs the step-up flow; `DevicesView` and
 * `DeviceSettings` stay presentational. There is one `pending` action rather than one per
 * button, so every action that needs a sign-in (revoke, delete, share, revoke proxy tokens)
 * parks itself the same way.
 */
export function DevicesTab({
  auth,
  initialManageDeviceId,
}: {
  auth: ShellAuth;
  initialManageDeviceId: DeviceId | undefined;
}) {
  const devices = useDevices();
  const connection = useConnection();
  const client = useHubClient();
  const updates = useDeviceUpdates();
  const [updateError, setUpdateError] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new device snapshot invalidates server-side eligibility.
  useEffect(() => {
    if (
      connection.state !== "live" ||
      typeof client.deviceUpdateStatus !== "function"
    )
      return;
    let active = true;
    // Refresh eligibility on a device hello, disconnection or pairing as well as Hub reconnect.
    void client.deviceUpdateStatus().then(
      () => {
        if (active) setUpdateError(false);
      },
      (error) => {
        if (active) setUpdateError(error?.code !== ErrorCode.MethodNotFound);
      },
    );
    return () => {
      active = false;
    };
  }, [client, connection.state, devices]);
  // DF-18: the device whose settings are open, inside its own row of the list.
  const editor = useInlineEditor<DeviceId>(initialManageDeviceId);
  const editing = editor.editing;
  const [members, setMembers] = useState<ShareMember[]>();
  const [message, setMessage] = useState<string>();
  const [desktopMessage, setDesktopMessage] = useState<string>();
  /** The action waiting for "confirm it's you". */
  const [pending, setPending] = useState<() => Promise<void>>();
  /** Mirrors `running` for the render, so every control can be disabled while a write is out. */
  const [inFlight, setInFlight] = useState(false);
  /**
   * A ref rather than reading `inFlight`: two taps inside one tick would both see the stale
   * state value and both be sent, which is exactly the double write this guards against.
   */
  const running = useRef(false);

  // From the connection, not `client.user`: that getter is a snapshot, and the user arrives after
  // `client.auth`, so reading it at render would leave the Settings buttons and the mode stale.
  const owner = connection.user;
  const openSecurity = useOpenSecuritySettings();
  // RA-17: the owner's own joined devices, for a bot on "all" moved to a list.
  const ownDeviceIds = devices
    .filter((d) => d.userId === owner?.id && d.revokedAt === undefined)
    .map((d) => d.id);

  // The device being managed is looked up every render, not captured when the panel opened, so
  // a `device.updated` event (the Hub's answer, or another session's change) shows up as it
  // happens.
  const editingDevice = devices.find((d) => d.id === editing);
  // Only the owner may set a device (H-13): on one shared with this user the Hub would refuse
  // the RPC, and the list offers no Settings button for it either.
  const open =
    owner !== undefined &&
    editingDevice !== undefined &&
    editingDevice.userId === owner.id
      ? editingDevice
      : undefined;

  /**
   * Runs an action, one at a time. `reauth_required` parks it until the person confirms it's
   * them and then retries once; a second refusal is reported as a failure rather than as the
   * same question again.
   */
  const run = async (action: () => Promise<void>, retried = false) => {
    if (running.current) return;
    running.current = true;
    setInFlight(true);
    setMessage(undefined);
    try {
      await action();
    } catch (e) {
      const needsStepUp =
        (e as { code?: number }).code === ErrorCode.ReauthRequired;
      if (needsStepUp && auth && !retried) {
        setPending(() => action);
        return;
      }
      setMessage(needsStepUp && !auth ? NEEDS_ACCOUNT : ACTION_FAILED);
    } finally {
      running.current = false;
      setInFlight(false);
    }
  };

  const rename = async (
    device: Device,
    name: string | null,
  ): Promise<boolean> => {
    if (running.current) return false;
    running.current = true;
    setInFlight(true);
    setMessage(undefined);
    try {
      const r = await client.deviceRename(device.id, name);
      setMessage(
        name === null
          ? `Reset device name to ${r.device.name}.`
          : `Renamed to ${r.device.name}.`,
      );
      return true;
    } catch {
      setMessage(ACTION_FAILED);
      return false;
    } finally {
      running.current = false;
      setInFlight(false);
    }
  };

  const revoke = (device: Device) =>
    void run(async () => {
      const r = await client.deviceRevoke(device.id);
      setMessage(r.revoked ? `${device.name} was revoked.` : ACTION_FAILED);
    });

  const remove = (device: Device) =>
    void run(async () => {
      const r = await client.deviceDelete(device.id);
      if (r.deleted && editing === device.id) editor.close();
      setMessage(r.deleted ? `${device.name} was deleted.` : ACTION_FAILED);
    });

  const manage = (device: Device, opener: HTMLElement) => {
    editor.open(device.id, opener);
    setMessage(undefined);
    setDesktopMessage(undefined);
    setMembers(undefined);
    // RD-02: the desktop side comes from the node, so ask once when the panel opens. The
    // panel also fills from `desktop.updated` events.
    if (typeof client.desktopList === "function") {
      void client
        .desktopList(device.id)
        .catch(() => setDesktopMessage(ACTION_FAILED));
    }
    if (!auth) return;
    // Only the Hub owner can list members; anyone else gets an empty list, which reads here as
    // "you may not share" rather than "nobody to share with". The list comes from an HTTP
    // endpoint, so every id is parsed before it can go back out in a `device.share` call.
    void auth.api
      .members()
      .then((list) => {
        const known: ShareMember[] = [];
        for (const m of list as readonly Member[]) {
          const id = UserId.safeParse(m.userId);
          if (id.success) {
            known.push({
              userId: id.data,
              loginName: m.loginName,
              ...(m.avatar ? { avatar: m.avatar } : {}),
              disabled: m.disabled,
            });
          }
        }
        setMembers(known.length > 0 ? known : undefined);
      })
      .catch(() => setMembers(undefined));
  };

  // RD-02: the open device's desktop side, kept live by `desktop.updated`.
  const desktop = useDesktop(open?.id);

  /** One fixed sentence per desktop action; a Hub error never reaches the screen. */
  const desktopAction = (action: () => Promise<void>, done: string) =>
    void run(async () => {
      try {
        await action();
        setDesktopMessage(done);
      } catch (e) {
        if (e instanceof DesktopOpenError && e.code === "signed_out") {
          setDesktopMessage(NEEDS_ACCOUNT);
          return;
        }
        // RD-03: a node too old for the desktop box answers MethodNotFound. Say
        // "update this device" rather than a generic failure.
        if ((e as { code?: number }).code === ErrorCode.MethodNotFound) {
          setDesktopMessage(DESKTOP_UNSUPPORTED_TEXT);
          return;
        }
        throw e;
      }
    });

  // The open device's settings and facts (M-03: what the Hub knows about it, read and written
  // by the panel itself), under that device's buttons rather than above the whole list.
  const settingsFor = (device: Device) =>
    open && owner && device.id === open.id ? (
      <div ref={editor.ref} tabIndex={-1} className="mt-3 flex flex-col gap-3">
        <DeviceSettings
          device={open}
          {...(members ? { members } : {})}
          ownerId={owner.id}
          busy={inFlight}
          {...(message ? { message } : {})}
          onOpenSecurity={openSecurity}
          onShare={(userId, shared) => {
            void run(async () => {
              await client.deviceShare({
                deviceId: open.id,
                targetUserId: userId,
                shared,
              });
              setMessage(shared ? "Shared." : "No longer shared.");
            });
          }}
          onRevokeProxyTokens={() => {
            void run(async () => {
              const r = await client.deviceRevokeProxyTokens(open.id);
              setMessage(
                r.revoked
                  ? "Proxy tokens revoked. The device can mint new ones."
                  : ACTION_FAILED,
              );
            });
          }}
          onClose={editor.close}
          {...(desktop ? { desktop } : {})}
          {...(desktopMessage ? { desktopMessage } : {})}
          onDesktopRefresh={() =>
            desktopAction(async () => {
              await client.desktopList(open.id);
            }, "Desktop status refreshed.")
          }
          onDesktopStart={() =>
            desktopAction(async () => {
              await client.desktopStart(open.id);
            }, "Starting the desktop. The first start downloads about 3.8 GB.")
          }
          onDesktopStop={(box: DesktopBoxView) =>
            desktopAction(async () => {
              await client.desktopStop(open.id, box.id);
            }, "Desktop stopped. Anything you signed in to there is kept.")
          }
          onDesktopDelete={(box: DesktopBoxView) => {
            if (
              !window.confirm(
                "Delete this desktop and everything in it? Anything you signed in to there is lost.",
              )
            )
              return;
            desktopAction(async () => {
              await client.desktopDelete(open.id, box.id);
            }, "Desktop deleted.");
          }}
          onDesktopOpen={(box: DesktopBoxView) =>
            desktopAction(async () => {
              const { url } = await openDesktop({
                deviceId: open.id,
                boxId: box.id,
              });
              window.open(url, "_blank", "noopener,noreferrer");
            }, "Opened the desktop in a new tab.")
          }
        />
        {/* RA-17: which bots may use it. Only the Hub owner may change bots. */}
        {owner.role === "owner" ? (
          <DeviceBotsEditor
            client={client}
            ownerId={owner.id}
            deviceId={open.id}
            otherDevices={ownDeviceIds}
          />
        ) : null}
        <DeviceFactsPanel
          client={client}
          deviceId={open.id}
          deviceName={open.name}
        />
      </div>
    ) : null;

  if (pending && auth) {
    return (
      <Reauth
        api={auth.api}
        totp={auth.totp}
        onDone={async (ok) => {
          const retry = pending;
          setPending(undefined);
          if (ok) await run(retry, true);
        }}
      />
    );
  }

  return (
    // A column with a gap: the approvals link and the list are separate cards.
    <div className="flex flex-col gap-3">
      <section className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-border bg-surface p-3">
        <p className="min-w-0 text-sm text-muted">
          Approval modes for your bots and devices are set in one place.
        </p>
        <button
          type="button"
          onClick={openSecurity}
          className="min-h-11 max-w-full rounded-card border border-border px-3 py-2 text-sm font-medium"
        >
          Manage approval modes in Security and Approvals
        </button>
      </section>

      {updateError ? (
        <p role="status" className="text-sm text-muted">
          Couldn’t refresh node update status.
        </p>
      ) : null}
      <DevicesView
        devices={devices}
        updates={updates}
        updateBusy={inFlight}
        onUpdate={(update) =>
          void run(async () => {
            if (update.stage === "queued")
              await client.deviceUpdateCancel(update.deviceId);
            else
              await client.deviceUpdatePush(update.deviceId, {
                queueIfOffline: !update.online,
              });
          })
        }
        onUpdateAll={() =>
          void run(async () => {
            const result = await client.deviceUpdatePushAll({
              queueIfOffline: true,
            });
            setMessage(
              `${result.pushed.length} started, ${result.queued.length} queued, ${result.skipped.length} skipped.`,
            );
          })
        }
        connectionState={connection.state}
        // A device shared with us follows its owner's policy (H-13), so there is nothing to
        // open on it.
        canManage={(d) => d.userId === owner?.id}
        onRename={rename}
        onManage={manage}
        editorFor={settingsFor}
        {...(auth
          ? {
              onRevoke: (d: Device) => {
                if (
                  window.confirm(
                    `Revoke ${d.name}? It disconnects now and can only come back by joining again.`,
                  )
                ) {
                  void revoke(d);
                }
              },
              onDelete: (d: Device) => {
                const prompt =
                  d.revokedAt !== undefined
                    ? `Delete ${d.name} permanently? It will be removed from this Hub along with its saved device facts.`
                    : `Delete ${d.name} permanently? It disconnects now, its key stops working, and it is removed from this Hub along with its saved device facts.`;
                if (window.confirm(prompt)) {
                  void remove(d);
                }
              },
            }
          : {})}
      />
      {auth ? (
        <section className="mt-6 border-t border-border pt-4">
          {/* RA-18: the one-liners and downloads belong where devices are added. */}
          <InstallNodePanel />
        </section>
      ) : null}
      {auth ? (
        <section className="mt-6 border-t border-border pt-4">
          <h2 className="text-lg font-semibold">Pair a device</h2>
          <p className="mt-1 text-sm text-muted">
            Already installed? Run{" "}
            <code className="break-all">
              bokybot-node login --hub {globalThis.location?.origin ?? ""}
            </code>{" "}
            on the device and open the link it prints, or enter its code here.
          </p>
          <div className="mt-3">
            <DeviceApprove
              client={client}
              api={auth.api}
              totp={auth.totp}
              heading={false}
              showCommand={false}
              {...(owner?.role === "owner"
                ? {
                    botAccess: {
                      client,
                      ownerId: owner.id,
                      otherDevices: ownDeviceIds,
                    },
                  }
                : {})}
              ready={connection.state === "live"}
              origin={globalThis.location?.origin ?? ""}
              onDone={() => setMessage("Device pairing updated.")}
            />
          </div>
        </section>
      ) : null}
      {/* While the panel is open it renders the message itself, in the device's own context. */}
      {message && !open ? (
        <p role="status" className="mt-3 text-sm">
          {message}
        </p>
      ) : null}
    </div>
  );
}
