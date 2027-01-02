/**
 * Full-screen mandatory password change gate shown whenever a signed-in user has
 * `mustChangePassword = true` (newly created with a temporary 3-word passphrase or
 * after an admin password reset).
 *
 * Cannot be dismissed or navigated away from: the Hub rejects every non-auth API
 * and WebSocket request with `403 password_change_required` until this form
 * succeeds and rotates the user onto a fresh session.
 */
import { type FormEvent, useId, useState } from "react";
import { BokyLogo } from "../shared/BokyLogo.tsx";
import { PasswordInput } from "../shared/PasswordInput.tsx";
import { type AuthApi, type AuthResult, authError } from "./auth-api";

const primary =
  "min-h-11 w-full rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";
const secondary =
  "min-h-11 w-full rounded-card border border-border px-3 py-2 text-sm text-fg hover:bg-surface-2 disabled:opacity-60";

export interface ForcePasswordChangeScreenProps {
  api: AuthApi;
  loginName?: string;
  onChanged: () => void;
  onSignedOut: (
    pending: Promise<AuthResult>,
    retry: () => Promise<AuthResult>,
  ) => void;
}

export function ForcePasswordChangeScreen({
  api,
  loginName,
  onChanged,
  onSignedOut,
}: ForcePasswordChangeScreenProps) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNext, setShowNext] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const currentId = useId();
  const nextId = useId();
  const confirmId = useId();
  const hintId = useId();
  const errorId = useId();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(undefined);
    if (!current.trim()) {
      setError("Enter your temporary passphrase.");
      return;
    }
    if (next.length < 12) {
      setError("Your new password must be at least 12 characters.");
      return;
    }
    if (next === current) {
      setError(
        "Choose a new password different from your temporary passphrase.",
      );
      return;
    }
    if (next !== confirm) {
      setError("The two new passwords don't match.");
      return;
    }
    setShowCurrent(false);
    setShowNext(false);
    setShowConfirm(false);
    setBusy(true);
    try {
      const res = await api.changePassword(current, next);
      if (res.ok) {
        setCurrent("");
        setNext("");
        setConfirm("");
        onChanged();
        return;
      }
      setError(authError(res));
    } catch {
      setError("Couldn't reach the Hub. Check it is running, then try again.");
    } finally {
      setBusy(false);
    }
  };

  const signOut = () => {
    setBusy(true);
    const call = () => api.logout();
    const pending = call();
    onSignedOut(pending, call);
  };

  const describedBy = error ? `${hintId} ${errorId}` : hintId;

  return (
    <div className="flex min-h-full items-center justify-center bg-bg p-4 text-fg">
      <div className="w-full max-w-sm rounded-card border border-border bg-surface p-5">
        <div className="flex items-center gap-3">
          <BokyLogo className="size-9 shrink-0" />
          <div className="min-w-0">
            <h1 className="text-xl font-semibold">Change your password</h1>
            {loginName ? (
              <p className="truncate text-xs text-muted">
                Signed in as {loginName}
              </p>
            ) : null}
          </div>
        </div>
        <p className="mt-2 text-sm text-muted">
          You signed in with a temporary passphrase. Choose a new password
          before entering BokyBot.
        </p>
        <form
          className="mt-4 flex flex-col gap-3"
          onSubmit={(e) => void submit(e)}
        >
          {loginName ? (
            <input
              type="text"
              name="username"
              value={loginName}
              autoComplete="username"
              readOnly
              tabIndex={-1}
              aria-hidden="true"
              className="sr-only"
            />
          ) : null}
          <div className="flex flex-col gap-1 text-sm">
            <label htmlFor={currentId}>Temporary passphrase</label>
            <PasswordInput
              id={currentId}
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
              visible={showCurrent}
              onVisibleChange={setShowCurrent}
              showLabel="Show temporary passphrase"
              hideLabel="Hide temporary passphrase"
              autoComplete="current-password"
              autoCapitalize="none"
              spellCheck={false}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
              required
            />
          </div>
          <div className="flex flex-col gap-1 text-sm">
            <label htmlFor={nextId}>New password</label>
            <PasswordInput
              id={nextId}
              value={next}
              onChange={(e) => setNext(e.target.value)}
              visible={showNext}
              onVisibleChange={setShowNext}
              showLabel="Show new password"
              hideLabel="Hide new password"
              autoComplete="new-password"
              minLength={12}
              aria-invalid={error ? true : undefined}
              aria-describedby={describedBy}
              required
            />
          </div>
          <div className="flex flex-col gap-1 text-sm">
            <label htmlFor={confirmId}>Confirm new password</label>
            <PasswordInput
              id={confirmId}
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              visible={showConfirm}
              onVisibleChange={setShowConfirm}
              showLabel="Show confirm new password"
              hideLabel="Hide confirm new password"
              autoComplete="new-password"
              minLength={12}
              aria-invalid={error ? true : undefined}
              aria-describedby={describedBy}
              required
            />
          </div>
          <p id={hintId} className="text-xs text-muted">
            At least 12 characters.
          </p>
          {error ? (
            <p id={errorId} role="alert" className="text-sm text-danger">
              {error}
            </p>
          ) : null}
          <button type="submit" className={primary} disabled={busy}>
            Set new password
          </button>
        </form>
        <button
          type="button"
          className={`${secondary} mt-3`}
          disabled={busy}
          onClick={signOut}
        >
          Sign out
        </button>
      </div>
    </div>
  );
}
