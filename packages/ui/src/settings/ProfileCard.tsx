import { useConnection, useHubClient } from "@bokybot/client/react";
import { useEffect, useRef, useState } from "react";
import { AvatarBuilder } from "../bots/AvatarBuilder.tsx";
import { BotAvatar } from "../bots/BotAvatar.tsx";
import { avatarParts, encode } from "../bots/pixel-avatar.ts";
import { useBackDismiss } from "../shell/nav-layer.ts";

/**
 * OB-44: who is signed in, at the top of Settings > You & people. It is the old account menu
 * (the avatar and its builder) as a card, because the shell no longer has a menu to open.
 * Signing out stays in `AccountPanel` below it, for every signed-in user.
 */
export function ProfileCard() {
  const { user } = useConnection();
  const client = useHubClient();
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const [parts, setParts] = useState(() => avatarParts(user?.avatar));
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (editing) dialog.current?.showModal();
  }, [editing]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  const close = () => {
    dialog.current?.close();
    setEditing(false);
    opener.current?.focus();
  };
  useBackDismiss(Boolean(user && editing), close, "profile-avatar");
  if (!user) return null;
  return (
    <>
      <section
        aria-label="Profile"
        className="flex max-w-xl items-center gap-3 rounded-card border border-border bg-surface p-3"
      >
        {user.avatar ? (
          <BotAvatar avatar={user.avatar} className="size-12" />
        ) : (
          <span
            aria-hidden="true"
            className="flex size-12 shrink-0 items-center justify-center rounded-full bg-surface-2 text-lg"
          >
            {user.displayName.slice(0, 2).toUpperCase()}
          </span>
        )}
        <div className="min-w-0 flex-1">
          <p className="truncate font-semibold">{user.displayName}</p>
          <p className="truncate text-sm text-muted">
            {user.role === "owner" ? "Hub owner" : "Member"}
          </p>
        </div>
        <button
          ref={opener}
          disabled={busy}
          type="button"
          className="min-h-11 shrink-0 rounded-card border border-border px-3 text-sm"
          onClick={() => {
            setParts(avatarParts(user.avatar));
            setError(false);
            setEditing(true);
          }}
        >
          Your avatar
        </button>
      </section>
      <dialog
        ref={dialog}
        aria-label="Your avatar"
        onCancel={close}
        className="m-auto max-h-[calc(100dvh-2rem)] w-[min(48rem,calc(100%-2rem))] overflow-y-auto rounded-card border border-border bg-surface p-4 text-fg backdrop:bg-black/50"
      >
        {editing ? (
          <form
            className="flex flex-col gap-4"
            onSubmit={async (event) => {
              event.preventDefault();
              if (busy) return;
              setBusy(true);
              setError(false);
              try {
                await client.setAvatar(`preset:${encode(parts)}`);
                close();
              } catch {
                setError(true);
              } finally {
                setBusy(false);
              }
            }}
          >
            <h2 className="text-lg font-semibold">Your avatar</h2>
            <AvatarBuilder parts={parts} onChange={setParts} />
            <p className="text-sm text-muted">
              Choose a preset or build your own. Image uploads are not available
              yet.
            </p>
            {error ? (
              <p role="alert" className="text-sm text-danger">
                Could not save your avatar. Try again.
              </p>
            ) : null}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={busy}
                className="min-h-11 rounded-card border border-border px-4"
                onClick={close}
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busy}
                className="min-h-11 rounded-card bg-accent px-4 text-accent-fg"
              >
                {busy ? "Saving…" : "Save avatar"}
              </button>
            </div>
          </form>
        ) : null}
      </dialog>
    </>
  );
}
