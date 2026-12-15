/**
 * BE-01: Settings → You & people → Your email addresses. Only an address the Hub has
 * verified may instruct a bot by mail, and only when its mail also passes DMARC. Adding one
 * mails it a 6-digit code through a bot's email inbox (Purelymail or AgentMail); typing
 * the code proves it.
 *
 * Nothing here decides trust: the Hub checks the code and the mail's own authentication
 * results. This panel lists the addresses and shows which ones count.
 */
import type { HubClient } from "@bokybot/client";
import type {
  AgentMailStatusView,
  EmailAddressId,
  OwnerEmailAddressView,
} from "@bokybot/protocol";
import { useEffect, useState } from "react";
import { visible } from "../shared/text.ts";

export type EmailAddressesPanelClient = Pick<
  HubClient,
  | "agentMailStatus"
  | "agentMailAddressAdd"
  | "agentMailAddressVerify"
  | "agentMailAddressRemove"
>;

const input =
  "min-h-11 w-full min-w-0 rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg placeholder:text-muted";
const primary =
  "min-h-11 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";
const quiet =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";

export interface EmailAddressesPanelProps {
  client?: EmailAddressesPanelClient | undefined;
  /** A static status, for the proof. */
  initial?: AgentMailStatusView | undefined;
}

function AddressRow({
  address,
  client,
  onStatus,
}: {
  address: OwnerEmailAddressView;
  client: EmailAddressesPanelClient;
  onStatus: (status: AgentMailStatusView) => void;
}) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState<"verify" | "remove" | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [confirm, setConfirm] = useState(false);

  const verify = async () => {
    setBusy("verify");
    setError(undefined);
    try {
      await client.agentMailAddressVerify(address.id as EmailAddressId, code);
      onStatus((await client.agentMailStatus()).status);
    } catch (e) {
      setError(
        visible(e instanceof Error ? e.message : "That code didn't work."),
      );
    } finally {
      setBusy(undefined);
    }
  };

  const remove = async () => {
    setBusy("remove");
    setError(undefined);
    try {
      await client.agentMailAddressRemove(address.id as EmailAddressId);
      onStatus((await client.agentMailStatus()).status);
    } catch (e) {
      setError(visible(e instanceof Error ? e.message : "That didn't work."));
    } finally {
      setBusy(undefined);
      setConfirm(false);
    }
  };

  return (
    <li className="flex min-w-0 flex-col gap-2 rounded-card border border-border p-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="min-w-0 wrap-anywhere text-sm text-fg">
          {address.address}
        </span>
        <span
          className={`rounded-full px-2 py-0.5 text-xs ${
            address.verified
              ? "bg-accent/15 text-accent"
              : "bg-surface-2 text-muted"
          }`}
        >
          {address.verified ? "verified ✓" : "waiting for its code"}
        </span>
      </div>
      {address.verified ? (
        <p className="text-xs text-muted">
          Verified emails from this address can ask your assistant to do things.
          Important actions still ask for your approval first.
        </p>
      ) : (
        <div className="flex min-w-0 flex-wrap items-end gap-2">
          <label className="flex min-w-0 flex-1 flex-col gap-1 text-sm text-fg">
            The 6-digit code from its email
            <input
              className={input}
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) =>
                setCode(e.currentTarget.value.replace(/\D/g, "").slice(0, 6))
              }
              placeholder="123456"
            />
          </label>
          <button
            type="button"
            className={primary}
            disabled={code.length !== 6 || busy !== undefined}
            onClick={() => void verify()}
          >
            {busy === "verify" ? "Checking…" : "Verify"}
          </button>
        </div>
      )}
      {error !== undefined ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      {confirm ? (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="min-h-11 rounded-card border border-border px-3 py-2 text-sm text-danger disabled:opacity-60"
            disabled={busy !== undefined}
            onClick={() => void remove()}
          >
            {busy === "remove" ? "Removing…" : "Yes, remove it"}
          </button>
          <button
            type="button"
            className={quiet}
            onClick={() => setConfirm(false)}
          >
            Keep it
          </button>
        </div>
      ) : (
        <button
          type="button"
          className={`${quiet} self-start`}
          onClick={() => setConfirm(true)}
        >
          Remove
        </button>
      )}
    </li>
  );
}

export function EmailAddressesPanel({
  client,
  initial,
}: EmailAddressesPanelProps) {
  const [status, setStatus] = useState<AgentMailStatusView | undefined>(
    initial,
  );
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    if (!client || initial) return;
    let live = true;
    client.agentMailStatus().then(
      (r) => {
        if (live) setStatus(r.status);
      },
      () => {
        if (live) setError("The Hub couldn't read your email addresses.");
      },
    );
    return () => {
      live = false;
    };
  }, [client, initial]);

  if (!client) {
    return (
      <section className="flex min-w-0 flex-col gap-2">
        <h2 className="text-base font-semibold">Your email addresses</h2>
        <p className="text-sm text-muted">
          Email is unavailable in this build.
        </p>
      </section>
    );
  }

  const hasBotInbox = (status?.inboxes.length ?? 0) > 0;

  const add = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await client.agentMailAddressAdd({ address: address.trim() });
      setAddress("");
      setStatus((await client.agentMailStatus()).status);
    } catch (e) {
      setError(visible(e instanceof Error ? e.message : "That didn't work."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="flex min-w-0 flex-col gap-3">
      <div>
        <h2 className="text-base font-semibold">Your email addresses</h2>
        <p className="text-xs text-muted">
          Only emails verified as coming from your address can ask your
          assistant to do things. Add an address below, then type the 6-digit
          code it receives.
        </p>
        <details className="mt-1 text-xs text-muted">
          <summary className="cursor-pointer underline">
            How email verification protects you
          </summary>
          <p className="mt-1">
            BokyBot checks sender authenticity (SPF, DKIM, and DMARC) so spoofed
            emails cannot impersonate you, and actions that change things still
            ask for your approval.
          </p>
        </details>
      </div>
      {error !== undefined ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      {status?.addresses === undefined || status.addresses.length === 0 ? (
        <p className="text-sm text-muted">No addresses yet.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {status.addresses.map((one) => (
            <AddressRow
              key={one.id}
              address={one}
              client={client}
              onStatus={setStatus}
            />
          ))}
        </ul>
      )}
      <div className="flex min-w-0 flex-wrap items-end gap-2">
        <label className="flex min-w-0 flex-1 flex-col gap-1 text-sm text-fg">
          Add your address
          <input
            className={input}
            type="email"
            autoComplete="email"
            value={address}
            onChange={(e) => setAddress(e.currentTarget.value)}
            placeholder="you@example.com"
            disabled={!hasBotInbox}
          />
        </label>
        <button
          type="button"
          className={primary}
          disabled={!hasBotInbox || address.trim().length < 3 || busy}
          onClick={() => void add()}
        >
          {busy ? "Sending…" : "Send a code"}
        </button>
      </div>
      {!hasBotInbox ? (
        <p className="text-xs text-muted">
          Give a bot an address first: Settings → Bots → a bot → Email.
        </p>
      ) : null}
    </section>
  );
}
