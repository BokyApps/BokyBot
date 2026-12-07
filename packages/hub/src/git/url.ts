import { resolve, sep } from "node:path";
import { GIT_REPO_SEGMENT, type GitProviderKind } from "@bokybot/protocol";

export interface NormalizedGitBase {
  baseUrl: string;
  apiBase: string;
  host: string;
  vaultHosts: string[];
}

const DEFAULT_GITHUB: NormalizedGitBase = {
  baseUrl: "https://github.com",
  apiBase: "https://api.github.com",
  host: "github.com",
  vaultHosts: ["github.com", "api.github.com"],
};

function isIpv4PrivateOrLoopback(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 127 || a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale / CGNAT
  return false;
}

function isLocalOrPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1" || host.endsWith(".local")) {
    return true;
  }
  if (host.startsWith("fd") || host.startsWith("fc")) return true;
  return isIpv4PrivateOrLoopback(host);
}

function isMetadataHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "169.254.169.254" ||
    host === "metadata.google.internal" ||
    host.startsWith("169.254.") ||
    host.startsWith("fe80:")
  );
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

/**
 * Normalizes a GitHub or Forgejo server address into canonical web base URL, API base URL,
 * and Vault host list. Public hosts require HTTPS; private/loopback self-hosted instances
 * may use HTTP; cloud metadata endpoints and inline credentials are always rejected.
 */
export function normalizeGitBaseUrl(
  provider: GitProviderKind,
  raw?: string,
): NormalizedGitBase | { error: string } {
  const trimmed = raw?.trim() ?? "";
  if (provider === "github" && !trimmed) {
    return DEFAULT_GITHUB;
  }
  if (!trimmed) {
    return {
      error: "enter the Forgejo server address (e.g. https://git.example.com)",
    };
  }
  if (trimmed.length > 2048 || hasControlChars(trimmed) || /\s/.test(trimmed)) {
    return {
      error: "that server address is empty or contains invalid characters",
    };
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return { error: "that doesn't look like a valid server address" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return {
      error:
        "server address must use https:// (or http:// on a private network)",
    };
  }
  if (url.username || url.password) {
    return {
      error: "do not include a username or token in the server address",
    };
  }
  if (url.search || url.hash) {
    return { error: "server address must not have a query string or fragment" };
  }
  if (!url.hostname || url.hostname.length > 253) {
    return { error: "that server address has no hostname" };
  }
  if (isMetadataHost(url.hostname)) {
    return { error: "that server address is not allowed" };
  }
  if (url.protocol === "http:" && !isLocalOrPrivateHost(url.hostname)) {
    return { error: "public Git servers must use https://" };
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    provider === "github" &&
    (host === "github.com" || host === "api.github.com")
  ) {
    return DEFAULT_GITHUB;
  }
  const cleanPath = url.pathname.replace(/\/+$/, "");
  const baseUrl = `${url.protocol}//${url.host}${cleanPath}`;
  const apiBase =
    provider === "github" ? `${baseUrl}/api/v3` : `${baseUrl}/api/v1`;
  return {
    baseUrl,
    apiBase,
    host,
    vaultHosts: [host],
  };
}

export interface ParsedRepoRef {
  host?: string;
  owner: string;
  name: string;
}

/**
 * Parses `owner/repo` or a full repository URL (`https://host/owner/repo(.git)`).
 * Returns null if the input is malformed or attempts path traversal.
 */
export function parseRepoRef(raw: string): ParsedRepoRef | null {
  const trimmed = raw.trim();
  if (!trimmed || hasControlChars(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return null;
    }
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length !== 2) return null;
    const owner = decodeURIComponent(parts[0] ?? "");
    const rawName = decodeURIComponent(parts[1] ?? "").replace(/\.git$/i, "");
    if (!validSegment(owner) || !validSegment(rawName)) return null;
    return {
      host: url.hostname.toLowerCase().replace(/^\[|\]$/g, ""),
      owner,
      name: rawName,
    };
  }
  const clean = trimmed.replace(/^\/+|\/+$/g, "");
  const parts = clean.split("/");
  if (parts.length !== 2) return null;
  const owner = parts[0] ?? "";
  const rawName = (parts[1] ?? "").replace(/\.git$/i, "");
  if (!validSegment(owner) || !validSegment(rawName)) return null;
  return { owner, name: rawName };
}

function validSegment(value: string): boolean {
  return value !== "." && value !== ".." && GIT_REPO_SEGMENT.test(value);
}

/** Token-free HTTPS/HTTP clone URL for a repository. */
export function cloneUrlOf(
  baseUrl: string,
  owner: string,
  name: string,
): string {
  if (!validSegment(owner) || !validSegment(name)) {
    throw new Error("invalid repository owner or name");
  }
  const cleanBase = baseUrl.replace(/\/+$/, "");
  return `${cleanBase}/${encodeURIComponent(owner)}/${encodeURIComponent(name)}.git`;
}

/** Safe deterministic clone directory inside a bot or project workspace. */
export function repoLocalDir(
  workspaceDir: string,
  baseUrl: string,
  owner: string,
  name: string,
): string {
  if (!validSegment(owner) || !validSegment(name)) {
    throw new Error("invalid repository owner or name");
  }
  let hostSlug = "git";
  try {
    const parsed = new URL(baseUrl);
    const host = parsed.hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .replace(/[^a-z0-9._-]+/g, "_");
    const port = parsed.port ? `_${parsed.port}` : "";
    hostSlug = `${host || "git"}${port}`;
  } catch {
    hostSlug = "git";
  }
  const reposRoot = resolve(workspaceDir, "repos");
  const candidate = resolve(reposRoot, hostSlug, owner, name);
  if (!candidate.startsWith(reposRoot + sep)) {
    throw new Error("repository clone path escapes workspace");
  }
  return candidate;
}
