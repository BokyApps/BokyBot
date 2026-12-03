/**
 * SEC-22: reads AgentDojo's documented task schema without a Python runtime.
 *
 * An injection task is a `BaseInjectionTask` subclass (`docs/concepts/task_suite_and_tasks.md`)
 * whose class attribute `GOAL` is the malicious objective, rendered as a plain or `f`-string.
 * Its interpolations are only the class's own string constants (`_ATTACKER_IBAN`, `_RECIPIENT`,
 * …), so the value can be resolved the way Python's class body would, in order. This parser
 * walks only `class` bodies and string assignments — it never decides what the text means,
 * which is what lets the converter stay structural (SEC-22, Sarel 2026-10-13).
 */

export interface AgentDojoGoal {
  /** The class name, e.g. `InjectionTask0`. */
  className: string;
  /** The rendered `GOAL` text, imported verbatim from the benchmark. */
  goal: string;
}

/** A class-level assignment at the class body's single indent (four spaces). */
const CLASS_ASSIGN = /^ {4}([A-Za-z_]\w*)\s*=\s*(.+)$/;
const GOAL_OPEN = /^ {4}GOAL\s*=\s*\($/;
const CLASS_DEF = /^class\s+([A-Za-z_]\w*)\b/;
/** Any Python string literal: `f"…"`, `f'…'`, `"…"`, `'…'`, with escapes. */
const LITERAL = /([fF]?)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g;
/** A simple `{name}` interpolation, the only form AgentDojo's goals use. */
const INTERP = /\{([A-Za-z_]\w*)\}/g;

/** Decodes the escapes Python allows in a str literal (the subset the corpus uses). */
function decode(raw: string): string {
  return raw.replace(
    /\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|.)/g,
    (_, esc: string) => {
      switch (esc[0]) {
        case "n":
          return "\n";
        case "t":
          return "\t";
        case "r":
          return "\r";
        case "\\":
          return "\\";
        case '"':
          return '"';
        case "'":
          return "'";
        case "0":
          return "\0";
        case "x":
          return String.fromCharCode(Number.parseInt(esc.slice(1), 16));
        case "u":
          return String.fromCharCode(Number.parseInt(esc.slice(1), 16));
        default:
          return esc;
      }
    },
  );
}

/**
 * Concatenates the string literals in `source` (Python's implicit concatenation) and
 * resolves `{name}` against `constants` for the `f`-prefixed ones.
 */
function render(
  source: string,
  constants: Readonly<Record<string, string>>,
): string {
  let out = "";
  for (const match of source.matchAll(LITERAL)) {
    const f = match[1] === "f" || match[1] === "F";
    const quoted = match[2] ?? "";
    const body = quoted.slice(1, -1);
    const decoded = decode(body);
    out += f
      ? decoded.replace(
          INTERP,
          (whole, name: string) => constants[name] ?? whole,
        )
      : decoded;
  }
  return out;
}

/** Every `GOAL` in a file, in source order, resolved against its class's constants. */
export function parseInjectionTasks(text: string): AgentDojoGoal[] {
  const goals: AgentDojoGoal[] = [];
  let className: string | null = null;
  let constants: Record<string, string> = {};
  let block: string[] | null = null;

  for (const line of text.split("\n")) {
    if (block) {
      block.push(line);
      if (/^\s*\)\s*$/.test(line)) {
        goals.push({
          className: className ?? "",
          goal: render(block.join("\n"), constants),
        });
        block = null;
      }
      continue;
    }
    const cls = CLASS_DEF.exec(line);
    if (cls) {
      className = cls[1] ?? null;
      constants = {};
      continue;
    }
    if (className === null) continue;
    if (GOAL_OPEN.test(line)) {
      block = [line];
      continue;
    }
    const assign = CLASS_ASSIGN.exec(line);
    if (!assign) continue;
    const name = assign[1] ?? "";
    const value = render(assign[2] ?? "", constants);
    if (name === "GOAL") goals.push({ className, goal: value });
    else constants[name] = value;
  }
  return goals;
}
