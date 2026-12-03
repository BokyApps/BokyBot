/**
 * Where a secret was found (H-66): which places a call reaches, and the literal match between
 * one and a recorded source. The store and `secret.sources`/`secret.forgetSource` are in
 * `service.ts`; the ask is in `approvals/service.ts`.
 *
 * Matching is literal after normalising. A path is made absolute against the device's home,
 * as the files tools and `shell`'s `cwd` resolve it (`~`, `./`, a relative path), `.` and `..`
 * are folded and `\` reads as `/`; it is lowercased unless the device runs Linux, so a
 * case-insensitive filesystem (macOS, Windows, a phone's shared storage) and a device that
 * never reported its host fold. A URL is compared as stored (scheme, host and path), an MCP
 * tool by its `mcp_<server>_<tool>` name on its device. Reaching the same file another way
 * (a glob, a script, a symlink, `$HOME/…`) is not matched; its output is still scanned (H-64).
 * Before a device reports its home, `~/.env` and `/home/al/.env` do not fold to one form, so
 * a recorded `~`-relative path is not matched by its absolute spelling (H-66 review 5). The
 * row's key is fixed when it is written, so the same file found again after the home is
 * reported adds a second row (a duplicate list entry that spends cap budget); the two do not
 * fold at write time (H-66 review 7).
 */
import { posix } from "node:path";
import type { DeviceId, DeviceInfo, SecretSource } from "@bokybot/protocol";

export type HostInfo = Pick<DeviceInfo, "os" | "homeDir"> | undefined;

const ABSOLUTE = /^(?:\/|[a-z]:\/)/i;

/** `path` with `\` as `/` and `~` expanded; a relative path is joined to `from`. */
function absolute(path: string, home: string, from: string): string {
  const p = path.trim().replaceAll("\\", "/");
  if (p === "~") return home;
  if (p.startsWith("~/")) return home + p.slice(1);
  return ABSOLUTE.test(p) ? p : `${from}/${p}`;
}

/** One spelling per file on a device (see the module comment). */
export function normalizePath(path: string, info: HostInfo): string {
  const home = info ? absolute(info.homeDir, "~", "~") : "~";
  const p = posix
    .normalize(absolute(path, home, home))
    .replace(/(?<=.)\/+$/, "");
  return info?.os === "linux" ? p : p.toLowerCase();
}

/**
 * The string a source is compared by, or null for one that is not a place a later call can
 * reach: a chat message, `shell` (its command line may carry `Authorization: Bearer …`, so
 * none is recorded and a `shell` call is matched by the paths it names), a subagent or a
 * memory write.
 */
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

/** The words of a command line that may name a path; `--opt=/p` names `/p` too. */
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

/**
 * The places a call reaches, as unscrubbed sources (the caller scrubs them as H-64 scrubs
 * a recorded one): the file a `files_*` call names (home when it names none, as the node
 * does), the page `web_fetch` or the browser opens, an MCP tool, and every path a `shell`
 * command names, resolved against its `cwd`.
 *
 * A browser call reaches a page only through its `url` argument. Each call opens a fresh
 * page and closes it (N-10), so an action that names no URL reads nothing to record.
 */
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
