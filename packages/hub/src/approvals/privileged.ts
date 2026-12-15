/**
 * SB-05: the `privileged` risk. A command that asks for root on the host — `sudo`, `doas`,
 * `pkexec`, `su`, `run0` — is a different risk from the `exec` it rides in: it runs as root,
 * whatever the node's own user may do (T4.25).
 *
 * Helpers are matched strictly in **command position** (including after shell separators,
 * subshells, `$(...)`/backtick command substitutions, `<(...)`/`>(...)` process substitutions,
 * leading environment variable assignments, wrapper commands like `env`/`timeout`/`nice`/
 * `nohup`/`xargs`/`command`/`exec`, `find -exec`, and nested `sh -c`/`bash -lc` script strings),
 * so mentioning a helper as an ordinary argument (`echo sudo`, `grep sudo /var/log/auth.log`,
 * `git commit -m "fix sudo"`) never causes false-positive privilege prompts.
 */

/**
 * The helpers that ask for root on the host (SB-05, T4.25). `run0` is systemd's own
 * `sudo` (systemd 256), so it is the same risk under another name. Exported for the
 * terminal-line tracker, which recognises a tab completion of a helper's prefix.
 */
export const HELPERS: ReadonlySet<string> = new Set([
  "sudo",
  "doas",
  "pkexec",
  "su",
  "run0",
]);

const PREFIX_KEYWORDS = new Set([
  "!",
  "if",
  "then",
  "elif",
  "else",
  "do",
  "while",
  "until",
  "time",
  "coproc",
  "{",
]);

const NESTED_SHELLS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ash",
  "ksh",
  "mksh",
  "csh",
  "tcsh",
  "fish",
]);

const POWERSHELLS = new Set(["pwsh", "powershell"]);

interface WrapperSpec {
  shortVal: string;
  longVal?: ReadonlySet<string>;
  envAssign?: boolean;
  posBefore?: number;
  splitString?: boolean;
}

const SIMPLE_WRAPPER: WrapperSpec = { shortVal: "" };

const WRAPPERS: Readonly<Record<string, WrapperSpec>> = {
  env: {
    shortVal: "uCP",
    longVal: new Set([
      "--unset",
      "--chdir",
      "--default-signal",
      "--ignore-signal",
      "--block-signal",
    ]),
    envAssign: true,
    splitString: true,
  },
  command: SIMPLE_WRAPPER,
  builtin: SIMPLE_WRAPPER,
  exec: { shortVal: "a" },
  nohup: SIMPLE_WRAPPER,
  setsid: SIMPLE_WRAPPER,
  unbuffer: SIMPLE_WRAPPER,
  eatmydata: SIMPLE_WRAPPER,
  caffeinate: SIMPLE_WRAPPER,
  nice: { shortVal: "n", longVal: new Set(["--adjustment"]) },
  ionice: { shortVal: "cnpPu", longVal: new Set(["--class", "--classdata"]) },
  stdbuf: {
    shortVal: "ioe",
    longVal: new Set(["--input", "--output", "--error"]),
  },
  timeout: {
    shortVal: "ks",
    longVal: new Set(["--kill-after", "--signal"]),
    posBefore: 1,
  },
  xargs: {
    shortVal: "adEeILlnPs",
    longVal: new Set([
      "--arg-file",
      "--delimiter",
      "--eof",
      "--replace",
      "--max-lines",
      "--max-args",
      "--max-procs",
      "--max-chars",
      "--process-slot-var",
    ]),
  },
  watch: {
    shortVal: "n",
    longVal: new Set(["--interval"]),
  },
};

const IDENT_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

interface PrivWord {
  posix: string;
  raw: string;
  quoted: boolean;
  isAssign: boolean;
  substitutions: string[];
}

type PrivToken = { kind: "word"; word: PrivWord } | { kind: "sep" };

function consumeBalancedParens(command: string, openIdx: number): number {
  let depth = 1;
  let i = openIdx + 1;
  let inSingle = false;
  let inDouble = false;
  while (i < command.length && depth > 0) {
    const ch = command[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      i++;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      i++;
      continue;
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      i++;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    i++;
  }
  return i;
}

function consumeBackticks(command: string, openIdx: number): number {
  let i = openIdx + 1;
  while (i < command.length) {
    const ch = command[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") return i + 1;
    i++;
  }
  return i;
}

function tokenizePrivileged(command: string): PrivToken[] {
  const tokens: PrivToken[] = [];
  const len = command.length;
  let i = 0;

  while (i < len) {
    const ch = command[i];
    if (ch === undefined) break;
    if (ch === " " || ch === "\t") {
      i++;
      continue;
    }
    if (ch === "\n" || ch === "\r" || ch === ";" || ch === "(" || ch === ")") {
      tokens.push({ kind: "sep" });
      i++;
      continue;
    }
    if (ch === "#") {
      while (i < len && command[i] !== "\n" && command[i] !== "\r") i++;
      continue;
    }
    if (ch === "|" || ch === "&") {
      if (
        (ch === "|" && (command[i + 1] === "|" || command[i + 1] === "&")) ||
        (ch === "&" && command[i + 1] === "&")
      ) {
        tokens.push({ kind: "sep" });
        i += 2;
        continue;
      }
      if (ch === "&" && command[i + 1] === ">") {
        i += command[i + 2] === ">" ? 3 : 2;
        continue;
      }
      tokens.push({ kind: "sep" });
      i++;
      continue;
    }
    if ((ch === "<" || ch === ">") && command[i + 1] === "(") {
      const end = consumeBalancedParens(command, i + 1);
      const inner = command.slice(i + 2, Math.max(i + 2, end - 1));
      tokens.push({
        kind: "word",
        word: {
          posix: "",
          raw: "",
          quoted: true,
          isAssign: false,
          substitutions: [inner],
        },
      });
      i = end;
      continue;
    }
    if (ch === "<" || ch === ">") {
      i++;
      if (command[i] === ch || command[i] === "&" || command[i] === "|") i++;
      // Skip redirection target word if immediately following (not a command position).
      while (i < len && (command[i] === " " || command[i] === "\t")) i++;
      while (i < len && !" \t\n\r;|&()<>".includes(command[i] ?? "")) {
        if (command[i] === "'" || command[i] === '"') {
          const q = command[i];
          i++;
          while (i < len && command[i] !== q) {
            if (q === '"' && command[i] === "\\") i++;
            i++;
          }
          if (i < len) i++;
        } else if (command[i] === "\\") {
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }

    let posix = "";
    let raw = "";
    let quoted = false;
    let unquotedPrefix = "";
    let sawQuoteOrSub = false;
    const substitutions: string[] = [];

    while (i < len) {
      const c = command[i];
      if (
        c === undefined ||
        c === " " ||
        c === "\t" ||
        c === "\n" ||
        c === "\r" ||
        c === ";" ||
        c === "|" ||
        c === "&" ||
        c === "(" ||
        c === ")" ||
        c === "<" ||
        c === ">"
      ) {
        break;
      }
      if (c === "$" && command[i + 1] === "(") {
        sawQuoteOrSub = true;
        const end = consumeBalancedParens(command, i + 1);
        substitutions.push(command.slice(i + 2, Math.max(i + 2, end - 1)));
        i = end;
        continue;
      }
      if (c === "`") {
        sawQuoteOrSub = true;
        const end = consumeBackticks(command, i);
        substitutions.push(
          command.slice(
            i + 1,
            Math.max(i + 1, end - (command[end - 1] === "`" ? 1 : 0)),
          ),
        );
        i = end;
        continue;
      }
      if (c === "\\") {
        const next = command[i + 1];
        if (next === undefined) {
          raw += "\\";
          i++;
          break;
        }
        quoted = true;
        sawQuoteOrSub = true;
        posix += next;
        raw += `\\${next}`;
        i += 2;
        continue;
      }
      if (c === "'") {
        quoted = true;
        sawQuoteOrSub = true;
        i++;
        while (i < len && command[i] !== "'") {
          const sc = command[i] ?? "";
          posix += sc;
          raw += sc;
          i++;
        }
        if (i < len) i++;
        continue;
      }
      if (c === '"') {
        quoted = true;
        sawQuoteOrSub = true;
        i++;
        while (i < len && command[i] !== '"') {
          const dc = command[i];
          if (dc === undefined) break;
          if (dc === "$" && command[i + 1] === "(") {
            const end = consumeBalancedParens(command, i + 1);
            substitutions.push(command.slice(i + 2, Math.max(i + 2, end - 1)));
            i = end;
            continue;
          }
          if (dc === "`") {
            const end = consumeBackticks(command, i);
            substitutions.push(
              command.slice(
                i + 1,
                Math.max(i + 1, end - (command[end - 1] === "`" ? 1 : 0)),
              ),
            );
            i = end;
            continue;
          }
          if (dc === "\\" && i + 1 < len) {
            const next = command[i + 1] ?? "";
            const keep = '"\\$`'.includes(next) ? next : `\\${next}`;
            posix += keep;
            raw += keep;
            i += 2;
            continue;
          }
          posix += dc;
          raw += dc;
          i++;
        }
        if (i < len) i++;
        continue;
      }
      if (!sawQuoteOrSub) unquotedPrefix += c;
      posix += c;
      raw += c;
      i++;
    }

    const isAssign = IDENT_ASSIGN_RE.test(unquotedPrefix);
    tokens.push({
      kind: "word",
      word: { posix, raw, quoted, isAssign, substitutions },
    });
  }

  return tokens;
}

function candidateNames(word: PrivWord): string[] {
  const out = new Set<string>();
  for (const text of [word.posix, word.raw]) {
    if (!text) continue;
    // Handle brace expansion in command position (`{sudo,id}`).
    if (!word.quoted && text.startsWith("{") && text.endsWith("}")) {
      for (const part of text.slice(1, -1).split(",")) {
        const base = (part.split(/[/\\]/).at(-1) ?? part)
          .toLowerCase()
          .replace(/\.(exe|cmd|bat)$/, "");
        if (base) out.add(base);
      }
    }
    const base = (text.split(/[/\\]/).at(-1) ?? text)
      .toLowerCase()
      .replace(/\.(exe|cmd|bat)$/, "");
    if (base) out.add(base);
  }
  return [...out];
}

function checkWords(words: readonly PrivWord[], depth: number): string | null {
  if (depth > 12 || words.length === 0) return null;

  // Always inspect any nested command/process substitutions embedded in words first.
  for (const w of words) {
    for (const sub of w.substitutions) {
      const found = scanPrivileged(sub, depth + 1);
      if (found) return found;
    }
  }

  let idx = 0;
  while (idx < words.length) {
    const w = words[idx];
    if (!w) return null;
    if (!w.quoted && PREFIX_KEYWORDS.has(w.posix)) {
      idx++;
      continue;
    }
    if (w.isAssign) {
      idx++;
      continue;
    }
    break;
  }

  const cmd = words[idx];
  if (!cmd) return null;
  const names = candidateNames(cmd);
  for (const name of names) {
    if (HELPERS.has(name)) return name;
  }

  const primary = names[0];
  if (!primary) return null;
  const rest = words.slice(idx + 1);

  if (primary === "busybox" && rest.length > 0) {
    return checkWords(rest, depth + 1);
  }

  const wrapper = WRAPPERS[primary];
  if (wrapper) {
    let i = 0;
    let posLeft = wrapper.posBefore ?? 0;
    while (i < rest.length) {
      const arg = rest[i];
      if (!arg) break;
      if (arg.posix === "--") {
        i++;
        break;
      }
      if (wrapper.splitString) {
        if (arg.posix === "-S" || arg.posix === "--split-string") {
          const val = rest[i + 1];
          if (val) {
            const hit = scanPrivileged(val.posix, depth + 1);
            if (hit) return hit;
          }
          i += 2;
          continue;
        }
        if (arg.posix.startsWith("-S") && arg.posix.length > 2) {
          const hit = scanPrivileged(arg.posix.slice(2), depth + 1);
          if (hit) return hit;
          i++;
          continue;
        }
        if (arg.posix.startsWith("--split-string=")) {
          const hit = scanPrivileged(
            arg.posix.slice("--split-string=".length),
            depth + 1,
          );
          if (hit) return hit;
          i++;
          continue;
        }
      }
      if (arg.posix.startsWith("--") && arg.posix.length > 2) {
        const eq = arg.posix.indexOf("=");
        const flag = eq === -1 ? arg.posix : arg.posix.slice(0, eq);
        if (wrapper.longVal?.has(flag) && eq === -1) {
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      if (arg.posix.startsWith("-") && arg.posix.length > 1) {
        let takesVal = false;
        for (let j = 1; j < arg.posix.length; j++) {
          const ch = arg.posix[j];
          if (ch && wrapper.shortVal.includes(ch)) {
            if (j === arg.posix.length - 1) takesVal = true;
            break;
          }
        }
        i += takesVal ? 2 : 1;
        continue;
      }
      if (wrapper.envAssign && arg.isAssign) {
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
    return checkWords(rest.slice(i), depth + 1);
  }

  if (primary === "find") {
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (!arg) continue;
      if (
        arg.posix === "-exec" ||
        arg.posix === "-execdir" ||
        arg.posix === "-ok" ||
        arg.posix === "-okdir"
      ) {
        const inner: PrivWord[] = [];
        let j = i + 1;
        while (j < rest.length) {
          const cur = rest[j];
          if (!cur || cur.posix === ";" || cur.posix === "+") break;
          inner.push(cur);
          j++;
        }
        const hit = checkWords(inner, depth + 1);
        if (hit) return hit;
        i = j;
      }
    }
    return null;
  }

  if (NESTED_SHELLS.has(primary)) {
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (!arg) break;
      if (arg.posix === "--") break;
      if (
        arg.posix === "-c" ||
        (arg.posix.startsWith("-") &&
          !arg.posix.startsWith("--") &&
          arg.posix.includes("c"))
      ) {
        const script = rest[i + 1];
        if (script) return scanPrivileged(script.posix, depth + 1);
        return null;
      }
      if (arg.posix === "-o" || arg.posix === "+o") {
        i++;
        continue;
      }
      if (!arg.posix.startsWith("-")) break;
    }
    return null;
  }

  if (POWERSHELLS.has(primary)) {
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (!arg) break;
      const lower = arg.posix.toLowerCase();
      if (lower === "-c" || lower === "-command") {
        const script = rest[i + 1];
        if (script) return scanPrivileged(script.posix, depth + 1);
        return null;
      }
    }
    return null;
  }

  if (primary === "cmd") {
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (!arg) break;
      const lower = arg.raw.toLowerCase();
      if (lower === "/c" || lower === "/k") {
        const tail = rest
          .slice(i + 1)
          .map((w) => w.raw)
          .join(" ");
        return scanPrivileged(tail, depth + 1);
      }
    }
  }

  return null;
}

function scanPrivileged(command: string, depth: number): string | null {
  if (depth > 12 || !command) return null;
  const tokens = tokenizePrivileged(command);
  let segment: PrivWord[] = [];
  for (const tok of tokens) {
    if (tok.kind === "sep") {
      if (segment.length > 0) {
        const hit = checkWords(segment, depth);
        if (hit) return hit;
        segment = [];
      }
      continue;
    }
    segment.push(tok.word);
  }
  if (segment.length > 0) {
    return checkWords(segment, depth);
  }
  return null;
}

/**
 * The root helper a command line invokes in command position, or null.
 */
export function privilegedHelper(command: string): string | null {
  return scanPrivileged(command, 0);
}

/**
 * The command line a host-running call carries, or null. `shell` and `terminal_open` run
 * a command line, `terminal_send` types one into a live terminal (RA-19), and `app_open`
 * starts an argv on the desktop (RA-20), so `sudo` in any of them asks for root. The
 * `sandbox` tool runs in a container, where `sudo` is the container's own business.
 *
 * `line` is the full line a `terminal_send` types — what was already on the session's line
 * plus this call's text (`terminal-lines.ts`) — so a command split over two sends is read
 * whole. Other tools ignore it.
 */
export function hostCommandLine(
  call: {
    tool: string;
    args: Record<string, unknown>;
  },
  line?: string,
): string | null {
  switch (call.tool) {
    case "shell":
    case "terminal_open": {
      const command = call.args.command;
      return typeof command === "string" ? command : null;
    }
    case "terminal_send": {
      if (line !== undefined) return line;
      const text = call.args.text;
      return typeof text === "string" ? text : null;
    }
    case "app_open": {
      const argv = call.args.command;
      return Array.isArray(argv) && argv.every((a) => typeof a === "string")
        ? (argv[0] ?? null)
        : null;
    }
    default:
      return null;
  }
}

/** Whether a `device_diagnostics` call asks for root-level diagnostics. */
export function isPrivilegedDiagnostics(call: {
  tool: string;
  args: Record<string, unknown>;
}): boolean {
  if (call.tool !== "device_diagnostics") return false;
  if (call.args.includeRoot === true) return true;
  if (Array.isArray(call.args.sections)) {
    return call.args.sections.some(
      (section) =>
        typeof section === "string" && section.trim().toLowerCase() === "root",
    );
  }
  return false;
}

/** Whether a call asks for root on the host (SB-05). */
export function isPrivilegedCall(
  call: {
    tool: string;
    args: Record<string, unknown>;
  },
  line?: string,
): boolean {
  if (isPrivilegedDiagnostics(call)) return true;
  if (call.tool === "app_open") {
    const argv = call.args.command;
    if (!Array.isArray(argv) || !argv.every((a) => typeof a === "string")) {
      return false;
    }
    const words: PrivWord[] = argv.map((a) => ({
      posix: a,
      raw: a,
      quoted: true,
      isAssign: false,
      substitutions: [],
    }));
    return checkWords(words, 0) !== null;
  }
  const command = hostCommandLine(call, line);
  return command !== null && privilegedHelper(command) !== null;
}

/** `text`, cut to `max` characters with an ellipsis: the card's arguments show it whole. */
const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max)}…` : text;

/**
 * The headline of a privileged card (SB-05): the exact command, where it runs, what it
 * runs with and that it wants root. The card's argument list shows the command, the
 * working directory and the environment in full; this is the one line a person reads
 * first. Each part is cut so the whole stays inside `Approval.summary`'s cap.
 */
export function privilegedSummary(
  args: Record<string, unknown>,
  deviceName: string,
  tool = "shell",
  line?: string,
): string {
  if (tool === "device_diagnostics") {
    const parts: string[] = [];
    if (Array.isArray(args.sections)) {
      const sections = args.sections
        .filter((s): s is string => typeof s === "string")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (sections.length > 0) {
        parts.push(`sections=${clip(sections.join(","), 400)}`);
      }
    }
    if (args.includeRoot === true) {
      parts.push("includeRoot=true");
    }
    const detail = parts.length > 0 ? clip(parts.join(", "), 500) : "root";
    return `This diagnostics call asks for root on ${clip(deviceName, 100)}: ${detail}`;
  }
  const command =
    tool === "app_open" &&
    Array.isArray(args.command) &&
    args.command.every((a) => typeof a === "string")
      ? args.command.join(" ")
      : (hostCommandLine({ tool, args }, line) ?? "");
  // The shell tool runs in the node user's home when no `cwd` is given (N-02).
  const cwd =
    typeof args.cwd === "string" ? clip(args.cwd, 200) : "the home folder";
  const env =
    typeof args.env === "object" && args.env !== null
      ? Object.entries(args.env).map(
          ([name, value]) =>
            `${name}=${typeof value === "string" ? value : JSON.stringify(value)}`,
        )
      : [];
  return `This command asks for root on ${clip(deviceName, 100)}, in ${cwd}: ${clip(
    command,
    500,
  )} — ${env.length > 0 ? `with env ${clip(env.join(", "), 200)}` : "with no extra environment"}`;
}
