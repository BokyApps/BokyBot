/**
 * The owner's People section in Settings (H-11): invite someone (a single-use link and QR,
 * shown once), see who has an account, disable or re-enable a member, and revoke an invite
 * nobody has used yet. Creating an invite and disabling a member need a recent sign-in; the
 * Hub answers `reauth_required` otherwise, and the panel asks the owner to confirm it's them.
 */

import { useCallback, useEffect, useState } from "react";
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

const button =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";
const primary =
  "min-h-11 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";

export function PeoplePanel({ api, totp }: { api: AuthApi; totp: boolean }) {
  const sharing = useFeature("sharing");
  const devices = useFeature("devices");
  const [members, setMembers] = useState<Member[]>([]);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [link, setLink] = useState<{ link: string; expiresAt: number }>();
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<() => Promise<AuthResult>>();

  const refresh = useCallback(async () => {
    setMembers(await api.members());
    setInvites((await api.invites()).filter((i) => i.status === "open"));
  }, [api]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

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
    <section className="flex max-w-xl flex-col gap-3">
      <h2 className="text-lg font-semibold">People</h2>
      <p className="text-sm text-muted">
        Everyone gets their own chats and bots{devices ? " and devices" : ""}.
        They can't see yours.
      </p>
      {sharing ? (
        link ? (
          <div className="flex flex-col gap-2 rounded-card border border-border p-3">
            <p className="text-sm">
              Send this link to the person you're inviting. It works once, until{" "}
              {new Date(link.expiresAt).toLocaleDateString()}, and it's shown
              only now.
            </p>
            <QrCode value={link.link} label="Invite link QR code" />
            <code className="break-all text-xs">{link.link}</code>
            <button
              type="button"
              className={button}
              onClick={() => void navigator.clipboard?.writeText(link.link)}
            >
              Copy link
            </button>
          </div>
        ) : (
          <button
            type="button"
            className={primary}
            disabled={busy}
            onClick={() => void change(invite)}
          >
            Invite someone
          </button>
        )
      ) : null}
      {message ? (
        <p role="alert" className="text-sm text-danger">
          {message}
        </p>
      ) : null}
      <ul className="flex flex-col gap-2">
        {members.map((m) => (
          <li
            key={m.userId}
            className="flex items-center justify-between gap-2 rounded-card border border-border px-3 py-2 text-sm"
          >
            {m.avatar ? (
              <BotAvatar avatar={m.avatar} className="size-8" />
            ) : null}
            <span className="min-w-0 flex-1 truncate">
              {m.loginName}
              <span className="ml-2 text-xs text-muted">
                {m.role === "owner"
                  ? "owner"
                  : m.disabled
                    ? "disabled"
                    : "member"}
              </span>
            </span>
            {m.role === "member" ? (
              <button
                type="button"
                className={button}
                disabled={busy}
                onClick={() =>
                  void change(() => api.setDisabled(m.userId, !m.disabled))
                }
              >
                {m.disabled ? "Enable" : "Disable"}
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {sharing && invites.length > 0 ? (
        <>
          <h3 className="font-medium">Open invites</h3>
          <ul className="flex flex-col gap-2">
            {invites.map((i) => (
              <li
                key={i.inviteId}
                className="flex items-center justify-between gap-2 rounded-card border border-border px-3 py-2 text-sm"
              >
                <span>
                  Made {new Date(i.createdAt).toLocaleDateString()}, works until{" "}
                  {new Date(i.expiresAt).toLocaleDateString()}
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
  );
}
