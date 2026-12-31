/**
 * The page a joining device sends its user to (H-12, OB-104):
 * `/device#code=BDFG-HJKL&check=7K2M-9QXD` (or `/device#code=BDFG-HJKL` for older nodes /
 * manual entry).
 *
 * It shows what asked to join (its suggested name, untrusted text, and its key fingerprint).
 * When the link carries a valid check code (OB-104), the input is hidden and approval is one
 * tap ("Add this device"), with a warning to add only a device you just ran the installer on;
 * if the Hub refuses that check code, the page shows an error and falls back to showing the
 * check-code input. Without a check code in the link, the user types it from the device's
 * screen as before. The Hub still never sends the check code and still checks it on approve;
 * approving still needs a recent sign-in (`ReauthRequired` → `Reauth` → automatic retry).
 *
 * In the desktop app (U-20) the joining device is the app's own sidecar, so `local` carries the
 * check code and key fingerprint it printed: the user doesn't type anything, and the approval
 * goes through `autoPair`, which refuses a request for any other key (T1.03). The fresh-sign-in
 * step still applies, so pairing by an unlocked, stolen laptop needs the passkey (T2.15).
 */
import type { HubClient } from "@bokybot/client";
import { autoPair, type JoinPrompt, PairingError } from "@bokybot/desktop";
import {
  type BotId,
  type DeviceId,
  ErrorCode,
  normalizeCheckCode,
  normalizeUserCode,
  type UserId,
} from "@bokybot/protocol";
import { type FormEvent, useEffect, useState } from "react";
import { Reauth } from "../settings/AccountPanel";
import type { AuthApi } from "../settings/auth-api";
import {
  type BotsClient,
  changedTicks,
  DeviceBotsPicker,
  initialChoice,
  saveDeviceBots,
  useOwnBots,
} from "./DeviceBots.tsx";
import {
  fragmentDeviceCheckCode,
  fragmentDeviceCode,
  scrubDeviceFragment,
} from "./device-link.ts";

export { fragmentDeviceCheckCode, fragmentDeviceCode };

const input =
  "min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg placeholder:text-muted";
const primary =
  "min-h-11 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";
const secondary =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";

type Request = {
  name: string;
  keyFingerprint: string;
  expiresAt: number;
};

const codeOf = (e: unknown) =>
  typeof (e as { code?: unknown })?.code === "number"
    ? (e as { code: number }).code
    : undefined;

export function DeviceApprove({
  client,
  api,
  totp,
  initialCode,
  initialCheckCode,
  ready = true,
  origin = globalThis.location?.origin ?? "",
  showCommand = true,
  heading = true,
  local,
  botAccess,
  onDone,
}: {
  client: Pick<HubClient, "deviceLookup" | "deviceApprove" | "deviceDeny">;
  api: AuthApi;
  /** Whether the user has TOTP on (the re-auth prompt asks for it). */
  totp: boolean;
  initialCode?: string;
  /** Check code carried in `#code=…&check=…` (OB-104); hides the input until rejected. */
  initialCheckCode?: string;
  /** The client is connected; the code from the link is looked up once it is. */
  ready?: boolean;
  /** This Hub's address, for the command to run on the device. */
  origin?: string;
  /** Off where the page already shows the command (the first-run wizard, U-10). */
  showCommand?: boolean;
  /** Off where the page already titles the form (RA-18: the Devices screen). */
  heading?: boolean;
  /** The desktop app's own sidecar is the joining device (U-20): its codes and key. */
  local?: Pick<JoinPrompt, "checkCode" | "fingerprint">;
  /**
   * RA-17: the person approving picks which of their bots may use the device before it
   * joins. Absent (nobody signed in yet): the bots keep their own device sets.
   */
  botAccess?: {
    client: BotsClient;
    ownerId: UserId;
    /** The owner's devices already joined, for a bot on "all" being unticked. */
    otherDevices: readonly DeviceId[];
  };
  onDone: () => void;
}) {
  const normalizedInitialCode = initialCode
    ? (normalizeUserCode(initialCode) ?? undefined)
    : undefined;
  const linkCheck =
    normalizedInitialCode && initialCheckCode
      ? (normalizeCheckCode(initialCheckCode) ?? undefined)
      : undefined;
  const [linkCheckFailed, setLinkCheckFailed] = useState(false);
  const usingLinkCheck = Boolean(linkCheck && !linkCheckFailed && !local);

  const [userCode, setUserCode] = useState(initialCode ?? "");
  const [request, setRequest] = useState<Request>();
  const [checkCode, setCheckCode] = useState(
    local?.checkCode ?? linkCheck ?? "",
  );
  const [name, setName] = useState("");
  const [message, setMessage] = useState<string>();
  const [done, setDone] = useState<"approved" | "denied">();
  const [busy, setBusy] = useState(false);
  const [reauth, setReauth] = useState(false);
  const { bots } = useOwnBots(botAccess?.client, botAccess?.ownerId);
  const [initial, setInitial] = useState<Set<BotId>>();
  const [chosen, setChosen] = useState<Set<BotId>>();
  useEffect(() => {
    if (bots && !chosen) {
      const start = initialChoice(bots, undefined);
      setInitial(start);
      setChosen(start);
    }
  }, [bots, chosen]);
  /** Set when the device joined but some bots' access couldn't be saved. */
  const [botsFailed, setBotsFailed] = useState(false);

  const look = async (code: string) => {
    const normal = normalizeUserCode(code);
    if (!normal) {
      setMessage("That doesn't look like a device code (like BDFG-HJKL).");
      return;
    }
    if (normalizedInitialCode && normal !== normalizedInitialCode) {
      // A manually entered code is for another request: never reuse the link's check code.
      setLinkCheckFailed(true);
      setCheckCode("");
    }
    setBusy(true);
    setMessage(undefined);
    try {
      const r = await client.deviceLookup(normal);
      setUserCode(normal);
      setRequest(r.request);
      setName(r.request.name);
    } catch (e) {
      if (codeOf(e) === ErrorCode.Forbidden) {
        setMessage("Devices are turned off in Hub settings.");
      } else {
        setMessage(
          "No device is waiting with that code. It may have expired: run login on the device again.",
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const [looked, setLooked] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: look up the code from the link once, when connected
  useEffect(() => {
    if (!initialCode || !ready || looked) return;
    setLooked(true);
    void look(initialCode);
  }, [ready]);

  const approve = async () => {
    const check = normalizeCheckCode(checkCode);
    if (!check) {
      setMessage("Type the check code shown on the device (like 7K2M-9QXD).");
      return;
    }
    setBusy(true);
    setMessage(undefined);
    const pending = normalizeUserCode(userCode) ?? userCode;
    const label = name.trim().slice(0, 64);
    try {
      let deviceId: DeviceId;
      if (local) {
        deviceId = await autoPair(
          client,
          {
            userCode: pending,
            checkCode: check,
            fingerprint: local.fingerprint,
          },
          label || undefined,
        );
      } else {
        deviceId = (
          await client.deviceApprove({
            userCode: pending,
            checkCode: check,
            ...(label ? { name: label } : {}),
          })
        ).deviceId;
      }
      const changes =
        initial && chosen ? changedTicks(initial, chosen) : new Map();
      if (botAccess && changes.size > 0) {
        const saved = await saveDeviceBots(
          botAccess.client,
          botAccess.ownerId,
          deviceId,
          changes,
          botAccess.otherDevices,
        );
        setBotsFailed(saved.failed > 0);
      }
      // OB-104: take `#code=…&check=…` out of the address bar as soon as approval succeeds.
      scrubDeviceFragment();
      setDone("approved");
    } catch (e) {
      const code = codeOf(e);
      if (code === ErrorCode.ReauthRequired) setReauth(true);
      else if (e instanceof PairingError) {
        setMessage(
          "This request isn't from this computer's node, so it can't be added here.",
        );
      } else if (code === ErrorCode.InvalidParams) {
        if (usingLinkCheck) {
          // OB-104: tampered or stale link check code — reveal the input so the user can
          // type the check code shown on the device screen instead.
          setLinkCheckFailed(true);
          setCheckCode("");
          setMessage(
            "The check code in this link doesn't match the device. Type the check code shown on the device; after five wrong tries the request is refused.",
          );
        } else {
          setMessage(
            "That check code doesn't match the device. Check the device's screen; after five wrong tries the request is refused.",
          );
        }
      } else {
        setMessage("The device couldn't be added. Run login on it again.");
      }
    } finally {
      setBusy(false);
    }
  };

  if (reauth) {
    return (
      <Reauth
        api={api}
        totp={totp}
        onDone={async (ok) => {
          setReauth(false);
          if (ok) await approve();
        }}
      />
    );
  }

  if (done) {
    return (
      <div className="flex max-w-md flex-col gap-3">
        <h1 className="text-xl font-semibold">
          {done === "approved" ? "Device added" : "Request refused"}
        </h1>
        <p className="text-sm text-muted">
          {done === "approved"
            ? "The device finishes joining by itself in a few seconds, then shows up under Devices."
            : "The device was not added."}
        </p>
        {botsFailed ? (
          <p role="alert" className="text-sm text-danger">
            Some bots' access to it couldn't be saved. Set it under the device's
            Settings on the Devices screen.
          </p>
        ) : null}
        <button type="button" className={primary} onClick={onDone}>
          Done
        </button>
      </div>
    );
  }

  return (
    <div className="flex max-w-md flex-col gap-4">
      {heading ? (
        <h1 className="text-xl font-semibold">
          {local ? "Add this computer" : "Add a device"}
        </h1>
      ) : null}
      {!request ? (
        <form
          className="flex flex-col gap-3"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            void look(userCode);
          }}
        >
          {showCommand ? (
            <p className="text-sm text-muted">
              On the device, run <code>bokybot-node login --hub {origin}</code>,
              then enter the code it shows.
            </p>
          ) : null}
          <input
            className={input}
            aria-label="Device code"
            placeholder="BDFG-HJKL"
            autoCapitalize="characters"
            autoComplete="off"
            spellCheck={false}
            value={userCode}
            onChange={(e) => setUserCode(e.target.value)}
          />
          <div className="flex gap-2">
            <button type="submit" className={primary} disabled={busy}>
              Continue
            </button>
            {heading ? (
              <button
                type="button"
                className={secondary}
                disabled={busy}
                onClick={onDone}
              >
                Cancel
              </button>
            ) : null}
          </div>
        </form>
      ) : (
        <form
          className="flex flex-col gap-3"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            void approve();
          }}
        >
          <div className="rounded-card border border-border p-3 text-sm">
            <p>
              A device calling itself{" "}
              <span className="font-medium">“{request.name}”</span> wants to
              join your account.
            </p>
            <p className="mt-2 break-all text-xs text-muted">
              Its key: {request.keyFingerprint}
            </p>
          </div>
          {local || usingLinkCheck ? null : (
            <label className="flex flex-col gap-1 text-sm">
              Check code shown on the device
              <input
                className={input}
                placeholder="7K2M-9QXD"
                autoCapitalize="characters"
                autoComplete="off"
                spellCheck={false}
                value={checkCode}
                onChange={(e) => setCheckCode(e.target.value)}
                required
              />
            </label>
          )}
          <label className="flex flex-col gap-1 text-sm">
            Name
            <input
              className={input}
              value={name}
              maxLength={64}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          {bots && chosen ? (
            <DeviceBotsPicker
              bots={bots}
              chosen={chosen}
              onChange={setChosen}
              disabled={busy}
            />
          ) : null}
          <p className="text-xs text-muted">
            {usingLinkCheck
              ? "Only add it if you just ran the installer on this device."
              : "Only approve a device you are setting up right now. If you didn't start this, refuse it."}
          </p>
          <div className="flex gap-2">
            <button type="submit" className={primary} disabled={busy}>
              {usingLinkCheck ? "Add this device" : "Add device"}
            </button>
            {/* OB-104: Refuse stays in one-tap mode: a sent link must still be easy to turn down. */}
            <button
              type="button"
              className={secondary}
              disabled={busy}
              onClick={() =>
                void client
                  .deviceDeny(normalizeUserCode(userCode) ?? userCode)
                  .finally(() => setDone("denied"))
              }
            >
              Refuse
            </button>
          </div>
        </form>
      )}
      {message ? (
        <p role="alert" className="text-sm text-danger">
          {message}
        </p>
      ) : null}
    </div>
  );
}
