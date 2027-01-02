/**
 * The account section of Settings (H-10): who is signed in, passkeys, two-step verification,
 * the password, and signing out.
 *
 * Adding or removing a sign-in method is a sensitive change: the Hub refuses it
 * (`reauth_required`) unless this session signed in or confirmed it's you in the last 10
 * minutes. When that happens the panel asks for the password (and TOTP) or a passkey, then
 * retries the change once.
 *
 * First-run setup lets the admin skip the passkey (W-01); until one exists, the panel says so
 * at the top, and the note can be dismissed for this browser.
 */
import {
  type FormEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import {
  type AndroidReauthResult,
  hasAndroidFeature,
  useAndroidBridge,
} from "../android/android-bridge.ts";
import type { FlagStorage } from "../onboarding/onboarding";
import { PasswordInput } from "../shared/PasswordInput.tsx";
import { QrCode } from "../shared/QrCode";
import { useBackDismiss } from "../shell/nav-layer.ts";
import {
  type AuthApi,
  type AuthResult,
  type AuthState,
  authError,
  type PasskeyInfo,
} from "./auth-api";

const input =
  "min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg placeholder:text-muted";
const button =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";
const primary =
  "min-h-11 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";

export interface AccountPanelProps {
  api: AuthApi;
  /**
   * Called the moment a sign-out starts (live-testing fix 1), so the page can kick the
   * person out at once instead of waiting for the Hub. When the sign-out is a `logout`
   * call still in flight, it is handed over together with the same call as a retry: the
   * page leaves the app immediately, only what must wait for the Hub (the reload) waits
   * for it, and a call the Hub never finishes comes back as a Try again. Without a
   * promise, the session is already gone — a refused change, a dead session, a password
   * change.
   */
  onSignedOut: (
    pending?: PromiseLike<unknown>,
    retry?: () => PromiseLike<unknown>,
  ) => void;
  /** Where the "no passkey" note's dismissal is kept. Defaults to this browser's localStorage. */
  storage?: FlagStorage | undefined;
}

/** The browser's flag that the "no passkey yet" note was dismissed here. Holds "1". */
export const PASSKEY_NAG_KEY = "bokybot.passkeyNag.dismissed.v1";

function localFlags(): FlagStorage | undefined {
  try {
    return (globalThis as { localStorage?: FlagStorage }).localStorage;
  } catch {
    return undefined;
  }
}

type Totp = { secret: string; uri: string };

export function AccountPanel({
  api,
  onSignedOut,
  storage = localFlags(),
}: AccountPanelProps) {
  const [state, setState] = useState<AuthState | null>(null);
  const [passkeys, setPasskeys] = useState<PasskeyInfo[]>([]);
  const [passkeysLoaded, setPasskeysLoaded] = useState(false);
  const [nagDismissed, setNagDismissed] = useState(() => {
    try {
      return storage?.getItem(PASSKEY_NAG_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState(false);
  /**
   * Live-testing fix 1: a sign-out disables its buttons on the first click, before any
   * Hub answer, so a hasty second click can't start a second sign-out. The ref is the
   * guarantee (state alone can't stop a click in the same tick); the state is what the
   * button shows.
   */
  const signingOutRef = useRef(false);
  const [signingOut, setSigningOut] = useState(false);
  /** The change waiting for "confirm it's you". */
  const [pending, setPending] = useState<() => Promise<AuthResult>>();
  const [label, setLabel] = useState("");
  const [totp, setTotp] = useState<Totp>();
  const [totpCode, setTotpCode] = useState("");
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNext, setShowNext] = useState(false);

  const refresh = useCallback(async () => {
    const s = await api.state();
    setState(s);
    if (s && !s.signedIn) {
      onSignedOut();
      return;
    }
    setPasskeys(await api.passkeys());
    setPasskeysLoaded(true);
  }, [api, onSignedOut]);

  const dismissNag = () => {
    setNagDismissed(true);
    try {
      storage?.setItem(PASSKEY_NAG_KEY, "1");
    } catch {
      // Blocked site data: dismissed for this page only.
    }
  };

  /**
   * One sign-out. The `logout` call goes out first (it must, or the reload could beat it
   * and land on a page still signed in), then the page is told at once — the app
   * unmounts while the Hub is still answering. The same call is handed back as the
   * retry, so a sign-out the Hub never finishes can be tried again from the exited
   * screen (Sol round 1).
   */
  const signOut = (attempt: () => Promise<AuthResult>) => {
    if (signingOutRef.current) return;
    signingOutRef.current = true;
    setSigningOut(true);
    onSignedOut(attempt(), attempt);
  };

  useEffect(() => {
    void refresh();
  }, [refresh]);

  /** Runs a change; a `reauth_required` answer parks it until the person confirms. */
  const change = async (
    attempt: () => Promise<AuthResult>,
    done: string,
  ): Promise<boolean> => {
    setBusy(true);
    setMessage(undefined);
    try {
      const r = await attempt();
      if (r.ok) {
        setMessage(done);
        await refresh();
        return true;
      }
      if (r.code === "reauth_required") {
        setPending(() => async () => {
          const again = await attempt();
          if (again.ok) {
            setMessage(done);
            await refresh();
          }
          return again;
        });
        return false;
      }
      if (r.code === "signed_out") onSignedOut();
      setMessage(authError(r));
      return false;
    } catch {
      setMessage("Couldn't reach the Hub. Try again.");
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex max-w-xl flex-col gap-6">
      <section>
        <h2 className="text-lg font-semibold">Account</h2>
        <p className="mt-1 text-sm text-muted">
          Signed in as{" "}
          <span className="text-fg">{state?.loginName ?? "…"}</span>
        </p>
        {message ? (
          <p role="status" className="mt-2 text-sm">
            {message}
          </p>
        ) : null}
        {passkeysLoaded && passkeys.length === 0 && !nagDismissed ? (
          <div
            role="note"
            className="mt-3 flex flex-col gap-2 rounded-card border border-border bg-surface p-3 text-sm sm:flex-row sm:items-center sm:justify-between"
          >
            <p>
              You don't have a passkey yet. A passkey signs you in with this
              device's screen lock and can't be phished like a password. Add one
              under Passkeys below.
            </p>
            <button
              type="button"
              className={`${button} shrink-0`}
              onClick={dismissNag}
            >
              Dismiss
            </button>
          </div>
        ) : null}
      </section>

      <section className="flex flex-col gap-2">
        <h3 className="font-medium">Passkeys</h3>
        <p className="text-xs text-muted">
          Signing out everywhere or changing your password doesn't remove
          passkeys. If you think one was added by someone else, remove it here.
        </p>
        {passkeys.length === 0 ? (
          <p className="text-sm text-muted">No passkeys yet.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {passkeys.map((p) => (
              <li
                key={p.id}
                className="flex items-center justify-between gap-2 rounded-card border border-border px-3 py-2 text-sm"
              >
                <span className="min-w-0 truncate">
                  {p.label ?? "Passkey"}
                  <span className="ml-2 text-xs text-muted">
                    added {new Date(p.createdAt).toLocaleDateString()}
                  </span>
                </span>
                <button
                  type="button"
                  className={button}
                  disabled={busy}
                  onClick={() =>
                    void change(
                      () => api.removePasskey(p.id),
                      "Passkey removed.",
                    )
                  }
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        {api.passkeysAvailable ? (
          <form
            className="flex gap-2"
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              void change(
                () => api.addPasskey(label.trim()),
                "Passkey added.",
              ).then((ok) => ok && setLabel(""));
            }}
          >
            <input
              className={input}
              placeholder="Name (e.g. Laptop)"
              aria-label="Passkey name"
              value={label}
              maxLength={64}
              onChange={(e) => setLabel(e.target.value)}
            />
            <button type="submit" className={primary} disabled={busy}>
              Add
            </button>
          </form>
        ) : (
          <p className="text-sm text-muted">
            Passkeys need a current browser and the Hub's name (localhost or a
            domain) in the address bar.
          </p>
        )}
      </section>

      <section className="flex flex-col gap-2">
        <h3 className="font-medium">Two-step verification</h3>
        {state?.totp ? (
          <p className="text-sm text-muted">
            On: signing in with a password also asks for a code from your
            authenticator app.
          </p>
        ) : totp ? (
          <form
            className="flex flex-col gap-2"
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              void change(
                () => api.enableTotp(totpCode.trim()),
                "Two-step verification is on.",
              ).then((ok) => {
                if (ok) {
                  setTotp(undefined);
                  setTotpCode("");
                }
              });
            }}
          >
            <p className="text-sm text-muted">
              Scan this with your authenticator app, or type the key, then enter
              the code it shows.
            </p>
            <QrCode value={totp.uri} label="Authenticator setup QR code" />
            <code className="break-all text-xs">{totp.secret}</code>
            <input
              className={input}
              aria-label="Authenticator code"
              placeholder="6-digit code"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              value={totpCode}
              onChange={(e) => setTotpCode(e.target.value)}
              required
            />
            <button type="submit" className={primary} disabled={busy}>
              Turn on
            </button>
          </form>
        ) : (
          <button
            type="button"
            className={button}
            disabled={busy}
            onClick={() =>
              void change(async () => {
                const r = await api.beginTotp();
                if (!r.ok) return r;
                setTotp({ secret: r.secret, uri: r.uri });
                return { ok: true };
              }, "")
            }
          >
            Set up an authenticator app
          </button>
        )}
      </section>

      <section>
        <h3 className="font-medium">Password</h3>
        <form
          className="mt-2 flex flex-col gap-2"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            setShowCurrent(false);
            setShowNext(false);
            void change(
              () => api.changePassword(current, next),
              "Password changed.",
            ).then((ok) => {
              setCurrent("");
              setNext("");
              // A password change signs out every session, this one included.
              if (ok) onSignedOut();
            });
          }}
        >
          <PasswordInput
            aria-label="Current password"
            placeholder="Current password"
            autoComplete="current-password"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
            visible={showCurrent}
            onVisibleChange={setShowCurrent}
            showLabel="Show current password"
            hideLabel="Hide current password"
            required
          />
          <PasswordInput
            aria-label="New password"
            placeholder="New password (at least 12 characters)"
            autoComplete="new-password"
            minLength={12}
            value={next}
            onChange={(e) => setNext(e.target.value)}
            visible={showNext}
            onVisibleChange={setShowNext}
            showLabel="Show new password"
            hideLabel="Hide new password"
            required
          />
          <button type="submit" className={button} disabled={busy}>
            Change password
          </button>
        </form>
      </section>

      <section className="flex flex-wrap gap-2">
        <button
          type="button"
          className={button}
          disabled={busy || signingOut}
          onClick={() => signOut(api.logout)}
        >
          Sign out
        </button>
        <button
          type="button"
          className={button}
          disabled={busy || signingOut}
          onClick={() => signOut(api.logoutEverywhere)}
        >
          Sign out everywhere
        </button>
      </section>
      {pending ? (
        <Reauth
          api={api}
          totp={state?.totp === true}
          onDone={async (ok) => {
            const retry = pending;
            setPending(undefined);
            if (!ok) return;
            const r = await retry();
            if (!r.ok) setMessage(authError(r));
          }}
        />
      ) : null}
    </div>
  );
}

function androidReauthToAuthResult(
  res: AndroidReauthResult | null,
): AuthResult {
  if (res === null) return { ok: false, code: "reauth_timeout" };
  if (res.ok) return { ok: true };
  switch (res.reason) {
    case "cancelled":
      return { ok: false, code: "cancelled" };
    case "invalid":
      return { ok: false, code: "passkey_invalid" };
    case "unavailable":
      return { ok: false, code: "reauth_unavailable" };
    case "network":
      return { ok: false, code: "reauth_network" };
    default:
      return { ok: false, code: "passkey_failed" };
  }
}

/** "Confirm it's you": the password (and TOTP), or a passkey. */
export function Reauth({
  api,
  totp,
  onDone,
  reason = "This changes how you sign in, so the Hub asks again.",
}: {
  api: AuthApi;
  totp: boolean;
  onDone: (ok: boolean) => void | Promise<void>;
  /** Why the Hub asks: the default fits the sign-in settings it was written for. */
  reason?: string;
}) {
  const android = useAndroidBridge();
  const androidReauth = hasAndroidFeature(android, "reauth");
  const dialog = useRef<HTMLDivElement>(null);
  const headingId = useId();
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string>();
  const [androidNote, setAndroidNote] = useState<string>();
  const [busy, setBusy] = useState(false);
  // Sol (OB-U2): once cancelled, a sign-in that answers late must not retry the action.
  const closed = useRef(false);
  const cancel = () => {
    closed.current = true;
    setPassword("");
    setShowPassword(false);
    setCode("");
    void onDone(false);
  };
  useBackDismiss(true, cancel, "reauth");
  useEffect(() => {
    closed.current = false;
    const previous = document.activeElement;
    const panel = dialog.current;
    panel?.querySelector<HTMLElement>("input")?.focus();
    return () => {
      closed.current = true;
      if (previous instanceof HTMLElement && previous.isConnected)
        previous.focus();
    };
  }, []);
  const attempt = async (run: () => Promise<AuthResult>) => {
    setBusy(true);
    setError(undefined);
    try {
      const r = await run();
      if (closed.current) return;
      if (r.ok) {
        closed.current = true;
        await onDone(true);
      } else setError(authError(r));
    } catch {
      if (!closed.current) setError("Couldn't reach the Hub. Try again.");
    } finally {
      if (!closed.current) {
        setBusy(false);
        setAndroidNote(undefined);
      }
    }
  };
  const attemptPasskey = () => {
    if (androidReauth && android) {
      setAndroidNote(
        "Confirm with your passkey in your browser, then return to BokyBot.",
      );
      void attempt(async () =>
        androidReauthToAuthResult(await android.bridge.reauth()),
      );
      return;
    }
    void attempt(async () => {
      const r = await api.reauthWithPasskey();
      if (
        !r.ok &&
        android !== null &&
        (r.code === "webauthn_security" ||
          r.code === "no_webauthn" ||
          r.code === "passkey_failed")
      ) {
        return { ok: false, code: "android_reauth_update" };
      }
      return r;
    });
  };
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        tabIndex={-1}
        className="max-h-[calc(100dvh-2rem)] w-full max-w-sm overflow-y-auto rounded-card border border-border bg-bg p-5 text-fg shadow-xl"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            cancel();
            return;
          }
          if (event.key !== "Tab") return;
          const focusable = dialog.current?.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
          );
          if (!focusable?.length) {
            event.preventDefault();
            dialog.current?.focus();
            return;
          }
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last?.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first?.focus();
          }
        }}
      >
        <div className="flex flex-col gap-3">
          <h2 id={headingId} className="text-lg font-semibold">
            Confirm it's you
          </h2>
          <p className="text-sm text-muted">{reason}</p>
          <form
            className="flex flex-col gap-2"
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              setShowPassword(false);
              void attempt(() => api.reauth(password, totp ? code : undefined));
            }}
          >
            <PasswordInput
              aria-label="Password"
              placeholder="Password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              visible={showPassword}
              onVisibleChange={setShowPassword}
              required
            />
            {totp ? (
              <input
                className={input}
                aria-label="Authenticator code"
                placeholder="Authenticator code"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                required
              />
            ) : null}
            {error ? (
              <p role="alert" className="text-sm text-danger">
                {error}
              </p>
            ) : null}
            <button type="submit" className={primary} disabled={busy}>
              Confirm
            </button>
          </form>
          {api.passkeysAvailable || androidReauth ? (
            <>
              <button
                type="button"
                className={button}
                disabled={busy}
                onClick={attemptPasskey}
              >
                {androidReauth
                  ? "Use a passkey instead (opens your browser)"
                  : "Use a passkey instead"}
              </button>
              {androidNote ? (
                <p role="status" className="text-sm text-muted">
                  {androidNote}
                </p>
              ) : null}
            </>
          ) : null}
          <button
            type="button"
            className="text-sm text-muted underline"
            onClick={cancel}
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
