import type { HubClient } from "@bokybot/client";
import {
  type GitAccountId,
  type GitAccountView,
  type GitProviderKind,
  RpcError,
} from "@bokybot/protocol";
import { useCallback, useEffect, useState } from "react";
import { visible } from "../shared/text.ts";

export type GitAccountsClient = Pick<
  HubClient,
  | "gitAccountList"
  | "gitAccountAdd"
  | "gitAccountUpdate"
  | "gitAccountRemove"
  | "gitAccountTest"
>;

export interface GitAccountsSectionProps {
  client: GitAccountsClient;
  initialAccounts?: readonly GitAccountView[];
  initialFormOpen?: boolean;
  onChange?: (accounts: readonly GitAccountView[]) => void;
}

const inputClass =
  "min-h-11 w-full min-w-0 rounded-card border border-border bg-bg px-2 text-base text-fg";
const labelClass = "flex flex-col gap-1 text-sm text-fg";
const primaryClass =
  "min-h-11 rounded-card bg-accent px-4 text-sm font-semibold text-accent-fg disabled:opacity-50";
const quietClass =
  "min-h-11 rounded-card border border-border px-4 text-sm text-fg disabled:opacity-50";

const PROVIDER_LABEL: Record<GitProviderKind, string> = {
  github: "GitHub",
  forgejo: "Forgejo",
};

const messageOf = (err: unknown): string => {
  if (err instanceof RpcError) return err.message;
  return err instanceof Error && err.message ? err.message : "Request failed";
};

export function GitAccountsSection({
  client,
  initialAccounts,
  initialFormOpen = false,
  onChange,
}: GitAccountsSectionProps) {
  const [accounts, setAccounts] = useState<GitAccountView[]>(() =>
    initialAccounts ? [...initialAccounts] : [],
  );
  const [loaded, setLoaded] = useState(initialAccounts !== undefined);
  const [loadError, setLoadError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [adding, setAdding] = useState(initialFormOpen);
  const [busy, setBusy] = useState(false);
  const [submitMode, setSubmitMode] = useState<"verify" | "save" | null>(null);
  const [testingId, setTestingId] = useState<GitAccountId | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<GitAccountId | null>(
    null,
  );
  const [editingId, setEditingId] = useState<GitAccountId | null>(null);
  const [editLabel, setEditLabel] = useState("");
  const [editToken, setEditToken] = useState("");
  const [editUsername, setEditUsername] = useState("");
  const [editEmail, setEditEmail] = useState("");

  // Add form state (PAT is cleared immediately on save)
  const [provider, setProvider] = useState<GitProviderKind>("github");
  const [label, setLabel] = useState("");
  const [baseUrl, setBaseUrl] = useState("https://github.com");
  const [token, setToken] = useState("");
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");

  const refresh = useCallback(async () => {
    try {
      const res = await client.gitAccountList();
      setAccounts(res.accounts);
      setLoaded(true);
      setLoadError(undefined);
      onChange?.(res.accounts);
    } catch (err) {
      setLoadError(messageOf(err));
    }
  }, [client, onChange]);

  useEffect(() => {
    if (initialAccounts !== undefined) return;
    void refresh();
  }, [initialAccounts, refresh]);

  const handleProviderChange = (next: GitProviderKind) => {
    setProvider(next);
    setActionError(undefined);
    if (next === "github" && !baseUrl.trim()) {
      setBaseUrl("https://github.com");
    } else if (next === "forgejo" && baseUrl.trim() === "https://github.com") {
      setBaseUrl("");
    }
  };

  const canSubmitAdd = Boolean(
    label.trim() && token.trim() && (provider !== "forgejo" || baseUrl.trim()),
  );

  const submitAdd = async (verify: boolean) => {
    const cleanLabel = label.trim();
    const cleanToken = token.trim();
    if (!cleanLabel || !cleanToken) return;
    if (provider === "forgejo" && !baseUrl.trim()) return;
    setBusy(true);
    setSubmitMode(verify ? "verify" : "save");
    setActionError(undefined);
    try {
      const res = await client.gitAccountAdd({
        provider,
        label: cleanLabel,
        ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
        token: cleanToken,
        ...(username.trim() ? { username: username.trim() } : {}),
        ...(email.trim() ? { email: email.trim() } : {}),
        verify,
      });
      setToken("");
      setLabel("");
      setUsername("");
      setEmail("");
      setAdding(false);
      const next = [...accounts, res.account];
      setAccounts(next);
      onChange?.(next);
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setBusy(false);
      setSubmitMode(null);
    }
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitAdd(true);
  };

  const handleTest = async (id: GitAccountId) => {
    setTestingId(id);
    setActionError(undefined);
    try {
      const res = await client.gitAccountTest(id);
      const next = accounts.map((a) => (a.id === id ? res.account : a));
      setAccounts(next);
      onChange?.(next);
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setTestingId(null);
    }
  };

  const startEdit = (acc: GitAccountView) => {
    setEditingId(acc.id);
    setEditLabel(acc.label);
    setEditToken("");
    setEditUsername(acc.username ?? "");
    setEditEmail(acc.email ?? "");
    setConfirmRemoveId(null);
    setActionError(undefined);
  };

  const submitUpdate = async (acc: GitAccountView, verify: boolean) => {
    setBusy(true);
    const cleanToken = editToken.trim();
    setSubmitMode(cleanToken && verify ? "verify" : "save");
    setActionError(undefined);
    try {
      const cleanEmail = editEmail.trim();
      const cleanUsername = editUsername.trim();
      const usernameChanged = cleanUsername !== (acc.username ?? "");
      const res = await client.gitAccountUpdate({
        id: acc.id,
        ...(editLabel.trim() ? { label: editLabel.trim() } : {}),
        ...(cleanToken ? { token: cleanToken, verify } : {}),
        ...(usernameChanged
          ? { username: cleanUsername ? cleanUsername : null }
          : {}),
        email: cleanEmail ? cleanEmail : null,
      });
      setEditToken("");
      setEditUsername("");
      setEditingId(null);
      const next = accounts.map((a) => (a.id === acc.id ? res.account : a));
      setAccounts(next);
      onChange?.(next);
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setBusy(false);
      setSubmitMode(null);
    }
  };

  const handleUpdate = async (e: React.FormEvent, acc: GitAccountView) => {
    e.preventDefault();
    await submitUpdate(acc, true);
  };

  const handleRemove = async (id: GitAccountId) => {
    setBusy(true);
    setActionError(undefined);
    try {
      await client.gitAccountRemove(id);
      setConfirmRemoveId(null);
      const next = accounts.filter((a) => a.id !== id);
      setAccounts(next);
      onChange?.(next);
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-surface p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="text-base font-semibold">Git & Forge accounts</h3>
          <p className="text-xs text-muted">
            Connect multiple GitHub or self-hosted Forgejo accounts using
            Personal Access Tokens (sealed in your Secret Vault), then grant
            specific repositories to individual bots.
          </p>
        </div>
        {!adding ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setAdding(true);
              setActionError(undefined);
            }}
            className={primaryClass}
          >
            Add Git account
          </button>
        ) : null}
      </div>

      {loadError ? (
        <p role="alert" className="text-xs text-danger">
          {visible(loadError)}
        </p>
      ) : null}
      {actionError ? (
        <p role="alert" className="text-xs text-danger">
          {visible(actionError)}
        </p>
      ) : null}

      {adding ? (
        <form
          onSubmit={(e) => void handleAdd(e)}
          className="flex flex-col gap-3 rounded-card border border-border bg-surface-2 p-3"
        >
          <div className="flex flex-wrap gap-2">
            <label className={`${labelClass} min-w-36 flex-1`}>
              <span>Provider</span>
              <select
                value={provider}
                disabled={busy}
                onChange={(e) =>
                  handleProviderChange(e.currentTarget.value as GitProviderKind)
                }
                className={inputClass}
              >
                <option value="github">GitHub / Enterprise</option>
                <option value="forgejo">Forgejo / Gitea</option>
              </select>
            </label>
            <label className={`${labelClass} min-w-44 flex-[2]`}>
              <span>Account label</span>
              <input
                type="text"
                required
                maxLength={100}
                value={label}
                disabled={busy}
                placeholder={
                  provider === "github" ? "Work GitHub" : "Self-hosted Forgejo"
                }
                onChange={(e) => setLabel(e.currentTarget.value)}
                className={inputClass}
              />
            </label>
          </div>

          <label className={labelClass}>
            <span>
              {provider === "github"
                ? "Server URL (leave default for github.com)"
                : "Forgejo server URL"}
            </span>
            <input
              type="text"
              required={provider === "forgejo"}
              value={baseUrl}
              disabled={busy}
              placeholder={
                provider === "github"
                  ? "https://github.com"
                  : "https://git.example.com"
              }
              onChange={(e) => setBaseUrl(e.currentTarget.value)}
              className={inputClass}
            />
          </label>

          <label className={labelClass}>
            <span>Personal Access Token (PAT)</span>
            <input
              type="password"
              required
              autoComplete="off"
              value={token}
              disabled={busy}
              placeholder="Paste token (stored in Vault; never written to .git/config)"
              onChange={(e) => setToken(e.currentTarget.value)}
              className={inputClass}
            />
          </label>

          <label className={labelClass}>
            <span>Username (optional)</span>
            <input
              type="text"
              value={username}
              disabled={busy}
              placeholder="e.g. alice (auto-detected when verified)"
              onChange={(e) => setUsername(e.currentTarget.value)}
              className={inputClass}
            />
          </label>

          <label className={labelClass}>
            <span>Commit email (optional)</span>
            <input
              type="email"
              value={email}
              disabled={busy}
              placeholder="bot@example.com (defaults to account email)"
              onChange={(e) => setEmail(e.currentTarget.value)}
              className={inputClass}
            />
          </label>

          <div className="flex flex-wrap gap-2">
            <button
              type="submit"
              disabled={busy || !canSubmitAdd}
              className={primaryClass}
            >
              {busy && submitMode === "verify" ? "Verifying…" : "Verify & save"}
            </button>
            <button
              type="button"
              disabled={busy || !canSubmitAdd}
              onClick={() => void submitAdd(false)}
              className={quietClass}
            >
              {busy && submitMode === "save"
                ? "Saving…"
                : "Save without verifying"}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setAdding(false);
                setToken("");
                setUsername("");
                setActionError(undefined);
              }}
              className={quietClass}
            >
              Cancel
            </button>
          </div>
          <p className="text-xs text-muted">
            Skip verification if this server is only reachable through a paired
            Node or private network.
          </p>
        </form>
      ) : null}

      {!loaded ? (
        <p className="text-xs text-muted">Loading Git accounts…</p>
      ) : accounts.length === 0 ? (
        <p className="text-xs text-muted">
          No GitHub or Forgejo accounts connected yet.
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {accounts.map((acc) => (
            <li
              key={acc.id}
              className="flex flex-col gap-2 rounded-card border border-border bg-surface-2 p-3"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-badge border border-border px-2 py-0.5 text-xs font-medium text-muted">
                      {PROVIDER_LABEL[acc.provider]}
                    </span>
                    {acc.status === "unverified" ? (
                      <span className="rounded-badge border border-border px-2 py-0.5 text-xs font-medium text-muted">
                        Unverified
                      </span>
                    ) : null}
                    <span className="text-sm font-semibold text-fg">
                      {visible(acc.label)}
                    </span>
                    {acc.username ? (
                      <span className="text-xs text-muted">
                        @{visible(acc.username)}
                      </span>
                    ) : null}
                  </div>
                  <p className="break-all text-xs text-muted">
                    {visible(acc.baseUrl)}
                    {acc.email ? ` · ${visible(acc.email)}` : ""}
                  </p>
                  {acc.status === "error" ? (
                    <p role="alert" className="mt-1 text-xs text-danger">
                      {visible(acc.lastError ?? "Last verification failed")}
                    </p>
                  ) : null}
                </div>

                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={busy || testingId !== null}
                    onClick={() => void handleTest(acc.id)}
                    className={quietClass}
                  >
                    {testingId === acc.id ? "Checking…" : "Test"}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => startEdit(acc)}
                    className={quietClass}
                  >
                    Update token
                  </button>
                  {confirmRemoveId === acc.id ? (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleRemove(acc.id)}
                        className={primaryClass}
                      >
                        Confirm remove
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setConfirmRemoveId(null)}
                        className={quietClass}
                      >
                        Keep
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setConfirmRemoveId(acc.id)}
                      className={quietClass}
                    >
                      Remove
                    </button>
                  )}
                </div>
              </div>

              {confirmRemoveId === acc.id ? (
                <p className="text-xs text-muted">
                  Removing this account revokes the saved token and removes all
                  of its repositories from bots (cleaning local clones).
                </p>
              ) : null}

              {editingId === acc.id ? (
                <form
                  onSubmit={(e) => void handleUpdate(e, acc)}
                  className="mt-1 flex flex-col gap-2 rounded-card border border-border bg-surface p-3"
                >
                  <label className={labelClass}>
                    <span>Label</span>
                    <input
                      type="text"
                      value={editLabel}
                      disabled={busy}
                      onChange={(e) => setEditLabel(e.currentTarget.value)}
                      className={inputClass}
                    />
                  </label>
                  <label className={labelClass}>
                    <span>New Personal Access Token (leave blank to keep)</span>
                    <input
                      type="password"
                      autoComplete="off"
                      value={editToken}
                      disabled={busy}
                      placeholder="Paste replacement token"
                      onChange={(e) => setEditToken(e.currentTarget.value)}
                      className={inputClass}
                    />
                  </label>
                  <label className={labelClass}>
                    <span>Username</span>
                    <input
                      type="text"
                      value={editUsername}
                      disabled={busy}
                      placeholder="e.g. alice (leave blank to clear)"
                      onChange={(e) => setEditUsername(e.currentTarget.value)}
                      className={inputClass}
                    />
                  </label>
                  <label className={labelClass}>
                    <span>Commit email</span>
                    <input
                      type="email"
                      value={editEmail}
                      disabled={busy}
                      placeholder="Leave blank to clear"
                      onChange={(e) => setEditEmail(e.currentTarget.value)}
                      className={inputClass}
                    />
                  </label>
                  <div className="flex flex-wrap gap-2">
                    {editToken.trim() !== "" ? (
                      <>
                        <button
                          type="submit"
                          disabled={busy}
                          className={primaryClass}
                        >
                          {busy && submitMode === "verify"
                            ? "Verifying…"
                            : "Verify & save"}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void submitUpdate(acc, false)}
                          className={quietClass}
                        >
                          {busy && submitMode === "save"
                            ? "Saving…"
                            : "Save without verifying"}
                        </button>
                      </>
                    ) : (
                      <button
                        type="submit"
                        disabled={busy}
                        className={primaryClass}
                      >
                        {busy && submitMode === "save"
                          ? "Saving…"
                          : "Save changes"}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setEditingId(null);
                        setEditToken("");
                        setEditUsername("");
                      }}
                      className={quietClass}
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
