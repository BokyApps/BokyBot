/**
 * Source path normalization and tool-to-source mapping (H-66).
 */
import { posix } from "node:path";
import type { DeviceId, DeviceInfo, SecretSource } from "@bokybot/protocol";

export type HostInfo = Pick<DeviceInfo, "os" | "homeDir"> | undefined;

const ABSOLUTE = /^(?:\/|[a-z]:\/)/i;

function absolute(path: string, home: string, from: string): string {
  const p = path.trim().replaceAll("\\", "/");
  if (p === "~") return home;
  if (p.startsWith("~/")) return home + p.slice(1);
  return ABSOLUTE.test(p) ? p : `${from}/${p}`;
}

export function normalizePath(path: string, info: HostInfo): string {
  const home = info ? absolute(info.homeDir, "~", "~") : "~";
  const p = posix
    .normalize(absolute(path, home, home))
    .replace(/(?<=.)\/+$/, "");
  return info?.os === "linux" ? p : p.toLowerCase();
}

export function sourceKey(source: SecretSource, info: HostInfo): string | null {
  switch (source.kind) {
    case "file":
      return `file ${source.deviceId} ${normalizePath(source.path, info)}`;
    case "url":
      return `url ${source.url}`;
    case "tool":
      return source.tool.startsWith("mcp_")
        ? `mcp ${source.deviceId ?? ""} ${source.tool}`
        : null;
    case "message":
      return null;
  }
}

function commandWords(command: string): Set<string> {
  const words = new Set<string>();
  for (const m of command.matchAll(/"([^"]*)"|'([^']*)'|[^\s"'`;|&<>()]+/g)) {
    const word = m[1] ?? m[2] ?? m[0];
    if (word === "") continue;
    words.add(word);
    const eq = word.indexOf("=");
    if (eq !== -1 && eq < word.length - 1) words.add(word.slice(eq + 1));
  }
  return words;
}

export function callSources(
  tool: string,
  args: Record<string, unknown>,
  deviceId: DeviceId | undefined,
): SecretSource[] {
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  if (tool.startsWith("files_") && deviceId) {
    return [{ kind: "file", deviceId, path: str(args.path) ?? "~" }];
  }
  const url = str(args.url);
  if ((tool === "web_fetch" || tool === "browser") && url) {
    return [{ kind: "url", url }];
  }
  if (tool.startsWith("mcp_")) {
    return [{ kind: "tool", tool, ...(deviceId ? { deviceId } : {}) }];
  }
  const command = str(args.command);
  if (tool === "shell" && deviceId && command) {
    const cwd = str(args.cwd) ?? "~";
    return [...commandWords(command)].map((word) => {
      const w = word.replaceAll("\\", "/");
      const rooted = w === "~" || w.startsWith("~/") || ABSOLUTE.test(w);
      return { kind: "file", deviceId, path: rooted ? word : `${cwd}/${word}` };
    });
  }
  return [];
}

const SAFE_ARG_TOKEN_RE = /^[A-Za-z0-9._/~-]{1,36}$/;

/**
 * Extracts a short, non-sensitive command head (e.g. `cat ~/.env`, `git grep`, `env`) for
 * Held Secret source context. Never includes assignments, flags, or long token-like values.
 */
export function safeCommandHint(command: unknown): string | undefined {
  if (typeof command !== "string") return undefined;
  const firstSegment = command.split(/[|\n;&]/, 1)[0]?.trim();
  if (!firstSegment) return undefined;
  const tokens = firstSegment.split(/\s+/).filter(Boolean);
  let i = 0;
  // Skip leading inline env assignments (`FOO=bar cmd ...`) and `sudo` / `env` wrappers.
  while (
    i < tokens.length &&
    /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i] ?? "")
  ) {
    i++;
  }
  const rawCmd = tokens[i];
  if (!rawCmd) return undefined;
  const cmd = rawCmd.replaceAll("\\", "/").split("/").at(-1) ?? rawCmd;
  if (!/^[A-Za-z0-9._-]{1,32}$/.test(cmd)) return undefined;
  const next = tokens[i + 1];
  if (
    next &&
    !next.startsWith("-") &&
    !next.includes("=") &&
    !next.includes(":") &&
    SAFE_ARG_TOKEN_RE.test(next) &&
    !/^[A-Za-z0-9_-]{20,}$/.test(next)
  ) {
    return `${cmd} ${next}`.slice(0, 64);
  }
  return cmd;
}
