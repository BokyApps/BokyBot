/**
 * Structured JSON logger with secret scrubbing (SEC-23).
 * Keys matching SECRET_KEY are redacted; registered secrets (and their encoded forms)
 * plus well-known credential shapes are scrubbed before escaping and truncation.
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

export interface CredentialRule {
  kind: QuarantineKind;
  label: string;
  pattern: RegExp;
}

/** Credential shapes scrubbed whether or not registered; shared with H-64 quarantine detector. */
export const CREDENTIAL_RULES: readonly CredentialRule[] = [
  {
    kind: "api_key",
    label: "Google OAuth secret (GOCSPX-••••)",
    pattern: /\bGOCSPX-[A-Za-z0-9_-]{28}\b/g,
  },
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
  {
    kind: "token",
    label: "JWT (eyJ••••)",
    pattern:
      /(?<![\w-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  },
  {
    kind: "token",
    label: "Bearer token",
    pattern: /\b([Bb]earer\s+)[A-Za-z0-9._~+/-]{20,}=*/g,
  },
  {
    kind: "token",
    label: "Hub proxy token",
    pattern: PROXY_TOKEN_PATTERN,
  },
  {
    kind: "token",
    label: "BokyBot bridge token (boky_ext_••••)",
    pattern: /(?<![A-Za-z0-9])boky_ext_[A-Za-z0-9_-]{20,}/g,
  },
];

export const CREDENTIAL_PATTERNS: readonly RegExp[] = CREDENTIAL_RULES.map(
  (r) => r.pattern,
);

// Single-pass prefilter covering every prefix in CREDENTIAL_RULES so clean strings skip all 27 regexes.
const CREDENTIAL_PREFILTER =
  /GOCSPX-|sk-|sk_|rk_|xai-|gsk_|tvly-|gh[pousr]_|github_pat_|glpat-|hf_|npm_|dop_v1_|AKIA|ASIA|A3T|ABIA|ACCA|AIza|xox[abposre]-|hv[sbr]\.|eyJ|[Bb]earer\s|bkp1\.|boky_ext_/;

const PEM_BEGIN = /-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_END = /-----END[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_BODY = /[A-Za-z0-9+/=\s]*/y;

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

/** Replaces every PEM private key and {@link CREDENTIAL_PATTERNS} match with `[redacted]`. */
export function scrubCredentials(text: string): string {
  let out = scrubPem(text);
  if (!CREDENTIAL_PREFILTER.test(out)) return out;
  for (const pattern of CREDENTIAL_PATTERNS) {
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
const MIN_SECRET_LENGTH = 8;
const MAX_DEPTH = 4;
const MAX_STRING = 500;

export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  addSecret(value: string): () => void;
  scrub(text: string): string;
  scrubKnown(text: string): string;
  setLevel?(level: LogLevel): void;
}

export interface LoggerOptions {
  level?: LogLevel;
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
  const secrets = new Map<string, number>();
  let redactor: Redactor | undefined;
  let multiline: string[] = [];

  const scrubKnown = (text: string): string => {
    if (!redactor) {
      redactor = createRedactor([...secrets.keys()]);
      multiline = [...secrets.keys()]
        .filter((s) => /[\r\n]/.test(s))
        .flatMap((s) => [s, [...s].reverse().join("")])
        .sort((a, b) => b.length - a.length);
    }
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
      msg: truncate(scrub(msg)),
    };
    if (fields) {
      for (const [key, value] of Object.entries(fields)) {
        if (key === "t" || key === "level" || key === "msg") continue;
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

/** Runs `scrub` over every string and key in `value`, preserving structure. */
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
