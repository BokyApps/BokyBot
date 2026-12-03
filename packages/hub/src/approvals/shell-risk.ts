/**
 * OB-90: conservative Hub-side risk classifier for shell commands.
 *
 * The node registers `shell` as `exec` (`packages/node/src/shell/shell.ts`), so without
 * Hub-side inspection an untainted Smart run can `rm` or overwrite files without the
 * Approval Brain or a person seeing it. Each dialect (`posix`, `powershell`, `cmd`) is
 * parsed by an explicit small grammar; anything outside that grammar — unresolved
 * command positions, unsupported compound syntax, possible file clobbers, obfuscation, or
 * unparseable input — fails closed to `destructive` (judged on Smart, never silently `exec`).
 *
 * Explicit scope (user-decided, recorded in `docs/security/decisions.md` and T4.26):
 * container/service management (`docker`, `podman`, `systemctl`), `chmod -R`/`chown -R`,
 * and literal help/version queries (`x --help`, `x --version`, `command -v`) stay `exec`.
 */
import type { Risk } from "@bokybot/protocol";

const MAX_COMMAND_CHARS = 100_000;
const SUSPICIOUS_CHARS =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional detection of control chars
  /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;
const BARE_CR = /\r(?!\n)/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

type Dialect = "posix" | "powershell" | "cmd";

const wordSet = (s: string): ReadonlySet<string> =>
  new Set(s.trim().split(/\s+/));

/** Direct deletions, overwrites, disk/wipe tools, and nested shells/evaluators. */
const DIRECT_DESTRUCTIVE = wordSet(`
  rm rmdir unlink shred srm wipe dd mkfs mke2fs mkswap wipefs blkdiscard
  fdisk sfdisk parted gdisk sgdisk truncate trash trash-put cp mv install
  del erase rd ri remove-item clear-content clc set-content sc out-file
  move-item mi copy-item ci cpi rename-item rni rnp clear-item cli
  move copy xcopy robocopy ren rename replace format diskpart forfiles
  eval sh bash zsh dash ash ksh mksh csh tcsh fish busybox pwsh powershell cmd
  source . su iex invoke-expression invoke-command icm watch parallel
`);

/** Commands where `--help` / `--version` must never short-circuit to `exec`. */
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

interface Word {
  /** Quotes joined and dialect escapes removed (`r\m` -> `rm`). */
  posix: string;
  /** Quotes joined and backslashes kept (`C:\bin\del.exe` -> `del`). */
  raw: string;
  hasVar: boolean;
  hasGlob: boolean;
  hasBrace: boolean;
  quoted: boolean;
  /** Unquoted `NAME=` prefix (even with a quoted value: `FOO="a b"`). */
  isAssign: boolean;
}

type Token =
  | { kind: "word"; word: Word }
  | { kind: "sep"; op: ";" | "&&" | "||" | "|" | "|&" | "&" | "\n" | "(" | ")" }
  | { kind: "redir"; op: string };

const isBlank = (ch: string): boolean => ch === " " || ch === "\t";
const isVarStart = (ch: string): boolean => /[A-Za-z_0-9{@*#?$!-]/.test(ch);

function normalizeDialect(shell?: string): Dialect {
  const s = shell?.toLowerCase().replace(/\.exe$/, "");
  if (s === "cmd") return "cmd";
  if (s === "powershell" || s === "pwsh") return "powershell";
  return "posix";
}

function readRedirectOp(
  command: string,
  index: number,
): { op: string; next: number } | null {
  const ch = command[index];
  const next = command[index + 1];
  const third = command[index + 2];
  if (ch === ">") {
    if (next === "(") return null; // `>(...)` process substitution -> fail closed
    if (next === ">") {
      return third === "|"
        ? { op: ">>|", next: index + 3 }
        : { op: ">>", next: index + 2 };
    }
    if (next === "|" || next === "&")
      return { op: `>${next}`, next: index + 2 };
    return { op: ">", next: index + 1 };
  }
  if (ch === "<") {
    if (next === "(" || next === "#") return null; // `<(...)` or PowerShell `<#`
    if (next === "<")
      return third === "<" ? { op: "<<<", next: index + 3 } : null; // heredocs fail closed
    if (next === "&" || next === ">")
      return { op: `<${next}`, next: index + 2 };
    return { op: "<", next: index + 1 };
  }
  return null;
}

function consumePosixVar(command: string, start: number): number | null {
  const next = command[start + 1];
  if (next === undefined) return start + 1;
  if (next === "{") {
    let depth = 1;
    let i = start + 2;
    while (i < command.length && depth > 0) {
      const c = command[i];
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === "`" || (c === "$" && command[i + 1] === "(")) return null;
      if (c === "{") depth++;
      else if (c === "}") depth--;
      i++;
    }
    return depth === 0 ? i : null;
  }
  if (/[A-Za-z_]/.test(next)) {
    let i = start + 2;
    while (i < command.length && /[A-Za-z0-9_]/.test(command[i] ?? "")) i++;
    return i;
  }
  return start + 2;
}

/**
 * Explicit small lexer per dialect (`posix`, `powershell`, `cmd`).
 * Anything outside the dialect's simple-command/pipeline/redirection grammar fails closed
 * by returning `null`.
 */
function lexCommand(command: string, dialect: Dialect): Token[] | null {
  const tokens: Token[] = [];
  const len = command.length;
  const wordStop =
    dialect === "posix"
      ? "\n\r;|&()"
      : dialect === "powershell"
        ? "\n\r;|&"
        : "\n\r|&";
  const failChars =
    dialect === "powershell" ? "`{}()" : dialect === "cmd" ? "`()" : "`";
  let i = 0;

  while (i < len) {
    const ch = command[i];
    if (ch === undefined) break;
    if (isBlank(ch)) {
      i++;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      i += ch === "\r" && command[i + 1] === "\n" ? 2 : 1;
      tokens.push({ kind: "sep", op: "\n" });
      continue;
    }
    if (ch === "#" && dialect !== "cmd") {
      while (i < len && command[i] !== "\n" && command[i] !== "\r") i++;
      continue;
    }
    if (failChars.includes(ch)) return null;
    if (ch === ";" && dialect !== "cmd") {
      if (
        dialect === "posix" &&
        (command[i + 1] === ";" || command[i + 1] === "&")
      ) {
        return null;
      }
      tokens.push({ kind: "sep", op: ";" });
      i++;
      continue;
    }
    if (dialect === "posix" && (ch === "(" || ch === ")")) {
      tokens.push({ kind: "sep", op: ch });
      i++;
      continue;
    }
    if (ch === "|") {
      const next = command[i + 1];
      if (next === "|") {
        tokens.push({ kind: "sep", op: "||" });
        i += 2;
      } else if (dialect === "posix" && next === "&") {
        tokens.push({ kind: "sep", op: "|&" });
        i += 2;
      } else {
        tokens.push({ kind: "sep", op: "|" });
        i++;
      }
      continue;
    }
    if (ch === "&") {
      const next = command[i + 1];
      if (next === "&") {
        tokens.push({ kind: "sep", op: "&&" });
        i += 2;
      } else if (dialect === "posix" && next === ">") {
        const third = command[i + 2];
        const op = third === ">" || third === "|" ? `&>${third}` : "&>";
        tokens.push({ kind: "redir", op });
        i += op.length;
      } else if (dialect === "powershell") {
        return null; // Bare `&` is PowerShell's call operator -> fail closed
      } else {
        tokens.push({ kind: "sep", op: "&" });
        i++;
      }
      continue;
    }
    if (ch === ">" || ch === "<") {
      const redir = readRedirectOp(command, i);
      if (!redir) return null;
      tokens.push({ kind: "redir", op: redir.op });
      i = redir.next;
      continue;
    }

    let posix = "";
    let raw = "";
    let hasVar = false;
    let hasGlob = false;
    let hasBrace = false;
    let quoted = false;
    let isAssign = false;
    let sawEquals = false;
    let pureFd = true;
    let produced = false;

    while (i < len) {
      const c = command[i];
      if (c === undefined || isBlank(c) || wordStop.includes(c)) break;
      if (failChars.includes(c)) return null;
      if (c === ">" || c === "<") {
        const fdOk =
          produced &&
          pureFd &&
          (/^[0-9]+$/.test(posix) ||
            (dialect === "powershell" && posix === "*"));
        if (fdOk) {
          const redir = readRedirectOp(command, i);
          if (!redir) return null;
          tokens.push({ kind: "redir", op: `${posix}${redir.op}` });
          i = redir.next;
          produced = false;
        }
        break;
      }
      if (
        (dialect === "posix" && c === "\\") ||
        (dialect === "cmd" && c === "^")
      ) {
        const next = command[i + 1];
        if (next === undefined) return null;
        if (
          dialect === "posix" &&
          (next === "\n" || (next === "\r" && command[i + 2] === "\n"))
        ) {
          i += next === "\r" ? 3 : 2;
          continue;
        }
        posix += next;
        raw += dialect === "posix" ? `\\${next}` : next;
        quoted = true;
        pureFd = false;
        produced = true;
        i += 2;
        continue;
      }
      if (c === "'" && dialect !== "cmd") {
        quoted = true;
        pureFd = false;
        produced = true;
        i++;
        let closed = false;
        while (i < len) {
          if (command[i] === "'") {
            if (dialect === "powershell" && command[i + 1] === "'") {
              posix += "'";
              raw += "'";
              i += 2;
              continue;
            }
            closed = true;
            i++;
            break;
          }
          const sc = command[i] ?? "";
          posix += sc;
          raw += sc;
          i++;
        }
        if (!closed) return null;
        continue;
      }
      if (c === '"') {
        quoted = true;
        pureFd = false;
        produced = true;
        i++;
        let closed = false;
        while (i < len) {
          const dc = command[i];
          if (dc === undefined) break;
          if (dc === '"') {
            closed = true;
            i++;
            break;
          }
          if (dialect === "posix" && dc === "\\") {
            const next = command[i + 1];
            if (next === undefined) return null;
            if (next === "\n" || (next === "\r" && command[i + 2] === "\n")) {
              i += next === "\r" ? 3 : 2;
              continue;
            }
            const keep = '"\\$`'.includes(next) ? next : `\\${next}`;
            posix += keep;
            raw += keep;
            i += 2;
            continue;
          }
          if (
            dialect !== "cmd" &&
            (dc === "`" || (dc === "$" && command[i + 1] === "("))
          ) {
            return null;
          }
          if (dialect === "posix" && dc === "$") {
            const next = command[i + 1];
            if (next !== undefined && isVarStart(next)) {
              const end = consumePosixVar(command, i);
              if (end === null) return null;
              hasVar = true;
              const slice = command.slice(i, end);
              posix += slice;
              raw += slice;
              i = end;
              continue;
            }
          } else if (
            (dialect === "powershell" && dc === "$") ||
            (dialect === "cmd" && (dc === "%" || dc === "!"))
          ) {
            hasVar = true;
          }
          posix += dc;
          raw += dc;
          i++;
        }
        if (!closed) return null;
        continue;
      }
      if (dialect === "posix" && c === "$") {
        const next = command[i + 1];
        if (next === "(" || next === "'" || next === '"') return null;
        if (next !== undefined && isVarStart(next)) {
          const end = consumePosixVar(command, i);
          if (end === null) return null;
          hasVar = true;
          pureFd = false;
          produced = true;
          const slice = command.slice(i, end);
          posix += slice;
          raw += slice;
          i = end;
          continue;
        }
      }
      if (dialect === "posix" && !sawEquals && c === "=") {
        sawEquals = true;
        if (
          !quoted &&
          !hasVar &&
          !hasGlob &&
          !hasBrace &&
          IDENT_RE.test(posix)
        ) {
          isAssign = true;
        }
      }
      if (
        (dialect === "powershell" && c === "$") ||
        (dialect === "cmd" && (c === "%" || c === "!"))
      ) {
        hasVar = true;
      }
      if (c === "*" || c === "?" || (dialect !== "cmd" && c === "["))
        hasGlob = true;
      if (dialect === "posix" && c === "{") hasBrace = true;
      if (!/[0-9]/.test(c) && !(dialect === "powershell" && c === "*"))
        pureFd = false;
      posix += c;
      raw += c;
      produced = true;
      i++;
    }
    if (produced) {
      tokens.push({
        kind: "word",
        word: { posix, raw, hasVar, hasGlob, hasBrace, quoted, isAssign },
      });
    }
  }
  return tokens;
}

function isDestructiveRedirect(
  op: string,
  target: Word,
  dialect: Dialect,
): boolean {
  const baseOp = op.replace(/^[0-9*]+/, "");
  if (
    baseOp === "<" ||
    baseOp === "<<<" ||
    baseOp === "<&" ||
    baseOp === ">>" ||
    baseOp === ">>|" ||
    baseOp === "&>>"
  ) {
    return false;
  }
  if (baseOp === "<>") return true;
  if (baseOp === ">&") {
    return !(
      !target.hasVar &&
      !target.quoted &&
      (/^[0-9]+$/.test(target.posix) || target.posix === "-")
    );
  }
  if (
    !target.hasVar &&
    (target.posix === "/dev/null" || target.raw === "/dev/null")
  ) {
    return false;
  }
  if (
    dialect === "cmd" &&
    !target.hasVar &&
    !target.quoted &&
    target.raw.toLowerCase() === "nul"
  ) {
    return false;
  }
  if (
    dialect === "powershell" &&
    !target.quoted &&
    target.raw.toLowerCase() === "$null"
  ) {
    return false;
  }
  return true;
}

/** All candidate lowercase basenames under both POSIX escape and Windows path rules. */
function commandNames(word: Word): string[] {
  const names = new Set<string>();
  for (const text of [word.posix, word.raw]) {
    const base = (text.split(/[/\\]/).at(-1) ?? text).toLowerCase();
    if (!base) continue;
    names.add(base);
    names.add(base.replace(/\.(exe|cmd|bat|ps1|com)$/, ""));
  }
  return [...names];
}

interface WrapperDef {
  shortVal: string;
  shortBool: string;
  longVal?: ReadonlySet<string>;
  longBool?: ReadonlySet<string>;
  envAssign?: boolean;
  posBefore?: number;
  failShort?: string;
  failLong?: ReadonlySet<string>;
  emptyDestructive?: boolean;
}

const SIMPLE_WRAPPER: WrapperDef = {
  shortVal: "",
  shortBool: "pcfw",
  longBool: wordSet("--portability"),
};

const WRAPPERS: Readonly<Record<string, WrapperDef>> = {
  exec: { shortVal: "a", shortBool: "cl" },
  env: {
    shortVal: "uCP",
    shortBool: "i0v",
    longVal: wordSet(
      "--unset --chdir --default-signal --ignore-signal --block-signal",
    ),
    longBool: wordSet("--ignore-environment --null --debug"),
    envAssign: true,
    failShort: "S",
    failLong: wordSet("--split-string"),
  },
  xargs: {
    shortVal: "adEeILlnPs",
    shortBool: "0prtxo",
    longVal: wordSet(
      "--arg-file --delimiter --eof --replace --max-lines --max-args --max-procs --max-chars --process-slot-var",
    ),
    longBool: wordSet(
      "--null --interactive --no-run-if-empty --verbose --exit --open-tty --show-limits --version --help",
    ),
  },
  sudo: {
    shortVal: "ugChprtUDTR",
    shortBool: "AbEHkKnPSvlV",
    longVal: wordSet(
      "--user --group --close-from --host --prompt --role --type --other-user --chdir --command-timeout --chroot",
    ),
    longBool: wordSet(
      "--askpass --background --preserve-env --set-home --reset-timestamp --remove-timestamp --non-interactive --preserve-groups --stdin --validate --list --version",
    ),
    envAssign: true,
    failShort: "si",
    failLong: wordSet("--shell --login"),
  },
  timeout: {
    shortVal: "ks",
    shortBool: "v",
    longVal: wordSet("--kill-after --signal"),
    longBool: wordSet("--preserve-status --foreground --verbose"),
    posBefore: 1,
    emptyDestructive: true,
  },
  nice: { shortVal: "n", shortBool: "", longVal: wordSet("--adjustment") },
  ionice: {
    shortVal: "cnpPu",
    shortBool: "t",
    longVal: wordSet("--class --classdata"),
    longBool: wordSet("--ignore"),
  },
  stdbuf: {
    shortVal: "ioe",
    shortBool: "",
    longVal: wordSet("--input --output --error"),
    emptyDestructive: true,
  },
  nohup: SIMPLE_WRAPPER,
  time: SIMPLE_WRAPPER,
  setsid: SIMPLE_WRAPPER,
  unbuffer: SIMPLE_WRAPPER,
  eatmydata: SIMPLE_WRAPPER,
  caffeinate: SIMPLE_WRAPPER,
};

function unwrapWrapper(
  args: readonly Word[],
  def: WrapperDef,
): readonly Word[] | "destructive" {
  let i = 0;
  let posLeft = def.posBefore ?? 0;
  while (i < args.length) {
    const w = args[i];
    if (!w) break;
    if (w.posix === "--") {
      i++;
      break;
    }
    if (w.posix.startsWith("--") && w.posix.length > 2) {
      if (w.hasVar) return "destructive";
      const eq = w.posix.indexOf("=");
      const flag = eq === -1 ? w.posix : w.posix.slice(0, eq);
      if (def.failLong?.has(flag)) return "destructive";
      if (def.longBool?.has(flag) && eq === -1) {
        i++;
        continue;
      }
      if (def.longVal?.has(flag)) {
        i += eq === -1 ? 2 : 1;
        continue;
      }
      return "destructive";
    }
    if (w.posix.startsWith("-") && w.posix.length > 1) {
      if (w.hasVar) return "destructive";
      let takeNext = false;
      for (let j = 1; j < w.posix.length; j++) {
        const ch = w.posix[j];
        if (!ch) break;
        if (def.failShort?.includes(ch)) return "destructive";
        if (def.shortVal.includes(ch)) {
          if (j === w.posix.length - 1) takeNext = true;
          break;
        }
        if (def.shortBool.includes(ch)) continue;
        return "destructive";
      }
      i += takeNext ? 2 : 1;
      continue;
    }
    if (def.envAssign && w.isAssign) {
      i++;
      continue;
    }
    if (posLeft > 0) {
      posLeft--;
      i++;
      continue;
    }
    break;
  }
  return args.slice(i);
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

function classifyGit(args: readonly Word[]): "exec" | "destructive" {
  let i = 0;
  while (i < args.length) {
    const w = args[i];
    if (!w) break;
    if (!w.posix.startsWith("-") || w.posix === "-") break;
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
  if (subName === "reset") {
    return tail.some(
      (a) => a.hasVar || a.posix === "--hard" || a.posix === "--merge",
    )
      ? "destructive"
      : "exec";
  }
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
  if (subName === "checkout") {
    return tail.some(
      (a) =>
        a.hasVar ||
        a.posix === "--" ||
        a.posix === "-f" ||
        a.posix === "--force",
    )
      ? "destructive"
      : "exec";
  }
  if (subName === "stash") {
    const action = tail[0];
    if (
      action &&
      (action.hasVar || action.posix === "drop" || action.posix === "clear")
    ) {
      return "destructive";
    }
  }
  return "exec";
}

function classifyFind(
  args: readonly Word[],
  dialect: Dialect,
  depth: number,
): "exec" | "destructive" {
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if (!w) continue;
    if (w.hasVar || w.posix === "-delete") return "destructive";
    if (
      w.posix === "-exec" ||
      w.posix === "-execdir" ||
      w.posix === "-ok" ||
      w.posix === "-okdir"
    ) {
      const inner: Word[] = [];
      let j = i + 1;
      let terminated = false;
      while (j < args.length) {
        const cur = args[j];
        if (!cur) break;
        if (cur.posix === ";" || cur.posix === "+") {
          terminated = true;
          break;
        }
        inner.push(cur);
        j++;
      }
      if (!terminated || inner.length === 0) return "destructive";
      if (classifySimpleCommand(inner, dialect, depth + 1) === "destructive") {
        return "destructive";
      }
      i = j;
    }
  }
  return "exec";
}

function classifyTee(args: readonly Word[]): "exec" | "destructive" {
  let append = false;
  let endFlags = false;
  const targets: Word[] = [];
  for (const w of args) {
    if (!endFlags && w.posix === "--") {
      endFlags = true;
      continue;
    }
    if (!endFlags && w.posix.startsWith("-") && w.posix.length > 1) {
      if (w.hasVar) return "destructive";
      if (
        w.posix === "--append" ||
        (!w.posix.startsWith("--") && w.posix.includes("a"))
      ) {
        append = true;
      }
      continue;
    }
    targets.push(w);
  }
  if (append || targets.length === 0) return "exec";
  return targets.some(
    (t) => t.hasVar || (t.posix !== "/dev/null" && t.raw !== "/dev/null"),
  )
    ? "destructive"
    : "exec";
}

/** Scans a single short-flag cluster (e.g. `-pi.bak`) for any `danger` flag before `valFlags`. */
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

function classifyByName(
  name: string,
  rest: readonly Word[],
  dialect: Dialect,
  depth: number,
): "exec" | "destructive" {
  if (DIRECT_DESTRUCTIVE.has(name) || name.startsWith("mkfs."))
    return "destructive";
  if (dialect === "powershell" && PS_UNSUPPORTED_KW.has(name))
    return "destructive";
  if (dialect === "cmd" && CMD_UNSUPPORTED_KW.has(name)) return "destructive";
  if (name === "alias") {
    return rest.some((w) => w.hasVar || w.posix.includes("="))
      ? "destructive"
      : "exec";
  }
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
        const ch = w.posix[j];
        if (ch === "v" || ch === "V") queryOnly = true;
        else if (ch !== "p") return "destructive";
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
  const wrapper =
    name === "doas" || name === "pkexec" || name === "run0"
      ? WRAPPERS.sudo
      : WRAPPERS[name];
  if (wrapper) {
    const inner = unwrapWrapper(rest, wrapper);
    if (inner === "destructive") return "destructive";
    if (inner.length === 0)
      return wrapper.emptyDestructive ? "destructive" : "exec";
    return classifySimpleCommand(inner, dialect, depth + 1);
  }
  if (name === "find") return classifyFind(rest, dialect, depth);
  if (name === "git") return classifyGit(rest);
  if (name === "tee") return classifyTee(rest);
  if (name === "gio") {
    const sub = rest[0];
    return sub &&
      (sub.hasVar || sub.posix === "trash" || sub.posix === "remove")
      ? "destructive"
      : "exec";
  }
  if (name === "ln") {
    for (const w of rest) {
      if (w.posix === "--") break;
      if (w.hasVar && w.posix.startsWith("-")) return "destructive";
      if (w.posix === "--force" || shortClusterHas(w.posix, "f", "Sbt"))
        return "destructive";
    }
    return "exec";
  }
  if (name === "rsync") {
    for (const w of rest) {
      if (w.posix === "--") break;
      if (w.hasVar && w.posix.startsWith("-")) return "destructive";
      if (
        w.posix === "--delete" ||
        w.posix.startsWith("--delete-") ||
        w.posix === "--remove-source-files"
      ) {
        return "destructive";
      }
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

  for (const w of rest) {
    if (w.posix === "--") break;
    const p = w.posix;
    if (w.hasVar && p.startsWith("-")) return "destructive";
    if (isPython && shortClusterHas(p, "c", "WXmQ")) return "destructive";
    if (
      isJs &&
      (p === "-e" ||
        p === "-p" ||
        p === "--eval" ||
        p.startsWith("--eval=") ||
        p === "--print" ||
        p.startsWith("--print="))
    ) {
      return "destructive";
    }
    if (isPerl && shortClusterHas(p, "eEi", "IMmdVxC0Fl")) return "destructive";
    if (isRuby && shortClusterHas(p, "e", "ICrFK")) return "destructive";
    if (isPhp && shortClusterHas(p, "r", "cdzfBREF")) return "destructive";
    if (
      isSed &&
      (p === "--in-place" ||
        p.startsWith("--in-place=") ||
        shortClusterHas(p, "i", "ef"))
    ) {
      return "destructive";
    }
    if (!p.startsWith("-") || p === "-") break;
  }
  return "exec";
}

function classifySimpleCommand(
  words: readonly Word[],
  dialect: Dialect,
  depth = 0,
): "exec" | "destructive" {
  if (depth > 16) return "destructive";

  let start = 0;
  if (dialect === "posix") {
    while (start < words.length) {
      const w = words[start];
      if (!w || w.quoted || !POSIX_PREFIX_KW.has(w.posix)) break;
      start++;
    }
    const first = words[start];
    if (!first) return "exec";
    if (!first.quoted) {
      if (POSIX_FAIL_KW.has(first.posix)) return "destructive";
      if (POSIX_CLOSE_KW.has(first.posix)) {
        return start + 1 === words.length ? "exec" : "destructive";
      }
      if (first.posix === "for") {
        const ident = words[start + 1];
        const maybeIn = words[start + 2];
        if (
          !ident ||
          ident.quoted ||
          !IDENT_RE.test(ident.posix) ||
          (maybeIn && (maybeIn.quoted || maybeIn.posix !== "in"))
        ) {
          return "destructive";
        }
        return "exec";
      }
    }
    while (start < words.length && words[start]?.isAssign) start++;
  }

  const cmd = words[start];
  if (!cmd) return "exec";
  if (cmd.posix === "" || cmd.hasVar || cmd.hasGlob || cmd.hasBrace)
    return "destructive";

  const names = commandNames(cmd);
  if (names.length === 0) return "destructive";
  const rest = words.slice(start + 1);

  if (
    rest.length === 1 &&
    !rest[0]?.hasVar &&
    (rest[0]?.posix === "--help" || rest[0]?.posix === "--version") &&
    !names.some((n) => NO_HELP_SHORTCUT.has(n))
  ) {
    return "exec";
  }

  for (const name of names) {
    if (classifyByName(name, rest, dialect, depth) === "destructive")
      return "destructive";
  }
  return "exec";
}

/**
 * Classifies a shell command line conservatively as `"exec"` or `"destructive"` (OB-90).
 * Anything outside the dialect's grammar, obfuscated, or potentially file-destroying
 * fails closed to `"destructive"`.
 */
export function classifyShellCommand(
  command: string,
  options?: { shell?: string },
): "exec" | "destructive" {
  if (
    command.length > MAX_COMMAND_CHARS ||
    SUSPICIOUS_CHARS.test(command) ||
    BARE_CR.test(command) ||
    command.trim() === ""
  ) {
    return "destructive";
  }

  const dialect = normalizeDialect(options?.shell);
  const tokens = lexCommand(command, dialect);
  if (!tokens) return "destructive";

  let parenDepth = 0;
  let braceDepth = 0;
  let currentWords: Word[] = [];
  let hasContentBeforeOp = false;
  let expectingCmdAfterBinaryOp = false;

  const flush = (): "exec" | "destructive" => {
    if (currentWords.length === 0) return "exec";
    const words = currentWords;
    currentWords = [];
    return classifySimpleCommand(words, dialect, 0);
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) break;

    if (tok.kind === "redir") {
      const target = tokens[i + 1];
      if (target?.kind !== "word") return "destructive";
      if (isDestructiveRedirect(tok.op, target.word, dialect))
        return "destructive";
      hasContentBeforeOp = true;
      expectingCmdAfterBinaryOp = false;
      i++;
      continue;
    }

    if (tok.kind === "sep") {
      if (tok.op === "(") {
        if (currentWords.length > 0) return "destructive";
        parenDepth++;
        hasContentBeforeOp = false;
        continue;
      }
      if (tok.op === ")") {
        if (expectingCmdAfterBinaryOp || parenDepth === 0) return "destructive";
        if (flush() === "destructive") return "destructive";
        parenDepth--;
        hasContentBeforeOp = true;
        continue;
      }
      if (
        tok.op === "&&" ||
        tok.op === "||" ||
        tok.op === "|" ||
        tok.op === "|&"
      ) {
        if (!hasContentBeforeOp || flush() === "destructive")
          return "destructive";
        hasContentBeforeOp = false;
        expectingCmdAfterBinaryOp = true;
        continue;
      }
      if (tok.op === "&") {
        if (!hasContentBeforeOp || flush() === "destructive")
          return "destructive";
        hasContentBeforeOp = false;
        expectingCmdAfterBinaryOp = false;
        continue;
      }
      if (tok.op === ";" && expectingCmdAfterBinaryOp) return "destructive";
      if (flush() === "destructive") return "destructive";
      hasContentBeforeOp = false;
      if (tok.op === ";") expectingCmdAfterBinaryOp = false;
      continue;
    }

    if (dialect === "posix" && currentWords.length === 0 && !tok.word.quoted) {
      if (tok.word.posix === "{") {
        braceDepth++;
        hasContentBeforeOp = false;
        expectingCmdAfterBinaryOp = false;
        continue;
      }
      if (tok.word.posix === "}") {
        if (braceDepth === 0 || expectingCmdAfterBinaryOp) return "destructive";
        braceDepth--;
        hasContentBeforeOp = true;
        continue;
      }
    }

    currentWords.push(tok.word);
    hasContentBeforeOp = true;
    expectingCmdAfterBinaryOp = false;
  }

  if (parenDepth !== 0 || braceDepth !== 0 || expectingCmdAfterBinaryOp)
    return "destructive";
  return flush();
}

/**
 * Classifies a direct argv invocation (no shell interpretation: `app_open` command or
 * validated `card_git` args before Hub adds fixed `-c` flags).
 */
export function classifyShellArgv(
  argv: readonly string[],
): "exec" | "destructive" {
  if (argv.length === 0) return "destructive";
  const words: Word[] = argv.map((arg) => ({
    posix: arg,
    raw: arg,
    hasVar: false,
    hasGlob: false,
    hasBrace: false,
    quoted: true,
    isAssign: false,
  }));
  return classifySimpleCommand(words, "posix", 0);
}

/** Submitted terminal line state from `terminal-lines.ts`, when available. */
export interface TerminalCommandInput {
  submitted: boolean;
  line: string;
  reliable: boolean;
}

function isTerminalSubmission(args: Record<string, unknown>): boolean {
  const text = typeof args.text === "string" ? args.text : "";
  const keys = Array.isArray(args.keys) ? args.keys : [];
  return text.includes("\r") || text.includes("\n") || keys.includes("enter");
}

/**
 * Effective risk of a tool call on the Hub (OB-90). Never lowers `baseRisk`; elevates
 * destructive shell/terminal/app commands to `"destructive"` and fails closed on
 * malformed command arguments.
 */
export function effectiveCommandRisk(
  call: { tool: string; args: Record<string, unknown> },
  baseRisk: Risk,
  terminal?: TerminalCommandInput,
): Risk {
  if (baseRisk === "destructive") return "destructive";
  switch (call.tool) {
    case "shell": {
      const command = call.args.command;
      if (typeof command !== "string" || command.trim() === "")
        return "destructive";
      const shell =
        typeof call.args.shell === "string" ? call.args.shell : undefined;
      // With no shell named the node picks one by its own OS (PowerShell on Windows, a
      // POSIX shell elsewhere), which the Hub doesn't know: the stricter of both readings
      // (Sol's re-check of #558).
      const destructive =
        shell !== undefined
          ? classifyShellCommand(command, { shell }) === "destructive"
          : classifyShellCommand(command) === "destructive" ||
            classifyShellCommand(command, { shell: "powershell" }) ===
              "destructive";
      return destructive ? "destructive" : baseRisk;
    }
    case "terminal_open": {
      const command = call.args.command;
      if (command === undefined) return baseRisk;
      if (typeof command !== "string") return "destructive";
      if (command.trim() === "") return baseRisk;
      return classifyShellCommand(command) === "destructive"
        ? "destructive"
        : baseRisk;
    }
    case "terminal_send": {
      if (call.args.text !== undefined && typeof call.args.text !== "string") {
        return "destructive";
      }
      if (terminal !== undefined) {
        if (!terminal.submitted) return baseRisk;
        if (!terminal.reliable) return "destructive";
        if (terminal.line.trim() === "") return baseRisk;
        return classifyShellCommand(terminal.line) === "destructive"
          ? "destructive"
          : baseRisk;
      }
      if (!isTerminalSubmission(call.args)) return baseRisk;
      const text = typeof call.args.text === "string" ? call.args.text : "";
      const stripped = text.replace(/[\r\n]+/g, "\n").trim();
      if (stripped === "") return baseRisk;
      return classifyShellCommand(stripped) === "destructive"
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
      ) {
        return "destructive";
      }
      return classifyShellArgv(argv) === "destructive"
        ? "destructive"
        : baseRisk;
    }
    default:
      return baseRisk;
  }
}
