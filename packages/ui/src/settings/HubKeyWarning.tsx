/**
 * SEC-30 (INV-18, T3.01): what the app shows when the Hub's key is not the one it pinned.
 *
 * The client refuses a Hub that names another key and stops before it sends the session
 * token (`packages/client/src/hub-key.ts`). Without a screen, that refusal looks like a
 * broken app: the user cannot tell a restored vault from someone pointing the app at
 * another Hub. So the app says what happened, shows the two fingerprints to compare, and
 * asks.
 *
 * The way out is the user's: "this is still my Hub" forgets the pinned key and connects
 * again. The app never does that on its own — the pin is what keeps a credential from
 * crossing to a Hub that changed, so only the person at the app can decide that this is
 * still their Hub (the client says the same of `resetHubKeyPin`: it is never called on the
 * app's own).
 *
 * The fingerprints are public values (a node prints the Hub's when it joins), so they are
 * shown. The one the Hub named is untrusted text: it is shown only when it reads as a
 * fingerprint, and it is rendered as text either way (INV-21).
 */
import { useConnection, useHubClient } from "@bokybot/client/react";
import { KeyFingerprint } from "@bokybot/protocol";
import type { ReactElement, ReactNode } from "react";
import { useState } from "react";

/** What the app tells the user when the Hub's key is not the one it pinned. */
export const HUB_KEY_CHANGED_TITLE = "This isn't the Hub you were using";

/** The way out, said plainly before it is pressed. */
export const HUB_KEY_TRUST_LABEL = "This is still my Hub";

/** What the button does, so nobody presses it by surprise. */
export const HUB_KEY_TRUST_HINT =
  "The app forgets the key it remembered and connects to the Hub in front of you. Only do this if you know the Hub was reinstalled or its vault was restored.";

export interface HubKeyWarningProps {
  /** The fingerprint the app remembered. */
  pinned: string;
  /** The fingerprint the Hub named, when it named one the app can read. */
  offered: string | undefined;
  /** The Hub's address, so the user can see which Hub is asking. */
  url: string;
  /** The user says this is still their Hub: forget the pinned key and connect again. */
  onTrust: () => void;
  /** The attempt is in flight. */
  busy?: boolean;
  /** Why the attempt failed, already safe to show. */
  error?: string | undefined;
}

/**
 * The warning itself. Presentational, like the rest of the views: it takes the mismatch and
 * a responder, so it renders and tests without a client.
 */
export function HubKeyWarning({
  pinned,
  offered,
  url,
  onTrust,
  busy = false,
  error,
}: HubKeyWarningProps): ReactElement {
  // The Hub's own key is untrusted text: it is only shown when it reads as a fingerprint,
  // so a hostile Hub cannot put anything else in the user's hands to copy.
  const readable =
    offered !== undefined && KeyFingerprint.safeParse(offered).success;
  return (
    <section
      aria-label="The Hub's key changed"
      className="mx-auto flex w-full max-w-lg flex-col gap-3 rounded-card border border-border bg-surface p-5 text-fg"
    >
      <h1 className="text-xl font-semibold">{HUB_KEY_CHANGED_TITLE}</h1>
      <p className="text-sm text-muted">
        {`The Hub at ${url} now names a different key than the one this app remembered, so the app stopped before it sent anything to it. That is what a reinstalled Hub or a restored vault looks like. If you did not expect it, do not continue: check the address with whoever runs your Hub.`}
      </p>
      <dl className="flex flex-col gap-2 text-xs">
        <div>
          <dt className="text-muted">The key this app remembered</dt>
          <dd className="break-all font-mono" dir="auto">
            {pinned}
          </dd>
        </div>
        <div>
          <dt className="text-muted">The key this Hub named</dt>
          <dd className="break-all font-mono" dir="auto">
            {readable ? offered : "It named no key the app could read."}
          </dd>
        </div>
      </dl>
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      <button
        type="button"
        disabled={busy}
        onClick={onTrust}
        title={HUB_KEY_TRUST_HINT}
        className="min-h-11 rounded-card bg-accent px-3 py-2 text-left text-sm font-medium text-accent-fg disabled:opacity-60"
      >
        {HUB_KEY_TRUST_LABEL}
        <span className="mt-0.5 block text-xs font-normal">
          {HUB_KEY_TRUST_HINT}
        </span>
      </button>
    </section>
  );
}

/**
 * The app's gate on a Hub whose key changed: while the client reports a mismatch, the app
 * is not shown at all — it cannot work without the connection, and the warning is the only
 * thing the user can act on.
 *
 * The reset is the user's decision and happens only here, behind the button: the app never
 * forgets the pinned key on its own.
 */
export function HubKeyGuard({
  children,
}: {
  children: ReactNode;
}): ReactElement {
  const client = useHubClient();
  const mismatch = useConnection().hubKeyMismatch;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  if (!mismatch) return <>{children}</>;

  const trust = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await client.resetHubKeyPin();
    } catch {
      // The store refused: the pin is still there and the mismatch still stands, so say so
      // rather than pretending the Hub was accepted.
      setError(
        "The app could not update the key it remembered. Nothing was changed.",
      );
      setBusy(false);
      return;
    }
    // The pin is gone, so the next connection pins the key the Hub names now. The app shows
    // its own connecting state from here; the client stops on a failure of its own.
    void client.connect().catch(() => {});
    setBusy(false);
  };

  return (
    <div className="flex min-h-full items-center justify-center bg-bg p-4">
      <HubKeyWarning
        pinned={mismatch.pinned}
        offered={mismatch.offered}
        url={client.url}
        busy={busy}
        error={error}
        onTrust={() => {
          void trust();
        }}
      />
    </div>
  );
}
