import type { HubClient } from "@bokybot/client";
import {
  type BotId,
  type BotRepoAccess,
  type BotRepoPermission,
  GIT_REPO_SEGMENT,
  type GitAccountId,
  type GitAccountView,
  type GitRepoSummary,
  type GitRepoSyncEntry,
  RpcError,
} from "@bokybot/protocol";
import { useCallback, useEffect, useMemo, useState } from "react";
import { visible } from "../shared/text.ts";

export type BotReposClient = Partial<
  Pick<HubClient, "gitAccountList" | "gitRepos" | "gitBotSync">
>;

export const REPO_PERMISSION_LABEL: Record<BotRepoPermission, string> = {
  read: "Read-only",
  branch_pr: "Branches & PRs",
  write: "Full write",
};

const PERM_OPTIONS: readonly {
  value: BotRepoPermission;
  label: string;
  hint: string;
}[] = [
  {
    value: "read",
    label: "Read-only",
    hint: "Clone, pull, and read files, issues, and PRs. Push and write API calls disabled.",
  },
  {
    value: "branch_pr",
    label: "Branches & PRs",
    hint: "Push feature branches, create/comment on issues & PRs. Cannot push default branch or merge PRs.",
  },
  {
    value: "write",
    label: "Full write",
    hint: "Push any branch (including default), create/comment/merge PRs and issues.",
  },
];

const inputClass =
  "min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg placeholder:text-muted";
const selectClass =
  "min-h-10 rounded-card border border-border bg-bg px-2 py-1 text-sm text-fg";
const quietBtn =
  "min-h-10 rounded-card border border-border px-3 py-1.5 text-xs font-medium text-fg disabled:opacity-50";

function repoKey(
  r: Pick<BotRepoAccess, "accountId" | "owner" | "name">,
): string {
  return `${r.accountId}:${r.owner.toLowerCase()}/${r.name.toLowerCase()}`;
}

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

function validSegment(value: string): boolean {
  return value !== "." && value !== ".." && GIT_REPO_SEGMENT.test(value);
}

function parseManualRepoInput(
  raw: string,
): { owner: string; name: string; host?: string } | { error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { error: "Enter owner/repo or a repository URL." };
  if (/^https?:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return { error: "That doesn't look like a valid repository URL." };
    }
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length !== 2) {
      return {
        error: "URL must point to a repository (https://host/owner/repo).",
      };
    }
    const owner = decodeURIComponent(parts[0] ?? "");
    const name = decodeURIComponent(parts[1] ?? "").replace(/\.git$/i, "");
    if (!validSegment(owner) || !validSegment(name)) {
      return { error: "Invalid repository owner or name." };
    }
    return {
      host: url.hostname.toLowerCase(),
      owner,
      name,
    };
  }
  const clean = trimmed.replace(/^\/+|\/+$/g, "");
  const parts = clean.split("/");
  if (parts.length !== 2) {
    return {
      error: "Enter repository as owner/repo or https://host/owner/repo.",
    };
  }
  const owner = parts[0] ?? "";
  const name = (parts[1] ?? "").replace(/\.git$/i, "");
  if (!validSegment(owner) || !validSegment(name)) {
    return { error: "Invalid repository owner or name." };
  }
  return { owner, name };
}

const errorMessage = (err: unknown): string => {
  if (err instanceof RpcError) return err.message;
  return err instanceof Error && err.message ? err.message : "Request failed";
};

export interface BotReposProps {
  botId?: BotId;
  repos: readonly BotRepoAccess[];
  busy: boolean;
  client?: BotReposClient;
  initialAccounts?: readonly GitAccountView[];
  initialCatalog?: readonly GitRepoSummary[];
  onChange: (next: BotRepoAccess[]) => void;
}

export function BotRepos({
  botId,
  repos,
  busy,
  client,
  initialAccounts,
  initialCatalog,
  onChange,
}: BotReposProps) {
  const [accounts, setAccounts] = useState<GitAccountView[]>(() =>
    initialAccounts ? [...initialAccounts] : [],
  );
  const [accountsLoaded, setAccountsLoaded] = useState(
    initialAccounts !== undefined,
  );
  const [accountsError, setAccountsError] = useState<string>();

  const [adding, setAdding] = useState(false);
  const [selectedAccountId, setSelectedAccountId] = useState<GitAccountId | "">(
    () => initialAccounts?.[0]?.id ?? "",
  );
  const [defaultPermission, setDefaultPermission] =
    useState<BotRepoPermission>("branch_pr");

  const [catalog, setCatalog] = useState<GitRepoSummary[]>(() =>
    initialCatalog ? [...initialCatalog] : [],
  );
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [reposError, setReposError] = useState<string>();
  const [search, setSearch] = useState("");
  const [manualInput, setManualInput] = useState("");
  const [manualError, setManualError] = useState<string>();

  const [syncing, setSyncing] = useState(false);
  const [syncResults, setSyncResults] = useState<GitRepoSyncEntry[]>();
  const [syncError, setSyncError] = useState<string>();

  useEffect(() => {
    if (initialAccounts !== undefined || !client?.gitAccountList) {
      setAccountsLoaded(true);
      return;
    }
    let active = true;
    client
      .gitAccountList()
      .then((res) => {
        if (!active) return;
        setAccounts(res.accounts);
        setAccountsLoaded(true);
        setAccountsError(undefined);
        if (res.accounts[0]) {
          const firstId = res.accounts[0].id;
          setSelectedAccountId((prev) => prev || firstId);
        }
      })
      .catch((err) => {
        if (!active) return;
        setAccountsLoaded(true);
        setAccountsError(errorMessage(err));
      });
    return () => {
      active = false;
    };
  }, [client, initialAccounts]);

  const loadAccountRepos = useCallback(
    async (accountId: GitAccountId, nextPage: number, append: boolean) => {
      if (!client?.gitRepos) return;
      setLoadingRepos(true);
      setReposError(undefined);
      try {
        const res = await client.gitRepos({ accountId, page: nextPage });
        setCatalog((prev) => (append ? [...prev, ...res.repos] : res.repos));
        setHasMore(res.hasMore);
        setPage(nextPage);
      } catch (err) {
        setReposError(errorMessage(err));
      } finally {
        setLoadingRepos(false);
      }
    },
    [client],
  );

  const activeKeys = useMemo(() => new Set(repos.map(repoKey)), [repos]);

  const selectedAccount = useMemo(
    () => accounts.find((a) => a.id === selectedAccountId),
    [accounts, selectedAccountId],
  );

  useEffect(() => {
    if (
      !adding ||
      !selectedAccountId ||
      initialCatalog !== undefined ||
      selectedAccount?.status === "unverified"
    ) {
      return;
    }
    void loadAccountRepos(selectedAccountId, 1, false);
  }, [
    adding,
    initialCatalog,
    loadAccountRepos,
    selectedAccount?.status,
    selectedAccountId,
  ]);

  const filteredCatalog = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = catalog.filter(
      (r) => !selectedAccountId || r.accountId === selectedAccountId,
    );
    if (!q) return list;
    return list.filter(
      (r) =>
        r.fullName.toLowerCase().includes(q) ||
        (r.description?.toLowerCase().includes(q) ?? false),
    );
  }, [catalog, search, selectedAccountId]);

  const addEntry = (entry: BotRepoAccess) => {
    if (activeKeys.has(repoKey(entry))) return;
    onChange([...repos, entry]);
  };

  const addFromSummary = (item: GitRepoSummary) => {
    const acc = accounts.find((a) => a.id === item.accountId);
    if (!acc) return;
    addEntry({
      accountId: acc.id,
      provider: acc.provider,
      baseUrl: acc.baseUrl,
      owner: item.owner,
      name: item.name,
      defaultBranch: item.defaultBranch,
      permission: defaultPermission,
    });
  };

  const addManual = () => {
    setManualError(undefined);
    const parsed = parseManualRepoInput(manualInput);
    if ("error" in parsed) {
      setManualError(parsed.error);
      return;
    }
    let targetAccount = selectedAccount;
    if (parsed.host) {
      const matched = accounts.find((a) => {
        try {
          return new URL(a.baseUrl).hostname.toLowerCase() === parsed.host;
        } catch {
          return false;
        }
      });
      if (matched) {
        targetAccount = matched;
      } else if (selectedAccount) {
        setManualError(
          `Host "${parsed.host}" doesn't match the selected Git account (${hostOf(selectedAccount.baseUrl)}).`,
        );
        return;
      }
    }
    if (!targetAccount) {
      setManualError("Select a connected Git account first.");
      return;
    }
    const candidate: BotRepoAccess = {
      accountId: targetAccount.id,
      provider: targetAccount.provider,
      baseUrl: targetAccount.baseUrl,
      owner: parsed.owner,
      name: parsed.name,
      permission: defaultPermission,
    };
    if (activeKeys.has(repoKey(candidate))) {
      setManualError(`${parsed.owner}/${parsed.name} is already added.`);
      return;
    }
    addEntry(candidate);
    setManualInput("");
  };

  const updatePermission = (key: string, nextPerm: BotRepoPermission) => {
    onChange(
      repos.map((r) =>
        repoKey(r) === key ? { ...r, permission: nextPerm } : r,
      ),
    );
  };

  const removeRepo = (key: string) => {
    onChange(repos.filter((r) => repoKey(r) !== key));
  };

  const handleSyncNow = async () => {
    if (!botId || !client?.gitBotSync) return;
    setSyncing(true);
    setSyncError(undefined);
    try {
      const res = await client.gitBotSync({ botId });
      setSyncResults(res.results);
    } catch (err) {
      setSyncError(errorMessage(err));
    } finally {
      setSyncing(false);
    }
  };

  return (
    <fieldset className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <legend className="text-sm font-medium">Repository access</legend>
        <div className="flex flex-wrap gap-2">
          {botId && repos.length > 0 && client?.gitBotSync ? (
            <button
              type="button"
              disabled={busy || syncing}
              onClick={() => void handleSyncNow()}
              className={quietBtn}
            >
              {syncing ? "Syncing…" : "Sync clones now"}
            </button>
          ) : null}
          {!adding && accounts.length > 0 ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => setAdding(true)}
              className={quietBtn}
            >
              Add repository
            </button>
          ) : null}
        </div>
      </div>

      <p className="text-xs text-muted">
        Grant GitHub or Forgejo repositories with per-repo permissions. Clones
        sync inside the bot&apos;s workspace without storing tokens on disk.
      </p>

      {accountsError ? (
        <p role="alert" className="text-xs text-danger">
          {visible(accountsError)}
        </p>
      ) : null}

      {repos.length === 0 ? (
        <p className="text-xs text-muted">
          No repositories granted to this bot yet.
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {repos.map((r) => {
            const key = repoKey(r);
            return (
              <li
                key={key}
                className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-border bg-surface-2 px-3 py-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-fg">
                      {visible(`${r.owner}/${r.name}`)}
                    </span>
                    <span className="rounded-badge border border-border px-1.5 py-0.5 text-xs text-muted">
                      {r.provider === "github" ? "GitHub" : "Forgejo"} ·{" "}
                      {visible(hostOf(r.baseUrl))}
                    </span>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label={`Permission for ${r.owner}/${r.name}`}
                    value={r.permission}
                    disabled={busy}
                    onChange={(e) =>
                      updatePermission(
                        key,
                        e.currentTarget.value as BotRepoPermission,
                      )
                    }
                    className={selectClass}
                  >
                    {PERM_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => removeRepo(key)}
                    className={quietBtn}
                  >
                    Remove
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {syncError ? (
        <p role="alert" className="text-xs text-danger">
          {visible(syncError)}
        </p>
      ) : null}
      {syncResults ? (
        <ul className="flex flex-col gap-1 rounded-card border border-border bg-surface-2 p-2 text-xs">
          {syncResults.map((s) => (
            <li
              key={`${s.accountId}:${s.owner}/${s.name}`}
              className={s.ok ? "text-fg" : "text-danger"}
            >
              {visible(`${s.owner}/${s.name}`)}:{" "}
              {s.ok
                ? `${s.status ?? "synced"}${s.branch ? ` (${visible(s.branch)})` : ""}`
                : visible(s.error ?? "sync failed")}
            </li>
          ))}
        </ul>
      ) : null}

      {accountsLoaded && accounts.length === 0 ? (
        <p className="text-xs text-muted">
          Connect a GitHub or Forgejo account in{" "}
          <strong>Settings → Connectors</strong> first to browse and attach
          repositories.
        </p>
      ) : null}

      {adding && accounts.length > 0 ? (
        <div className="flex flex-col gap-3 rounded-card border border-border bg-surface-2 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-fg">
              Add Git repository
            </span>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setAdding(false);
                setManualError(undefined);
              }}
              className="text-xs text-muted underline"
            >
              Close
            </button>
          </div>

          <div className="flex flex-wrap gap-2">
            <label className="flex min-w-40 flex-1 flex-col gap-1 text-xs">
              <span className="text-muted">Git account</span>
              <select
                value={selectedAccountId}
                disabled={busy}
                onChange={(e) => {
                  const next = e.currentTarget.value as GitAccountId;
                  setSelectedAccountId(next);
                  setSearch("");
                  setManualError(undefined);
                  setReposError(undefined);
                }}
                className={selectClass}
              >
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label} ({hostOf(a.baseUrl)})
                    {a.status === "unverified" ? " · unverified" : ""}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex min-w-40 flex-1 flex-col gap-1 text-xs">
              <span className="text-muted">Access level</span>
              <select
                value={defaultPermission}
                disabled={busy}
                onChange={(e) =>
                  setDefaultPermission(
                    e.currentTarget.value as BotRepoPermission,
                  )
                }
                className={selectClass}
              >
                {PERM_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <p className="text-xs text-muted">
            {PERM_OPTIONS.find((o) => o.value === defaultPermission)?.hint}
          </p>

          {selectedAccount?.status === "unverified" &&
          !catalog.some((r) => r.accountId === selectedAccount.id) &&
          !loadingRepos &&
          !reposError ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-border bg-surface px-3 py-2 text-xs text-muted">
              <span className="min-w-0 flex-1">
                Saved without Hub verification (e.g. for a Node-only server), so
                automatic listing is skipped. Paste <code>owner/repo</code> or
                the repository URL below.
              </span>
              {client?.gitRepos ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void loadAccountRepos(selectedAccount.id, 1, false)
                  }
                  className={quietBtn}
                >
                  Try loading list
                </button>
              ) : null}
            </div>
          ) : (
            <>
              <label className="flex flex-col gap-1 text-xs">
                <span className="text-muted">Browse account repositories</span>
                <input
                  type="search"
                  value={search}
                  disabled={busy}
                  placeholder="Search repositories…"
                  onChange={(e) => setSearch(e.currentTarget.value)}
                  className={inputClass}
                />
              </label>

              {reposError ? (
                <p role="alert" className="text-xs text-danger">
                  {visible(reposError)}
                </p>
              ) : loadingRepos && catalog.length === 0 ? (
                <p className="text-xs text-muted">Loading repositories…</p>
              ) : filteredCatalog.length > 0 ? (
                <div className="flex max-h-52 flex-col gap-1 overflow-y-auto pr-1">
                  {filteredCatalog.map((item) => {
                    const alreadyAdded = activeKeys.has(
                      repoKey({
                        accountId: item.accountId,
                        owner: item.owner,
                        name: item.name,
                      }),
                    );
                    return (
                      <div
                        key={`${item.accountId}:${item.fullName}`}
                        className="flex items-center justify-between gap-2 rounded-card border border-border bg-surface px-2.5 py-1.5"
                      >
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-xs font-medium text-fg">
                            {visible(item.fullName)}{" "}
                            {item.private ? (
                              <span className="text-muted">(private)</span>
                            ) : null}
                          </p>
                          {item.description ? (
                            <p className="truncate text-xs text-muted">
                              {visible(item.description)}
                            </p>
                          ) : null}
                        </div>
                        <button
                          type="button"
                          disabled={busy || alreadyAdded}
                          onClick={() => addFromSummary(item)}
                          className={quietBtn}
                        >
                          {alreadyAdded ? "Added" : "Add"}
                        </button>
                      </div>
                    );
                  })}
                  {hasMore && selectedAccountId ? (
                    <button
                      type="button"
                      disabled={busy || loadingRepos}
                      onClick={() =>
                        void loadAccountRepos(selectedAccountId, page + 1, true)
                      }
                      className={`${quietBtn} self-start`}
                    >
                      {loadingRepos ? "Loading…" : "Load more"}
                    </button>
                  ) : null}
                </div>
              ) : (
                <p className="text-xs text-muted">
                  No repositories matched. You can also enter{" "}
                  <code>owner/repo</code> below.
                </p>
              )}
            </>
          )}

          <div className="flex flex-col gap-1 border-t border-border pt-2">
            <span className="text-xs text-muted">
              Or paste owner/repo or repository URL
            </span>
            <div className="flex gap-2">
              <input
                type="text"
                value={manualInput}
                disabled={busy}
                placeholder="owner/repo or https://git.example.com/org/repo"
                onChange={(e) => {
                  setManualInput(e.currentTarget.value);
                  setManualError(undefined);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addManual();
                  }
                }}
                className={`${inputClass} flex-1`}
              />
              <button
                type="button"
                disabled={busy || !manualInput.trim()}
                onClick={addManual}
                className={quietBtn}
              >
                Add
              </button>
            </div>
            {manualError ? (
              <p role="alert" className="text-xs text-danger">
                {visible(manualError)}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
    </fieldset>
  );
}
