/**
 * Owner-only Users section in Settings:
 * - Create new member accounts with an auto-generated 3-random-word temporary passphrase
 *   (shown once with a one-click Copy button; user must change it on first sign-in).
 * - View every account's role and status (Active, Waiting for first sign-in, Disabled).
 * - Reset a member's password to a fresh temporary 3-word passphrase (revokes active
 *   sessions, cancels running tasks, disconnects paired nodes, and optionally resets 2FA).
 * - Disable/enable or permanently delete non-owner accounts (owner is always protected).
 * - Preserve existing single-use invite links & QR codes under the `sharing` feature flag.
 */
import {
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { BotAvatar } from "../bots/BotAvatar.tsx";
import { useFeature } from "../shared/features.tsx";
import { QrCode } from "../shared/QrCode";
import { Reauth } from "./AccountPanel";
import {
  type AuthApi,
  type AuthResult,
  authError,
  type Invite,
  type Member,
} from "./auth-api";

const input =
  "min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg placeholder:text-muted";
const button =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg hover:bg-surface-2 disabled:opacity-60";
const dangerButton =
  "min-h-11 rounded-card border border-danger/60 px-3 py-2 text-sm text-danger hover:bg-danger/10 disabled:opacity-60";
const primary =
  "min-h-11 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";

interface IssuedPassphrase {
  loginName: string;
  displayName: string;
  passphrase: string;
  kind: "created" | "reset";
}

type ConfirmAction =
  | { kind: "reset"; member: Member }
  | { kind: "delete"; member: Member };

async function writeToClipboard(value: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }
  if (typeof document !== "undefined") {
    const textarea = document.createElement("textarea");
    textarea.value = value;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);
    textarea.select();
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } finally {
      document.body.removeChild(textarea);
    }
    if (copied) return;
  }
  throw new Error("clipboard_unavailable");
}

export function UsersPanel({ api, totp }: { api: AuthApi; totp: boolean }) {
  const sharing = useFeature("sharing");
  const devices = useFeature("devices");
  const [members, setMembers] = useState<Member[]>([]);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [link, setLink] = useState<{ link: string; expiresAt: number }>();
  const [loginName, setLoginName] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [issued, setIssued] = useState<IssuedPassphrase>();
  const [copiedTarget, setCopiedTarget] = useState<"passphrase" | "link">();
  const [confirmAction, setConfirmAction] = useState<ConfirmAction>();
  const [clearTotpOnReset, setClearTotpOnReset] = useState(false);
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<() => Promise<AuthResult>>();
  const issuedRef = useRef<HTMLDivElement>(null);
  const confirmRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refresh = useCallback(async () => {
    setMembers(await api.members());
    setInvites((await api.invites()).filter((i) => i.status === "open"));
  }, [api]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    if (!issued) return;
    issuedRef.current?.focus();
    issuedRef.current?.scrollIntoView?.({
      behavior: "smooth",
      block: "nearest",
    });
  }, [issued]);

  useEffect(() => {
    if (!confirmAction) return;
    confirmRef.current?.focus();
    confirmRef.current?.scrollIntoView?.({
      behavior: "smooth",
      block: "nearest",
    });
  }, [confirmAction]);

  const change = async (attempt: () => Promise<AuthResult>) => {
    setBusy(true);
    setMessage(undefined);
    try {
      const r = await attempt();
      if (r.ok) await refresh();
      else if (r.code === "reauth_required") setPending(() => attempt);
      else setMessage(authError(r));
    } catch {
      setMessage("Couldn't reach the Hub. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const createMember = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedLogin = loginName.trim();
    const trimmedDisplay = displayName.trim();
    if (!trimmedLogin) return;
    await change(async () => {
      const r = await api.createMember(
        trimmedLogin,
        trimmedDisplay || undefined,
      );
      if (!r.ok) return r;
      setLoginName("");
      setDisplayName("");
      setCopiedTarget(undefined);
      setIssued({
        loginName: r.member.loginName,
        displayName: r.member.displayName ?? r.member.loginName,
        passphrase: r.temporaryPassphrase,
        kind: "created",
      });
      return { ok: true };
    });
  };

  const openConfirm = (action: ConfirmAction) => {
    setClearTotpOnReset(false);
    setConfirmAction(action);
  };

  const runConfirmed = async (action: ConfirmAction) => {
    const resetTotp = action.kind === "reset" && clearTotpOnReset;
    setConfirmAction(undefined);
    setClearTotpOnReset(false);
    if (action.kind === "reset") {
      await change(async () => {
        const r = await api.resetMemberPassword(
          action.member.userId,
          resetTotp ? { clearTotp: true } : undefined,
        );
        if (!r.ok) return r;
        setCopiedTarget(undefined);
        setIssued({
          loginName: action.member.loginName,
          displayName: action.member.displayName ?? action.member.loginName,
          passphrase: r.temporaryPassphrase,
          kind: "reset",
        });
        return { ok: true };
      });
      return;
    }
    await change(async () => {
      const r = await api.deleteMember(action.member.userId);
      if (r.ok && issued?.loginName === action.member.loginName) {
        setIssued(undefined);
      }
      return r;
    });
  };

  const copyValue = async (
    value: string,
    target: "passphrase" | "link",
    fallbackMessage: string,
  ) => {
    try {
      await writeToClipboard(value);
      setMessage(undefined);
      setCopiedTarget(target);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedTarget(undefined);
      }, 2000);
    } catch {
      setCopiedTarget(undefined);
      setMessage(fallbackMessage);
    }
  };

  const invite = async (): Promise<AuthResult> => {
    const r = await api.createInvite();
    if (!r.ok) return r;
    setLink({ link: r.link, expiresAt: r.expiresAt });
    return { ok: true };
  };

  if (pending) {
    return (
      <Reauth
        api={api}
        totp={totp}
        onDone={async (ok) => {
          const retry = pending;
          setPending(undefined);
          if (ok) await change(retry);
        }}
      />
    );
  }

  return (
    <div className="flex max-w-2xl flex-col gap-6">
      <section className="flex flex-col gap-3">
        <div>
          <h2 className="text-lg font-semibold">Users</h2>
          <p className="mt-1 text-sm text-muted">
            Everyone gets their own private chats and bots
            {devices ? " and devices" : ""}. They can't see yours.
          </p>
        </div>

        {issued ? (
          <div
            ref={issuedRef}
            tabIndex={-1}
            role="status"
            aria-live="polite"
            className="flex flex-col gap-3 rounded-card border border-accent bg-surface p-4 outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <div className="flex flex-col gap-1">
              <h3 className="text-sm font-semibold">
                {issued.kind === "created"
                  ? `Temporary passphrase for ${issued.loginName}`
                  : `New temporary passphrase for ${issued.loginName}`}
              </h3>
              <p className="text-xs text-muted">
                Shown once — BokyBot doesn't store this passphrase in plain
                text. Share it with {issued.displayName}; they'll be required to
                set their own password on first sign-in.
              </p>
            </div>
            <div className="rounded-card border border-border bg-bg px-3 py-2.5">
              <code
                data-testid="temporary-passphrase"
                className="block break-all font-mono text-base font-semibold tracking-wide text-fg select-all"
              >
                {issued.passphrase}
              </code>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className={primary}
                onClick={() =>
                  void copyValue(
                    issued.passphrase,
                    "passphrase",
                    "Couldn't copy automatically. Select and copy the passphrase.",
                  )
                }
              >
                {copiedTarget === "passphrase" ? "Copied" : "Copy passphrase"}
              </button>
              <button
                type="button"
                className={button}
                onClick={() => {
                  setIssued(undefined);
                  setCopiedTarget(undefined);
                }}
              >
                Done
              </button>
            </div>
          </div>
        ) : null}

        <form
          onSubmit={(e) => void createMember(e)}
          className="flex flex-col gap-3 rounded-card border border-border bg-surface p-4"
        >
          <div>
            <h3 className="text-sm font-semibold">Create user</h3>
            <p className="mt-0.5 text-xs text-muted">
              Generates a temporary 3-word passphrase automatically. The user
              must choose a new password on their first sign-in.
            </p>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-sm">
              Login name
              <input
                className={input}
                placeholder="e.g. alex"
                value={loginName}
                onChange={(e) => setLoginName(e.target.value)}
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                maxLength={64}
                required
              />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              Display name (optional)
              <input
                className={input}
                placeholder="e.g. Alex Rivera"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                autoComplete="off"
                maxLength={80}
              />
            </label>
          </div>
          <div>
            <button type="submit" className={primary} disabled={busy}>
              Create user
            </button>
          </div>
        </form>

        {message ? (
          <p role="alert" className="text-sm text-danger">
            {message}
          </p>
        ) : null}

        <ul className="flex flex-col gap-2" aria-label="Hub users">
          {members.map((m) => {
            const name =
              m.displayName && m.displayName !== m.loginName
                ? m.displayName
                : m.loginName;
            const statusLabel = m.disabled
              ? "Disabled"
              : m.mustChangePassword
                ? "Waiting for first sign-in"
                : "Active";
            const statusTone = m.disabled
              ? "border-danger/40 text-danger"
              : m.mustChangePassword
                ? "border-border bg-surface-2 text-fg"
                : "border-border text-muted";
            const rowConfirm =
              confirmAction?.member.userId === m.userId
                ? confirmAction
                : undefined;
            return (
              <li
                key={m.userId}
                className="flex flex-col gap-3 rounded-card border border-border bg-surface px-3 py-3 text-sm"
              >
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex min-w-0 items-center gap-3">
                    {m.avatar ? (
                      <BotAvatar
                        avatar={m.avatar}
                        className="size-8 shrink-0"
                      />
                    ) : null}
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="truncate font-medium">{name}</span>
                        {name !== m.loginName ? (
                          <span className="truncate text-xs text-muted">
                            @{m.loginName}
                          </span>
                        ) : null}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
                        <span className="rounded-full border border-border px-2 py-0.5 text-muted">
                          {m.role === "owner" ? "Owner" : "Member"}
                        </span>
                        <span
                          className={`rounded-full border px-2 py-0.5 ${statusTone}`}
                        >
                          {statusLabel}
                        </span>
                      </div>
                    </div>
                  </div>
                  {m.role === "member" ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        className={button}
                        disabled={busy}
                        aria-label={`Reset password for ${name}`}
                        onClick={() =>
                          openConfirm({ kind: "reset", member: m })
                        }
                      >
                        Reset password
                      </button>
                      <button
                        type="button"
                        className={button}
                        disabled={busy}
                        aria-label={`${m.disabled ? "Enable" : "Disable"} ${name}`}
                        onClick={() =>
                          void change(() =>
                            api.setDisabled(m.userId, !m.disabled),
                          )
                        }
                      >
                        {m.disabled ? "Enable" : "Disable"}
                      </button>
                      <button
                        type="button"
                        className={dangerButton}
                        disabled={busy}
                        aria-label={`Delete ${name}`}
                        onClick={() =>
                          openConfirm({ kind: "delete", member: m })
                        }
                      >
                        Delete
                      </button>
                    </div>
                  ) : null}
                </div>

                {rowConfirm ? (
                  <div
                    ref={confirmRef}
                    tabIndex={-1}
                    role="alertdialog"
                    aria-label={
                      rowConfirm.kind === "delete"
                        ? `Confirm delete ${m.loginName}`
                        : `Confirm reset password for ${m.loginName}`
                    }
                    className="flex flex-col gap-3 rounded-card border border-danger/60 bg-bg p-3 outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <p className="text-sm text-fg">
                      {rowConfirm.kind === "delete"
                        ? `Permanently delete ${m.loginName}? Their account, chats, bots, and saved data will be removed and active sessions ended.`
                        : `Reset password for ${m.loginName}? This signs them out everywhere, stops active runs, and generates a new temporary 3-word passphrase they must change on next sign-in.`}
                    </p>
                    {rowConfirm.kind === "reset" ? (
                      <label className="flex items-center gap-2 text-xs text-muted">
                        <input
                          type="checkbox"
                          className="size-4 accent-accent"
                          checked={clearTotpOnReset}
                          onChange={(e) =>
                            setClearTotpOnReset(e.target.checked)
                          }
                        />
                        Also reset two-factor authentication (2FA)
                      </label>
                    ) : null}
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        className={
                          rowConfirm.kind === "delete" ? dangerButton : primary
                        }
                        disabled={busy}
                        onClick={() => void runConfirmed(rowConfirm)}
                      >
                        {rowConfirm.kind === "delete"
                          ? "Delete user"
                          : "Reset password"}
                      </button>
                      <button
                        type="button"
                        className={button}
                        disabled={busy}
                        onClick={() => {
                          setConfirmAction(undefined);
                          setClearTotpOnReset(false);
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      </section>

      {sharing ? (
        <section className="flex flex-col gap-3 border-t border-border pt-4">
          <div>
            <h3 className="text-sm font-semibold">Invite links</h3>
            <p className="mt-0.5 text-xs text-muted">
              Alternatively, share a single-use invite link so someone can pick
              their own login name and password.
            </p>
          </div>
          {link ? (
            <div className="flex flex-col gap-2 rounded-card border border-border p-3">
              <p className="text-sm">
                Send this link to the person you're inviting. It works once,
                until {new Date(link.expiresAt).toLocaleDateString()}, and it's
                shown only now.
              </p>
              <QrCode value={link.link} label="Invite link QR code" />
              <code className="break-all text-xs">{link.link}</code>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={button}
                  onClick={() =>
                    void copyValue(
                      link.link,
                      "link",
                      "Couldn't copy automatically. Select and copy the invite link.",
                    )
                  }
                >
                  {copiedTarget === "link" ? "Copied" : "Copy link"}
                </button>
                <button
                  type="button"
                  className={button}
                  onClick={() => {
                    setLink(undefined);
                    setCopiedTarget(undefined);
                  }}
                >
                  Done
                </button>
              </div>
            </div>
          ) : (
            <div>
              <button
                type="button"
                className={button}
                disabled={busy}
                onClick={() => void change(invite)}
              >
                Create invite link
              </button>
            </div>
          )}
          {invites.length > 0 ? (
            <>
              <h4 className="text-xs font-medium text-muted">Open invites</h4>
              <ul className="flex flex-col gap-2">
                {invites.map((i) => (
                  <li
                    key={i.inviteId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-border px-3 py-2 text-sm"
                  >
                    <span>
                      Made {new Date(i.createdAt).toLocaleDateString()}, works
                      until {new Date(i.expiresAt).toLocaleDateString()}
                    </span>
                    <button
                      type="button"
                      className={button}
                      disabled={busy}
                      onClick={() =>
                        void change(() => api.revokeInvite(i.inviteId))
                      }
                    >
                      Revoke
                    </button>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
