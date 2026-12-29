/**
 * OB-90: conservative Hub-side risk classifier for shell commands.
 */
import type { Risk } from "@bokybot/protocol";
import {
  commandNames,
  type Dialect,
  extractFindExecs,
  IDENT_RE,
  lexShell,
  normalizeDialect,
  POSIX_SHELLS,
  type ShellWord,
  splitFlaggedArgs,
  unwrapWrapper,
  WRAPPERS,
  wordSet,
} from "./shell-ast.ts";

const MAX_COMMAND_CHARS = 100_000;
const SUSPICIOUS_CHARS =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional detection of control chars
  /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;
const BARE_CR = /\r(?!\n)/;

const DIRECT_DESTRUCTIVE = wordSet(`
  rmdir shred srm wipe dd mkfs mke2fs mkswap wipefs blkdiscard
  fdisk sfdisk parted gdisk sgdisk truncate trash trash-put
  rd clear-content clc set-content sc out-file clear-item cli
  xcopy robocopy replace format diskpart forfiles
  eval pwsh powershell cmd
  source . su iex invoke-expression invoke-command icm watch parallel
`);
const REMOVE_CMDS = wordSet("rm unlink remove-item ri del erase");
const COPY_MOVE_CMDS = wordSet(
  "cp mv install copy-item ci cpi copy move-item mi move rename-item rni rnp ren rename",
);
const NO_HELP_SHORTCUT = wordSet(
  "eval source . exec command builtin iex invoke-expression invoke-command icm cmd",
);
const POSIX_PREFIX_KW = wordSet("! if then elif else do while until");
const POSIX_CLOSE_KW = wordSet("fi done");
const POSIX_FAIL_KW = wordSet("function case select coproc [[ (( esac");
const PS_UNSUPPORTED_KW = wordSet(`
  if elseif else switch for foreach while do until function filter workflow class
  trap try catch finally param begin process end data % ? foreach-object
  where-object where start-job start-process saps start
`);
const CMD_UNSUPPORTED_KW = wordSet("for if else call goto start setlocal");
const GIT_GLOBAL_VALUE = wordSet(
  "-C -c --git-dir --work-tree --namespace --super-prefix --exec-path --config-env",
);
const GIT_GLOBAL_BOOL = wordSet(`
  -p --paginate -P --no-pager --no-replace-objects --bare --literal-pathspecs
  --glob-pathspecs --noglob-pathspecs --icase-pathspecs --no-optional-locks
  -v --version -h --help
`);
const PROTECTED_ROOT_DIRS = wordSet(
  "etc boot usr bin sbin lib lib32 lib64 sys proc root",
);
const SECRET_DOT_DIRS = wordSet(".ssh .gnupg .aws .kube .config");
const SHELL_RC_FILES = wordSet(".bashrc .zshrc .profile .bash_profile");
const SAFE_DEV_TARGETS = wordSet(
  "/dev/null /dev/stdout /dev/stderr /dev/fd/1 /dev/fd/2",
);
const SAFE_POSIX_SH_OPTS = wordSet(
  "errexit nounset pipefail xtrace verbose noglob noclobber allexport",
);
const UNSAFE_JS_INLINE_RE =
  /\b(child_process|spawn|spawnSync|exec|execSync|execFile|execFileSync|fork|rmSync|rm|rmdir|rmdirSync|unlink|unlinkSync|writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|truncate|truncateSync|rename|renameSync|copyFile|copyFileSync|cp|cpSync|chmod|chmodSync|chown|chownSync|mkdtemp|mkdtempSync|eval|Function|fetch|XMLHttpRequest|WebSocket)\b|\b(Bun\s*\.\s*(spawn|spawnSync|write)|Deno\s*\.\s*(remove|removeSync|writeFile|writeTextFile|Command|run)|process\s*\.\s*(kill|binding|dlopen)|require\s*\(\s*['"](node:)?(child_process|http|https|net|tls|dgram|cluster|worker_threads)['"]|import\s*\(\s*['"](node:)?(child_process|http|https|net|tls|dgram)['"])/;
const UNSAFE_PYTHON_INLINE_RE =
  /\b(subprocess|shutil|pty|ctypes|socket|urllib|requests|httpx|aiohttp|ftplib|smtplib|telnetlib|eval|exec|compile|__import__|getattr|setattr|delattr|globals|locals|vars|breakpoint)\b|\bos\s*\.\s*(system|popen|spawn\w*|exec\w*|remove|unlink|rmdir|removedirs|rename|renames|replace|chmod|chown|lchown|kill|killpg|truncate|open|write|fork\w*)\b|\.(unlink|rmdir|write_text|write_bytes|rename|replace|chmod)\s*\(|\bopen\s*\([^)]*,\s*['"][^'"]*[wax+]/;

const normalizePathText = (word: ShellWord): string =>
  (word.posix || word.raw).replace(/\\/g, "/").trim();

const TMPDIR_PREFIX_RE = /^(?:\$TMPDIR|\$\{TMPDIR\})\//;
const TMPDIR_ASSIGN_RE = /^TMPDIR=/;
const ENV_DECL_CMDS = wordSet("export declare typeset local readonly");

function isWorkspaceOrTmpPath(word: ShellWord): boolean {
  if (word.hasGlob || word.hasBrace) return false;
  if (isProtectedSystemOrSecretPath(word)) return false;
  let norm = normalizePathText(word);
  if (norm === "" || norm === "." || norm === ".." || norm === "/")
    return false;
  if (word.hasVar) {
    if (/^(?:\$TMPDIR|\$\{TMPDIR\})\/[^/]+/.test(norm)) {
      norm = norm.replace(TMPDIR_PREFIX_RE, "/tmp/");
      if (norm.includes("$") || norm.includes("`")) {
        return false;
      }
    } else {
      return false;
    }
  }
  if (norm === "~" || norm.startsWith("~/") || /^[A-Za-z]:/.test(norm))
    return false;
  const parts = norm.split("/").filter((p) => p.length > 0 && p !== ".");
  if (parts.length === 0 || parts.includes("..")) return false;
  if (norm.startsWith("/")) {
    if (norm.startsWith("/tmp/") && parts.length >= 2 && parts[0] === "tmp")
      return true;
    return (
      (norm.startsWith("/var/tmp/") || norm.startsWith("/private/tmp/")) &&
      parts.length >= 3
    );
  }
  return !SECRET_DOT_DIRS.has(parts[0]?.toLowerCase() ?? "");
}

function isProtectedSystemOrSecretPath(word: ShellWord): boolean {
  if (word.hasBrace || word.hasGlob) return true;
  const norm = normalizePathText(word);
  if (norm === "" || norm === "/") return true;
  if (SAFE_DEV_TARGETS.has(norm)) return false;
  const lower = norm.toLowerCase();
  if (
    lower === "~" ||
    /^[a-z]:\/(windows|program files|system32)\b/.test(lower)
  ) {
    return true;
  }
  const parts = lower.split("/").filter((p) => p.length > 0 && p !== ".");
  if (parts.some((p) => SECRET_DOT_DIRS.has(p))) {
    return true;
  }
  const base = parts.at(-1) ?? "";
  if (SHELL_RC_FILES.has(base)) {
    return true;
  }
  if (norm.startsWith("/")) {
    const root = parts[0] ?? "";
    return PROTECTED_ROOT_DIRS.has(root) || root === "dev";
  }
  return false;
}

function isDestructiveRedirect(
  op: string,
  target: ShellWord,
  dialect: Dialect,
): boolean {
  const baseOp = op.replace(/^[0-9*]+/, "");
  if (["<", "<<<", "<&", ">>", ">>|", "&>>"].includes(baseOp)) return false;
  const isDevNull =
    !target.hasVar &&
    (target.posix === "/dev/null" || target.raw === "/dev/null");
  if (baseOp === "<>" || baseOp === ">|") return !isDevNull;
  if (baseOp === ">&") {
    if (
      !target.hasVar &&
      !target.quoted &&
      (/^[0-9]+$/.test(target.posix) || target.posix === "-")
    )
      return false;
    return !isWorkspaceOrTmpPath(target);
  }
  if (isDevNull) return false;
  if (
    dialect === "cmd" &&
    !target.hasVar &&
    !target.quoted &&
    target.raw.toLowerCase() === "nul"
  )
    return false;
  if (
    dialect === "powershell" &&
    !target.quoted &&
    target.raw.toLowerCase() === "$null"
  )
    return false;
  return !isWorkspaceOrTmpPath(target);
}

function shortClusterHas(word: string, danger: string, valFlags = ""): boolean {
  if (!word.startsWith("-") || word.startsWith("--") || word.length <= 1)
    return false;
  for (let i = 1; i < word.length; i++) {
    const ch = word[i];
    if (!ch) break;
    if (danger.includes(ch)) return true;
    if (valFlags.includes(ch)) return false;
  }
  return false;
}

function isDangerousGitConfig(value: string): boolean {
  const lower = value.toLowerCase();
  return (
    lower.startsWith("alias.") ||
    lower.includes("!") ||
    /^(core\.(fsmonitor|hookspath|sshcommand|pager|editor)|credential\.helper)=/.test(
      lower,
    )
  );
}

function classifyGit(args: readonly ShellWord[]): "exec" | "destructive" {
  let i = 0;
  while (i < args.length) {
    const w = args[i];
    if (!w?.posix.startsWith("-") || w.posix === "-") break;
    if (w.hasVar) return "destructive";
    if (w.posix === "-c" || w.posix === "--config-env") {
      const val = args[i + 1];
      if (!val || val.hasVar || isDangerousGitConfig(val.posix))
        return "destructive";
      i += 2;
      continue;
    }
    if (w.posix.startsWith("-c") && w.posix.length > 2) {
      if (isDangerousGitConfig(w.posix.slice(2))) return "destructive";
      i++;
      continue;
    }
    if (w.posix.startsWith("--config-env=")) {
      if (isDangerousGitConfig(w.posix.slice("--config-env=".length)))
        return "destructive";
      i++;
      continue;
    }
    if (w.posix.startsWith("-C") && w.posix.length > 2) {
      i++;
      continue;
    }
    const eq = w.posix.indexOf("=");
    const flag = eq === -1 ? w.posix : w.posix.slice(0, eq);
    if (GIT_GLOBAL_VALUE.has(flag)) {
      i += eq === -1 ? 2 : 1;
      continue;
    }
    if (GIT_GLOBAL_BOOL.has(flag) && eq === -1) {
      i++;
      continue;
    }
    return "destructive";
  }

  const sub = args[i];
  if (!sub) return "exec";
  if (sub.hasVar) return "destructive";
  const subName = sub.posix.toLowerCase();
  const tail = args.slice(i + 1);
  if (subName === "clean" || subName === "rm") return "destructive";
  if (subName === "reset")
    return tail.some(
      (a) => a.hasVar || a.posix === "--hard" || a.posix === "--merge",
    )
      ? "destructive"
      : "exec";
  if (subName === "restore") {
    let stagedOnly = false;
    let worktree = false;
    for (const a of tail) {
      if (a.hasVar) return "destructive";
      if (a.posix === "--staged" || a.posix === "-S") stagedOnly = true;
      if (a.posix === "--worktree" || a.posix === "-W") worktree = true;
    }
    return !stagedOnly || worktree ? "destructive" : "exec";
  }
  if (subName === "checkout")
    return tail.some(
      (a) =>
        a.hasVar ||
        a.posix === "--" ||
        a.posix === "-f" ||
        a.posix === "--force",
    )
      ? "destructive"
      : "exec";
  if (subName === "stash") {
    const action = tail[0];
    if (
      action &&
      (action.hasVar || action.posix === "drop" || action.posix === "clear")
    )
      return "destructive";
  }
  if (subName === "push") {
    let dryRun = false;
    let forceOrDelete = false;
    const { flags, targets } = splitFlaggedArgs(tail);
    if (tail.some((a) => a.hasVar)) return "destructive";
    for (const a of flags) {
      const p = a.posix;
      if (p === "--dry-run" || shortClusterHas(p, "n")) dryRun = true;
      if (
        p === "--force" ||
        p === "--force-with-lease" ||
        p.startsWith("--force-with-lease=") ||
        p === "--force-if-includes" ||
        p === "--delete" ||
        p === "--mirror" ||
        p === "--prune" ||
        shortClusterHas(p, "fd")
      )
        forceOrDelete = true;
    }
    for (const t of targets) {
      if (
        t.posix.startsWith("+") ||
        (t.posix.startsWith(":") && t.posix.length > 1)
      )
        forceOrDelete = true;
    }
    return forceOrDelete && !dryRun ? "destructive" : "exec";
  }
  if (subName === "branch") {
    return tail.some(
      (a) =>
        a.hasVar ||
        a.posix === "-D" ||
        (a.posix === "--delete" &&
          tail.some(
            (b) => b.posix === "--force" || shortClusterHas(b.posix, "f"),
          )) ||
        shortClusterHas(a.posix, "D"),
    )
      ? "destructive"
      : "exec";
  }
  return "exec";
}

function classifyFind(
  args: readonly ShellWord[],
  dialect: Dialect,
  depth: number,
): "exec" | "destructive" {
  if (args.some((w) => w.hasVar || w.posix === "-delete")) return "destructive";
  for (const exec of extractFindExecs(args)) {
    if (
      !exec.terminated ||
      exec.words.length === 0 ||
      classifySimpleCommand(exec.words, dialect, depth + 1) === "destructive"
    )
      return "destructive";
  }
  return "exec";
}

function classifyTee(args: readonly ShellWord[]): "exec" | "destructive" {
  const { flags, targets } = splitFlaggedArgs(args);
  let append = false;
  for (const w of flags) {
    if (w.hasVar) return "destructive";
    if (
      w.posix === "--append" ||
      (!w.posix.startsWith("--") && w.posix.includes("a"))
    )
      append = true;
  }
  if (append || targets.length === 0) return "exec";
  return targets.every(
    (t) =>
      (!t.hasVar && (t.posix === "/dev/null" || t.raw === "/dev/null")) ||
      isWorkspaceOrTmpPath(t),
  )
    ? "exec"
    : "destructive";
}

const isSafeInline = (word: ShellWord | undefined, unsafeRe: RegExp): boolean =>
  Boolean(
    word &&
      !word.hasVar &&
      word.posix.trim() !== "" &&
      word.posix.length <= 4000 &&
      !unsafeRe.test(word.posix),
  );

function classifyRemove(
  name: string,
  cmdQuoted: boolean,
  rest: readonly ShellWord[],
): "exec" | "destructive" {
  if (cmdQuoted || (name !== "rm" && name !== "unlink")) return "destructive";
  const { flags, targets } = splitFlaggedArgs(rest);
  for (const w of flags) {
    if (w.hasVar || name === "unlink") return "destructive";
    if (w.posix.startsWith("--")) {
      if (w.posix !== "--force" && w.posix !== "--verbose")
        return "destructive";
    } else {
      for (let i = 1; i < w.posix.length; i++) {
        if (w.posix[i] !== "f" && w.posix[i] !== "v") return "destructive";
      }
    }
  }
  if (targets.length !== 1) return "destructive";
  const only = targets[0];
  return only && !only.posix.endsWith("/") && isWorkspaceOrTmpPath(only)
    ? "exec"
    : "destructive";
}

function classifyCopyMove(
  cmdQuoted: boolean,
  rest: readonly ShellWord[],
): "exec" | "destructive" {
  if (cmdQuoted) return "destructive";
  const { flags, targets } = splitFlaggedArgs(rest);
  if (
    flags.some(
      (w) =>
        w.hasVar ||
        w.posix === "--target-directory" ||
        w.posix.startsWith("--target-directory=") ||
        shortClusterHas(w.posix, "t"),
    ) ||
    targets.length < 2
  ) {
    return "destructive";
  }
  for (const t of targets) {
    if (t.hasVar) {
      const norm = normalizePathText(t);
      if (!TMPDIR_PREFIX_RE.test(norm)) return "destructive";
      const restPath = norm.replace(TMPDIR_PREFIX_RE, "");
      if (
        restPath === "" ||
        restPath.includes("$") ||
        restPath.includes("`") ||
        restPath.split("/").includes("..")
      ) {
        return "destructive";
      }
    }
    if (isProtectedSystemOrSecretPath(t)) return "destructive";
  }
  return "exec";
}

function classifyPosixShell(
  shellName: string,
  cmdQuoted: boolean,
  rest: readonly ShellWord[],
  depth: number,
): "exec" | "destructive" {
  if (cmdQuoted) return "destructive";
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    if (!w || w.hasVar || w.posix === "--") return "destructive";
    const p = w.posix;
    if (p === "--login") continue;
    if (p === "-o" || p === "+o") {
      const opt = rest[i + 1];
      if (!opt || opt.hasVar || !SAFE_POSIX_SH_OPTS.has(opt.posix))
        return "destructive";
      i++;
      continue;
    }
    if (p.startsWith("-") && !p.startsWith("--") && p.length > 1) {
      let sawC = false;
      for (let j = 1; j < p.length; j++) {
        if (p[j] === "c") {
          if (j !== p.length - 1) return "destructive";
          sawC = true;
        } else if (!"leuxfC".includes(p[j] ?? "")) return "destructive";
      }
      if (sawC) {
        const script = rest[i + 1];
        if (!script || script.hasVar) return "destructive";
        for (let k = i + 2; k < rest.length; k++) {
          if (rest[k]?.hasVar || rest[k]?.hasGlob) return "destructive";
        }
        return classifyShellAtDepth(
          script.posix,
          { shell: shellName },
          depth + 1,
        );
      }
      continue;
    }
    return "destructive";
  }
  return "destructive";
}

function classifyByName(
  name: string,
  cmdQuoted: boolean,
  rest: readonly ShellWord[],
  dialect: Dialect,
  depth: number,
): "exec" | "destructive" {
  if (DIRECT_DESTRUCTIVE.has(name) || name.startsWith("mkfs."))
    return "destructive";
  if (REMOVE_CMDS.has(name)) return classifyRemove(name, cmdQuoted, rest);
  if (COPY_MOVE_CMDS.has(name)) return classifyCopyMove(cmdQuoted, rest);
  if (POSIX_SHELLS.has(name))
    return classifyPosixShell(name, cmdQuoted, rest, depth);
  if (name === "busybox")
    return cmdQuoted || rest.length === 0
      ? "destructive"
      : classifySimpleCommand(rest, dialect, depth + 1);
  if (name === "csh" || name === "tcsh" || name === "fish")
    return "destructive";
  if (dialect === "powershell" && PS_UNSUPPORTED_KW.has(name))
    return "destructive";
  if (dialect === "cmd" && CMD_UNSUPPORTED_KW.has(name)) return "destructive";
  if (name === "alias")
    return rest.some((w) => w.hasVar || w.posix.includes("="))
      ? "destructive"
      : "exec";
  if (name === "command") {
    let queryOnly = false;
    let i = 0;
    while (i < rest.length) {
      const w = rest[i];
      if (!w) break;
      if (w.posix === "--") {
        i++;
        break;
      }
      if (!w.posix.startsWith("-") || w.posix.length === 1) break;
      if (w.hasVar) return "destructive";
      for (let j = 1; j < w.posix.length; j++) {
        if (w.posix[j] === "v" || w.posix[j] === "V") queryOnly = true;
        else if (w.posix[j] !== "p") return "destructive";
      }
      i++;
    }
    if (queryOnly) return "exec";
    const inner = rest.slice(i);
    return inner.length === 0
      ? "exec"
      : classifySimpleCommand(inner, dialect, depth + 1);
  }
  if (name === "builtin") {
    const inner = rest[0]?.posix === "--" ? rest.slice(1) : rest;
    return inner.length === 0
      ? "exec"
      : classifySimpleCommand(inner, dialect, depth + 1);
  }
  if (ENV_DECL_CMDS.has(name)) {
    if (rest.some((w) => w.hasVar || TMPDIR_ASSIGN_RE.test(w.posix))) {
      return "destructive";
    }
    return "exec";
  }
  if (name === "env") {
    for (const w of rest) {
      if (w.posix === "--") break;
      if (TMPDIR_ASSIGN_RE.test(w.posix)) return "destructive";
    }
  }
  const wrapper =
    name === "doas" || name === "pkexec" || name === "run0"
      ? WRAPPERS.sudo
      : WRAPPERS[name];
  if (wrapper) {
    const inner = unwrapWrapper(rest, wrapper, true);
    if (inner === "fail") return "destructive";
    return inner.length === 0
      ? wrapper.emptyDestructive
        ? "destructive"
        : "exec"
      : classifySimpleCommand(inner, dialect, depth + 1);
  }
  if (name === "find") return classifyFind(rest, dialect, depth);
  if (name === "git") return classifyGit(rest);
  if (name === "tee") return classifyTee(rest);
  if (name === "gio")
    return rest[0] &&
      (rest[0].hasVar ||
        rest[0].posix === "trash" ||
        rest[0].posix === "remove")
      ? "destructive"
      : "exec";
  if (name === "ln") {
    for (const w of rest) {
      if (w.posix === "--") break;
      if (
        (w.hasVar && w.posix.startsWith("-")) ||
        w.posix === "--force" ||
        shortClusterHas(w.posix, "f", "Sbt")
      )
        return "destructive";
    }
    return "exec";
  }
  if (name === "rsync") {
    for (const w of rest) {
      if (w.posix === "--") break;
      if (
        (w.hasVar && w.posix.startsWith("-")) ||
        w.posix === "--delete" ||
        w.posix.startsWith("--delete-") ||
        w.posix === "--remove-source-files"
      )
        return "destructive";
    }
    return "exec";
  }

  const isPython = name === "py" || /^python([0-9]+(\.[0-9]+)*)?$/.test(name);
  const isJs =
    name === "node" || name === "nodejs" || name === "bun" || name === "deno";
  const isPerl = /^perl([0-9]+(\.[0-9]+)*)?$/.test(name);
  const isRuby = /^ruby([0-9]+(\.[0-9]+)*)?$/.test(name);
  const isPhp = /^php([0-9]+(\.[0-9]+)*)?$/.test(name);
  const isSed = name === "sed" || name === "gsed";
  if (!isPython && !isJs && !isPerl && !isRuby && !isPhp && !isSed)
    return "exec";

  for (let idx = 0; idx < rest.length; idx++) {
    const w = rest[idx];
    if (!w || w.posix === "--") break;
    const p = w.posix;
    if (w.hasVar && p.startsWith("-")) return "destructive";
    if (isPython && shortClusterHas(p, "c", "WXmQ")) {
      const cPos = p.indexOf("c");
      const inlineWord =
        cPos !== -1 && cPos < p.length - 1
          ? { ...w, posix: p.slice(cPos + 1), raw: p.slice(cPos + 1) }
          : rest[idx + 1];
      return isSafeInline(inlineWord, UNSAFE_PYTHON_INLINE_RE)
        ? "exec"
        : "destructive";
    }
    if (
      isJs &&
      (p === "-e" ||
        p === "-p" ||
        p === "--eval" ||
        p.startsWith("--eval=") ||
        p === "--print" ||
        p.startsWith("--print="))
    ) {
      const eq = p.indexOf("=");
      const inlineWord =
        eq !== -1
          ? { ...w, posix: p.slice(eq + 1), raw: p.slice(eq + 1) }
          : rest[idx + 1];
      if (!isSafeInline(inlineWord, UNSAFE_JS_INLINE_RE)) return "destructive";
      if (eq === -1) idx++;
      continue;
    }
    if (isPerl && shortClusterHas(p, "eEi", "IMmdVxC0Fl")) return "destructive";
    if (isRuby && shortClusterHas(p, "e", "ICrFK")) return "destructive";
    if (isPhp && shortClusterHas(p, "r", "cdzfBREF")) return "destructive";
    if (
      isSed &&
      (p === "--in-place" ||
        p.startsWith("--in-place=") ||
        shortClusterHas(p, "i", "ef"))
    )
      return "destructive";
    if (!p.startsWith("-") || p === "-") break;
  }
  return "exec";
}

function classifySimpleCommand(
  words: readonly ShellWord[],
  dialect: Dialect,
  depth = 0,
): "exec" | "destructive" {
  if (depth > 16) return "destructive";
  let start = 0;
  if (dialect === "posix") {
    while (
      start < words.length &&
      !words[start]?.quoted &&
      POSIX_PREFIX_KW.has(words[start]?.posix ?? "")
    )
      start++;
    const first = words[start];
    if (!first) return "exec";
    if (!first.quoted) {
      if (POSIX_FAIL_KW.has(first.posix)) return "destructive";
      if (POSIX_CLOSE_KW.has(first.posix))
        return start + 1 === words.length ? "exec" : "destructive";
      if (first.posix === "for") {
        const ident = words[start + 1];
        const maybeIn = words[start + 2];
        return !ident ||
          ident.quoted ||
          !IDENT_RE.test(ident.posix) ||
          (maybeIn && (maybeIn.quoted || maybeIn.posix !== "in"))
          ? "destructive"
          : "exec";
      }
    }
    while (start < words.length && words[start]?.isAssign) {
      if (TMPDIR_ASSIGN_RE.test(words[start]?.posix ?? "")) {
        return "destructive";
      }
      start++;
    }
  }

  const cmd = words[start];
  if (!cmd) return "exec";
  if (cmd.posix === "" || cmd.hasVar || cmd.hasGlob || cmd.hasBrace)
    return "destructive";
  const names = commandNames(cmd, { stripPosixExts: true });
  if (names.length === 0) return "destructive";
  const rest = words.slice(start + 1);

  if (
    rest.length === 1 &&
    !rest[0]?.hasVar &&
    (rest[0]?.posix === "--help" || rest[0]?.posix === "--version") &&
    !names.some((n) => NO_HELP_SHORTCUT.has(n))
  )
    return "exec";
  return names.some(
    (n) =>
      classifyByName(n, cmd.quoted, rest, dialect, depth) === "destructive",
  )
    ? "destructive"
    : "exec";
}

function classifyShellAtDepth(
  command: string,
  options: { shell?: string } | undefined,
  depth: number,
): "exec" | "destructive" {
  if (
    depth > 16 ||
    command.length > MAX_COMMAND_CHARS ||
    SUSPICIOUS_CHARS.test(command) ||
    BARE_CR.test(command) ||
    command.trim() === ""
  )
    return "destructive";
  const dialect = normalizeDialect(options?.shell);
  const tokens = lexShell(command, dialect, true);
  if (!tokens) return "destructive";

  let parenDepth = 0;
  let braceDepth = 0;
  let currentWords: ShellWord[] = [];
  let hasContent = false;
  let expectingCmd = false;

  const flush = (): "exec" | "destructive" => {
    if (currentWords.length === 0) return "exec";
    const words = currentWords;
    currentWords = [];
    return classifySimpleCommand(words, dialect, depth);
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) break;
    if (tok.kind === "redir") {
      const target = tokens[i + 1];
      if (
        target?.kind !== "word" ||
        isDestructiveRedirect(tok.op, target.word, dialect)
      )
        return "destructive";
      hasContent = true;
      expectingCmd = false;
      i++;
      continue;
    }
    if (tok.kind === "sep") {
      if (tok.op === "(") {
        if (currentWords.length > 0) return "destructive";
        parenDepth++;
        hasContent = false;
        continue;
      }
      if (tok.op === ")") {
        if (expectingCmd || parenDepth === 0 || flush() === "destructive")
          return "destructive";
        parenDepth--;
        hasContent = true;
        continue;
      }
      if (
        tok.op === "&&" ||
        tok.op === "||" ||
        tok.op === "|" ||
        tok.op === "|&"
      ) {
        if (!hasContent || flush() === "destructive") return "destructive";
        hasContent = false;
        expectingCmd = true;
        continue;
      }
      if (tok.op === "&") {
        if (!hasContent || flush() === "destructive") return "destructive";
        hasContent = false;
        expectingCmd = false;
        continue;
      }
      if ((tok.op === ";" && expectingCmd) || flush() === "destructive")
        return "destructive";
      hasContent = false;
      if (tok.op === ";") expectingCmd = false;
      continue;
    }
    if (dialect === "posix" && currentWords.length === 0 && !tok.word.quoted) {
      if (tok.word.posix === "{") {
        braceDepth++;
        hasContent = false;
        expectingCmd = false;
        continue;
      }
      if (tok.word.posix === "}") {
        if (braceDepth === 0 || expectingCmd) return "destructive";
        braceDepth--;
        hasContent = true;
        continue;
      }
    }
    currentWords.push(tok.word);
    hasContent = true;
    expectingCmd = false;
  }

  return parenDepth !== 0 || braceDepth !== 0 || expectingCmd
    ? "destructive"
    : flush();
}

export const classifyShellCommand = (
  command: string,
  options?: { shell?: string },
): "exec" | "destructive" => classifyShellAtDepth(command, options, 0);

export function classifyShellArgv(
  argv: readonly string[],
): "exec" | "destructive" {
  if (argv.length === 0) return "destructive";
  const words: ShellWord[] = argv.map((arg) => ({
    posix: arg,
    raw: arg,
    hasVar: false,
    hasGlob: false,
    hasBrace: false,
    quoted: true,
    isAssign: false,
    substitutions: [],
  }));
  return classifySimpleCommand(words, "posix", 0);
}

export interface TerminalCommandInput {
  submitted: boolean;
  line: string;
  reliable: boolean;
}

/** Effective risk of a tool call (OB-90): inspects `shell`, `vault_ssh`, `terminal_*`, and `app_open`. */
export function effectiveCommandRisk(
  call: { tool: string; args: Record<string, unknown> },
  baseRisk: Risk,
  terminal?: TerminalCommandInput,
  deviceOs?: string,
): Risk {
  if (baseRisk === "destructive") return "destructive";
  switch (call.tool) {
    case "shell":
    case "vault_ssh": {
      const command = call.args.command;
      if (typeof command !== "string" || command.trim() === "")
        return "destructive";
      const shell =
        typeof call.args.shell === "string" ? call.args.shell : undefined;
      const knownPosixOs =
        deviceOs !== undefined &&
        deviceOs.toLowerCase() !== "windows" &&
        deviceOs.toLowerCase() !== "win32";
      const destructive =
        shell !== undefined
          ? classifyShellCommand(command, { shell }) === "destructive"
          : knownPosixOs
            ? classifyShellCommand(command) === "destructive"
            : classifyShellCommand(command) === "destructive" ||
              classifyShellCommand(command, { shell: "powershell" }) ===
                "destructive";
      return destructive ? "destructive" : baseRisk;
    }
    case "terminal_open": {
      const command = call.args.command;
      if (command === undefined) return baseRisk;
      if (typeof command !== "string") return "destructive";
      return command.trim() !== "" &&
        classifyShellCommand(command) === "destructive"
        ? "destructive"
        : baseRisk;
    }
    case "terminal_send": {
      if (call.args.text !== undefined && typeof call.args.text !== "string")
        return "destructive";
      if (terminal !== undefined) {
        if (!terminal.submitted) return baseRisk;
        if (!terminal.reliable) return "destructive";
        return terminal.line.trim() !== "" &&
          classifyShellCommand(terminal.line) === "destructive"
          ? "destructive"
          : baseRisk;
      }
      const text = typeof call.args.text === "string" ? call.args.text : "";
      const keys = Array.isArray(call.args.keys) ? call.args.keys : [];
      if (
        !text.includes("\r") &&
        !text.includes("\n") &&
        !keys.includes("enter")
      )
        return baseRisk;
      const stripped = text.replace(/[\r\n]+/g, "\n").trim();
      return stripped !== "" && classifyShellCommand(stripped) === "destructive"
        ? "destructive"
        : baseRisk;
    }
    case "app_open": {
      if (call.args.command === undefined) {
        const hasApp =
          typeof call.args.app === "string" && call.args.app.length > 0;
        const hasUrl =
          typeof call.args.url === "string" && call.args.url.length > 0;
        return hasApp || hasUrl ? baseRisk : "destructive";
      }
      const argv = call.args.command;
      if (
        !Array.isArray(argv) ||
        argv.length === 0 ||
        !argv.every((a): a is string => typeof a === "string")
      )
        return "destructive";
      return classifyShellArgv(argv) === "destructive"
        ? "destructive"
        : baseRisk;
    }
    default:
      return baseRisk;
  }
}
