import { isIP } from "node:net";
import { resolve, sep } from "node:path";
import { GIT_REPO_SEGMENT, type GitProviderKind } from "@bokybot/protocol";
import { classifyAddress } from "../providers/hosts.ts";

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

const stripBrackets = (hostname: string) =>
  hostname.toLowerCase().replace(/^\[|\]$/g, "");

function isLocalHostname(host: string): boolean {
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local")
  );
}

function isMetadataHostname(host: string): boolean {
  return (
    host === "metadata.google.internal" ||
    host === "metadata" ||
    host.endsWith(".internal")
  );
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

export function normalizeGitBaseUrl(
  provider: GitProviderKind,
  raw?: string,
  opts: { allowPrivate?: boolean } = {},
): NormalizedGitBase | { error: string } {
  const trimmed = raw?.trim() ?? "";
  if (provider === "github" && !trimmed) return DEFAULT_GITHUB;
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

  const host = stripBrackets(url.hostname);
  const ipFamily = isIP(host);
  const allowPrivate = opts.allowPrivate ?? true;
  if (ipFamily !== 0) {
    const cls = classifyAddress(host);
    if (cls === "forbidden") {
      return { error: "that server address is not allowed" };
    }
    if (!allowPrivate && cls !== "public") {
      return { error: "that server address is not allowed" };
    }
    if (url.protocol === "http:" && cls !== "private") {
      return { error: "public Git servers must use https://" };
    }
  } else {
    if (isMetadataHostname(host)) {
      return { error: "that server address is not allowed" };
    }
    const local = isLocalHostname(host);
    if (!allowPrivate && (local || url.protocol === "http:")) {
      return {
        error: local
          ? "that server address is not allowed"
          : "public Git servers must use https://",
      };
    }
    if (url.protocol === "http:" && !local) {
      return { error: "public Git servers must use https://" };
    }
  }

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
  return { baseUrl, apiBase, host, vaultHosts: [host] };
}

export interface ParsedRepoRef {
  host?: string;
  owner: string;
  name: string;
}

const validSegment = (v: string) =>
  v !== "." && v !== ".." && GIT_REPO_SEGMENT.test(v);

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
    const name = decodeURIComponent(parts[1] ?? "").replace(/\.git$/i, "");
    return validSegment(owner) && validSegment(name)
      ? { host: stripBrackets(url.hostname), owner, name }
      : null;
  }
  const parts = trimmed.replace(/^\/+|\/+$/g, "").split("/");
  if (parts.length !== 2) return null;
  const owner = parts[0] ?? "";
  const name = (parts[1] ?? "").replace(/\.git$/i, "");
  return validSegment(owner) && validSegment(name) ? { owner, name } : null;
}

export function cloneUrlOf(
  baseUrl: string,
  owner: string,
  name: string,
): string {
  if (!validSegment(owner) || !validSegment(name)) {
    throw new Error("invalid repository owner or name");
  }
  return `${baseUrl.replace(/\/+$/, "")}/${encodeURIComponent(owner)}/${encodeURIComponent(name)}.git`;
}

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
    const host = stripBrackets(parsed.hostname).replace(/[^a-z0-9._-]+/g, "_");
    hostSlug = `${host || "git"}${parsed.port ? `_${parsed.port}` : ""}`;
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
