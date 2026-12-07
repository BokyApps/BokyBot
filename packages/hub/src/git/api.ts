import type {
  GitAccountId,
  GitProviderKind,
  GitRepoSummary,
} from "@bokybot/protocol";
import { cleanUntrusted } from "../agent/untrusted.ts";
import { silentLogger } from "../log.ts";
import { scrubValues } from "../secrets/redact.ts";
import { cloneUrlOf, normalizeGitBaseUrl } from "./url.ts";

export interface GitAccountCredentials {
  id: GitAccountId;
  provider: GitProviderKind;
  baseUrl: string;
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

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function bool(v: unknown): boolean {
  return v === true;
}

function decodeBase64Content(b64: string): { text: string; binary: boolean } {
  const cleaned = b64.replace(/\s+/g, "");
  const buf = Buffer.from(cleaned, "base64");
  if (buf.includes(0)) return { text: "", binary: true };
  return { text: buf.toString("utf8"), binary: false };
}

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
  const defaultBranch = str(r.default_branch) || "main";
  const htmlUrl =
    str(r.html_url) ??
    `${account.baseUrl.replace(/\/+$/, "")}/${owner}/${name}`;
  const cloneUrl = str(r.clone_url) ?? cloneUrlOf(account.baseUrl, owner, name);
  const description = str(r.description);
  const updatedAt = str(r.updated_at);
  return {
    accountId: account.id,
    provider: account.provider,
    owner,
    name,
    fullName: fullName || `${owner}/${name}`,
    ...(description
      ? { description: cleanUntrusted(description).slice(0, 1000) }
      : {}),
    defaultBranch,
    private: bool(r.private),
    htmlUrl,
    cloneUrl,
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function authHeader(provider: GitProviderKind, token: string): string {
  return provider === "github" ? `Bearer ${token}` : `token ${token}`;
}

export function createGitApi(options: GitApiOptions = {}) {
  const http = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;

  async function requestJson(
    account: GitAccountCredentials,
    token: string,
    method: "GET" | "POST" | "PUT" | "PATCH",
    path: string,
    body?: unknown,
  ): Promise<{ status: number; data: unknown }> {
    const norm = normalizeGitBaseUrl(account.provider, account.baseUrl);
    if ("error" in norm) throw new GitApiError(norm.error);
    const url = `${norm.apiBase}${path.startsWith("/") ? path : `/${path}`}`;
    const headers: Record<string, string> = {
      authorization: authHeader(account.provider, token),
      accept:
        account.provider === "github"
          ? "application/vnd.github+json"
          : "application/json",
      "user-agent": "BokyBot",
      ...(account.provider === "github"
        ? { "x-github-api-version": "2022-11-28" }
        : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    };
    let res: Response;
    try {
      res = await http(url, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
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
      const errObj = asObj(parsed);
      const apiMsg =
        str(errObj.message) ??
        str(errObj.error) ??
        (typeof parsed === "string"
          ? parsed.slice(0, 200)
          : `HTTP ${res.status}`);
      const safeMsg = cleanUntrusted(
        scrubValues(silentLogger, apiMsg, token),
      ).slice(0, 300);
      if (res.status === 401 || res.status === 403) {
        throw new GitApiError(
          `Authentication failed (${res.status}): ${safeMsg || "token rejected or missing scope"}`,
          res.status,
        );
      }
      if (res.status === 404) {
        throw new GitApiError(
          `Not found (404): ${safeMsg || "repository or resource not accessible"}`,
          404,
        );
      }
      throw new GitApiError(
        `Git API error (${res.status}): ${safeMsg}`,
        res.status,
      );
    }
    return { status: res.status, data: parsed };
  }

  return {
    async whoami(
      account: GitAccountCredentials,
      token: string,
    ): Promise<GitWhoami> {
      const { data } = await requestJson(account, token, "GET", "/user");
      const u = asObj(data);
      const username = str(u.login) ?? str(u.username) ?? "";
      if (!username) {
        throw new GitApiError("Unexpected /user response from Git server");
      }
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
      if (account.provider === "forgejo") {
        mapped.sort((a, b) =>
          (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""),
        );
      }
      const filtered = q
        ? mapped.filter(
            (r) =>
              r.fullName.toLowerCase().includes(q) ||
              (r.description?.toLowerCase().includes(q) ?? false),
          )
        : mapped;
      return {
        repos: filtered,
        hasMore: arr.length >= perPage,
      };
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
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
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
      const urlPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/contents${encoded ? `/${encoded}` : ""}${qs}`;
      const { data } = await requestJson(account, token, "GET", urlPath);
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
      const encoding = str(f.encoding);
      const b64 = str(f.content);
      const sha = str(f.sha);
      const size = num(f.size);
      if (encoding === "base64" && b64 !== undefined) {
        const decoded = decodeBase64Content(b64);
        if (decoded.binary) {
          return {
            kind: "file",
            path: cleanPath,
            content: `[binary file (${size ?? "unknown"} bytes)]`,
            ...(size !== undefined ? { size } : {}),
            ...(sha ? { sha } : {}),
            truncated: false,
          };
        }
        const truncated = decoded.text.length > MAX_FILE_CHARS;
        return {
          kind: "file",
          path: cleanPath,
          content: cleanUntrusted(decoded.text.slice(0, MAX_FILE_CHARS)),
          ...(size !== undefined ? { size } : {}),
          ...(sha ? { sha } : {}),
          truncated,
        };
      }
      return {
        kind: "file",
        path: cleanPath,
        content: cleanUntrusted(str(f.content) ?? ""),
        ...(size !== undefined ? { size } : {}),
        ...(sha ? { sha } : {}),
        truncated: false,
      };
    },

    async listIssues(
      account: GitAccountCredentials,
      token: string,
      owner: string,
      name: string,
      opts: { state?: "open" | "closed" | "all"; limit?: number } = {},
    ): Promise<GitIssueSummary[]> {
      const state = opts.state ?? "open";
      const limit = Math.min(50, Math.max(1, opts.limit ?? 20));
      const typeParam = account.provider === "forgejo" ? "&type=issues" : "";
      const { data } = await requestJson(
        account,
        token,
        "GET",
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues?state=${state}${typeParam}&per_page=${limit}&limit=${limit}`,
      );
      const arr = Array.isArray(data) ? data : [];
      const out: GitIssueSummary[] = [];
      for (const raw of arr) {
        const i = asObj(raw);
        // GitHub includes PRs in `/issues`; skip them so issues vs PRs stay clean.
        if (
          "pull_request" in i &&
          i.pull_request !== null &&
          i.pull_request !== undefined
        ) {
          continue;
        }
        const number = num(i.number);
        if (number === undefined) continue;
        const user = asObj(i.user);
        const author = str(user.login) ?? str(user.username);
        const labels = Array.isArray(i.labels)
          ? i.labels
              .map((l) => cleanUntrusted(str(asObj(l).name) ?? ""))
              .filter(Boolean)
          : [];
        const updatedAt = str(i.updated_at);
        out.push({
          number,
          title: cleanUntrusted(str(i.title) ?? ""),
          state: str(i.state) ?? "open",
          ...(author ? { author: cleanUntrusted(author) } : {}),
          labels,
          url: str(i.html_url) ?? "",
          ...(updatedAt ? { updatedAt } : {}),
        });
      }
      return out.slice(0, limit);
    },

    async getIssue(
      account: GitAccountCredentials,
      token: string,
      owner: string,
      name: string,
      number: number,
    ): Promise<GitIssueDetail> {
      const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${number}`;
      const [{ data }, commentsRes] = await Promise.all([
        requestJson(account, token, "GET", base),
        requestJson(
          account,
          token,
          "GET",
          `${base}/comments?per_page=20&limit=20`,
        ).catch(() => ({ data: [] as unknown[] })),
      ]);
      const i = asObj(data);
      const user = asObj(i.user);
      const author = str(user.login) ?? str(user.username);
      const labels = Array.isArray(i.labels)
        ? i.labels
            .map((l) => cleanUntrusted(str(asObj(l).name) ?? ""))
            .filter(Boolean)
        : [];
      const commentsRaw = Array.isArray(commentsRes.data)
        ? commentsRes.data
        : [];
      const updatedAt = str(i.updated_at);
      return {
        number: num(i.number) ?? number,
        title: cleanUntrusted(str(i.title) ?? ""),
        state: str(i.state) ?? "open",
        ...(author ? { author: cleanUntrusted(author) } : {}),
        labels,
        url: str(i.html_url) ?? "",
        ...(updatedAt ? { updatedAt } : {}),
        body: cleanUntrusted(str(i.body) ?? "").slice(0, 30_000),
        comments: commentsRaw.slice(0, 20).map((c) => {
          const obj = asObj(c);
          const cu = asObj(obj.user);
          const cAuthor = str(cu.login) ?? str(cu.username);
          const id = num(obj.id);
          const createdAt = str(obj.created_at);
          return {
            ...(id !== undefined ? { id } : {}),
            ...(cAuthor ? { author: cleanUntrusted(cAuthor) } : {}),
            body: cleanUntrusted(str(obj.body) ?? "").slice(0, 10_000),
            ...(createdAt ? { createdAt } : {}),
          };
        }),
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
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues`,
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
      const state = opts.state ?? "open";
      const limit = Math.min(50, Math.max(1, opts.limit ?? 20));
      const { data } = await requestJson(
        account,
        token,
        "GET",
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls?state=${state}&per_page=${limit}&limit=${limit}`,
      );
      const arr = Array.isArray(data) ? data : [];
      return arr.slice(0, limit).map((raw) => {
        const p = asObj(raw);
        const user = asObj(p.user);
        const author = str(user.login) ?? str(user.username);
        const headObj = asObj(p.head);
        const baseObj = asObj(p.base);
        const labels = Array.isArray(p.labels)
          ? p.labels
              .map((l) => cleanUntrusted(str(asObj(l).name) ?? ""))
              .filter(Boolean)
          : [];
        const updatedAt = str(p.updated_at);
        return {
          number: num(p.number) ?? 0,
          title: cleanUntrusted(str(p.title) ?? ""),
          state: str(p.state) ?? "open",
          head: cleanUntrusted(str(headObj.ref) ?? str(headObj.label) ?? ""),
          base: cleanUntrusted(str(baseObj.ref) ?? str(baseObj.label) ?? ""),
          draft: bool(p.draft),
          ...(author ? { author: cleanUntrusted(author) } : {}),
          labels,
          url: str(p.html_url) ?? "",
          ...(updatedAt ? { updatedAt } : {}),
        };
      });
    },

    async getPr(
      account: GitAccountCredentials,
      token: string,
      owner: string,
      name: string,
      number: number,
    ): Promise<GitPrDetail> {
      const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
      const [{ data }, filesRes, commentsRes] = await Promise.all([
        requestJson(account, token, "GET", `${repoPath}/pulls/${number}`),
        requestJson(
          account,
          token,
          "GET",
          `${repoPath}/pulls/${number}/files?per_page=50&limit=50`,
        ).catch(() => ({ data: [] as unknown[] })),
        requestJson(
          account,
          token,
          "GET",
          `${repoPath}/issues/${number}/comments?per_page=20&limit=20`,
        ).catch(() => ({ data: [] as unknown[] })),
      ]);
      const p = asObj(data);
      const user = asObj(p.user);
      const author = str(user.login) ?? str(user.username);
      const headObj = asObj(p.head);
      const baseObj = asObj(p.base);
      const labels = Array.isArray(p.labels)
        ? p.labels
            .map((l) => cleanUntrusted(str(asObj(l).name) ?? ""))
            .filter(Boolean)
        : [];
      const filesRaw = Array.isArray(filesRes.data) ? filesRes.data : [];
      const commentsRaw = Array.isArray(commentsRes.data)
        ? commentsRes.data
        : [];
      const updatedAt = str(p.updated_at);
      return {
        number: num(p.number) ?? number,
        title: cleanUntrusted(str(p.title) ?? ""),
        state: str(p.state) ?? "open",
        head: cleanUntrusted(str(headObj.ref) ?? str(headObj.label) ?? ""),
        base: cleanUntrusted(str(baseObj.ref) ?? str(baseObj.label) ?? ""),
        draft: bool(p.draft),
        ...(typeof p.merged === "boolean" ? { merged: p.merged } : {}),
        ...(author ? { author: cleanUntrusted(author) } : {}),
        labels,
        url: str(p.html_url) ?? "",
        ...(updatedAt ? { updatedAt } : {}),
        body: cleanUntrusted(str(p.body) ?? "").slice(0, 30_000),
        files: filesRaw.slice(0, 50).map((fRaw) => {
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
        comments: commentsRaw.slice(0, 20).map((c) => {
          const obj = asObj(c);
          const cu = asObj(obj.user);
          const cAuthor = str(cu.login) ?? str(cu.username);
          const id = num(obj.id);
          const createdAt = str(obj.created_at);
          return {
            ...(id !== undefined ? { id } : {}),
            ...(cAuthor ? { author: cleanUntrusted(cAuthor) } : {}),
            body: cleanUntrusted(str(obj.body) ?? "").slice(0, 10_000),
            ...(createdAt ? { createdAt } : {}),
          };
        }),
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
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls`,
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
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${number}/comments`,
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
      const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${number}/merge`;
      if (account.provider === "github") {
        const { data } = await requestJson(account, token, "PUT", path, {
          merge_method: method,
        });
        const o = asObj(data);
        const sha = str(o.sha);
        const message = str(o.message);
        return {
          merged: o.merged !== false,
          ...(sha ? { sha } : {}),
          ...(message ? { message: cleanUntrusted(message) } : {}),
        };
      }
      // Forgejo: POST with `{ Do: "merge" | "squash" | "rebase" }`; 200 or 204 empty body on success.
      const { status, data } = await requestJson(account, token, "POST", path, {
        Do: method,
      });
      const o = asObj(data);
      const sha = str(o.sha);
      const message = str(o.message);
      return {
        merged: status >= 200 && status < 300,
        ...(sha ? { sha } : {}),
        ...(message ? { message: cleanUntrusted(message) } : {}),
      };
    },
  };
}

export type GitApi = ReturnType<typeof createGitApi>;
