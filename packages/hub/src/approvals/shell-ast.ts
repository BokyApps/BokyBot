/**
 * Shared shell lexer, wrapper tables, and command-position unwrappers for
 * `shell-risk.ts` (OB-90) and `privileged.ts` (SB-05).
 */

export type Dialect = "posix" | "powershell" | "cmd";

export interface ShellWord {
  posix: string;
  raw: string;
  hasVar: boolean;
  hasGlob: boolean;
  hasBrace: boolean;
  quoted: boolean;
  isAssign: boolean;
  substitutions: string[];
}

export type ShellToken =
  | { kind: "word"; word: ShellWord }
  | { kind: "sep"; op: string }
  | { kind: "redir"; op: string };

export const wordSet = (s: string): ReadonlySet<string> =>
  new Set(s.trim().split(/\s+/));

export const HELPERS: ReadonlySet<string> = new Set([
  "sudo",
  "doas",
  "pkexec",
  "su",
  "run0",
]);
export const POSIX_SHELLS = wordSet("sh bash zsh dash ash ksh mksh");
export const ALL_SHELLS = wordSet(
  "sh bash zsh dash ash ksh mksh csh tcsh fish",
);
export const POWERSHELLS = wordSet("pwsh powershell");
export const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface WrapperDef {
  shortVal: string;
  shortBool: string;
  longVal?: ReadonlySet<string>;
  longBool?: ReadonlySet<string>;
  envAssign?: boolean;
  posBefore?: number;
  failShort?: string;
  failLong?: ReadonlySet<string>;
  emptyDestructive?: boolean;
  splitString?: boolean;
}

const SIMPLE: WrapperDef = {
  shortVal: "",
  shortBool: "pcfw",
  longBool: wordSet("--portability"),
};

export const WRAPPERS: Readonly<Record<string, WrapperDef>> = {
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
    splitString: true,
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
  nohup: SIMPLE,
  time: SIMPLE,
  setsid: SIMPLE,
  unbuffer: SIMPLE,
  eatmydata: SIMPLE,
  caffeinate: SIMPLE,
  command: { shortVal: "", shortBool: "pvV" },
  builtin: { shortVal: "", shortBool: "" },
  watch: { shortVal: "n", shortBool: "", longVal: wordSet("--interval") },
};

const isBlank = (ch: string): boolean => ch === " " || ch === "\t";
const isVarStart = (ch: string): boolean => /[A-Za-z_0-9{@*#?$!-]/.test(ch);

export function normalizeDialect(shell?: string): Dialect {
  const s = shell?.toLowerCase().replace(/\.exe$/, "");
  if (s === "cmd") return "cmd";
  if (s === "powershell" || s === "pwsh") return "powershell";
  return "posix";
}

function readRedirectOp(
  command: string,
  i: number,
  strict: boolean,
): { op: string; next: number } | null {
  const ch = command[i];
  const next = command[i + 1];
  const third = command[i + 2];
  if (ch === ">") {
    if (next === "(") return null;
    if (next === ">")
      return third === "|"
        ? { op: ">>|", next: i + 3 }
        : { op: ">>", next: i + 2 };
    if (next === "|" || next === "&") return { op: `>${next}`, next: i + 2 };
    return { op: ">", next: i + 1 };
  }
  if (ch === "<") {
    if (next === "(" || next === "#") return null;
    if (next === "<")
      return third === "<"
        ? { op: "<<<", next: i + 3 }
        : strict
          ? null
          : { op: "<<", next: i + 2 };
    if (next === "&" || next === ">") return { op: `<${next}`, next: i + 2 };
    return { op: "<", next: i + 1 };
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

function consumeBalancedParens(command: string, openIdx: number): number {
  let depth = 1;
  let i = openIdx + 1;
  let inSingle = false;
  let inDouble = false;
  while (i < command.length && depth > 0) {
    const ch = command[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (inDouble) {
      if (ch === "\\") i++;
      else if (ch === '"') inDouble = false;
    } else if (ch === "\\") {
      i++;
    } else if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    i++;
  }
  return i;
}

function consumeBackticks(command: string, openIdx: number): number {
  let i = openIdx + 1;
  while (i < command.length) {
    if (command[i] === "\\") i += 2;
    else if (command[i] === "`") return i + 1;
    else i++;
  }
  return i;
}

function readPermissiveSub(
  command: string,
  i: number,
): { payload: string; next: number } | null {
  const c = command[i];
  if (c === "$" && command[i + 1] === "(") {
    const end = consumeBalancedParens(command, i + 1);
    return {
      payload: command.slice(i + 2, Math.max(i + 2, end - 1)),
      next: end,
    };
  }
  if (c === "`") {
    const end = consumeBackticks(command, i);
    return {
      payload: command.slice(
        i + 1,
        Math.max(i + 1, end - (command[end - 1] === "`" ? 1 : 0)),
      ),
      next: end,
    };
  }
  return null;
}

function skipRedirectTarget(command: string, start: number): number {
  let i = start;
  while (i < command.length && isBlank(command[i] ?? "")) i++;
  while (i < command.length && !" \t\n\r;|&()<>".includes(command[i] ?? "")) {
    const c = command[i];
    if (c === "'" || c === '"') {
      i++;
      while (i < command.length && command[i] !== c) {
        if (c === '"' && command[i] === "\\") i++;
        i++;
      }
      if (i < command.length) i++;
    } else i += c === "\\" ? 2 : 1;
  }
  return i;
}

/** Shared dialect-aware lexer (`strict: true` fails closed; `strict: false` captures substitutions). */
export function lexShell(
  command: string,
  dialect: Dialect,
  strict: boolean,
): ShellToken[] | null {
  const tokens: ShellToken[] = [];
  const len = command.length;
  const wordStop =
    dialect === "posix"
      ? "\n\r;|&()"
      : dialect === "powershell"
        ? "\n\r;|&"
        : "\n\r|&";
  const failChars = !strict
    ? ""
    : dialect === "powershell"
      ? "`{}()"
      : dialect === "cmd"
        ? "`()"
        : "`";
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
        strict &&
        dialect === "posix" &&
        (command[i + 1] === ";" || command[i + 1] === "&")
      )
        return null;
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
      const op =
        next === "|" ? "||" : dialect === "posix" && next === "&" ? "|&" : "|";
      tokens.push({ kind: "sep", op });
      i += op.length;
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
        if (strict) {
          tokens.push({ kind: "redir", op });
          i += op.length;
        } else i = skipRedirectTarget(command, i + op.length);
      } else if (strict && dialect === "powershell") return null;
      else {
        tokens.push({ kind: "sep", op: "&" });
        i++;
      }
      continue;
    }
    if (!strict && (ch === "<" || ch === ">") && command[i + 1] === "(") {
      const end = consumeBalancedParens(command, i + 1);
      tokens.push({
        kind: "word",
        word: {
          posix: "",
          raw: "",
          hasVar: false,
          hasGlob: false,
          hasBrace: false,
          quoted: true,
          isAssign: false,
          substitutions: [command.slice(i + 2, Math.max(i + 2, end - 1))],
        },
      });
      i = end;
      continue;
    }
    if (ch === ">" || ch === "<") {
      const redir = readRedirectOp(command, i, strict);
      if (!redir) return null;
      if (strict) {
        tokens.push({ kind: "redir", op: redir.op });
        i = redir.next;
      } else i = skipRedirectTarget(command, redir.next);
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
    let sawQuoteOrSub = false;
    let pureFd = true;
    let produced = false;
    const substitutions: string[] = [];

    while (i < len) {
      const c = command[i];
      if (
        c === undefined ||
        isBlank(c) ||
        wordStop.includes(c) ||
        (!strict && (c === "<" || c === ">"))
      )
        break;
      if (failChars.includes(c)) return null;
      if (c === ">" || c === "<") {
        const fdOk =
          produced &&
          pureFd &&
          (/^[0-9]+$/.test(posix) ||
            (dialect === "powershell" && posix === "*"));
        if (fdOk) {
          const redir = readRedirectOp(command, i, strict);
          if (!redir) return null;
          tokens.push({ kind: "redir", op: `${posix}${redir.op}` });
          i = redir.next;
          produced = false;
        }
        break;
      }
      if (!strict) {
        const sub = readPermissiveSub(command, i);
        if (sub) {
          sawQuoteOrSub = true;
          produced = true;
          substitutions.push(sub.payload);
          i = sub.next;
          continue;
        }
      }
      if (
        (dialect === "posix" && c === "\\") ||
        (dialect === "cmd" && c === "^")
      ) {
        const next = command[i + 1];
        if (next === undefined) {
          if (strict) return null;
          raw += "\\";
          produced = true;
          i++;
          break;
        }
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
        sawQuoteOrSub = true;
        pureFd = false;
        produced = true;
        i += 2;
        continue;
      }
      if (c === "'" && dialect !== "cmd") {
        quoted = true;
        sawQuoteOrSub = true;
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
          posix += command[i] ?? "";
          raw += command[i] ?? "";
          i++;
        }
        if (strict && !closed) return null;
        continue;
      }
      if (c === '"') {
        quoted = true;
        sawQuoteOrSub = true;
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
          if (!strict) {
            const sub = readPermissiveSub(command, i);
            if (sub) {
              substitutions.push(sub.payload);
              i = sub.next;
              continue;
            }
          }
          if (dialect === "posix" && dc === "\\") {
            const next = command[i + 1];
            if (next === undefined) {
              if (strict) return null;
              break;
            }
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
            strict &&
            dialect !== "cmd" &&
            (dc === "`" || (dc === "$" && command[i + 1] === "("))
          )
            return null;
          if (strict && dialect === "posix" && dc === "$") {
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
          )
            hasVar = true;
          posix += dc;
          raw += dc;
          i++;
        }
        if (strict && !closed) return null;
        continue;
      }
      if (strict && dialect === "posix" && c === "$") {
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
          !sawQuoteOrSub &&
          !hasVar &&
          !hasGlob &&
          !hasBrace &&
          IDENT_RE.test(posix)
        )
          isAssign = true;
      }
      if (
        (dialect === "powershell" && c === "$") ||
        (dialect === "cmd" && (c === "%" || c === "!"))
      )
        hasVar = true;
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
        word: {
          posix,
          raw,
          hasVar,
          hasGlob,
          hasBrace,
          quoted,
          isAssign,
          substitutions,
        },
      });
    }
  }
  return tokens;
}

export function commandNames(
  word: ShellWord,
  opts: { stripPosixExts?: boolean; expandBraces?: boolean } = {},
): string[] {
  const out = new Set<string>();
  const extRe = opts.stripPosixExts
    ? /\.(exe|cmd|bat|ps1|com)$/
    : /\.(exe|cmd|bat)$/;
  const add = (text: string) => {
    const base = (text.split(/[/\\]/).at(-1) ?? text).toLowerCase();
    if (!base) return;
    out.add(base);
    out.add(base.replace(extRe, ""));
  };
  for (const text of [word.posix, word.raw]) {
    if (!text) continue;
    if (
      opts.expandBraces &&
      !word.quoted &&
      text.startsWith("{") &&
      text.endsWith("}")
    ) {
      for (const part of text.slice(1, -1).split(",")) add(part);
    }
    add(text);
  }
  return [...out];
}

export function unwrapWrapper(
  args: readonly ShellWord[],
  def: WrapperDef,
  strict: true,
): readonly ShellWord[] | "fail";
export function unwrapWrapper(
  args: readonly ShellWord[],
  def: WrapperDef,
  strict: false,
): { inner: readonly ShellWord[]; extraScripts: string[] };
export function unwrapWrapper(
  args: readonly ShellWord[],
  def: WrapperDef,
  strict: boolean,
):
  | readonly ShellWord[]
  | "fail"
  | { inner: readonly ShellWord[]; extraScripts: string[] } {
  let i = 0;
  let posLeft = def.posBefore ?? 0;
  const extraScripts: string[] = [];

  while (i < args.length) {
    const w = args[i];
    if (!w) break;
    if (w.posix === "--") {
      i++;
      break;
    }
    if (!strict && def.splitString) {
      if (w.posix === "-S" || w.posix === "--split-string") {
        const next = args[i + 1];
        if (next) extraScripts.push(next.posix);
        i += 2;
        continue;
      }
      if (w.posix.startsWith("-S") && w.posix.length > 2) {
        extraScripts.push(w.posix.slice(2));
        i++;
        continue;
      }
      if (w.posix.startsWith("--split-string=")) {
        extraScripts.push(w.posix.slice("--split-string=".length));
        i++;
        continue;
      }
    }
    if (w.posix.startsWith("--") && w.posix.length > 2) {
      if (strict && w.hasVar) return "fail";
      const eq = w.posix.indexOf("=");
      const flag = eq === -1 ? w.posix : w.posix.slice(0, eq);
      if (strict && def.failLong?.has(flag)) return "fail";
      if (def.longVal?.has(flag)) {
        i += eq === -1 ? 2 : 1;
        continue;
      }
      if (!strict || (def.longBool?.has(flag) && eq === -1)) {
        i++;
        continue;
      }
      return "fail";
    }
    if (w.posix.startsWith("-") && w.posix.length > 1) {
      if (strict && w.hasVar) return "fail";
      let takeNext = false;
      for (let j = 1; j < w.posix.length; j++) {
        const ch = w.posix[j];
        if (!ch) break;
        if (strict && def.failShort?.includes(ch)) return "fail";
        if (def.shortVal.includes(ch)) {
          if (j === w.posix.length - 1) takeNext = true;
          break;
        }
        if (!strict || def.shortBool.includes(ch)) continue;
        return "fail";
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
  const inner = args.slice(i);
  return strict ? inner : { inner, extraScripts };
}

export function extractFindExecs(
  args: readonly ShellWord[],
): { words: ShellWord[]; terminated: boolean }[] {
  const out: { words: ShellWord[]; terminated: boolean }[] = [];
  for (let i = 0; i < args.length; i++) {
    const p = args[i]?.posix;
    if (p === "-exec" || p === "-execdir" || p === "-ok" || p === "-okdir") {
      const words: ShellWord[] = [];
      let j = i + 1;
      let terminated = false;
      while (j < args.length) {
        const cur = args[j];
        if (!cur) break;
        if (cur.posix === ";" || cur.posix === "+") {
          terminated = true;
          break;
        }
        words.push(cur);
        j++;
      }
      out.push({ words, terminated });
      i = j;
    }
  }
  return out;
}

/** Splits `--` and leading `-...` option words from positional targets. */
export function splitFlaggedArgs(args: readonly ShellWord[]): {
  flags: ShellWord[];
  targets: ShellWord[];
} {
  const flags: ShellWord[] = [];
  const targets: ShellWord[] = [];
  let endFlags = false;
  for (const w of args) {
    if (!endFlags && w.posix === "--") {
      endFlags = true;
      continue;
    }
    if (!endFlags && w.posix.startsWith("-") && w.posix.length > 1)
      flags.push(w);
    else targets.push(w);
  }
  return { flags, targets };
}

const PRIV_PREFIX_KEYWORDS = wordSet(
  "! if then elif else do while until time coproc {",
);

/** Walks command positions (handling wrappers, `find -exec`, subshells, `$(...)`) for a root helper. */
export function checkPrivilegedWords(
  words: readonly ShellWord[],
  depth = 0,
): string | null {
  if (depth > 12 || words.length === 0) return null;
  for (const w of words) {
    for (const sub of w.substitutions) {
      const found = scanPrivilegedCommand(sub, depth + 1);
      if (found) return found;
    }
  }
  let idx = 0;
  while (idx < words.length) {
    const w = words[idx];
    if (!w) return null;
    if ((!w.quoted && PRIV_PREFIX_KEYWORDS.has(w.posix)) || w.isAssign) {
      idx++;
      continue;
    }
    break;
  }
  const cmd = words[idx];
  if (!cmd) return null;
  const names = commandNames(cmd, { expandBraces: true });
  for (const name of names) {
    if (HELPERS.has(name)) return name;
  }
  const primary = names[0];
  if (!primary) return null;
  const rest = words.slice(idx + 1);
  if (primary === "busybox" && rest.length > 0) {
    return checkPrivilegedWords(rest, depth + 1);
  }
  const wrapper = WRAPPERS[primary];
  if (wrapper) {
    const { inner, extraScripts } = unwrapWrapper(rest, wrapper, false);
    for (const script of extraScripts) {
      const hit = scanPrivilegedCommand(script, depth + 1);
      if (hit) return hit;
    }
    return checkPrivilegedWords(inner, depth + 1);
  }
  if (primary === "find") {
    for (const exec of extractFindExecs(rest)) {
      const hit = checkPrivilegedWords(exec.words, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (ALL_SHELLS.has(primary)) {
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (!arg || arg.posix === "--") break;
      if (
        arg.posix === "-c" ||
        (arg.posix.startsWith("-") &&
          !arg.posix.startsWith("--") &&
          arg.posix.includes("c"))
      ) {
        const script = rest[i + 1];
        return script ? scanPrivilegedCommand(script.posix, depth + 1) : null;
      }
      if (arg.posix === "-o" || arg.posix === "+o") i++;
      else if (!arg.posix.startsWith("-")) break;
    }
    return null;
  }
  if (POWERSHELLS.has(primary)) {
    for (let i = 0; i < rest.length; i++) {
      const lower = rest[i]?.posix.toLowerCase();
      if (lower === "-c" || lower === "-command") {
        const script = rest[i + 1];
        return script ? scanPrivilegedCommand(script.posix, depth + 1) : null;
      }
    }
    return null;
  }
  if (primary === "cmd") {
    for (let i = 0; i < rest.length; i++) {
      const lower = rest[i]?.raw.toLowerCase();
      if (lower === "/c" || lower === "/k") {
        return scanPrivilegedCommand(
          rest
            .slice(i + 1)
            .map((w) => w.raw)
            .join(" "),
          depth + 1,
        );
      }
    }
  }
  return null;
}

export function scanPrivilegedCommand(
  command: string,
  depth = 0,
): string | null {
  if (depth > 12 || !command) return null;
  const tokens = lexShell(command, "posix", false);
  if (!tokens) return null;
  let segment: ShellWord[] = [];
  for (const tok of tokens) {
    if (tok.kind === "sep") {
      if (segment.length > 0) {
        const hit = checkPrivilegedWords(segment, depth);
        if (hit) return hit;
        segment = [];
      }
    } else if (tok.kind === "word") {
      segment.push(tok.word);
    }
  }
  return segment.length > 0 ? checkPrivilegedWords(segment, depth) : null;
}
