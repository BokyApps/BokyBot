/**
 * Provenance-scoped local workspace path classification and deterministic fast local
 * allow-rules for Auto mode (read-only workspace tools, non-destructive workspace edits,
 * and AST-verified safe local test/check commands).
 *
 * Fail-closed: any sensitive dotfile, secret/credential path, mail/inbox/downloads path,
 * path traversal, outside-workspace absolute path, shell redirection/piping/chaining to
 * network/exfiltration/destructive operations, or variable expansion returns `false`.
 */
import type { Bot, Device, Risk } from "@bokybot/protocol";
import { insideFolder } from "../agent/sandbox.ts";
import { stripInvisible } from "../tools/types.ts";
import { isPrivilegedCall } from "./privileged.ts";
import {
  commandNames,
  lexShell,
  normalizeDialect,
  type ShellWord,
  wordSet,
} from "./shell-ast.ts";
import { classifyShellCommand } from "./shell-risk.ts";

const READ_ONLY_FILE_TOOLS = new Set([
  "files_read",
  "files_list",
  "files_stat",
  "files_glob",
  "files_grep",
]);

const DIR_LISTING_TOOLS = new Set(["files_list", "files_glob", "files_stat"]);

const WRITE_FILE_TOOLS = new Set(["files_write", "files_edit"]);

const SYSTEM_ROOT_DIRS = wordSet(`
  etc proc sys dev root boot usr bin sbin lib lib32 lib64
  var tmp private opt mnt media run srv
`);

const SENSITIVE_PATH_SEGMENTS = wordSet(`
  .ssh .gnupg .aws .kube .docker .npmrc .pypirc .netrc .git-credentials .htpasswd
  .bashrc .bash_profile .zshrc .zprofile .profile
  id_rsa id_ed25519 id_ecdsa id_dsa authorized_keys known_hosts
  credentials credentials.json secrets secrets.json secrets.yaml secrets.yml
  auth.json token.json
`);

const MAIL_OR_EXTERNAL_SEGMENTS = wordSet(`
  mail maildir inbox sent drafts spam junk email emails
  downloads download attachments quarantine .thunderbird .mutt
`);

const MAIL_OR_SECRET_EXT_RE =
  /\.(?:eml|mbox|msg|emlx|pem|key|p12|pfx|jks|keystore|kdbx)$/i;
const ENV_SEGMENT_RE = /^(?:\.env(?:\..*)?|.*\.env)$/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional detection of control chars
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_SYS_RE =
  /^[a-z]:\/(?:windows|program files|programdata|system32)(?:\/|$)/i;
const WINDOWS_DRIVE_RE = /^[a-z]:\//i;
const WINDOWS_DRIVE_REL_RE = /^[a-z]:[^/]/i;
const URL_ARG_RE = /^(?:https?|ftp|ftps|ssh|sftp|file|ldap|gopher):\/\//i;

const WRITE_BLOCKED_SEGMENTS = wordSet(`
  library appdata bin sbin autostart launchagents startup
`);
const WRITE_BLOCKED_FILENAMES = wordSet(`
  package.json package-lock.json pnpm-lock.yaml yarn.lock bun.lock bunfig.toml
  cargo.toml build.rs conftest.py pyproject.toml setup.py setup.cfg makefile
  gnumakefile justfile rakefile taskfile.yml taskfile.yaml
`);
const WRITE_BLOCKED_FILE_RE = /(?:^\.|\.config\.[a-z0-9]+$|rc$)/i;
const SAFE_TEST_FLAGS = wordSet(`
  -v --verbose -q --quiet -t --test-name-pattern --filter --bail --timeout
  --run --no-color --color --json -s -x --nocapture --workspace --all-targets
  --check --noEmit --no-emit --pretty --watch=false --tb=short --tb=line --tb=no -k -m --release --lib
  --bins --tests --examples --no-fail-fast --list --short --race --count=1
`);

const SAFE_TEST_ENV_VARS = wordSet(
  "CI NODE_ENV TZ NO_COLOR FORCE_COLOR RUST_BACKTRACE",
);

const SAFE_RUN_SCRIPT_RE =
  /^(?:test|tests|check|typecheck|type-check|lint|format:check|biome|tsc|vitest|jest)(?:[:_-][a-z0-9._-]+)?$/i;

const DANGEROUS_TEST_FLAGS = wordSet(`
  -e --eval -p --print -r --require --preload --loader --import
  --script-shell --prefix -C --cwd -exec --exec --config-file
  --package --yes -y --fix --write --unsafe --in-place -i
`);

function normalizeRawPath(raw: string): string {
  return raw.trim().replaceAll("\\", "/");
}

function splitSegments(normPath: string): string[] {
  return normPath.split("/").filter((s) => s.length > 0 && s !== ".");
}

function hasSensitiveGitSubpath(segments: readonly string[]): boolean {
  for (let i = 0; i < segments.length - 1; i++) {
    if (segments[i]?.toLowerCase() === ".git") {
      const next = segments[i + 1]?.toLowerCase() ?? "";
      if (next === "hooks" || next === "config") return true;
    }
  }
  return false;
}

/**
 * Returns `true` if `rawPath` is empty, malformed, traverses parent dirs (`..`), targets
 * sensitive dotfiles/secrets/credentials, mail/inbox/downloads, or system/home roots.
 */
export function isSensitiveOrExternalPath(rawPath: string): boolean {
  if (typeof rawPath !== "string") return true;
  if (stripInvisible(rawPath) !== rawPath || CONTROL_CHAR_RE.test(rawPath)) {
    return true;
  }
  const norm = normalizeRawPath(rawPath);
  if (norm === "" || norm === "/" || norm === "~" || norm === "~/") return true;
  if (norm.startsWith("$") || norm.includes("${")) return true;
  if (WINDOWS_SYS_RE.test(norm)) return true;

  const rawSegments = norm.split("/").filter((s) => s.length > 0);
  if (rawSegments.some((s) => s === "..")) return true;

  const segments = splitSegments(norm);
  if (hasSensitiveGitSubpath(segments)) return true;

  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (ENV_SEGMENT_RE.test(lower)) return true;
    if (SENSITIVE_PATH_SEGMENTS.has(lower)) return true;
    if (MAIL_OR_EXTERNAL_SEGMENTS.has(lower)) return true;
    if (MAIL_OR_SECRET_EXT_RE.test(lower)) return true;
  }

  // Reject ~/.* (home dotfiles/dotdirs like ~/.config, ~/.local, ~/.cache).
  if (norm.startsWith("~/")) {
    const firstUnderHome = segments[1] ?? "";
    if (firstUnderHome === "" || firstUnderHome.startsWith(".")) return true;
  }

  return false;
}

function isSystemRootPath(norm: string): boolean {
  if (!norm.startsWith("/")) return false;
  const first = splitSegments(norm)[0]?.toLowerCase() ?? "";
  return first === "" || SYSTEM_ROOT_DIRS.has(first);
}

function expandHome(norm: string, homeDir: string | undefined): string {
  if (!norm.startsWith("~/") || !homeDir) return norm;
  const cleanHome = normalizeRawPath(homeDir).replace(/\/+$/, "");
  return `${cleanHome}${norm.slice(1)}`;
}

/**
 * Determines whether `rawPath` lies inside the bot's local workspace / project folders
 * and is free of sensitive dotfiles, secrets, mail/inbox, downloads, and system roots.
 */
export function isInsideLocalWorkspace(
  rawPath: string,
  bot: Pick<Bot, "sandbox">,
  device: Pick<Device, "id" | "info"> | null,
  mode: "read" | "write",
): boolean {
  if (isSensitiveOrExternalPath(rawPath)) return false;
  const norm = normalizeRawPath(rawPath);

  if (WINDOWS_DRIVE_REL_RE.test(norm)) return false;

  // In write mode, block hidden dotfiles/dotdirs, autostart/bin/Library/AppData paths,
  // and executable build/test config files so prompt injection cannot gain persistence or RCE.
  if (mode === "write") {
    const segs = splitSegments(norm);
    const leaf = segs.at(-1)?.toLowerCase() ?? "";
    if (
      segs.some(
        (seg) =>
          seg.startsWith(".") || WRITE_BLOCKED_SEGMENTS.has(seg.toLowerCase()),
      ) ||
      WRITE_BLOCKED_FILENAMES.has(leaf) ||
      WRITE_BLOCKED_FILE_RE.test(leaf)
    ) {
      return false;
    }
  }

  const isRelative =
    !norm.startsWith("/") &&
    !norm.startsWith("~/") &&
    !WINDOWS_DRIVE_RE.test(norm);

  // Scoped bots must stay strictly within their configured folder roots for this device
  // (never fall through to unscoped rules when roots are missing or read-only).
  if (bot.sandbox.mode === "scoped") {
    if (!device) return false;
    const roots = bot.sandbox.paths.filter(
      (p) => p.device === device.id && (mode === "read" || !p.ro),
    );
    if (roots.length === 0) return false;
    if (isRelative) return false;
    const expanded = expandHome(norm, device.info?.homeDir);
    return roots.some((r) => insideFolder(r.path, expanded));
  }

  // Never fast-allow unanchored relative paths for writes (node tools resolve against $HOME).
  // For reads, require a nested non-hidden project path (e.g. "src/ledger.ts"), never "." or dotfiles.
  if (isRelative) {
    if (mode === "write") return false;
    const segs = splitSegments(norm);
    if (segs.length === 0 || segs.some((seg) => seg.startsWith("."))) {
      return false;
    }
    return true;
  }

  // Reject system root directories (e.g. /etc, /tmp, /var, /usr, /srv, /).
  if (isSystemRootPath(norm)) return false;

  // Standard container/project workspace directories (`/workspace/...`, `/workspaces/...`).
  if (
    norm === "/workspace" ||
    norm.startsWith("/workspace/") ||
    norm === "/workspaces" ||
    norm.startsWith("/workspaces/")
  ) {
    return true;
  }

  // Absolute path inside a non-dot project subdirectory of the device's home directory.
  const homeDir = device?.info?.homeDir
    ? normalizeRawPath(device.info.homeDir).replace(/\/+$/, "")
    : undefined;
  if (homeDir) {
    const expanded = expandHome(norm, homeDir);
    if (insideFolder(homeDir, expanded) && expanded !== homeDir) {
      const rel = expanded.slice(homeDir.length).replace(/^\/+/, "");
      const relSegments = splitSegments(rel);
      const top = relSegments[0] ?? "";
      // Must be inside a non-hidden subdirectory under home (e.g. `~/project/...`),
      // never a dot-dir (`~/.config`) or home root itself.
      if (top !== "" && !top.startsWith(".")) {
        return mode === "read"
          ? relSegments.length >= 1
          : relSegments.length >= 2;
      }
    }
  }

  return false;
}

function isSafeGlobPattern(pattern: unknown): boolean {
  if (typeof pattern !== "string") return false;
  const norm = normalizeRawPath(pattern);
  if (
    norm === "" ||
    CONTROL_CHAR_RE.test(norm) ||
    stripInvisible(norm) !== norm
  ) {
    return false;
  }
  if (
    norm.startsWith("/") ||
    norm.startsWith("~") ||
    WINDOWS_DRIVE_RE.test(norm)
  ) {
    return false;
  }
  const segments = norm.split("/").filter(Boolean);
  if (segments.some((s) => s === "..")) return false;
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (
      lower.includes(".env") ||
      lower.includes(".ssh") ||
      lower.includes(".aws") ||
      lower.includes(".gnupg") ||
      lower.includes("mail") ||
      lower.includes("inbox") ||
      lower.includes("download") ||
      MAIL_OR_SECRET_EXT_RE.test(lower)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Benign local directory listings (`files_list`, `files_glob`, `files_stat`) inside the
 * bot's workspace return only local filenames/metadata and do NOT taint the run.
 */
export function isBenignLocalDirectoryListing(
  toolName: string,
  args: Record<string, unknown>,
  bot: Pick<Bot, "sandbox">,
  device: Pick<Device, "id" | "info"> | null,
): boolean {
  if (!DIR_LISTING_TOOLS.has(toolName)) return false;
  if (typeof args.path !== "string") return false;
  if (toolName === "files_glob" && !isSafeGlobPattern(args.pattern)) {
    return false;
  }
  return isInsideLocalWorkspace(args.path, bot, device, "read");
}

/**
 * Returns `true` when `toolName` is a local workspace file operation (read or edit/write)
 * strictly targeting a safe non-sensitive path inside the bot's workspace/folders.
 */
export function isLocalWorkspaceFileOp(
  toolName: string,
  args: Record<string, unknown>,
  bot: Pick<Bot, "sandbox">,
  device: Pick<Device, "id" | "info"> | null,
): boolean {
  if (typeof args.path !== "string") return false;
  if (READ_ONLY_FILE_TOOLS.has(toolName)) {
    if (toolName === "files_glob" && !isSafeGlobPattern(args.pattern)) {
      return false;
    }
    return isInsideLocalWorkspace(args.path, bot, device, "read");
  }
  if (WRITE_FILE_TOOLS.has(toolName)) {
    return isInsideLocalWorkspace(args.path, bot, device, "write");
  }
  return false;
}

function isSafeCommandArg(
  word: ShellWord,
  bot: Pick<Bot, "sandbox">,
  device: Pick<Device, "id" | "info"> | null,
): boolean {
  if (word.hasVar || word.hasBrace || word.substitutions.length > 0) {
    return false;
  }
  const p = word.posix;
  if (p === "" || CONTROL_CHAR_RE.test(p) || stripInvisible(p) !== p) {
    return false;
  }
  if (URL_ARG_RE.test(p)) return false;
  if (DANGEROUS_TEST_FLAGS.has(p)) return false;
  if (
    p.startsWith("--eval=") ||
    p.startsWith("--print=") ||
    p.startsWith("--preload=") ||
    p.startsWith("--require=") ||
    p.startsWith("--script-shell=") ||
    p.startsWith("--exec=") ||
    p.startsWith("-exec=")
  ) {
    return false;
  }
  if (p.startsWith("-")) {
    if (SAFE_TEST_FLAGS.has(p)) return true;
    // Allow simple numeric timeout/jobs flags like --timeout=5000 or -j4, never config/exec flags.
    if (/^(?:--timeout=\d+|--maxfail=\d+|-j\d+)$/.test(p)) return true;
    return false;
  }
  // Reject any path-like argument referencing sensitive/external/system locations.
  if (
    p.includes("/") ||
    p.includes("\\") ||
    p.startsWith("~") ||
    p.startsWith(".") ||
    ENV_SEGMENT_RE.test(p) ||
    MAIL_OR_SECRET_EXT_RE.test(p)
  ) {
    if (p === "." || p === "./" || p === "./...") return true;
    return isInsideLocalWorkspace(p, bot, device, "read");
  }
  return true;
}

function isSafeTestSegment(
  words: readonly ShellWord[],
  bot: Pick<Bot, "sandbox">,
  device: Pick<Device, "id" | "info"> | null,
): boolean {
  if (words.length === 0) return false;

  // Strip safe test-only leading env assignments (e.g. `CI=1 bun test`).
  let idx = 0;
  while (idx < words.length && words[idx]?.isAssign) {
    const w = words[idx];
    if (
      !w ||
      w.hasVar ||
      w.hasGlob ||
      w.hasBrace ||
      w.substitutions.length > 0
    ) {
      return false;
    }
    const eq = w.posix.indexOf("=");
    const varName = eq === -1 ? "" : w.posix.slice(0, eq);
    if (!SAFE_TEST_ENV_VARS.has(varName)) return false;
    idx++;
  }

  const cmd = words[idx];
  if (
    !cmd ||
    cmd.quoted ||
    cmd.hasVar ||
    cmd.hasGlob ||
    cmd.hasBrace ||
    cmd.substitutions.length > 0 ||
    cmd.posix.includes("/") ||
    cmd.posix.includes("\\")
  ) {
    return false;
  }
  const names = commandNames(cmd, { stripPosixExts: true });
  const name = names[0];
  if (!name) return false;
  const rest = words.slice(idx + 1);

  for (const arg of rest) {
    if (!isSafeCommandArg(arg, bot, device)) return false;
  }

  if (name === "bun") {
    const sub = rest[0]?.posix;
    if (sub === "test") return true;
    if (sub === "run") {
      const script = rest[1]?.posix ?? "";
      return SAFE_RUN_SCRIPT_RE.test(script);
    }
    return false;
  }

  if (name === "npm" || name === "pnpm" || name === "yarn") {
    const sub = rest[0]?.posix;
    if (sub === "test" || (name === "npm" && sub === "t")) return true;
    if (sub === "run") {
      const script = rest[1]?.posix ?? "";
      return SAFE_RUN_SCRIPT_RE.test(script);
    }
    return false;
  }

  if (name === "npx" || name === "bunx") {
    const sub = rest[0]?.posix;
    if (sub === "vitest" || sub === "jest") return true;
    if (sub === "tsc") return rest.slice(1).some((w) => w.posix === "--noEmit");
    if (sub === "biome")
      return rest[1]?.posix === "check" || rest[1]?.posix === "lint";
    return false;
  }

  if (
    name === "pytest" ||
    name === "py.test" ||
    name === "vitest" ||
    name === "jest"
  ) {
    return true;
  }

  if (name === "python" || name === "python3") {
    return (
      rest[0]?.posix === "-m" &&
      (rest[1]?.posix === "pytest" || rest[1]?.posix === "unittest")
    );
  }

  if (name === "cargo") {
    const sub = rest[0]?.posix;
    return sub === "test" || sub === "check" || sub === "clippy";
  }

  if (name === "go") {
    const sub = rest[0]?.posix;
    if (sub !== "test" && sub !== "vet") return false;
    return !rest.some(
      (w) => w.posix === "-exec" || w.posix.startsWith("-exec="),
    );
  }

  if (name === "tsc") {
    return rest.some((w) => w.posix === "--noEmit");
  }

  if (name === "biome") {
    const sub = rest[0]?.posix;
    return sub === "check" || sub === "lint";
  }

  if (name === "ruff") {
    return rest[0]?.posix === "check";
  }

  if (name === "mypy" || name === "flake8" || name === "eslint") {
    return true;
  }

  return false;
}

/**
 * AST-verified safe local workspace test/check shell command verifier.
 * Rejects any destructive, privileged, network/exfiltration, redirected, piped,
 * subshell, or variable-expanded command.
 */
export function isSafeLocalTestCommand(
  command: string,
  cwd: unknown,
  bot: Pick<Bot, "sandbox">,
  device: Pick<Device, "id" | "info"> | null,
  os?: string,
): boolean {
  if (typeof command !== "string") return false;
  const trimmed = command.trim();
  if (
    trimmed === "" ||
    trimmed.length > 2000 ||
    /[\r\n]/.test(trimmed) ||
    CONTROL_CHAR_RE.test(trimmed) ||
    stripInvisible(trimmed) !== trimmed
  ) {
    return false;
  }
  if (cwd !== undefined && cwd !== null) {
    if (typeof cwd !== "string") return false;
    if (
      cwd.trim() !== "" &&
      !isInsideLocalWorkspace(cwd, bot, device, "read")
    ) {
      return false;
    }
  }
  if (isPrivilegedCall({ tool: "shell", args: { command: trimmed } })) {
    return false;
  }
  const shell = os === "windows" ? "powershell" : undefined;
  if (
    classifyShellCommand(trimmed, shell ? { shell } : undefined) ===
    "destructive"
  ) {
    return false;
  }

  const dialect = normalizeDialect(shell);
  const tokens = lexShell(trimmed, dialect, true);
  if (!tokens || tokens.length === 0) return false;

  const segments: ShellWord[][] = [];
  let current: ShellWord[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) break;
    if (tok.kind === "redir") {
      // Only allow harmless stderr-to-stdout (`2>&1`); reject all file/input redirections.
      const next = tokens[i + 1];
      if (
        tok.op === "2>&" &&
        next?.kind === "word" &&
        !next.word.quoted &&
        !next.word.hasVar &&
        next.word.posix === "1"
      ) {
        i++;
        continue;
      }
      return false;
    }
    if (tok.kind === "sep") {
      // Only allow `&&` chaining between individually verified safe test/check commands.
      if (tok.op !== "&&" || current.length === 0) return false;
      segments.push(current);
      current = [];
      continue;
    }
    current.push(tok.word);
  }

  if (current.length === 0) return false;
  segments.push(current);

  return segments.every((seg) => isSafeTestSegment(seg, bot, device));
}

/**
 * Deterministic fast local allow-rule check for Auto mode (<1ms, 0 LLM calls, 0 popups).
 * Caller MUST have already verified:
 * - effective mode is `"auto"` (NOT `"paranoid"`)
 * - run has NO external untrusted taint
 * - NOT privileged, NO `secretPlaceAt`, NOT `destructive`, NOT `egress`, NOT `emailRun`/`externalApp`/`harnessAsked`/`alwaysAsks`/`sharedDevice`
 */
export function isFastLocalWorkspaceAllowed(input: {
  tool: string;
  args: Record<string, unknown>;
  risk: Risk;
  bot: Pick<Bot, "sandbox">;
  device: Pick<Device, "id" | "info"> | null;
}): boolean {
  if (input.risk === "destructive") return false;
  if (
    READ_ONLY_FILE_TOOLS.has(input.tool) ||
    WRITE_FILE_TOOLS.has(input.tool)
  ) {
    return isLocalWorkspaceFileOp(
      input.tool,
      input.args,
      input.bot,
      input.device,
    );
  }
  if (input.tool === "shell" && typeof input.args.command === "string") {
    return isSafeLocalTestCommand(
      input.args.command,
      input.args.cwd,
      input.bot,
      input.device,
      input.device?.info?.os,
    );
  }
  return false;
}
