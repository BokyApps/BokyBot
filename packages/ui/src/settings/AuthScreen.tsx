/**
 * H-10's front door: create the first admin of an unclaimed Hub (W-01, setup step 1), or sign
 * in to an owned one. Shown instead of the app until the Hub says this browser has a session
 * (`/api/auth/state`).
 *
 * There is no claim code: the first visitor to an unclaimed Hub becomes its admin, and the
 * Hub makes sure only one does. Passwords live only in this component's state while it is on
 * screen; the session they buy is an `HttpOnly` cookie the page never sees.
 */
import { type FormEvent, useEffect, useId, useState } from "react";
import {
  hasAndroidFeature,
  useAndroidBridge,
} from "../android/android-bridge.ts";
import { useDesktopBridge } from "../desktop/desktop-bridge.ts";
import { BokyLogo } from "../shared/BokyLogo.tsx";
import { PasswordInput } from "../shared/PasswordInput.tsx";
import { type AuthApi, type AuthResult, authError } from "./auth-api";

const input =
  "min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg placeholder:text-muted";
const primary =
  "min-h-11 w-full rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";
const secondary =
  "min-h-11 w-full rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";

export interface AuthScreenProps {
  api: AuthApi;
  mode: "setup" | "signin" | "invite";
  /** The invite link's token (`#token=…`). */
  initialCode?: string;
  /** Called once a session cookie is set. */
  onSignedIn: () => void;
}

export function AuthScreen({
  api,
  mode,
  initialCode,
  onSignedIn,
}: AuthScreenProps) {
  const code = initialCode ?? "";
  const android = useAndroidBridge();
  const desktop = useDesktopBridge();
  // A WebView cannot run the WebAuthn ceremony in the Hub's page (AA-01 decision 3),
  // so native runs it in a Custom Tab and writes the session cookie itself.
  const androidSignin = hasAndroidFeature(android, "signin");
  const [loginName, setLoginName] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [totp, setTotp] = useState("");
  const [needTotp, setNeedTotp] = useState(false);
  const [error, setError] = useState<string>();
  const [androidNote, setAndroidNote] = useState<string>();
  const [busy, setBusy] = useState(false);
  const passwordId = useId();
  const confirmId = useId();

  useEffect(() => {
    void mode;
    setShowPassword(false);
    setShowConfirm(false);
  }, [mode]);

  const run = async (attempt: () => Promise<AuthResult>) => {
    setShowPassword(false);
    setShowConfirm(false);
    setBusy(true);
    setError(undefined);
    try {
      const r = await attempt();
      if (r.ok) {
        setPassword("");
        setConfirm("");
        setTotp("");
        onSignedIn();
        return;
      }
      if (r.code === "totp_required") setNeedTotp(true);
      setError(authError(r));
    } catch {
      setError("Couldn't reach the Hub. Check it is running, then try again.");
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (mode === "setup" && password !== confirm) {
      setError("The two passwords don't match.");
      return;
    }
    void run(() =>
      mode === "setup"
        ? api.setupAdmin(loginName, password)
        : mode === "invite"
          ? api.acceptInvite(code, loginName, password)
          : api.login(loginName, password, needTotp ? totp : undefined),
    );
  };

  const isUnclaimedLocalDesktop =
    mode === "setup" && desktop?.status.mode === "local";

  return (
    <div className="flex min-h-full items-center justify-center bg-bg p-4 text-fg">
      <div className="w-full max-w-sm rounded-card border border-border bg-surface p-5">
        {desktop ? (
          <div className="mb-3 flex items-center">
            <button
              type="button"
              className="inline-flex min-h-10 items-center gap-1.5 rounded-card border border-border bg-bg px-3 py-1.5 text-sm font-medium text-fg hover:bg-surface disabled:opacity-60"
              disabled={busy}
              aria-label={
                isUnclaimedLocalDesktop
                  ? "Back to setup choices"
                  : "Back to Hub selection"
              }
              onClick={() => {
                desktop.trigger(
                  isUnclaimedLocalDesktop
                    ? "desktop.cancelLocalSetup"
                    : "desktop.openHubManager",
                );
              }}
            >
              <svg
                viewBox="0 0 20 20"
                width="16"
                height="16"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                className="shrink-0 rtl:-scale-x-100"
              >
                <path d="M12.5 4.5 7 10l5.5 5.5" />
              </svg>
              <span>Back</span>
            </button>
          </div>
        ) : null}
        <div className="flex items-center gap-3">
          <BokyLogo className="size-9" />
          <h1 className="text-xl font-semibold">
            {mode === "setup"
              ? "Create your admin account"
              : mode === "invite"
                ? "Join this Hub"
                : "Sign in to BokyBot"}
          </h1>
        </div>
        <p className="mt-1 text-sm text-muted">
          {mode === "setup"
            ? "This Hub has no admin yet, so you'll be its admin. Choose a username and a password; you can add a passkey next."
            : mode === "invite"
              ? "You've been invited. Choose a login name and a password; you can add a passkey afterwards in Settings. Good to know: whoever runs this Hub has the server, so they can technically read everything stored on it, and a bot they share with you may be set to let them read those chats."
              : androidSignin
                ? "Sign in with your password, or with a passkey in your browser."
                : "Sign in with your password, or with a passkey."}
        </p>
        <form className="mt-4 flex flex-col gap-3" onSubmit={submit}>
          <label className="flex flex-col gap-1 text-sm">
            {mode === "setup" ? "Username" : "Login name"}
            <input
              className={input}
              value={loginName}
              onChange={(e) => setLoginName(e.target.value)}
              autoComplete={
                mode === "signin" ? "username webauthn" : "username"
              }
              autoCapitalize="none"
              spellCheck={false}
              required
            />
          </label>
          <div className="flex flex-col gap-1 text-sm">
            <label htmlFor={passwordId}>Password</label>
            <PasswordInput
              id={passwordId}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              visible={showPassword}
              onVisibleChange={setShowPassword}
              autoComplete={
                mode === "signin" ? "current-password" : "new-password"
              }
              minLength={mode === "signin" ? undefined : 12}
              required
            />
          </div>
          {mode === "setup" ? (
            <div className="flex flex-col gap-1 text-sm">
              <label htmlFor={confirmId}>Confirm password</label>
              <PasswordInput
                id={confirmId}
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                visible={showConfirm}
                onVisibleChange={setShowConfirm}
                showLabel="Show confirm password"
                hideLabel="Hide confirm password"
                autoComplete="new-password"
                minLength={12}
                required
              />
            </div>
          ) : null}
          {mode !== "signin" ? (
            <p className="text-xs text-muted">At least 12 characters.</p>
          ) : null}
          {needTotp ? (
            <label className="flex flex-col gap-1 text-sm">
              Authenticator code
              <input
                className={input}
                value={totp}
                onChange={(e) => setTotp(e.target.value)}
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]{6}"
                required
              />
            </label>
          ) : null}
          {error ? (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          ) : null}
          <button type="submit" className={primary} disabled={busy}>
            {mode === "setup"
              ? "Create admin account"
              : mode === "invite"
                ? "Join"
                : "Sign in"}
          </button>
        </form>
        {mode === "signin" && (api.passkeysAvailable || androidSignin) ? (
          <>
            <button
              type="button"
              className={`${secondary} mt-3`}
              disabled={busy}
              onClick={() => {
                if (androidSignin && android) {
                  // Native opens a Custom Tab on /app/login and writes the cookie back;
                  // this page reloads with a session and never sees a credential.
                  android.bridge.post({ type: "signin" });
                  setAndroidNote(
                    "Finish signing in in your browser, then return to BokyBot.",
                  );
                  return;
                }
                void run(api.loginWithPasskey);
              }}
            >
              {androidSignin
                ? "Sign in with passkey (opens your browser)"
                : "Sign in with a passkey"}
            </button>
            {androidNote ? (
              <p role="status" className="mt-2 text-sm text-muted">
                {androidNote}
              </p>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
