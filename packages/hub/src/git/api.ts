import type {
  GitAccountId,
  GitProviderKind,
  GitRepoSummary,
} from "@bokybot/protocol";
import { cleanUntrusted } from "../agent/untrusted.ts";
import { silentLogger } from "../log.ts";
import {
  pinnedFetch as defaultPinnedFetch,
  egressPolicy,
  type PinnedFetch,
  type PinnedInit,
} from "../net/egress.ts";
import { defaultLookup, type Lookup, resolveHost } from "../providers/hosts.ts";
import { scrubValues } from "../secrets/redact.ts";
import { cloneUrlOf, normalizeGitBaseUrl } from "./url.ts";

export interface GitAccountCredentials {
  id: GitAccountId;
  provider: GitProviderKind;
  baseUrl: string;
  allowPrivate?: boolean;
}

export class GitApiError extends Error {
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

export interface GitApiOptions {
  fetch?: typeof globalThis.fetch;
  pinnedFetch?: PinnedFetch;
  lookup?: Lookup;
  timeoutMs?: number;
}
export interface GitWhoami {
  username: string;
  email?: string;
  name?: string;
}
export interface GitPathResult {
  kind: "file" | "dir";
  path: string;
  content?: string;
  size?: number;
  sha?: string;
  truncated?: boolean;
  entries?: { name: string; path: string; type: string; size?: number }[];
}
export interface GitIssueSummary {
  number: number;
  title: string;
  state: string;
  author?: string;
  labels: string[];
  url: string;
  updatedAt?: string;
}
export interface GitIssueDetail extends GitIssueSummary {
  body: string;
  comments: {
    id?: number;
    author?: string;
    body: string;
    createdAt?: string;
  }[];
}
export interface GitPrSummary extends GitIssueSummary {
  head: string;
  base: string;
  draft: boolean;
}
export interface GitPrDetail extends GitPrSummary {
  body: string;
  merged?: boolean;
  files: {
    filename: string;
    status: string;
    additions?: number;
    deletions?: number;
  }[];
  comments: {
    id?: number;
    author?: string;
    body: string;
    createdAt?: string;
  }[];
}

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_FILE_CHARS = 80_000;
const PUBLIC_ONLY_POLICY = egressPolicy();
const PRIVATE_ALLOWED_POLICY = egressPolicy([
  "127.0.0.0/8",
  "::1",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
  "fc00::/7",
]);

const asObj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const num = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
const authorOf = (o: Record<string, unknown>) => {
  const u = asObj(o.user);
  return str(u.login) ?? str(u.username);
};

async function readTextCapped(
  res: Response,
  maxBytes: number,
): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      text += decoder.decode(value, { stream: true });
      if (total >= maxBytes) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return text.slice(0, maxBytes);
}

const mapComments = (raw: unknown) =>
  (Array.isArray(raw) ? raw : []).slice(0, 20).map((c) => {
    const o = asObj(c);
    const author = authorOf(o);
    const id = num(o.id);
    const createdAt = str(o.created_at);
    return {
      ...(id !== undefined ? { id } : {}),
      ...(author ? { author: cleanUntrusted(author) } : {}),
      body: cleanUntrusted(str(o.body) ?? "").slice(0, 10_000),
      ...(createdAt ? { createdAt } : {}),
    };
  });

function mapRepo(
  account: GitAccountCredentials,
  raw: unknown,
): GitRepoSummary | null {
  const r = asObj(raw);
  const name = str(r.name);
  const fullName = str(r.full_name) ?? "";
  const ownerObj = asObj(r.owner);
  const owner =
    str(ownerObj.login) ?? str(ownerObj.username) ?? fullName.split("/")[0];
  if (!owner || !name) return null;
  const desc = str(r.description);
  const updatedAt = str(r.updated_at);
  return {
    accountId: account.id,
    provider: account.provider,
    owner,
    name,
    fullName: fullName || `${owner}/${name}`,
    ...(desc ? { description: cleanUntrusted(desc).slice(0, 1000) } : {}),
    defaultBranch: str(r.default_branch) || "main",
    private: r.private === true,
    htmlUrl:
      str(r.html_url) ??
      `${account.baseUrl.replace(/\/+$/, "")}/${owner}/${name}`,
    cloneUrl: str(r.clone_url) ?? cloneUrlOf(account.baseUrl, owner, name),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function mapIssueBase(raw: unknown): GitIssueSummary {
  const i = asObj(raw);
  const author = authorOf(i);
  const updatedAt = str(i.updated_at);
  const labels = Array.isArray(i.labels)
    ? i.labels
        .map((l) => cleanUntrusted(str(asObj(l).name) ?? ""))
        .filter(Boolean)
    : [];
  return {
    number: num(i.number) ?? 0,
    title: cleanUntrusted(str(i.title) ?? ""),
    state: str(i.state) ?? "open",
    ...(author ? { author: cleanUntrusted(author) } : {}),
    labels,
    url: str(i.html_url) ?? "",
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function mapPrBase(raw: unknown): GitPrSummary {
  const p = asObj(raw);
  const h = asObj(p.head);
  const b = asObj(p.base);
  return {
    ...mapIssueBase(raw),
    head: cleanUntrusted(str(h.ref) ?? str(h.label) ?? ""),
    base: cleanUntrusted(str(b.ref) ?? str(b.label) ?? ""),
    draft: p.draft === true,
  };
}

export function createGitApi(options: GitApiOptions = {}) {
  const customFetch = options.fetch;
  const pinnedHttp = options.pinnedFetch ?? defaultPinnedFetch;
  const lookup = options.lookup ?? defaultLookup;
  const timeoutMs = options.timeoutMs ?? 10_000;

  async function requestJson(
    account: GitAccountCredentials,
    token: string,
    method: "GET" | "POST" | "PUT" | "PATCH",
    path: string,
    body?: unknown,
  ): Promise<{ status: number; data: unknown }> {
    const norm = normalizeGitBaseUrl(account.provider, account.baseUrl, {
      allowPrivate: account.allowPrivate ?? true,
    });
    if ("error" in norm) throw new GitApiError(norm.error);
    const url = `${norm.apiBase}${path.startsWith("/") ? path : `/${path}`}`;
    const isGh = account.provider === "github";
    const headers: Record<string, string> = {
      authorization: isGh ? `Bearer ${token}` : `token ${token}`,
      accept: isGh ? "application/vnd.github+json" : "application/json",
      "user-agent": "BokyBot",
      ...(isGh ? { "x-github-api-version": "2022-11-28" } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    };
    const bodyStr = body !== undefined ? JSON.stringify(body) : undefined;
    let res: Response;
    try {
      if (customFetch && !options.lookup) {
        res = await customFetch(url, {
          method,
          headers,
          ...(bodyStr !== undefined ? { body: bodyStr } : {}),
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } else {
        const addresses = await resolveHost(new URL(url).hostname, lookup);
        if (!addresses) throw new Error("DNS resolution failed");
        const policy =
          account.allowPrivate === false
            ? PUBLIC_ONLY_POLICY
            : PRIVATE_ALLOWED_POLICY;
        if (policy.check(addresses) !== "ok")
          throw new GitApiError(
            "Git server address is blocked by Hub egress policy",
          );
        res = await pinnedHttp(
          url,
          {
            method: method as PinnedInit["method"],
            headers,
            ...(bodyStr !== undefined ? { body: bodyStr } : {}),
            redirect: "manual",
            signal: AbortSignal.timeout(timeoutMs),
          },
          addresses,
        );
      }
    } catch (err) {
      if (err instanceof GitApiError) throw err;
      const msg = err instanceof Error ? err.message : "network error";
      throw new GitApiError(
        `Couldn't reach ${account.provider} (${scrubValues(silentLogger, msg, token)})`,
      );
    }

    const rawText = await readTextCapped(res, MAX_RESPONSE_BYTES);
    let parsed: unknown = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = rawText;
      }
    }
    if (!res.ok) {
      const e = asObj(parsed);
      const apiMsg =
        str(e.message) ??
        str(e.error) ??
        (typeof parsed === "string"
          ? parsed.slice(0, 200)
          : `HTTP ${res.status}`);
      const safe = cleanUntrusted(
        scrubValues(silentLogger, apiMsg, token),
      ).slice(0, 300);
      if (res.status === 401 || res.status === 403) {
        throw new GitApiError(
          `Authentication failed (${res.status}): ${safe || "token rejected or missing scope"}`,
          res.status,
        );
      }
      if (res.status === 404) {
        throw new GitApiError(
          `Not found (404): ${safe || "repository or resource not accessible"}`,
          404,
        );
      }
      throw new GitApiError(
        `Git API error (${res.status}): ${safe}`,
        res.status,
      );
    }
    return { status: res.status, data: parsed };
  }

  const repoPath = (owner: string, name: string) =>
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const clamped = (opts: {
    state?: "open" | "closed" | "all";
    limit?: number;
  }) => ({
    state: opts.state ?? "open",
    limit: Math.min(50, Math.max(1, opts.limit ?? 20)),
  });

  return {
    async whoami(
      account: GitAccountCredentials,
      token: string,
    ): Promise<GitWhoami> {
      const { data } = await requestJson(account, token, "GET", "/user");
      const u = asObj(data);
      const username = str(u.login) ?? str(u.username) ?? "";
      if (!username)
        throw new GitApiError("Unexpected /user response from Git server");
      const email = str(u.email);
      const name = str(u.full_name) ?? str(u.name);
      return {
        username,
        ...(email ? { email } : {}),
        ...(name ? { name } : {}),
      };
    },

    async listRepos(
      account: GitAccountCredentials,
      token: string,
      opts: { query?: string; page?: number; perPage?: number } = {},
    ): Promise<{ repos: GitRepoSummary[]; hasMore: boolean }> {
      const page = opts.page ?? 1;
      const perPage = Math.min(100, Math.max(1, opts.perPage ?? 50));
      const q = opts.query?.trim().toLowerCase() ?? "";
      const path =
        account.provider === "github"
          ? `/user/repos?sort=updated&affiliation=owner,collaborator,organization_member&per_page=${perPage}&page=${page}`
          : `/user/repos?limit=${perPage}&page=${page}`;
      const { data } = await requestJson(account, token, "GET", path);
      const arr = Array.isArray(data) ? data : [];
      const mapped = arr
        .map((item) => mapRepo(account, item))
        .filter((r): r is GitRepoSummary => r !== null);
      if (account.provider === "forgejo")
        mapped.sort((a, b) =>
          (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""),
        );
      const repos = q
        ? mapped.filter(
            (r) =>
              r.fullName.toLowerCase().includes(q) ||
              (r.description?.toLowerCase().includes(q) ?? false),
          )
        : mapped;
      return { repos, hasMore: arr.length >= perPage };
    },

    async getRepo(
      account: GitAccountCredentials,
      token: string,
      owner: string,
      name: string,
    ): Promise<GitRepoSummary> {
      const { data } = await requestJson(
        account,
        token,
        "GET",
        repoPath(owner, name),
      );
      const repo = mapRepo(account, data);
      if (!repo) throw new GitApiError("Unexpected repository response");
      return repo;
    },

    async readPath(
      account: GitAccountCredentials,
      token: string,
      owner: string,
      name: string,
      filePath = "",
      ref?: string,
    ): Promise<GitPathResult> {
      const cleanPath = filePath.replace(/^\/+/, "");
      const encoded = cleanPath
        .split("/")
        .filter(Boolean)
        .map(encodeURIComponent)
        .join("/");
      const qs = ref ? `?ref=${encodeURIComponent(ref)}` : "";
      const { data } = await requestJson(
        account,
        token,
        "GET",
        `${repoPath(owner, name)}/contents${encoded ? `/${encoded}` : ""}${qs}`,
      );
      if (Array.isArray(data)) {
        return {
          kind: "dir",
          path: cleanPath || "/",
          entries: data.slice(0, 200).map((entry) => {
            const e = asObj(entry);
            const size = num(e.size);
            return {
              name: cleanUntrusted(str(e.name) ?? ""),
              path: cleanUntrusted(str(e.path) ?? ""),
              type: str(e.type) ?? "file",
              ...(size !== undefined ? { size } : {}),
            };
          }),
        };
      }
      const f = asObj(data);
      const sha = str(f.sha);
      const size = num(f.size);
      const b64 = str(f.content);
      let content = cleanUntrusted(b64 ?? "");
      let truncated = false;
      if (str(f.encoding) === "base64" && b64 !== undefined) {
        const buf = Buffer.from(b64.replace(/\s+/g, ""), "base64");
        if (buf.includes(0))
          content = `[binary file (${size ?? "unknown"} bytes)]`;
        else {
          const text = buf.toString("utf8");
          content = cleanUntrusted(text.slice(0, MAX_FILE_CHARS));
          truncated = text.length > MAX_FILE_CHARS;
        }
      }
      return {
        kind: "file",
        path: cleanPath,
        content,
        ...(size !== undefined ? { size } : {}),
        ...(sha ? { sha } : {}),
        truncated,
      };
    },

    async listIssues(
      account: GitAccountCredentials,
      token: string,
      owner: string,
      name: string,
      opts: { state?: "open" | "closed" | "all"; limit?: number } = {},
    ): Promise<GitIssueSummary[]> {
      const { state, limit } = clamped(opts);
      const extra = account.provider === "forgejo" ? "&type=issues" : "";
      const { data } = await requestJson(
        account,
        token,
        "GET",
        `${repoPath(owner, name)}/issues?state=${state}${extra}&per_page=${limit}&limit=${limit}`,
      );
      return (Array.isArray(data) ? data : [])
        .filter(
          (raw) =>
            !(
              "pull_request" in asObj(raw) && asObj(raw).pull_request != null
            ) && num(asObj(raw).number) !== undefined,
        )
        .slice(0, limit)
        .map(mapIssueBase);
    },

    async getIssue(
      account: GitAccountCredentials,
      token: string,
      owner: string,
      name: string,
      number: number,
    ): Promise<GitIssueDetail> {
      const base = `${repoPath(owner, name)}/issues/${number}`;
      const [{ data }, commentsRes] = await Promise.all([
        requestJson(account, token, "GET", base),
        requestJson(
          account,
          token,
          "GET",
          `${base}/comments?per_page=20&limit=20`,
        ).catch(() => ({ data: [] as unknown[] })),
      ]);
      const baseView = mapIssueBase(data);
      return {
        ...baseView,
        number: baseView.number || number,
        body: cleanUntrusted(str(asObj(data).body) ?? "").slice(0, 30_000),
        comments: mapComments(commentsRes.data),
      };
    },

    async createIssue(
      account: GitAccountCredentials,
      token: string,
      owner: string,
      name: string,
      input: { title: string; body?: string },
    ): Promise<{ number: number; title: string; url: string }> {
      const { data } = await requestJson(
        account,
        token,
        "POST",
        `${repoPath(owner, name)}/issues`,
        {
          title: input.title,
          ...(input.body !== undefined ? { body: input.body } : {}),
        },
      );
      const o = asObj(data);
      return {
        number: num(o.number) ?? 0,
        title: cleanUntrusted(str(o.title) ?? input.title),
        url: str(o.html_url) ?? "",
      };
    },

    async listPrs(
      account: GitAccountCredentials,
      token: string,
      owner: string,
      name: string,
      opts: { state?: "open" | "closed" | "all"; limit?: number } = {},
    ): Promise<GitPrSummary[]> {
      const { state, limit } = clamped(opts);
      const { data } = await requestJson(
        account,
        token,
        "GET",
        `${repoPath(owner, name)}/pulls?state=${state}&per_page=${limit}&limit=${limit}`,
      );
      return (Array.isArray(data) ? data : []).slice(0, limit).map(mapPrBase);
    },

    async getPr(
      account: GitAccountCredentials,
      token: string,
      owner: string,
      name: string,
      number: number,
    ): Promise<GitPrDetail> {
      const base = repoPath(owner, name);
      const [{ data }, filesRes, commentsRes] = await Promise.all([
        requestJson(account, token, "GET", `${base}/pulls/${number}`),
        requestJson(
          account,
          token,
          "GET",
          `${base}/pulls/${number}/files?per_page=50&limit=50`,
        ).catch(() => ({ data: [] as unknown[] })),
        requestJson(
          account,
          token,
          "GET",
          `${base}/issues/${number}/comments?per_page=20&limit=20`,
        ).catch(() => ({ data: [] as unknown[] })),
      ]);
      const p = asObj(data);
      const baseView = mapPrBase(data);
      return {
        ...baseView,
        number: baseView.number || number,
        ...(typeof p.merged === "boolean" ? { merged: p.merged } : {}),
        body: cleanUntrusted(str(p.body) ?? "").slice(0, 30_000),
        files: (Array.isArray(filesRes.data) ? filesRes.data : [])
          .slice(0, 50)
          .map((fRaw) => {
            const f = asObj(fRaw);
            const additions = num(f.additions);
            const deletions = num(f.deletions);
            return {
              filename: cleanUntrusted(str(f.filename) ?? ""),
              status: str(f.status) ?? "modified",
              ...(additions !== undefined ? { additions } : {}),
              ...(deletions !== undefined ? { deletions } : {}),
            };
          }),
        comments: mapComments(commentsRes.data),
      };
    },

    async createPr(
      account: GitAccountCredentials,
      token: string,
      owner: string,
      name: string,
      input: { title: string; body?: string; head: string; base: string },
    ): Promise<{
      number: number;
      title: string;
      url: string;
      head: string;
      base: string;
    }> {
      const { data } = await requestJson(
        account,
        token,
        "POST",
        `${repoPath(owner, name)}/pulls`,
        {
          title: input.title,
          head: input.head,
          base: input.base,
          ...(input.body !== undefined ? { body: input.body } : {}),
        },
      );
      const o = asObj(data);
      return {
        number: num(o.number) ?? 0,
        title: cleanUntrusted(str(o.title) ?? input.title),
        url: str(o.html_url) ?? "",
        head: input.head,
        base: input.base,
      };
    },

    async comment(
      account: GitAccountCredentials,
      token: string,
      owner: string,
      name: string,
      number: number,
      body: string,
    ): Promise<{ id?: number; url: string }> {
      const { data } = await requestJson(
        account,
        token,
        "POST",
        `${repoPath(owner, name)}/issues/${number}/comments`,
        { body },
      );
      const o = asObj(data);
      const id = num(o.id);
      return {
        ...(id !== undefined ? { id } : {}),
        url: str(o.html_url) ?? "",
      };
    },

    async mergePr(
      account: GitAccountCredentials,
      token: string,
      owner: string,
      name: string,
      number: number,
      method: "merge" | "squash" | "rebase" = "merge",
    ): Promise<{ merged: boolean; sha?: string; message?: string }> {
      const isGh = account.provider === "github";
      const { status, data } = await requestJson(
        account,
        token,
        isGh ? "PUT" : "POST",
        `${repoPath(owner, name)}/pulls/${number}/merge`,
        isGh ? { merge_method: method } : { Do: method },
      );
      const o = asObj(data);
      const sha = str(o.sha);
      const message = str(o.message);
      return {
        merged: isGh ? o.merged !== false : status >= 200 && status < 300,
        ...(sha ? { sha } : {}),
        ...(message ? { message: cleanUntrusted(message) } : {}),
      };
    },
  };
}

export type GitApi = ReturnType<typeof createGitApi>;
