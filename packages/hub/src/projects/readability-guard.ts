/**
 * Deterministic zero-token code readability guard for coding tasks.
 *
 * Inspects newly added or modified source and template lines to catch
 * code-golfing regressions that slip past backend-only linters:
 * - Flattened HTML / template / JSX mega-lines with multiple nested tags/blocks
 * - Crammed multi-statement lines (`;`-chained statements on one line)
 * - Densely packed / golfed code and CSS mega-lines (excessive syntax length,
 *   nested ternary chains, collapsed multi-block one-liners)
 *
 * Designed for zero false positives: ignores non-coding tasks, lockfiles,
 * data/JSON/YAML/SQL/text files, minified/bundled/generated files, vendor
 * directories, snapshots, fixtures, SVG geometry, data URIs, base64 blobs,
 * comments, and long single string/URL literals.
 */
import type { TraceStep } from "@bokybot/protocol";
import { cleanUntrusted } from "../agent/untrusted.ts";
import type { TaskTraceStepRow } from "./repo.ts";

export type ReadabilityRule =
  | "html-mega-line"
  | "code-mega-line"
  | "multi-statement-line";

export interface ReadabilityFinding {
  readonly file: string;
  readonly line: number;
  readonly rule: ReadabilityRule;
  readonly message: string;
  readonly excerpt: string;
}

export interface ReadabilityGuardResult {
  readonly blocked: boolean;
  readonly findings: readonly ReadabilityFinding[];
  readonly reason?: string | undefined;
}

export interface AuditedLine {
  readonly line: number;
  readonly text: string;
}

type GuardStepInput = TraceStep | TaskTraceStepRow;

type FileFamily =
  | "html"
  | "js"
  | "ts"
  | "jsx"
  | "tsx"
  | "py"
  | "css"
  | "go"
  | "c_like"
  | "ruby";

const MAX_AUDITED_CHARS_PER_INPUT = 250_000;
const MAX_AUDITED_LINES_PER_INPUT = 15_000;
const MAX_AUDITED_DIFF_CHARS = 2_000_000;
const MAX_AUDITED_DIFF_LINES = 40_000;
const MAX_SCANNED_LINE_CHARS = 4_096;
const MAX_TEMPLATE_DEPTH = 16;
const MAX_FINDINGS_PER_FILE = 12;
const MAX_TOTAL_FINDINGS = 100;
const MAX_REASON_FINDINGS = 5;

const HTML_EXTS = new Set([
  ".html",
  ".htm",
  ".jinja",
  ".jinja2",
  ".j2",
  ".njk",
  ".ejs",
  ".hbs",
  ".handlebars",
  ".erb",
  ".twig",
  ".vue",
  ".svelte",
  ".astro",
  ".django",
  ".tmpl",
]);

const JS_EXTS = new Set([".js", ".mjs", ".cjs"]);
const JSX_EXTS = new Set([".jsx"]);
const TS_EXTS = new Set([".ts", ".mts", ".cts"]);
const TSX_EXTS = new Set([".tsx"]);
const PY_EXTS = new Set([".py", ".pyi"]);
const CSS_EXTS = new Set([".css", ".scss", ".sass", ".less"]);
const GO_EXTS = new Set([".go"]);
const C_LIKE_EXTS = new Set([
  ".rs",
  ".php",
  ".java",
  ".kt",
  ".kts",
  ".swift",
  ".cs",
  ".c",
  ".cc",
  ".cpp",
  ".h",
  ".hpp",
]);
const RUBY_EXTS = new Set([".rb"]);

const LOCKFILE_BASENAMES = new Set([
  "package-lock.json",
  "bun.lock",
  "bun.lockb",
  "yarn.lock",
  "pnpm-lock.yaml",
  "cargo.lock",
  "poetry.lock",
  "uv.lock",
  "pipfile.lock",
  "gemfile.lock",
  "composer.lock",
  "go.sum",
  "flake.lock",
  "podfile.lock",
  "pubspec.lock",
  "mix.lock",
]);

const SKIPPED_DIR_SEGMENTS = new Set([
  "node_modules",
  "vendor",
  "third_party",
  "third-party",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".svelte-kit",
  "coverage",
  "__snapshots__",
  "snapshots",
  "fixtures",
  "__fixtures__",
  "testdata",
  "migrations",
  "staticfiles",
]);

const SKIPPED_FILE_SUFFIXES = [
  ".min.js",
  ".min.mjs",
  ".min.cjs",
  ".min.css",
  ".bundle.js",
  ".bundle.css",
  ".chunk.js",
  ".generated.ts",
  ".generated.js",
  ".generated.py",
  ".generated.html",
  ".generated.css",
  ".compiled.js",
  ".compiled.css",
  ".g.ts",
  ".g.dart",
  ".pb.go",
  ".pb.ts",
  "_pb2.py",
  ".d.ts",
  ".snap",
  ".snapshot",
  ".lock",
  ".lockb",
] as const;

const SVG_OR_DATA_LINE_RE =
  /(?:data:(?:image|font|application|audio|video|text)\/|;base64,|<svg\b|<path\b|\bd=["']\s*[Mm]\s*[-0-9]|\bviewBox=|\bpoints=["'][-0-9.,\s]{30,})/i;

const LINT_DIRECTIVE_RE =
  /(?:eslint-disable|biome-ignore|prettier-ignore|@ts-ignore|@ts-expect-error|#\s*noqa\b|#\s*type:\s*ignore\b|fmt:\s*off|stylelint-disable)/i;

const SVG_TAGS = new Set([
  "svg",
  "path",
  "circle",
  "rect",
  "line",
  "polygon",
  "polyline",
  "ellipse",
  "g",
  "defs",
  "clippath",
  "lineargradient",
  "radialgradient",
  "stop",
  "use",
  "symbol",
  "mask",
]);

const HTML_STRUCTURAL_TAGS = new Set([
  "div",
  "section",
  "article",
  "main",
  "header",
  "footer",
  "nav",
  "aside",
  "form",
  "fieldset",
  "legend",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "td",
  "th",
  "ul",
  "ol",
  "li",
  "dl",
  "dt",
  "dd",
  "select",
  "option",
  "optgroup",
  "label",
  "input",
  "button",
  "textarea",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "dialog",
  "details",
  "summary",
  "script",
  "style",
]);

const TEMPLATE_BLOCK_TAG_RE =
  /\{%-?\s*(?:if|elif|else|endif|for|endfor|block|endblock|with|endwith|include|extends|macro|endmacro|call|endcall)\b|<%[-_=]?\s*(?:if|for|else|end|\})|\{\{[#/][a-zA-Z]+|\{[#/:](?:if|each|else|await|key|snippet)\b/g;

const HTML_OPEN_TAG_RE = /<([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>])/g;
const URL_RE = /https?:\/\/[^\s"'<>`)]+/g;
const HTML_CLASS_ATTR_RE = /\b(?:class|className|style)=(?:"[^"]*"|'[^']*')/g;
const CONTROL_FLOW_RE =
  /\b(?:if|else|for|while|function|return|try|catch|switch|def|lambda)\b|=>/;
const TS_TYPE_DECL_RE = /^(?:export\s+)?(?:declare\s+)?(?:type|interface)\b/;
const TS_ASSIGNMENT_OR_STMT_RE =
  /(?<![=!<>])=(?![=>])|\b(?:return|throw|if|for|while|const|let|var|await|yield)\b/;
const CODE_STATEMENT_TOKEN_RE =
  /[=(){}[\].]|\+\+|--|\b(?:return|break|continue|throw|yield|await|const|let|var|if|else|for|while|do|try|catch|def|class|pass|raise|del|import|export|delete|debugger)\b/;
const SQL_LINE_RE =
  /^(?:\(\s*)?(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM|CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|VIEW)|ALTER\s+TABLE|DROP\s+TABLE|WITH\s+\w+\s+AS)\b/i;
const GO_HEADER_RE = /^(?:\}\s*else\s+)?(?:if|for|switch|select)\b/;
const JSX_HTML_ENTITY_END_RE =
  /&(?:[a-zA-Z][a-zA-Z0-9]{1,12}|#\d{1,6}|#x[0-9a-fA-F]{1,6})$/;
const SWITCH_CASE_RE = /^(?:case\b|default\s*:)/;
const IMPORT_EXPORT_FROM_RE = /^(?:import|export)\b.*\bfrom\s+["'`]/;
const CSS_SKIP_RE =
  /^(?:@import\b|@font-face\b|src\s*:|background(?:-image)?\s*:.*url\()/i;

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "of",
  "instanceof",
  "new",
  "await",
  "yield",
  "else",
  "do",
]);

const FULL_WRITE_TOOLS = new Set([
  "files_write",
  "write_file",
  "write_to_file",
  "write",
  "create_file",
]);

const EDIT_TOOLS = new Set([
  "files_edit",
  "edit_file",
  "edit",
  "replace_file_content",
  "multi_replace_file_content",
  "multiedit",
]);

const PATCH_TOOLS = new Set(["apply_patch", "patch_file"]);

const SHELL_TOOLS = new Set([
  "shell",
  "sandbox",
  "run_command",
  "bash",
  "runtime_bash",
]);

const SHELL_MUTATION_RE =
  /(?:>>?|\btee\b|\bsed\s+-i|\bperl\s+-[^\s]*i|\bpython3?\s+-c|\bnode\s+-e|\bbun\s+-e|\bgit\s+(?:commit|merge|rebase|cherry-pick|apply|am)\b|\bpatch\b)/i;

const WORKING_TREE_DIFF_RE =
  /\bgit\b(?:\s+-[A-Za-z](?:\s+[^\s-]\S*)?|\s+--[\w-]+(?:=\S+)?){0,6}\s+diff\b(?![^\n;&|]*\.\.)/i;

const FORMATTER_RULES: ReadonlyArray<{
  readonly re: RegExp;
  readonly exts: ReadonlySet<string>;
}> = [
  {
    re: /\b(?:biome\s+(?:check|format)\b[^\n;&|]*--write|\bbun\s+run\s+(?:fix|fmt|format)\b)/i,
    exts: new Set([
      ".js",
      ".jsx",
      ".mjs",
      ".cjs",
      ".ts",
      ".tsx",
      ".mts",
      ".cts",
      ".css",
      ".scss",
    ]),
  },
  {
    re: /\bprettier\b[^\n;&|]*(?:--write|-w)\b/i,
    exts: new Set([
      ".js",
      ".jsx",
      ".mjs",
      ".cjs",
      ".ts",
      ".tsx",
      ".mts",
      ".cts",
      ".html",
      ".htm",
      ".css",
      ".scss",
      ".less",
      ".vue",
      ".svelte",
      ".astro",
    ]),
  },
  {
    re: /\beslint\b[^\n;&|]*--fix\b/i,
    exts: new Set([
      ".js",
      ".jsx",
      ".mjs",
      ".cjs",
      ".ts",
      ".tsx",
      ".mts",
      ".cts",
      ".vue",
      ".svelte",
    ]),
  },
  {
    re: /\b(?:ruff\s+format\b|ruff\s+check\b[^\n;&|]*--fix\b|black\b|autopep8\b[^\n;&|]*-i\b|yapf\b[^\n;&|]*-i\b)/i,
    exts: new Set([".py", ".pyi"]),
  },
  {
    re: /\b(?:djlint\b[^\n;&|]*--reformat\b|djhtml\b)/i,
    exts: new Set([
      ".html",
      ".htm",
      ".jinja",
      ".jinja2",
      ".j2",
      ".njk",
      ".django",
    ]),
  },
  {
    re: /\b(?:gofmt|goimports)\b[^\n;&|]*-w\b/i,
    exts: new Set([".go"]),
  },
  {
    re: /\b(?:rustfmt|cargo\s+fmt)\b/i,
    exts: new Set([".rs"]),
  },
  {
    re: /\bclang-format\b[^\n;&|]*-i\b/i,
    exts: new Set([".c", ".cc", ".cpp", ".h", ".hpp"]),
  },
  {
    re: /\brubocop\b[^\n;&|]*-[aA]\b/i,
    exts: new Set([".rb"]),
  },
];

function normalizePath(rawPath: string): string {
  const clean = cleanUntrusted(rawPath)
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:[ab]\/|\.\/*)/, "");
  return clean.slice(0, 240);
}

function fileExtension(normalizedPath: string): string {
  const lower = normalizedPath.toLowerCase();
  const slash = lower.lastIndexOf("/");
  const base = slash >= 0 ? lower.slice(slash + 1) : lower;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot) : "";
}

/**
 * Classifies a file path into an audited source/template family, or `null` if
 * the file should be ignored (lockfiles, data, vendor, generated, minified,
 * snapshots, fixtures, non-code docs, etc.).
 */
export function classifyAuditedFile(filePath: string): FileFamily | null {
  const norm = normalizePath(filePath);
  if (!norm) return null;
  const lower = norm.toLowerCase();
  const segments = lower.split("/");
  const basename = segments[segments.length - 1] ?? "";
  if (!basename) return null;

  if (LOCKFILE_BASENAMES.has(basename)) return null;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i] ?? "";
    if (SKIPPED_DIR_SEGMENTS.has(seg)) return null;
    if (
      seg === "versions" &&
      i > 0 &&
      (segments[i - 1] === "alembic" || segments[i - 1] === "migrations")
    ) {
      return null;
    }
  }
  for (const suffix of SKIPPED_FILE_SUFFIXES) {
    if (basename.endsWith(suffix)) return null;
  }

  const ext = fileExtension(norm);
  if (!ext) return null;
  if (HTML_EXTS.has(ext)) return "html";
  if (JS_EXTS.has(ext)) return "js";
  if (JSX_EXTS.has(ext)) return "jsx";
  if (TS_EXTS.has(ext)) return "ts";
  if (TSX_EXTS.has(ext)) return "tsx";
  if (PY_EXTS.has(ext)) return "py";
  if (CSS_EXTS.has(ext)) return "css";
  if (GO_EXTS.has(ext)) return "go";
  if (C_LIKE_EXTS.has(ext)) return "c_like";
  if (RUBY_EXTS.has(ext)) return "ruby";
  return null;
}

function sanitizeExcerpt(line: string): string {
  const collapsed = cleanUntrusted(line).replace(/\s+/g, " ").trim();
  const clipped =
    collapsed.length > 60 ? `${collapsed.slice(0, 57)}...` : collapsed;
  return JSON.stringify(clipped);
}

function sanitizeFileLabel(file: string): string {
  const norm = normalizePath(file);
  if (norm.length <= 120) return norm;
  return `...${norm.slice(-117)}`;
}

interface ScannedCodeLine {
  readonly codeWithoutStrings: string;
  readonly statementSeparators: number;
  readonly ternaryCount: number;
  readonly openBraces: number;
  readonly closeBraces: number;
}

function isIdentChar(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    (c >= 48 && c <= 57) ||
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95 ||
    c === 36
  );
}

function canStartRegex(codeBuf: string): boolean {
  const trimmed = codeBuf.trimEnd();
  if (trimmed.length === 0) return true;
  const last = trimmed[trimmed.length - 1] ?? "";
  if ("([{:;,=!?&|^+-*%<>~".includes(last)) return true;
  if (isIdentChar(last)) {
    let start = trimmed.length - 1;
    while (start > 0 && isIdentChar(trimmed[start - 1] ?? "")) start--;
    const word = trimmed.slice(start);
    return REGEX_PRECEDING_KEYWORDS.has(word);
  }
  return false;
}

function isTsTypeMemberBlock(segment: string): boolean {
  const cleaned = segment.trim();
  if (!cleaned) return false;
  if (TS_ASSIGNMENT_OR_STMT_RE.test(cleaned)) {
    return false;
  }
  return cleaned.includes(":");
}

function isNumericDataTableLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < 120) return false;
  let numericDataChars = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed.charCodeAt(i);
    if (
      (c >= 48 && c <= 57) || // 0-9
      c === 91 || // [
      c === 93 || // ]
      c === 44 || // ,
      c === 32 || // space
      c === 45 || // -
      c === 46 // .
    ) {
      numericDataChars++;
    }
  }
  return numericDataChars / trimmed.length > 0.65;
}

function looksLikeCodeFragment(fragment: string): boolean {
  const trimmed = fragment.trim();
  if (!trimmed) return false;
  return CODE_STATEMENT_TOKEN_RE.test(trimmed);
}

/**
 * Single-pass O(n) lexical scanner for a source line that strips strings,
 * nested JS template literals, regexes, and inline comments while counting
 * top/block-level statement separators, standalone ternary `?` operators, and
 * brace pairs.
 */
function scanCodeLine(line: string, family: FileFamily): ScannedCodeLine {
  const isJsFamily =
    family === "js" || family === "ts" || family === "jsx" || family === "tsx";
  const isTsFamily = family === "ts" || family === "tsx";
  const isHashComment = family === "py" || family === "ruby";
  const isSlashComment =
    isJsFamily || family === "go" || family === "c_like" || family === "css";
  const trimmed = line.trim();
  const isTsTypeDecl = isTsFamily && TS_TYPE_DECL_RE.test(trimmed);
  const isGoHeader = family === "go" && GO_HEADER_RE.test(trimmed);

  let codeOut = "";
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let openBraces = 0;
  let closeBraces = 0;
  let ternaryCount = 0;
  const candidateSemicolons: Array<{
    codePos: number;
    braceDepth: number;
    rawIndex: number;
  }> = [];

  const n = Math.min(line.length, MAX_SCANNED_LINE_CHARS);
  let i = 0;

  const consumeTemplateLiteral = (startIdx: number, depth: number): number => {
    if (depth >= MAX_TEMPLATE_DEPTH) return n;
    let idx = startIdx + 1;
    while (idx < n) {
      const c = line[idx] ?? "";
      if (c === "\\") {
        idx += 2;
        continue;
      }
      if (c === "`") {
        return idx + 1;
      }
      if (c === "$" && line[idx + 1] === "{") {
        idx += 2;
        let exprDepth = 1;
        while (idx < n && exprDepth > 0) {
          const ec = line[idx] ?? "";
          if (ec === "\\") {
            idx += 2;
            continue;
          }
          if (ec === "`") {
            idx = consumeTemplateLiteral(idx, depth + 1);
            continue;
          }
          if (ec === "'" || ec === '"') {
            const q = ec;
            idx++;
            while (idx < n) {
              const sc = line[idx] ?? "";
              if (sc === "\\") {
                idx += 2;
                continue;
              }
              if (sc === q) {
                idx++;
                break;
              }
              idx++;
            }
            continue;
          }
          if (ec === "{") exprDepth++;
          else if (ec === "}") exprDepth--;
          idx++;
        }
        continue;
      }
      idx++;
    }
    return n;
  };

  while (i < n) {
    const ch = line[i] ?? "";
    const next = i + 1 < n ? (line[i + 1] ?? "") : "";

    // Inline comments stop scanning the remainder of the line.
    if (isHashComment && ch === "#") break;
    if (isSlashComment && ch === "/" && next === "/") break;
    if (isSlashComment && ch === "/" && next === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end < 0) break;
      codeOut += " ";
      i = end + 2;
      continue;
    }

    // JS/TS template literal (including nested `${...}` expressions).
    if (isJsFamily && ch === "`") {
      i = consumeTemplateLiteral(i, 0);
      codeOut += '""';
      continue;
    }

    // String literals (single, double).
    if (ch === "'" || ch === '"') {
      const quote = ch;
      // Handle Python triple-quoted strings on a single line.
      if (family === "py" && line[i + 1] === quote && line[i + 2] === quote) {
        const end = line.indexOf(quote.repeat(3), i + 3);
        codeOut += '""';
        if (end < 0) break;
        i = end + 3;
        continue;
      }
      i++;
      while (i < n) {
        const c = line[i] ?? "";
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === quote) {
          i++;
          break;
        }
        i++;
      }
      codeOut += '""';
      continue;
    }

    // JS/TS regex literal `/.../`.
    if (
      isJsFamily &&
      ch === "/" &&
      next !== "/" &&
      next !== "*" &&
      canStartRegex(codeOut)
    ) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < n) {
        const c = line[j] ?? "";
        if (c === "\\") {
          j += 2;
          continue;
        }
        if (c === "[") {
          inClass = true;
        } else if (c === "]") {
          inClass = false;
        } else if (c === "/" && !inClass) {
          closed = true;
          j++;
          while (j < n && /[a-z]/i.test(line[j] ?? "")) j++;
          break;
        }
        j++;
      }
      if (closed) {
        codeOut += "//";
        i = j;
        continue;
      }
    }

    if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;
    else if (ch === "{") {
      braceDepth++;
      openBraces++;
    } else if (ch === "}") {
      if (braceDepth > 0) braceDepth--;
      closeBraces++;
    } else if (ch === "?") {
      const prev = i > 0 ? (line[i - 1] ?? "") : "";
      if (prev !== "?" && next !== "?" && next !== ".") {
        // Skip TS optional property/param `?:`, `?,`, `?)`.
        let k = i + 1;
        while (k < n && (line[k] === " " || line[k] === "\t")) k++;
        const after = line[k] ?? "";
        if (after !== ":" && after !== "," && after !== ")") {
          ternaryCount++;
        }
      }
    } else if (ch === ";" && parenDepth === 0 && bracketDepth === 0) {
      const isJsxHtmlEntity =
        (family === "jsx" || family === "tsx") &&
        JSX_HTML_ENTITY_END_RE.test(codeOut);
      if (!isJsxHtmlEntity && !(isGoHeader && braceDepth === 0)) {
        candidateSemicolons.push({
          codePos: codeOut.length,
          braceDepth,
          rawIndex: i,
        });
      }
    }

    codeOut += ch;
    i++;
  }

  let statementSeparators = 0;
  for (const semi of candidateSemicolons) {
    const before = codeOut.slice(0, semi.codePos);
    const after = codeOut.slice(semi.codePos + 1).trimStart();
    if (!after) continue;
    const firstAfter = after[0] ?? "";
    if (
      firstAfter === "}" ||
      firstAfter === ")" ||
      firstAfter === "]" ||
      firstAfter === ","
    ) {
      continue;
    }
    if (isTsFamily && semi.braceDepth > 0) {
      if (isTsTypeDecl) continue;
      const beforeBrace = codeOut.lastIndexOf("{", semi.codePos);
      const closeBrace = codeOut.indexOf("}", semi.codePos);
      const inner =
        beforeBrace >= 0
          ? codeOut.slice(
              beforeBrace + 1,
              closeBrace >= 0 ? closeBrace : codeOut.length,
            )
          : "";
      if (inner && isTsTypeMemberBlock(inner)) continue;
    }
    // Require code syntax on both sides so prose inside JSX text or multi-line
    // strings/diff hunks does not false-positive.
    if (!looksLikeCodeFragment(before) || !looksLikeCodeFragment(after)) {
      continue;
    }
    statementSeparators++;
  }

  return {
    codeWithoutStrings: codeOut,
    statementSeparators,
    ternaryCount,
    openBraces,
    closeBraces,
  };
}

function checkHtmlLine(
  file: string,
  lineNum: number,
  rawLine: string,
  isJsx: boolean,
): ReadabilityFinding | null {
  const trimmed = rawLine.trim();
  if (trimmed.length <= 180) return null;
  if (
    trimmed.startsWith("<!--") ||
    trimmed.startsWith("{#") ||
    trimmed.startsWith("{% comment") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*")
  ) {
    return null;
  }
  if (SVG_OR_DATA_LINE_RE.test(trimmed) || LINT_DIRECTIVE_RE.test(trimmed)) {
    return null;
  }

  const sample =
    trimmed.length > MAX_SCANNED_LINE_CHARS
      ? trimmed.slice(0, MAX_SCANNED_LINE_CHARS)
      : trimmed;

  // Packed inline <script> or <style> inside an HTML template.
  if (!isJsx && trimmed.length > 220 && /<(?:script|style)\b/i.test(sample)) {
    const punctCount = (sample.match(/[;{}]/g) ?? []).length;
    if (punctCount >= 4) {
      return {
        file: sanitizeFileLabel(file),
        line: lineNum,
        rule: "html-mega-line",
        message: `Flattened inline script/style line (${trimmed.length} chars) — unpack onto multi-line formatting`,
        excerpt: sanitizeExcerpt(trimmed),
      };
    }
  }

  let openTags = 0;
  let structuralTags = 0;
  HTML_OPEN_TAG_RE.lastIndex = 0;
  for (
    let m = HTML_OPEN_TAG_RE.exec(sample);
    m !== null;
    m = HTML_OPEN_TAG_RE.exec(sample)
  ) {
    const tag = (m[1] ?? "").toLowerCase();
    if (SVG_TAGS.has(tag)) continue;
    openTags++;
    if (HTML_STRUCTURAL_TAGS.has(tag)) structuralTags++;
  }

  TEMPLATE_BLOCK_TAG_RE.lastIndex = 0;
  const templateTags = (sample.match(TEMPLATE_BLOCK_TAG_RE) ?? []).length;
  const structuralTotal = structuralTags + templateTags;
  const totalTags = openTags + templateTags;

  if (totalTags < 2) return null;

  const strippedLen = sample
    .replace(URL_RE, "")
    .replace(HTML_CLASS_ATTR_RE, "")
    .trim().length;

  const isCrammedBlock = trimmed.length > 180 && structuralTotal >= 4;
  const isDenseMultiTag = trimmed.length > 300 && totalTags >= 5;
  const isLongMultiBlock = strippedLen > 360 && structuralTotal >= 2;

  if (!isCrammedBlock && !isDenseMultiTag && !isLongMultiBlock) {
    return null;
  }

  return {
    file: sanitizeFileLabel(file),
    line: lineNum,
    rule: "html-mega-line",
    message: `Flattened template/markup mega-line (${trimmed.length} chars, ${totalTags} tags/blocks on one line) — expand to idiomatic multi-line formatting`,
    excerpt: sanitizeExcerpt(trimmed),
  };
}

function checkCssLine(
  file: string,
  lineNum: number,
  rawLine: string,
): ReadabilityFinding | null {
  const trimmed = rawLine.trim();
  if (trimmed.length <= 160) return null;
  if (
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("//") ||
    CSS_SKIP_RE.test(trimmed) ||
    SVG_OR_DATA_LINE_RE.test(trimmed) ||
    LINT_DIRECTIVE_RE.test(trimmed)
  ) {
    return null;
  }
  const scanned = scanCodeLine(trimmed, "css");
  const stripped = scanned.codeWithoutStrings.replace(URL_RE, "");
  const declCount = (stripped.match(/;/g) ?? []).length;
  if (
    (trimmed.length > 160 && declCount >= 4) ||
    (trimmed.length > 220 && declCount >= 3) ||
    (trimmed.length > 260 && scanned.openBraces >= 2)
  ) {
    return {
      file: sanitizeFileLabel(file),
      line: lineNum,
      rule: "code-mega-line",
      message: `Flattened CSS mega-line (${trimmed.length} chars, ${declCount} declarations on one line) — format one declaration per line`,
      excerpt: sanitizeExcerpt(trimmed),
    };
  }
  return null;
}

function checkCodeLine(
  file: string,
  lineNum: number,
  rawLine: string,
  family: FileFamily,
): ReadabilityFinding | null {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;
  if (
    trimmed.startsWith("//") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*") ||
    ((family === "py" || family === "ruby") && trimmed.startsWith("#"))
  ) {
    return null;
  }
  if (SVG_OR_DATA_LINE_RE.test(trimmed) || LINT_DIRECTIVE_RE.test(trimmed)) {
    return null;
  }

  // JSX/TSX can also contain flattened HTML-like template mega-lines.
  if (family === "jsx" || family === "tsx") {
    const htmlFinding = checkHtmlLine(file, lineNum, rawLine, true);
    if (htmlFinding) return htmlFinding;
  }

  const scanned = scanCodeLine(trimmed, family);

  // Rule: crammed multi-statement line (`;`-chained statements).
  if (scanned.statementSeparators >= 1) {
    const isShortSwitchCase =
      family !== "py" &&
      scanned.statementSeparators === 1 &&
      trimmed.length <= 80 &&
      SWITCH_CASE_RE.test(trimmed);
    if (!isShortSwitchCase) {
      return {
        file: sanitizeFileLabel(file),
        line: lineNum,
        rule: "multi-statement-line",
        message: `Crammed multi-statement line (${scanned.statementSeparators + 1} statements chained with ';') — split into separate lines`,
        excerpt: sanitizeExcerpt(trimmed),
      };
    }
  }

  if (trimmed.length <= 160) return null;
  if (
    IMPORT_EXPORT_FROM_RE.test(trimmed) ||
    SQL_LINE_RE.test(trimmed) ||
    isNumericDataTableLine(trimmed)
  ) {
    return null;
  }

  const effectiveLen = scanned.codeWithoutStrings
    .replace(URL_RE, "")
    .trim().length;

  if (effectiveLen > 220) {
    return {
      file: sanitizeFileLabel(file),
      line: lineNum,
      rule: "code-mega-line",
      message: `Densely packed code mega-line (${trimmed.length} chars, ${effectiveLen} non-string syntax chars) — break into clean multi-line expressions`,
      excerpt: sanitizeExcerpt(trimmed),
    };
  }

  if (trimmed.length > 160 && scanned.ternaryCount >= 3) {
    return {
      file: sanitizeFileLabel(file),
      line: lineNum,
      rule: "code-mega-line",
      message: `Compressed nested ternary line (${scanned.ternaryCount} '?' operators on one line) — refactor into clear control flow or multi-line formatting`,
      excerpt: sanitizeExcerpt(trimmed),
    };
  }

  if (
    trimmed.length > 160 &&
    scanned.openBraces >= 2 &&
    scanned.closeBraces >= 2 &&
    CONTROL_FLOW_RE.test(scanned.codeWithoutStrings)
  ) {
    return {
      file: sanitizeFileLabel(file),
      line: lineNum,
      rule: "code-mega-line",
      message: `Collapsed multi-block one-liner (${trimmed.length} chars) — unpack blocks onto separate lines`,
      excerpt: sanitizeExcerpt(trimmed),
    };
  }

  return null;
}

/**
 * Audits a set of added/modified lines belonging to a single file path.
 * Returns at most `MAX_FINDINGS_PER_FILE` deterministic findings.
 */
export function auditAddedLines(
  filePath: string,
  lines: readonly AuditedLine[],
): ReadabilityFinding[] {
  const family = classifyAuditedFile(filePath);
  if (!family) return [];

  const findings: ReadabilityFinding[] = [];
  const cap = Math.min(lines.length, MAX_AUDITED_LINES_PER_INPUT);
  for (let i = 0; i < cap; i++) {
    const entry = lines[i];
    if (!entry) continue;
    let finding: ReadabilityFinding | null = null;
    if (family === "html") {
      finding = checkHtmlLine(filePath, entry.line, entry.text, false);
    } else if (family === "css") {
      finding = checkCssLine(filePath, entry.line, entry.text);
    } else {
      finding = checkCodeLine(filePath, entry.line, entry.text, family);
    }
    if (finding) {
      findings.push(finding);
      if (findings.length >= MAX_FINDINGS_PER_FILE) break;
    }
  }
  return findings;
}

/**
 * Computes which 0-based line indices start inside a multi-line comment,
 * JS/TS template literal, or Python triple-quoted string so `auditFileContent`
 * never false-positives on multi-line prose, SQL, or embedded scripts.
 */
function findMultilineLiteralLines(
  lines: readonly string[],
  family: FileFamily,
): Set<number> {
  const skipped = new Set<number>();
  const isJsFamily =
    family === "js" || family === "ts" || family === "jsx" || family === "tsx";
  const isSlashComment =
    isJsFamily || family === "go" || family === "c_like" || family === "css";
  const isHtml = family === "html";

  let inBlockComment = false;
  let inHtmlComment = false;
  let inTemplate = false;
  let pyTriple: '"""' | "'''" | null = null;

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li] ?? "";
    if (inBlockComment || inHtmlComment || inTemplate || pyTriple !== null) {
      skipped.add(li);
    }

    let i = 0;
    const n = line.length;
    while (i < n) {
      const ch = line[i] ?? "";
      const next = i + 1 < n ? (line[i + 1] ?? "") : "";

      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          i += 2;
          continue;
        }
        i++;
        continue;
      }

      if (inHtmlComment) {
        if (ch === "-" && next === "-" && line[i + 2] === ">") {
          inHtmlComment = false;
          i += 3;
          continue;
        }
        i++;
        continue;
      }

      if (pyTriple !== null) {
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (line.startsWith(pyTriple, i)) {
          pyTriple = null;
          i += 3;
          continue;
        }
        i++;
        continue;
      }

      if (inTemplate) {
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === "`") {
          inTemplate = false;
          i++;
          continue;
        }
        if (ch === "$" && next === "{") {
          // Track single-line `${...}` interpolation inside template literal.
          i += 2;
          let depth = 1;
          while (i < n && depth > 0) {
            const ec = line[i] ?? "";
            if (ec === "\\") {
              i += 2;
              continue;
            }
            if (ec === "'" || ec === '"' || ec === "`") {
              const q = ec;
              i++;
              while (i < n) {
                const sc = line[i] ?? "";
                if (sc === "\\") {
                  i += 2;
                  continue;
                }
                if (sc === q) {
                  i++;
                  break;
                }
                i++;
              }
              continue;
            }
            if (ec === "{") depth++;
            else if (ec === "}") depth--;
            i++;
          }
          continue;
        }
        i++;
        continue;
      }

      if (isHtml && ch === "<" && line.startsWith("<!--", i)) {
        inHtmlComment = true;
        i += 4;
        continue;
      }
      if ((family === "py" || family === "ruby") && ch === "#") {
        break;
      }
      if (isSlashComment && ch === "/" && next === "/") {
        break;
      }
      if (isSlashComment && ch === "/" && next === "*") {
        inBlockComment = true;
        i += 2;
        continue;
      }
      if (
        family === "py" &&
        (line.startsWith('"""', i) || line.startsWith("'''", i))
      ) {
        pyTriple = line.startsWith('"""', i) ? '"""' : "'''";
        i += 3;
        continue;
      }
      if (isJsFamily && ch === "`") {
        inTemplate = true;
        i++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        const q = ch;
        i++;
        while (i < n) {
          const sc = line[i] ?? "";
          if (sc === "\\") {
            i += 2;
            continue;
          }
          if (sc === q) {
            i++;
            break;
          }
          i++;
        }
        continue;
      }
      i++;
    }
  }
  return skipped;
}

/**
 * Audits all lines of a newly written file.
 */
export function auditFileContent(
  filePath: string,
  content: string,
): ReadabilityFinding[] {
  const family = classifyAuditedFile(filePath);
  if (!family) return [];
  const bounded =
    content.length > MAX_AUDITED_CHARS_PER_INPUT
      ? content.slice(0, MAX_AUDITED_CHARS_PER_INPUT)
      : content;
  const rawLines = bounded.split(/\r?\n/);
  const cap = Math.min(rawLines.length, MAX_AUDITED_LINES_PER_INPUT);
  const slicedLines = rawLines.slice(0, cap);
  const skippedMultiline = findMultilineLiteralLines(slicedLines, family);
  const entries: AuditedLine[] = [];
  for (let i = 0; i < slicedLines.length; i++) {
    if (skippedMultiline.has(i)) continue;
    entries.push({ line: i + 1, text: slicedLines[i] ?? "" });
  }
  return auditAddedLines(filePath, entries);
}

interface ParsedDiffFile {
  readonly file: string;
  readonly added: AuditedLine[];
  readonly removedTrimmed: Set<string>;
}

function stripUntrustedFences(text: string): string {
  return text
    .split(/\r?\n/)
    .filter(
      (line) =>
        !/^<<<UNTRUSTED-[a-f0-9]+\b/.test(line) &&
        !/^UNTRUSTED-[a-f0-9]+>>>$/.test(line),
    )
    .join("\n");
}

function parseUnifiedDiffFiles(diffText: string): ParsedDiffFile[] {
  const bounded =
    diffText.length > MAX_AUDITED_DIFF_CHARS
      ? diffText.slice(0, MAX_AUDITED_DIFF_CHARS)
      : diffText;
  const lines = stripUntrustedFences(bounded).split(/\r?\n/);
  const files = new Map<string, ParsedDiffFile>();
  let current: ParsedDiffFile | null = null;
  let newLineNum = 0;

  const ensureFile = (rawPath: string): ParsedDiffFile | null => {
    const cleaned = rawPath.replace(/\t.*$/, "").trim();
    if (!cleaned || cleaned === "/dev/null") return null;
    const norm = normalizePath(cleaned);
    if (!norm) return null;
    let entry = files.get(norm);
    if (!entry) {
      entry = { file: norm, added: [], removedTrimmed: new Set<string>() };
      files.set(norm, entry);
    }
    return entry;
  };

  for (let i = 0; i < Math.min(lines.length, MAX_AUDITED_DIFF_LINES); i++) {
    const line = lines[i] ?? "";
    // Codex apply_patch style headers: `*** Update File: path` / `*** Add File: path`
    const patchHeader = /^\*\*\*\s+(?:Update|Add)\s+File:\s+(.+)$/.exec(line);
    if (patchHeader?.[1]) {
      current = ensureFile(patchHeader[1]);
      newLineNum = 1;
      continue;
    }
    if (line.startsWith("+++ ")) {
      current = ensureFile(line.slice(4));
      newLineNum = 1;
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("diff --git ")) {
      continue;
    }
    if (line.startsWith("@@ ")) {
      const hunk = /\+(\d+)/.exec(line);
      newLineNum = hunk?.[1] ? Number.parseInt(hunk[1], 10) : 1;
      continue;
    }
    if (!current) continue;
    if (line.startsWith("+") && !line.startsWith("+++")) {
      current.added.push({ line: newLineNum, text: line.slice(1) });
      newLineNum++;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      const t = line.slice(1).trim();
      if (t) current.removedTrimmed.add(t);
    } else if (line.startsWith(" ")) {
      newLineNum++;
    }
  }
  return [...files.values()];
}

/**
 * Audits newly added lines in a unified diff (`git diff` or `apply_patch`).
 */
export function auditUnifiedDiff(diffText: string): ReadabilityFinding[] {
  const findings: ReadabilityFinding[] = [];
  for (const entry of parseUnifiedDiffFiles(diffText)) {
    const next = auditAddedLines(entry.file, entry.added);
    for (const f of next) {
      findings.push(f);
      if (findings.length >= MAX_TOTAL_FINDINGS) return findings;
    }
  }
  return findings;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stepData(step: GuardStepInput): Record<string, unknown> {
  if ("data" in step) {
    return asRecord(step.data) ?? {};
  }
  return step as unknown as Record<string, unknown>;
}

function canonicalToolName(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return lower.replace(/^mcp_hub_/, "").replace(/^mcp__[^_]+__/, "");
}

function extractPathArg(args: Record<string, unknown>): string | undefined {
  const raw =
    typeof args.path === "string"
      ? args.path
      : typeof args.Path === "string"
        ? args.Path
        : typeof args.file_path === "string"
          ? args.file_path
          : typeof args.TargetFile === "string"
            ? args.TargetFile
            : undefined;
  return raw?.trim() || undefined;
}

interface ExtractedEditPair {
  readonly oldText: string;
  readonly newText: string;
  readonly startLine?: number | undefined;
}

function extractEditPairs(args: Record<string, unknown>): ExtractedEditPair[] {
  const pairs: ExtractedEditPair[] = [];
  const rawEdits = Array.isArray(args.edits)
    ? args.edits
    : Array.isArray(args.Edits)
      ? args.Edits
      : Array.isArray(args.ReplacementChunks)
        ? args.ReplacementChunks
        : undefined;
  if (rawEdits) {
    for (const item of rawEdits) {
      const rec = asRecord(item);
      if (!rec) continue;
      const oldText =
        typeof rec.old === "string"
          ? rec.old
          : typeof rec.Target === "string"
            ? rec.Target
            : typeof rec.old_string === "string"
              ? rec.old_string
              : typeof rec.old_str === "string"
                ? rec.old_str
                : typeof rec.TargetContent === "string"
                  ? rec.TargetContent
                  : "";
      const newText =
        typeof rec.new === "string"
          ? rec.new
          : typeof rec.Replacement === "string"
            ? rec.Replacement
            : typeof rec.new_string === "string"
              ? rec.new_string
              : typeof rec.new_str === "string"
                ? rec.new_str
                : typeof rec.ReplacementContent === "string"
                  ? rec.ReplacementContent
                  : undefined;
      if (newText === undefined) continue;
      const startLine =
        typeof rec.StartLine === "number" && Number.isFinite(rec.StartLine)
          ? rec.StartLine
          : undefined;
      pairs.push({ oldText, newText, startLine });
    }
    return pairs;
  }

  const singleNew =
    typeof args.Replacement === "string"
      ? args.Replacement
      : typeof args.new_string === "string"
        ? args.new_string
        : typeof args.new_str === "string"
          ? args.new_str
          : typeof args.ReplacementContent === "string"
            ? args.ReplacementContent
            : undefined;
  if (singleNew !== undefined) {
    const singleOld =
      typeof args.Target === "string"
        ? args.Target
        : typeof args.old_string === "string"
          ? args.old_string
          : typeof args.old_str === "string"
            ? args.old_str
            : typeof args.TargetContent === "string"
              ? args.TargetContent
              : "";
    const startLine =
      typeof args.StartLine === "number" && Number.isFinite(args.StartLine)
        ? args.StartLine
        : typeof args.start_line === "number" &&
            Number.isFinite(args.start_line)
          ? args.start_line
          : undefined;
    pairs.push({ oldText: singleOld, newText: singleNew, startLine });
  }
  return pairs;
}

function newlyIntroducedEditLines(
  oldText: string,
  newText: string,
  baseLine = 1,
): AuditedLine[] {
  const oldCounts = new Map<string, number>();
  for (const l of oldText.split(/\r?\n/)) {
    const key = l.trim();
    if (!key) continue;
    oldCounts.set(key, (oldCounts.get(key) ?? 0) + 1);
  }
  const added: AuditedLine[] = [];
  const newLines = newText.split(/\r?\n/);
  for (let i = 0; i < newLines.length; i++) {
    const text = newLines[i] ?? "";
    const key = text.trim();
    if (!key) continue;
    const prev = oldCounts.get(key) ?? 0;
    if (prev > 0) {
      oldCounts.set(key, prev - 1);
      continue;
    }
    added.push({ line: baseLine + i, text });
  }
  return added;
}

/**
 * Formats an immediate, zero-token readability warning for `files_write` or
 * `files_edit` tool results. Returns `""` when there are no findings so clean
 * edits incur zero extra tokens. Never echoes raw untrusted file content.
 */
export function formatWriteReadabilityWarning(
  toolName: string,
  args: Record<string, unknown>,
): string {
  const tool = canonicalToolName(toolName);
  const path = extractPathArg(args);
  if (!path || !classifyAuditedFile(path)) return "";

  let findings: ReadabilityFinding[] = [];
  if (FULL_WRITE_TOOLS.has(tool)) {
    const content =
      typeof args.content === "string"
        ? args.content
        : typeof args.Content === "string"
          ? args.Content
          : typeof args.CodeContent === "string"
            ? args.CodeContent
            : undefined;
    if (content === undefined) return "";
    findings = auditFileContent(path, content);
  } else if (EDIT_TOOLS.has(tool)) {
    for (const pair of extractEditPairs(args)) {
      const added = newlyIntroducedEditLines(
        pair.oldText,
        pair.newText,
        pair.startLine ?? 1,
      );
      findings.push(...auditAddedLines(path, added));
      if (findings.length >= MAX_FINDINGS_PER_FILE) break;
    }
  } else {
    return "";
  }

  if (findings.length === 0) return "";
  const summary = findings
    .slice(0, 3)
    .map((f) => `${f.file}:${f.line} (${f.rule})`)
    .join(", ");
  const extra = findings.length > 3 ? ` (+${findings.length - 3} more)` : "";
  return `[readability warning] ${findings.length} newly written line(s) look crammed or flattened: ${summary}${extra}. Unpack onto idiomatic multi-line formatting and run formatters across every touched file type before settling.`;
}

interface TrackedFinding {
  readonly finding: ReadabilityFinding;
  readonly rawTrimmed: string;
}

function extractShellCommand(
  args: Record<string, unknown>,
): string | undefined {
  const cmd =
    typeof args.command === "string"
      ? args.command
      : typeof args.CommandLine === "string"
        ? args.CommandLine
        : undefined;
  return cmd?.trim() || undefined;
}

interface ShellHeredocWrite {
  readonly path: string;
  readonly content: string;
  readonly append: boolean;
}

function extractShellHeredocWrites(command: string): ShellHeredocWrite[] {
  if (!command.includes("<<")) return [];
  const writes: ShellHeredocWrite[] = [];
  const lines = command.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const header = lines[i] ?? "";
    const catAfter =
      /\bcat\s+<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*(>>?)\s*["']?([^\s"';&|]+)["']?/.exec(
        header,
      );
    const catBefore =
      /\bcat\s*(>>?)\s*["']?([^\s"';&|]+)["']?\s+<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/.exec(
        header,
      );
    const teeMatch =
      /\btee\s+(-a\s+)?["']?([^\s"';&|]+)["']?\s+<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/.exec(
        header,
      );

    let delim: string | undefined;
    let targetPath: string | undefined;
    let append = false;
    if (catAfter?.[1] && catAfter[2] && catAfter[3]) {
      delim = catAfter[1];
      append = catAfter[2] === ">>";
      targetPath = catAfter[3];
    } else if (catBefore?.[1] && catBefore[2] && catBefore[3]) {
      append = catBefore[1] === ">>";
      targetPath = catBefore[2];
      delim = catBefore[3];
    } else if (teeMatch?.[2] && teeMatch[3]) {
      append = Boolean(teeMatch[1]);
      targetPath = teeMatch[2];
      delim = teeMatch[3];
    }
    if (!delim || !targetPath) continue;

    const bodyLines: string[] = [];
    let closed = false;
    for (let j = i + 1; j < lines.length; j++) {
      if ((lines[j] ?? "").trim() === delim) {
        i = j;
        closed = true;
        break;
      }
      bodyLines.push(lines[j] ?? "");
    }
    if (closed) {
      writes.push({
        path: targetPath,
        content: bodyLines.join("\n"),
        append,
      });
    }
  }
  return writes;
}

function findTrackedKey(
  map: Map<string, TrackedFinding[]>,
  normPath: string,
): string {
  if (map.has(normPath)) return normPath;
  for (const existing of map.keys()) {
    if (
      existing.endsWith(`/${normPath}`) ||
      normPath.endsWith(`/${existing}`)
    ) {
      return existing;
    }
  }
  return normPath;
}

function extractFormatterTargets(segment: string): string[] | null {
  // Split shell tokens after the formatter subcommand; if any token is `.` or
  // there are no explicit path tokens (e.g. `bun run fix`, `cargo fmt`),
  // return `null` to indicate whole-repo formatting for those extensions.
  const tokens = segment
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
  const paths: string[] = [];
  for (const tok of tokens) {
    if (tok === "." || tok === "./" || tok === "*") return null;
    if (tok.startsWith("-")) continue;
    if (
      /^(?:bun|npx|pnpm|yarn|npm|uv|python3?|run|exec|check|format|fix|fmt|biome|prettier|eslint|ruff|black|autopep8|yapf|djlint|djhtml|gofmt|goimports|rustfmt|cargo|clang-format|rubocop)$/.test(
        tok.toLowerCase(),
      )
    ) {
      continue;
    }
    const norm = normalizePath(tok).replace(/\/+$/, "");
    if (norm) paths.push(norm);
  }
  return paths.length > 0 ? paths : null;
}

function pathMatchesTarget(fileKey: string, target: string): boolean {
  if (fileKey === target) return true;
  if (fileKey.endsWith(`/${target}`) || target.endsWith(`/${fileKey}`)) {
    return true;
  }
  if (fileKey.startsWith(`${target}/`)) return true;
  if (fileKey.includes(`/${target}/`)) return true;
  return false;
}

function clearFormattedFiles(
  findingsByFile: Map<string, TrackedFinding[]>,
  command: string,
): void {
  for (const segment of command.split(/[;\n|&]+/)) {
    const seg = segment.trim();
    if (!seg) continue;
    const clearedExts = new Set<string>();
    for (const rule of FORMATTER_RULES) {
      if (rule.re.test(seg)) {
        for (const ext of rule.exts) clearedExts.add(ext);
      }
    }
    if (clearedExts.size === 0) continue;
    const targets = extractFormatterTargets(seg);
    for (const key of [...findingsByFile.keys()]) {
      if (!clearedExts.has(fileExtension(key))) continue;
      if (targets === null || targets.some((t) => pathMatchesTarget(key, t))) {
        findingsByFile.delete(key);
      }
    }
  }
}

function clearRevertedOrDeletedFiles(
  findingsByFile: Map<string, TrackedFinding[]>,
  command: string,
): void {
  if (/\bgit\s+reset\s+--hard\b/i.test(command)) {
    findingsByFile.clear();
    return;
  }
  const revertMatch =
    /\b(?:git\s+(?:checkout\s+--|restore|rm)|rm\s+(?:-[a-zA-Z]{1,8}\s+){0,8})([^\n;&|]+)/.exec(
      command,
    );
  if (!revertMatch?.[1]) return;
  const targets = revertMatch[1]
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/^['"]|['"]$/g, ""))
    .filter((t) => t && !t.startsWith("-"));
  if (targets.length === 0) return;
  if (targets.includes(".")) {
    findingsByFile.clear();
    return;
  }
  for (const target of targets) {
    const norm = normalizePath(target);
    if (!norm) continue;
    const key = findTrackedKey(findingsByFile, norm);
    findingsByFile.delete(key);
  }
}

function toTrackedFindings(
  findings: readonly ReadabilityFinding[],
  linesByNum: Map<number, string>,
): TrackedFinding[] {
  return findings.map((finding) => ({
    finding,
    rawTrimmed: (linesByNum.get(finding.line) ?? "").trim(),
  }));
}

function formatSettlementReason(
  findings: readonly ReadabilityFinding[],
): string {
  // Never echo raw untrusted file content in the Hub settlement error message:
  // include only sanitized file path, line number, rule, and fixed guidance.
  const shown = findings
    .slice(0, MAX_REASON_FINDINGS)
    .map((f) => `- ${f.file}:${f.line} [${f.rule}] ${f.message}`)
    .join("\n");
  const extra =
    findings.length > MAX_REASON_FINDINGS
      ? `\n...and ${findings.length - MAX_REASON_FINDINGS} more readability finding(s).`
      : "";
  return [
    `Code readability check failed: found ${findings.length} crammed or flattened line(s) in this task's edits:`,
    shown + extra,
    "Unpack these lines into clean, idiomatic multi-line formatting and run formatters/linters across every touched file type (including HTML templates, JS, CSS, TS, and Python) before calling task_settle (pass skipReadabilityCheck: true only for documented generated/fixture exceptions).",
  ].join("\n");
}

/**
 * Evaluates a task's ordered trace steps to determine whether newly written or
 * modified code/template lines contain unresolved readability violations
 * (HTML/template mega-lines, crammed multi-statement lines, or golfed code).
 */
export function checkTaskReadability(
  steps: readonly GuardStepInput[],
): ReadabilityGuardResult {
  const succeededResults = new Map<string, string>();
  for (const step of steps) {
    if (step.kind !== "tool_result") continue;
    const data = stepData(step);
    const callId = typeof data.callId === "string" ? data.callId : undefined;
    const status = data.status;
    const exitCode = data.exitCode;
    if (
      callId &&
      status === "ok" &&
      (exitCode === undefined || exitCode === 0)
    ) {
      succeededResults.set(
        callId,
        typeof data.output === "string" ? data.output : "",
      );
    }
  }

  const findingsByFile = new Map<string, TrackedFinding[]>();
  const contentByFile = new Map<string, string>();
  let sawCodeMutation = false;

  for (const step of steps) {
    if (step.kind !== "tool_call") continue;
    const data = stepData(step);
    const callId = typeof data.callId === "string" ? data.callId : undefined;
    if (!callId || !succeededResults.has(callId)) continue;
    const rawTool = typeof data.tool === "string" ? data.tool : "";
    const tool = canonicalToolName(rawTool);
    const args = asRecord(data.args);
    if (!args) continue;

    if (FULL_WRITE_TOOLS.has(tool)) {
      const rawPath = extractPathArg(args);
      const content =
        typeof args.content === "string"
          ? args.content
          : typeof args.Content === "string"
            ? args.Content
            : typeof args.CodeContent === "string"
              ? args.CodeContent
              : undefined;
      if (!rawPath || content === undefined) continue;
      sawCodeMutation = true;
      const norm = normalizePath(rawPath);
      const key = findTrackedKey(findingsByFile, norm);
      const append = args.append === true || args.Append === true;
      if (!classifyAuditedFile(norm)) {
        findingsByFile.delete(key);
        continue;
      }
      if (append) {
        const prevContent = contentByFile.get(key) ?? "";
        const baseLine = prevContent
          ? prevContent.split(/\r?\n/).length + 1
          : 1;
        const appendedLines = content.split(/\r?\n/);
        const entries: AuditedLine[] = appendedLines.map((text, idx) => ({
          line: baseLine + idx,
          text,
        }));
        const lineMap = new Map(entries.map((e) => [e.line, e.text]));
        const nextFindings = toTrackedFindings(
          auditAddedLines(norm, entries),
          lineMap,
        );
        const existing = findingsByFile.get(key) ?? [];
        const combined = [...existing, ...nextFindings].slice(
          0,
          MAX_FINDINGS_PER_FILE,
        );
        if (combined.length > 0) findingsByFile.set(key, combined);
        contentByFile.set(
          key,
          prevContent ? `${prevContent}\n${content}` : content,
        );
      } else {
        contentByFile.set(key, content);
        const rawLines = content.split(/\r?\n/);
        const lineMap = new Map<number, string>();
        for (let i = 0; i < rawLines.length; i++) {
          lineMap.set(i + 1, rawLines[i] ?? "");
        }
        const nextFindings = toTrackedFindings(
          auditFileContent(norm, content),
          lineMap,
        );
        if (nextFindings.length > 0) findingsByFile.set(key, nextFindings);
        else findingsByFile.delete(key);
      }
      continue;
    }

    if (EDIT_TOOLS.has(tool)) {
      const rawPath = extractPathArg(args);
      if (!rawPath) continue;
      sawCodeMutation = true;
      const norm = normalizePath(rawPath);
      if (!classifyAuditedFile(norm)) continue;
      const key = findTrackedKey(findingsByFile, norm);
      const pairs = extractEditPairs(args);
      if (pairs.length === 0) continue;

      let existing = findingsByFile.get(key) ?? [];
      let trackedContent = contentByFile.get(key);

      for (const pair of pairs) {
        const removedTrimmed = new Set(
          pair.oldText
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean),
        );
        if (removedTrimmed.size > 0 && existing.length > 0) {
          existing = existing.filter(
            (item) => !item.rawTrimmed || !removedTrimmed.has(item.rawTrimmed),
          );
        }

        let baseLine = pair.startLine ?? 1;
        if (trackedContent !== undefined && pair.oldText) {
          const idx = trackedContent.indexOf(pair.oldText);
          if (idx >= 0) {
            baseLine = trackedContent.slice(0, idx).split(/\r?\n/).length;
            trackedContent =
              trackedContent.slice(0, idx) +
              pair.newText +
              trackedContent.slice(idx + pair.oldText.length);
            contentByFile.set(key, trackedContent);
          }
        }

        const added = newlyIntroducedEditLines(
          pair.oldText,
          pair.newText,
          baseLine,
        );
        const lineMap = new Map(added.map((e) => [e.line, e.text]));
        const nextFindings = toTrackedFindings(
          auditAddedLines(norm, added),
          lineMap,
        );
        if (nextFindings.length > 0) {
          existing = [...existing, ...nextFindings].slice(
            0,
            MAX_FINDINGS_PER_FILE,
          );
        }
      }

      if (existing.length > 0) findingsByFile.set(key, existing);
      else findingsByFile.delete(key);
      continue;
    }

    if (PATCH_TOOLS.has(tool)) {
      const rawPatch =
        typeof args.patch === "string"
          ? args.patch
          : typeof args.input === "string"
            ? args.input
            : typeof args.diff === "string"
              ? args.diff
              : undefined;
      if (!rawPatch) continue;
      sawCodeMutation = true;
      for (const parsed of parseUnifiedDiffFiles(rawPatch)) {
        if (!classifyAuditedFile(parsed.file)) continue;
        const key = findTrackedKey(findingsByFile, parsed.file);
        let existing = (findingsByFile.get(key) ?? []).filter(
          (item) =>
            !item.rawTrimmed || !parsed.removedTrimmed.has(item.rawTrimmed),
        );
        const lineMap = new Map(parsed.added.map((e) => [e.line, e.text]));
        const nextFindings = toTrackedFindings(
          auditAddedLines(parsed.file, parsed.added),
          lineMap,
        );
        existing = [...existing, ...nextFindings].slice(
          0,
          MAX_FINDINGS_PER_FILE,
        );
        if (existing.length > 0) findingsByFile.set(key, existing);
        else findingsByFile.delete(key);
      }
      continue;
    }

    if (SHELL_TOOLS.has(tool)) {
      const cmd = extractShellCommand(args);
      if (!cmd) continue;

      for (const hw of extractShellHeredocWrites(cmd)) {
        sawCodeMutation = true;
        const norm = normalizePath(hw.path);
        const key = findTrackedKey(findingsByFile, norm);
        if (!classifyAuditedFile(norm)) {
          findingsByFile.delete(key);
          continue;
        }
        const rawLines = hw.content.split(/\r?\n/);
        const lineMap = new Map<number, string>();
        for (let i = 0; i < rawLines.length; i++) {
          lineMap.set(i + 1, rawLines[i] ?? "");
        }
        const nextFindings = toTrackedFindings(
          auditFileContent(norm, hw.content),
          lineMap,
        );
        if (hw.append) {
          const combined = [
            ...(findingsByFile.get(key) ?? []),
            ...nextFindings,
          ].slice(0, MAX_FINDINGS_PER_FILE);
          if (combined.length > 0) findingsByFile.set(key, combined);
        } else if (nextFindings.length > 0) {
          findingsByFile.set(key, nextFindings);
        } else {
          findingsByFile.delete(key);
        }
      }

      if (SHELL_MUTATION_RE.test(cmd)) {
        sawCodeMutation = true;
      }

      clearFormattedFiles(findingsByFile, cmd);
      clearRevertedOrDeletedFiles(findingsByFile, cmd);

      // If this task mutated code and then ran a working-tree `git diff`,
      // use the fresh diff output to catch script-written files and refresh
      // per-file status when fixed.
      if (sawCodeMutation && WORKING_TREE_DIFF_RE.test(cmd)) {
        const output = succeededResults.get(callId) ?? "";
        if (output.includes("+++ ")) {
          for (const parsed of parseUnifiedDiffFiles(output)) {
            if (!classifyAuditedFile(parsed.file)) continue;
            const key = findTrackedKey(findingsByFile, parsed.file);
            const lineMap = new Map(parsed.added.map((e) => [e.line, e.text]));
            const nextFindings = toTrackedFindings(
              auditAddedLines(parsed.file, parsed.added),
              lineMap,
            );
            if (nextFindings.length > 0) {
              findingsByFile.set(key, nextFindings);
            } else {
              findingsByFile.delete(key);
            }
          }
        }
      }
    }
  }

  const allFindings: ReadabilityFinding[] = [];
  for (const items of findingsByFile.values()) {
    for (const item of items) {
      allFindings.push(item.finding);
    }
  }

  if (allFindings.length === 0) {
    return { blocked: false, findings: [] };
  }

  return {
    blocked: true,
    findings: allFindings,
    reason: formatSettlementReason(allFindings),
  };
}
