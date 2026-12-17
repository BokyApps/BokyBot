/**
 * A tiny structured logger: one JSON object per line. It exists mainly to make one
 * promise: tokens and other secrets never reach the log.
 *
 * - A field whose key looks secret (`token`, `authorization`, `password`...) is replaced.
 * - Any secret value registered with `addSecret` is scrubbed from every string that goes into
 *   the line, before JSON escaping and before truncation, so it is also removed from error
 *   messages and nested values. (After escaping, a secret containing `"` or `\` no longer
 *   appears verbatim, so scrubbing the finished line alone would miss it.)
 * - Errors are logged as `{ name, message }`, never as a stack or a cause chain.
 * - JSON escaping keeps a hostile string (a header, a path) from forging extra log lines.
 * - SEC-23: a registered secret is also scrubbed in every encoded spelling the node's
 *   redactor knows (`secretForms`: base64 at each alignment, hex, reversed), and text shaped
 *   like a well-known credential ({@link CREDENTIAL_PATTERNS}) is scrubbed even when nobody
 *   registered it. `scrub` is what the agent loop runs over everything bound for the trace,
 *   the model and the chat, so the same rules hold there.
 */

import { createRedactor, type Redactor } from "@bokybot/node/redact";
import { PROXY_TOKEN_PATTERN, type QuarantineKind } from "@bokybot/protocol";

export const LOG_LEVELS = ["debug", "info", "warn", "error", "silent"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

const RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

/** One well-known credential shape: how to scrub it, and how to describe it to its owner. */
export interface CredentialRule {
  kind: QuarantineKind;
  /** Short, human label for a quarantine card ("OpenAI-style key"), never the value. */
  label: string;
  pattern: RegExp;
}

/**
 * Credential shapes scrubbed whether or not they were registered (SEC-23): a tool that reads
 * `~/.config` or an `.env` file can print a key the Hub never saw. Each has a fixed prefix
 * and a length floor, so ordinary text and code don't match. Shapes from gitleaks' rules
 * (`config/gitleaks.toml`), loosened to match any length past the floor; `xai-` and `gsk_`
 * (xAI, Groq) have no gitleaks rule and use the documented prefix with a 32-character floor.
 *
 * H-64 reuses this same list as its detector's fixed-shape half, so a key the scrubber would
 * redact is also a key the quarantine holds. `label` exists only to name the kind on the card.
 */
export const CREDENTIAL_RULES: readonly CredentialRule[] = [
  {
    kind: "api_key",
    label: "Google OAuth secret (GOCSPX-••••)",
    pattern: /\bGOCSPX-[A-Za-z0-9_-]{28}\b/g,
  },
  // Anthropic, OpenAI and OpenAI-compatible `sk-` keys; Stripe `sk_`/`rk_`.
  {
    kind: "api_key",
    label: "OpenAI-style key (sk-••••)",
    pattern: /\bsk-[A-Za-z0-9_-]{32,}/g,
  },
  {
    kind: "api_key",
    label: "Stripe key (sk_••••)",
    pattern: /\bsk_(?:test|live|prod)_[A-Za-z0-9]{10,}/g,
  },
  {
    kind: "api_key",
    label: "Stripe key (rk_••••)",
    pattern: /\brk_(?:test|live|prod)_[A-Za-z0-9]{10,}/g,
  },
  {
    kind: "api_key",
    label: "xAI key (xai-••••)",
    pattern: /\bxai-[A-Za-z0-9_-]{32,}/g,
  },
  {
    kind: "api_key",
    label: "Groq key (gsk_••••)",
    pattern: /\bgsk_[A-Za-z0-9]{32,}/g,
  },
  {
    kind: "api_key",
    label: "Tavily key (tvly-••••)",
    pattern: /\btvly-[A-Za-z0-9_-]{20,}/g,
  },
  // GitHub, GitLab, Hugging Face, npm, DigitalOcean.
  {
    kind: "token",
    label: "GitHub token (ghp_••••)",
    pattern: /\bghp_[A-Za-z0-9]{36,}/g,
  },
  {
    kind: "token",
    label: "GitHub token (gho_••••)",
    pattern: /\bgho_[A-Za-z0-9]{36,}/g,
  },
  {
    kind: "token",
    label: "GitHub token (ghu_••••)",
    pattern: /\bghu_[A-Za-z0-9]{36,}/g,
  },
  {
    kind: "token",
    label: "GitHub token (ghs_••••)",
    pattern: /\bghs_[A-Za-z0-9]{36,}/g,
  },
  {
    kind: "token",
    label: "GitHub token (ghr_••••)",
    pattern: /\bghr_[A-Za-z0-9]{36,}/g,
  },
  {
    kind: "token",
    label: "GitHub token (github_pat_••••)",
    pattern: /\bgithub_pat_\w{22,}/g,
  },
  {
    kind: "token",
    label: "GitLab token (glpat-••••)",
    pattern: /\bglpat-[\w-]{20,}/g,
  },
  {
    kind: "token",
    label: "Hugging Face token (hf_••••)",
    pattern: /\bhf_[A-Za-z]{34,}/g,
  },
  {
    kind: "token",
    label: "npm token (npm_••••)",
    pattern: /\bnpm_[A-Za-z0-9]{36,}/g,
  },
  {
    kind: "token",
    label: "DigitalOcean token (dop_v1_••••)",
    pattern: /\bdop_v1_[a-f0-9]{64}/g,
  },
  // AWS access key ids, Google API keys, Slack tokens, HashiCorp Vault / OpenBao tokens.
  {
    kind: "api_key",
    label: "AWS access key (AKIA••••)",
    pattern: /\bAKIA[A-Z2-7]{16}\b/g,
  },
  {
    kind: "api_key",
    label: "AWS access key (ASIA••••)",
    pattern: /\bASIA[A-Z2-7]{16}\b/g,
  },
  {
    kind: "api_key",
    label: "AWS access key",
    pattern: /\b(?:A3T[A-Z0-9]|ABIA|ACCA)[A-Z2-7]{16}\b/g,
  },
  {
    kind: "api_key",
    label: "Google API key (AIza••••)",
    pattern: /\bAIza[\w-]{35}/g,
  },
  {
    kind: "token",
    label: "Slack token (xox-••••)",
    pattern: /\bxox[abposre]-[A-Za-z0-9-]{10,}/g,
  },
  {
    kind: "token",
    label: "HashiCorp Vault token (hv••••)",
    pattern: /\bhv[sbr]\.[\w-]{24,}/g,
  },
  // A JWT (OAuth access and ID tokens): three base64url parts, the first two JSON objects.
  // It may not start inside a base64url run: from every `eyJ` in one long run without a
  // dot the first part would rescan to the end of the run, which is quadratic (SEC-23
  // re-review: 128 KB of `eyJ-` took 3 s).
  {
    kind: "token",
    label: "JWT (eyJ••••)",
    pattern:
      /(?<![\w-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  },
  // Bearer credentials in a header someone printed; `scrubCredentials` puts the keyword
  // back. Matched forward, not with `(?<=Bearer\s+)`: that lookbehind runs at every
  // position and scans back over the whole whitespace run before it, so 128 KB of blank
  // output held the Hub for over 10 s (SEC-23 re-review).
  {
    kind: "token",
    label: "Bearer token",
    pattern: /\b([Bb]earer\s+)[A-Za-z0-9._~+/-]{20,}=*/g,
  },
  // The Hub's own LLM proxy tokens (H-18).
  {
    kind: "token",
    label: "Hub proxy token",
    pattern: PROXY_TOKEN_PATTERN,
  },
  // External Bot Bridge: an external app's bearer token (B8), standalone, not only after
  // "Bearer". The lookbehind keeps it from starting mid-word.
  {
    kind: "token",
    label: "BokyBot bridge token (boky_ext_••••)",
    pattern: /(?<![A-Za-z0-9])boky_ext_[A-Za-z0-9_-]{20,}/g,
  },
];

/**
 * The patterns alone, for the scrubber in load order. Derived from {@link CREDENTIAL_RULES}
 * so the scrubber and the H-64 detector can never drift.
 */
export const CREDENTIAL_PATTERNS: readonly RegExp[] = CREDENTIAL_RULES.map(
  (r) => r.pattern,
);

const PEM_BEGIN = /-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_END = /-----END[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----/g;
/** The base64 body after a BEGIN line, for a block whose END never came. */
const PEM_BODY = /[A-Za-z0-9+/=\s]*/y;

/**
 * `text` with every PEM private key block replaced, in one pass. A lazy
 * `BEGIN[\s\S]*?END` regex rescans to the end of the text from every BEGIN
 * line that has no END, which is quadratic: a tool printing a few hundred KB
 * of BEGIN lines held the agent loop for seconds (SEC-23 review M2). Here each
 * END search starts where the last one stopped, and once one fails no later
 * BEGIN can have an END, so the scan stays linear. A block cut off before its
 * END (output truncated at the cap) still loses its header and key body.
 */
function scrubPem(text: string): string {
  if (!text.includes("-----BEGIN")) return text;
  let out = "";
  let at = 0;
  let endSeen = true;
  PEM_BEGIN.lastIndex = 0;
  for (let begin = PEM_BEGIN.exec(text); begin; ) {
    let stop = -1;
    if (endSeen) {
      PEM_END.lastIndex = PEM_BEGIN.lastIndex;
      const end = PEM_END.exec(text);
      if (end) stop = PEM_END.lastIndex;
      else endSeen = false;
    }
    if (stop === -1) {
      PEM_BODY.lastIndex = PEM_BEGIN.lastIndex;
      PEM_BODY.exec(text);
      stop = PEM_BODY.lastIndex;
    }
    out += text.slice(at, begin.index) + REDACTED;
    at = stop;
    PEM_BEGIN.lastIndex = stop;
    begin = PEM_BEGIN.exec(text);
  }
  return out + text.slice(at);
}

/**
 * `text` with every PEM private key and every {@link CREDENTIAL_PATTERNS}
 * match replaced.
 */
export function scrubCredentials(text: string): string {
  let out = scrubPem(text);
  for (const pattern of CREDENTIAL_PATTERNS) {
    // A pattern's one capture group, if it has one, is context to keep (`Bearer `);
    // without a group the second argument is the match offset, a number.
    out = out.replace(
      pattern,
      (_match: string, keep: unknown) =>
        (typeof keep === "string" ? keep : "") + REDACTED,
    );
  }
  return out;
}

const SECRET_KEY =
  /token|secret|password|passwd|authorization|cookie|credential|api[-_]?key|nonce/i;
const REDACTED = "[redacted]";
/** Shorter values would redact innocent substrings (and add no protection). */
const MIN_SECRET_LENGTH = 8;
const MAX_DEPTH = 4;
const MAX_STRING = 500;

export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  /**
   * Registers a secret value that must never appear in any later log line. Returns a
   * release: a secret that is no longer in use (a rotated provider key) can stop costing
   * every line a scan. Registrations are counted, so one holder releasing never unredacts a
   * value another holder registered too. Most secrets are never released.
   */
  addSecret(value: string): () => void;
  /**
   * `text` with every registered secret replaced, for text that leaves the Hub other than
   * as a log line (M-04: what is sent to the memory provider).
   */
  scrub(text: string): string;
  /**
   * `text` with only the registered secrets replaced, not the well-known shapes: H-64 runs
   * it before its detector, so a value already in the vault keeps `[redacted]` and only an
   * unknown credential is held as a new find.
   */
  scrubKnown(text: string): string;
  /**
   * RF-14: updates the logger's minimum emitted level after DB runtime config resolves at
   * startup. Optional so custom test loggers and `silentLogger` remain unaffected.
   */
  setLevel?(level: LogLevel): void;
}

export interface LoggerOptions {
  level?: LogLevel;
  /** Where finished lines go. Default: stderr. */
  sink?: (line: string) => void;
  now?: () => Date;
}

const defaultSink = (line: string) => {
  process.stderr.write(`${line}\n`);
};

export function createLogger(options: LoggerOptions = {}): Logger {
  let threshold = RANK[options.level ?? "info"];
  const sink = options.sink ?? defaultSink;
  const now = options.now ?? (() => new Date());
  /** Secret → how many holders registered it. */
  const secrets = new Map<string, number>();
  /** The node's redactor over every registered secret; rebuilt on change. */
  let redactor: Redactor | undefined;
  /** Registered secrets that hold a line break themselves, longest first. */
  let multiline: string[] = [];

  const scrubKnown = (text: string): string => {
    // The node's redactor, not a `replaceAll` per spelling: it also finds a
    // spelling folded over several lines (`base64` wraps at 76 columns,
    // `xxd -p` at 60), which a plain substring search misses (SEC-23 review M1).
    if (!redactor) {
      redactor = createRedactor([...secrets.keys()]);
      multiline = [...secrets.keys()]
        .filter((s) => /[\r\n]/.test(s))
        .flatMap((s) => [s, [...s].reverse().join("")])
        .sort((a, b) => b.length - a.length);
    }
    // The redactor matches with line breaks taken out of the text, so a secret
    // with one inside it is matched exactly first; its encodings have none.
    let out = text;
    for (const s of multiline) out = out.replaceAll(s, REDACTED);
    return redactor.redact(out);
  };
  const scrub = (text: string): string => scrubCredentials(scrubKnown(text));

  const emit = (
    level: Exclude<LogLevel, "silent">,
    msg: string,
    fields?: LogFields,
  ) => {
    if (RANK[level] < threshold) return;
    const entry: Record<string, unknown> = {
      t: now().toISOString(),
      level,
      // Scrub before truncating: a secret that straddles the cap would otherwise survive
      // as a prefix of itself, with no full value left for `replaceAll` to match.
      msg: truncate(scrub(msg)),
    };
    if (fields) {
      for (const [key, value] of Object.entries(fields)) {
        if (key === "t" || key === "level" || key === "msg") continue;
        // Scrub the key too: a secret in a key is escaped by serialization just like a value.
        entry[scrub(key)] = SECRET_KEY.test(key)
          ? REDACTED
          : sanitize(value, 0, scrub);
      }
    }
    let line: string;
    try {
      line = JSON.stringify(entry);
    } catch {
      line = JSON.stringify({ t: entry.t, level, msg: entry.msg });
    }
    try {
      // Values and keys are scrubbed above; this is the backstop for anything the walk
      // could not reach (a number holding a secret, a nested key) as raw text.
      sink(scrub(line));
    } catch {
      // Logging must never take the Hub down.
    }
  };

  return {
    debug: (msg, fields) => emit("debug", msg, fields),
    info: (msg, fields) => emit("info", msg, fields),
    warn: (msg, fields) => emit("warn", msg, fields),
    error: (msg, fields) => emit("error", msg, fields),
    scrub,
    scrubKnown,
    setLevel(level) {
      threshold = RANK[level];
    },
    addSecret(value) {
      if (value.length < MIN_SECRET_LENGTH) return () => {};
      const held = secrets.get(value) ?? 0;
      secrets.set(value, held + 1);
      if (held === 0) redactor = undefined;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const n = (secrets.get(value) ?? 1) - 1;
        if (n <= 0) {
          secrets.delete(value);
          redactor = undefined;
        } else secrets.set(value, n);
      };
    },
  };
}

/**
 * A copy of `value` with `scrub` run over every string in it, keys included, structure kept.
 * For records that leave as structured data (a trace step), where scrubbing the serialized
 * form would miss a secret that JSON escaping changed.
 */
export function scrubDeep<T>(value: T, scrub: (text: string) => string): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return scrub(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[scrub(k)] = walk(x);
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

/** A logger that drops everything (tests). Immutable so boot level sync never un-silences it. */
const _silent = createLogger({ level: "silent" });
export const silentLogger: Logger = Object.freeze({
  debug: _silent.debug,
  info: _silent.info,
  warn: _silent.warn,
  error: _silent.error,
  addSecret: _silent.addSecret,
  scrub: _silent.scrub,
  scrubKnown: _silent.scrubKnown,
});

function truncate(s: string): string {
  return s.length > MAX_STRING ? `${s.slice(0, MAX_STRING)}...` : s;
}

function sanitize(
  value: unknown,
  depth: number,
  scrub: (text: string) => string,
): unknown {
  if (value === null || value === undefined) return value;
  switch (typeof value) {
    case "string":
      // Scrubbed before the cap, so a long secret can't leave a readable prefix behind.
      return truncate(scrub(value));
    case "number":
    case "boolean":
      return value;
    case "bigint":
      return value.toString();
    case "object":
      break;
    default:
      return `[${typeof value}]`;
  }
  if (value instanceof Error) {
    return { name: value.name, message: truncate(scrub(value.message)) };
  }
  if (depth >= MAX_DEPTH) return "[truncated]";
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((v) => sanitize(v, depth + 1, scrub));
  }
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value).slice(0, 30)) {
    out[scrub(key)] = SECRET_KEY.test(key)
      ? REDACTED
      : sanitize(v, depth + 1, scrub);
  }
  return out;
}
