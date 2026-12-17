/**
 * The one credential detector (H-64): what a run comes across that should be held in the
 * vault instead of reaching the model.
 *
 * Three sources, in this order:
 *  - SEC-23's {@link CREDENTIAL_RULES}, the well-known key shapes the scrubber already
 *    knows, reused here so a value the scrubber would redact is also one quarantine holds;
 *  - PEM private key blocks with a real key body, from BEGIN to END (or to where the
 *    output was cut off);
 *  - an assignment rule: `NAME=value`, `"name": "value"`, `'name': 'value'` or
 *    `name: value` (single- or double-quoted, as `.env`, YAML, JSON and Python write them)
 *    where the name, read as whole words, says password, secret, token, api key or private
 *    key and the value is a real-looking 8+ character value (not `changeme`, `<your-key>`,
 *    `***`, a hash/UUID/path/URL/code expression, or only digits).
 *
 * No bare entropy rule: a hash, a commit id or a UUID would all be held back and break
 * ordinary work (H-64). Detection is heuristic; it misses secrets and flags harmless values.
 */
import { ID_PREFIXES, type QuarantineKind } from "@bokybot/protocol";
import { CREDENTIAL_RULES } from "../log.ts";

export interface SecretHit {
  kind: QuarantineKind;
  /** A short label for the card ("OpenAI-style key (sk-••••)"), never derived from the value. */
  label: string;
  /** The raw value, only ever handed to the vault by the caller. */
  value: string;
  start: number;
  end: number;
}

const PEM_BEGIN = /-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_END = /-----END[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_HEADER_LINE = /^[ \t]*[A-Za-z][A-Za-z0-9_-]*:[ \t][^\r\n]*$/;
const PEM_BLANK_LINE = /^[ \t]*$/;
/**
 * A base64 line in a truncated PEM (no END), tolerating optional diff prefixes (`+`/`-`),
 * `cat -n` line numbers, or log timestamps before the base64 payload.
 */
const PEM_TRUNCATED_BODY_LINE =
  /^(?:[ \t]*[+-][ \t]*|[ \t]*\d+[\t :]+|\[[^\]]+\][ \t]*|\d{4}-\d{2}-\d{2}[T ][^\s]+[ \t]+(?:[A-Z]+[ \t]+)?)?[ \t]*([A-Za-z0-9+/=]{4,})[ \t]*$/;
const PEM_ESCAPED_BODY = /(?:\\[rn]|[A-Za-z0-9+/= \t])+/y;
const PEM_SINGLE_LINE_BODY = /[ \t]+(?:[A-Za-z0-9+/=]+[ \t]*)+/y;
const PEM_MIN_BASE64 = /[A-Za-z0-9+/]{12}/;

/**
 * Ranges of PEM private key blocks containing actual key material, in one linear O(n) pass.
 *
 * Uses the `endSeen` guard so scanning stays linear even with many unclosed BEGIN headers.
 * Tolerates blank lines, RFC 1421/4880 headers, `git diff` / `cat -n` / timestamp line
 * prefixes, single-line space-separated PEMs, and JSON-escaped `\n` PEMs, while rejecting
 * bare string-literal headers (`placeholder="-----BEGIN PRIVATE KEY-----"`) and placeholder
 * bodies (`...`, `<paste private key here>`) via the `>=12` base64-char requirement.
 */
function pemRanges(text: string): { start: number; end: number }[] {
  if (!text.includes("-----BEGIN")) return [];
  const out: { start: number; end: number }[] = [];
  PEM_BEGIN.lastIndex = 0;
  let endSeen = true;
  let cachedEnd: RegExpExecArray | null = null;
  let cachedNextBegin = -1;

  for (let begin = PEM_BEGIN.exec(text); begin; begin = PEM_BEGIN.exec(text)) {
    const beginEnd = PEM_BEGIN.lastIndex;
    const ch = text[beginEnd];
    const isEscapedNl =
      ch === "\\" && (text[beginEnd + 1] === "n" || text[beginEnd + 1] === "r");
    const isSpaceOrNl = ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
    // Bare header literals like `placeholder="-----BEGIN PRIVATE KEY-----"` end at a quote/delimiter.
    if (!isSpaceOrNl && !isEscapedNl) continue;

    if (endSeen && (!cachedEnd || cachedEnd.index < beginEnd)) {
      PEM_END.lastIndex = beginEnd;
      cachedEnd = PEM_END.exec(text);
      if (!cachedEnd) endSeen = false;
    }

    if (cachedEnd) {
      if (cachedNextBegin < beginEnd) {
        cachedNextBegin = text.indexOf("-----BEGIN", beginEnd);
      }
      // Only pair this BEGIN with `cachedEnd` when no closer BEGIN sits between them.
      if (cachedNextBegin === -1 || cachedNextBegin > cachedEnd.index) {
        const body = text.slice(beginEnd, cachedEnd.index);
        const endStop = cachedEnd.index + cachedEnd[0].length;
        if (PEM_MIN_BASE64.test(body)) {
          out.push({ start: begin.index, end: endStop });
        }
        PEM_BEGIN.lastIndex = endStop;
        continue;
      }
    }

    // Truncated PEM (no matching END before EOF or before the next BEGIN): scan forward linearly.
    const limit =
      cachedNextBegin !== -1 && cachedNextBegin > beginEnd
        ? cachedNextBegin
        : text.length;

    if (isEscapedNl) {
      PEM_ESCAPED_BODY.lastIndex = beginEnd;
      const m = PEM_ESCAPED_BODY.exec(text);
      if (m) {
        let stop = Math.min(PEM_ESCAPED_BODY.lastIndex, limit);
        while (
          stop > beginEnd &&
          (text[stop - 1] === " " || text[stop - 1] === "\t")
        ) {
          stop--;
        }
        if (PEM_MIN_BASE64.test(text.slice(beginEnd, stop))) {
          out.push({ start: begin.index, end: stop });
          PEM_BEGIN.lastIndex = stop;
        }
      }
      continue;
    }

    let cursor = beginEnd;
    while (cursor < limit && (text[cursor] === " " || text[cursor] === "\t")) {
      cursor++;
    }
    if (text[cursor] === "\r" && text[cursor + 1] === "\n") {
      cursor += 2;
    } else if (text[cursor] === "\n") {
      cursor += 1;
    } else {
      // Single-line truncated PEM (space-separated base64 right after BEGIN).
      PEM_SINGLE_LINE_BODY.lastIndex = beginEnd;
      const m = PEM_SINGLE_LINE_BODY.exec(text);
      if (m) {
        let stop = Math.min(PEM_SINGLE_LINE_BODY.lastIndex, limit);
        while (
          stop > beginEnd &&
          (text[stop - 1] === " " || text[stop - 1] === "\t")
        ) {
          stop--;
        }
        if (PEM_MIN_BASE64.test(text.slice(beginEnd, stop))) {
          out.push({ start: begin.index, end: stop });
          PEM_BEGIN.lastIndex = stop;
        }
      }
      continue;
    }

    let inHeaders = true;
    let hasRealKeyBytes = false;
    let lastBodyEnd = -1;
    while (cursor < limit) {
      const lf = text.indexOf("\n", cursor);
      const lineEnd = lf === -1 || lf >= limit ? limit : lf;
      const rawLineEnd =
        lineEnd > cursor && text[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
      const line = text.slice(cursor, rawLineEnd);
      const nextCursor = lf === -1 || lf >= limit ? limit : lf + 1;

      if (inHeaders && PEM_HEADER_LINE.test(line)) {
        cursor = nextCursor;
        continue;
      }
      if (PEM_BLANK_LINE.test(line)) {
        inHeaders = false;
        cursor = nextCursor;
        continue;
      }
      const bodyMatch = PEM_TRUNCATED_BODY_LINE.exec(line);
      if (bodyMatch) {
        inHeaders = false;
        if (PEM_MIN_BASE64.test(bodyMatch[1] ?? "")) hasRealKeyBytes = true;
        let trimmedEnd = rawLineEnd;
        while (
          trimmedEnd > cursor &&
          (text[trimmedEnd - 1] === " " || text[trimmedEnd - 1] === "\t")
        ) {
          trimmedEnd--;
        }
        lastBodyEnd = trimmedEnd;
        cursor = nextCursor;
        continue;
      }
      break;
    }
    if (hasRealKeyBytes && lastBodyEnd > begin.index) {
      out.push({ start: begin.index, end: lastBodyEnd });
      PEM_BEGIN.lastIndex = lastBodyEnd;
    } else if (cursor > beginEnd) {
      PEM_BEGIN.lastIndex = cursor;
    }
  }
  return out;
}

/** The name part of `NAME=value` / `"name": "value"` / `name: value`, bounded. */
const ASSIGN_NAME = "[A-Za-z_][A-Za-z0-9_.-]{0,63}";

/** Quoted `.env` / shell assignments (`NAME="value"` / `NAME='value'`); never matches `==`/`===`/`=>`. */
const ASSIGN_ENV_DOUBLE = new RegExp(
  `(?:^|[\\s;,])(${ASSIGN_NAME})[ \\t]*=(?![=>])[ \\t]*"([^"\\r\\n]{8,})"`,
  "g",
);
const ASSIGN_ENV_SINGLE = new RegExp(
  `(?:^|[\\s;,])(${ASSIGN_NAME})[ \\t]*=(?![=>])[ \\t]*'([^'\\r\\n]{8,})'`,
  "g",
);
/** Unquoted `.env` / shell assignments (`NAME=value`); refuses leading quotes so it never backtracks. */
const ASSIGN_ENV_UNQUOTED = new RegExp(
  `(?:^|[\\s;,])(${ASSIGN_NAME})([ \\t]*=(?![=>])[ \\t]*)(?!["'\`])([^\\s"'\`&|;<>]{8,})`,
  "g",
);

/**
 * YAML assignments require line-start (optional `- ` list item) or `{`/`,` flow mapping,
 * preventing mid-sentence English colons (`username or password: required to fill`).
 * Never matches `::` or `:=`.
 */
const YAML_PREFIX = `(?:(?:^|\\r?\\n)[ \\t]*(?:-[ \\t]+)?|[{,][ \\t]*)`;
const ASSIGN_YAML_DOUBLE = new RegExp(
  `${YAML_PREFIX}(${ASSIGN_NAME})[ \\t]*:(?![:=])[ \\t]*"([^"\\r\\n]{8,})"`,
  "g",
);
const ASSIGN_YAML_SINGLE = new RegExp(
  `${YAML_PREFIX}(${ASSIGN_NAME})[ \\t]*:(?![:=])[ \\t]*'([^'\\r\\n]{8,})'`,
  "g",
);
const ASSIGN_YAML_UNQUOTED = new RegExp(
  `${YAML_PREFIX}(${ASSIGN_NAME})[ \\t]*:(?![:=])[ \\t]*(?!["'\`])([^\\s"'\`#,}<>]{8,})`,
  "g",
);

const ASSIGN_JSON = /"([A-Za-z0-9_.-]{1,64})"\s*:\s*"([^"\r\n]{8,})"/g;
/** Python dicts use single quotes for both sides: `{'password': '…'}`. */
const ASSIGN_PY = /'([A-Za-z0-9_.-]{1,64})'\s*:\s*'([^'\r\n]{8,})'/g;

/**
 * Acronym-aware word splitting: `DB_PASSWORD`, `api-key`, `apiKey`, `HTTPSApiKey` and
 * `max.tokens` all split cleanly into lowercase words.
 */
function nameWords(name: string): string[] {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .map((w) => w.toLowerCase())
    .filter(Boolean);
}

/**
 * Unambiguous predicate, hook, and boundary prefixes that name behavior or metadata rather
 * than a stored credential value. Action verbs (`store`, `verify`, `reset`, `read`, `write`,
 * `build`, `create`, etc.) are intentionally excluded so real credential keys like
 * `storePassword`, `VERIFY_TOKEN`, `READ_API_KEY`, `RESET_TOKEN`, `WRITE_TOKEN`, and
 * `BUILD_TOKEN` are always detected.
 */
const NON_SECRET_PREFIXES = new Set([
  "use",
  "uses",
  "on",
  "is",
  "has",
  "have",
  "had",
  "can",
  "should",
  "no",
  "non",
  "without",
  "missing",
  "wrong",
  "invalid",
  "bad",
  "empty",
  "expected",
  "max",
  "min",
  "begin",
  "end",
  "silent",
]);

/** Words that anywhere in an identifier indicate plumbing/feature flags rather than a secret value. */
const NON_SECRET_ANYWHERE = new Set([
  "uses",
  "feature",
  "features",
  "quarantine",
  "quarantines",
]);

const CREDENTIAL_HEAD_WORDS = new Set([
  "password",
  "passwd",
  "secret",
  "token",
  "apikey",
  "accesskey",
  "privatekey",
]);

const CREDENTIAL_KEY_MODIFIERS = new Set([
  "api",
  "private",
  "access",
  "secret",
]);

/**
 * Non-value metadata/plumbing nouns that, when appearing AFTER the rightmost credential
 * head noun, indicate the field holds metadata about a secret rather than the secret
 * itself (e.g. `secret_request`, `api_key_header`, `private_key_path`, `token_ttl`).
 * When these appear BEFORE the credential noun (`service_token`, `keystore_password`,
 * `webhook_request_secret`, `url_signing_secret`), the identifier STILL matches.
 */
const NON_SECRET_TRAILING = new Set([
  "request",
  "requests",
  "source",
  "sources",
  "item",
  "items",
  "record",
  "records",
  "row",
  "rows",
  "list",
  "map",
  "set",
  "index",
  "store",
  "repo",
  "service",
  "panel",
  "card",
  "chip",
  "form",
  "modal",
  "view",
  "screen",
  "tab",
  "section",
  "drawer",
  "notice",
  "delivery",
  "sweep",
  "mask",
  "redactor",
  "rule",
  "rules",
  "detector",
  "tool",
  "tools",
  "id",
  "ids",
  "ref",
  "refs",
  "handle",
  "handles",
  "name",
  "names",
  "label",
  "labels",
  "title",
  "kind",
  "kinds",
  "type",
  "types",
  "status",
  "state",
  "error",
  "errors",
  "code",
  "message",
  "msg",
  "reason",
  "summary",
  "hint",
  "help",
  "note",
  "description",
  "placeholder",
  "placeholders",
  "pattern",
  "regex",
  "prefix",
  "prefixes",
  "suffix",
  "chars",
  "length",
  "len",
  "size",
  "count",
  "total",
  "limit",
  "budget",
  "cost",
  "usage",
  "rate",
  "ttl",
  "timeout",
  "expiry",
  "expires",
  "age",
  "at",
  "time",
  "date",
  "ms",
  "sec",
  "seconds",
  "path",
  "paths",
  "file",
  "files",
  "dir",
  "dirs",
  "folder",
  "url",
  "urls",
  "uri",
  "endpoint",
  "endpoints",
  "host",
  "origin",
  "header",
  "headers",
  "query",
  "fragment",
  "field",
  "fields",
  "column",
  "hash",
  "hashes",
  "digest",
  "fingerprint",
  "alg",
  "algorithm",
  "method",
  "methods",
  "mode",
  "scope",
  "scopes",
  "policy",
  "option",
  "options",
  "place",
  "places",
  "env",
  "entered",
  "multiline",
  "required",
  "optional",
  "enabled",
  "disabled",
  "rejected",
  "expired",
  "revoked",
  "cancel",
  "anomaly",
]);

/** Whether the words say the value beside them is a credential. */
function isSensitiveName(name: string): boolean {
  const words = nameWords(name);
  if (words.length === 0) return false;
  if (NON_SECRET_PREFIXES.has(words[0] ?? "")) return false;
  if (words.some((w) => NON_SECRET_ANYWHERE.has(w))) return false;

  let lastSensitiveEnd = -1;
  let lastSensitiveWord = "";
  for (let i = 0; i < words.length; i++) {
    const w = words[i] ?? "";
    if (CREDENTIAL_KEY_MODIFIERS.has(w) && words[i + 1] === "key") {
      lastSensitiveEnd = i + 1;
      lastSensitiveWord = `${w} key`;
      i++;
      continue;
    }
    if (CREDENTIAL_HEAD_WORDS.has(w)) {
      lastSensitiveEnd = i;
      lastSensitiveWord = w;
    }
  }
  if (lastSensitiveEnd === -1) return false;

  const trailing = words.slice(lastSensitiveEnd + 1);
  // Reject storage-key names like `TOKEN_KEY = "boky.token"` while keeping `secret_key`,
  // `api_key`, `private_key`, and `access_key` (handled as 2-word pairs above).
  if (lastSensitiveWord === "token" && trailing[0] === "key") return false;
  if (trailing.some((w) => NON_SECRET_TRAILING.has(w))) return false;
  return true;
}

/** Whether `name` is a webhook URL field (e.g. `WEBHOOK_URL`, `SLACK_WEBHOOK_URL`). */
function isWebhookUrlName(name: string): boolean {
  const words = nameWords(name);
  if (words.length < 2) return false;
  if (NON_SECRET_PREFIXES.has(words[0] ?? "")) return false;
  if (words.some((w) => NON_SECRET_ANYWHERE.has(w))) return false;
  return words.includes("webhook") && words.at(-1) === "url";
}

/**
 * A value that is obviously a placeholder: the examples people commit, or one repeated
 * character (`********`, `00000000`) — not a real secret, so holding it back would only
 * annoy.
 */
const PLACEHOLDER =
  /^(?:\*+|[xX]+|\.{3,}|<[^>]*>|\$\{[^}]*\}|\$\([^)]*\)|changeme|change[-_]?me|your[-_](?:api[-_]?)?(?:key|token|secret|password)(?:[-_]here)?|example|placeholder|replace[-_]?me|redacted|\[redacted\]|some[-_]?value|todo|none|null|undefined|value|password|secret|token|api[-_]?key)$/i;
const GENERIC_LABEL_ECHO =
  /^(?:api|private|public|secret|access|refresh|auth|bearer|client|session|webhook|bot|user|sudo|ssh|db|current|new|held)[- _]?(?:key|token|secret|password)s?$/i;
const REPEATED = /^(.)\1{7,}$/s;
/**
 * What a scan already put there: `[redacted]` for a value the vault holds, or a hold's
 * placeholder. Text is scanned more than once (a subagent's answer, then its parent's tool
 * result), and `"token": "[secret held: …]"` must not be held as a new find.
 */
const ALREADY_SCRUBBED = /\[redacted\]|\[secret held: /i;
const ALL_DIGITS = /^\d+$/;
/** 40-char lowercase hex commit SHA (leaves 32- and 64-char hex keys like JWT_SECRET open). */
const GIT_SHA = /^[0-9a-f]{40}$/;
/** Docker/Podman image digests. */
const CONTAINER_DIGEST = /^(?:sha(?:256|384|512)):[0-9a-f]{64,128}$/i;
/** npm/bun subresource integrity hashes. */
const SRI_HASH = /^sha(?:1|256|384|512)-[A-Za-z0-9+/]{20,}={0,2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BOKYBOT_ID_PREFIXES = [
  ...new Set([...Object.values(ID_PREFIXES), "vlt", "nup", "term", "dtl"]),
];
/**
 * BokyBot entity & internal handle ids (`usr_…`, `vlt_…`, `term_…`, etc.).
 * Never matches `boky_ext_…` bridge tokens or `bkp1.…` proxy tokens.
 */
const BOKYBOT_INTERNAL_ID = new RegExp(
  `^(?:${BOKYBOT_ID_PREFIXES.join("|")})_[A-Za-z0-9]{6,64}$`,
);
const UNTRUSTED_MARKER = /^(?:<<<)?UNTRUSTED-[0-9a-f]{8,32}(?:>>>)?$/i;
const SSH_FINGERPRINT =
  /^(?:SHA256:[A-Za-z0-9+/]{43}=?|MD5:(?:[0-9a-f]{2}:){15}[0-9a-f]{2})$/i;
const SSH_PUBLIC_KEY =
  /^(?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-nistp(?:256|384|521)|sk-(?:ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)\s+AAAA[A-Za-z0-9+/=]{20,}(?:\s+[^\r\n]*)?$/;
const BUILD_ASSET_HASH =
  /^[A-Za-z0-9_./-]*[.-][0-9a-fA-F]{6,16}\.(?:js|mjs|cjs|css|map|wasm|png|svg|woff2?)$/;
const FILE_PATH =
  /^(?:~\/|\.\/|\.\.\/|[A-Za-z]:\\|\/(?:home|Users|etc|var|tmp|opt|srv|usr|run|app|workspace|packages|src|dist)\/|\/\.)\S*$/;
const SCREAMING_SNAKE_CONST = /^_*[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+_*$/;
const SHELL_CMD_SUBST = /^\$\((?:[^)]+\)|[A-Za-z0-9_./-]+\s)/;

const PROSE_STOP_WORDS = new Set([
  "the",
  "a",
  "an",
  "to",
  "of",
  "in",
  "for",
  "on",
  "with",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "or",
  "and",
  "not",
  "no",
  "your",
  "this",
  "that",
  "from",
  "by",
  "as",
  "at",
  "it",
  "its",
  "can",
  "will",
  "must",
  "should",
  "may",
  "do",
  "does",
  "did",
  "has",
  "have",
  "had",
  "if",
  "when",
  "where",
  "enter",
  "paste",
  "please",
  "click",
  "use",
  "used",
  "using",
  "only",
  "never",
  "always",
  "before",
  "after",
  "into",
  "onto",
  "about",
  "without",
  "instead",
  "already",
  "still",
  "here",
  "there",
  "you",
  "we",
  "they",
]);

/**
 * A plain human/route path segment (e.g. `oauth`, `token`, `v1`, `oauth2`, `ws`,
 * `openid-configuration`, `jwks.json`) as opposed to an opaque webhook/path secret
 * (`T000/B000/AbCd...`, `bot123456:ABC...`, or a >=16-char random/alphanumeric token).
 */
function isSimpleRouteSegment(seg: string): boolean {
  if (/^v\d+(?:\.\d+)*$/i.test(seg)) return true;
  if (/^[a-z][a-z0-9._-]{0,31}$/.test(seg)) {
    const hasDigit = /\d/.test(seg);
    if (seg.length >= 16 && (hasDigit || !/[-.]/.test(seg))) return false;
    if (seg.length >= 12 && hasDigit) return false;
    return true;
  }
  return false;
}

function isPlainUrlWithoutCredentials(value: string): boolean {
  if (!/^(?:https?|wss?):\/\//i.test(value)) return false;
  try {
    const url = new URL(value);
    if (
      !(
        url.protocol === "http:" ||
        url.protocol === "https:" ||
        url.protocol === "ws:" ||
        url.protocol === "wss:"
      ) ||
      url.username !== "" ||
      url.password !== "" ||
      url.search !== "" ||
      url.hash !== ""
    ) {
      return false;
    }
    const segments = url.pathname.split("/").filter(Boolean);
    return segments.every(isSimpleRouteSegment);
  } catch {
    return false;
  }
}

/** Whether `value` is an http(s)/ws(s) URL carrying credentials, query params, or opaque path secrets. */
function isSecretBearingUrl(value: string): boolean {
  if (!/^(?:https?|wss?):\/\//i.test(value)) return false;
  try {
    new URL(value);
  } catch {
    return false;
  }
  return !isPlainUrlWithoutCredentials(value);
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/** Strips leading/trailing non-ASCII-letter chars in strict O(n) with zero regex backtracking. */
function stripNonAsciiLetters(word: string): string {
  let start = 0;
  let end = word.length;
  while (start < end && !isAsciiLetter(word.charCodeAt(start))) start++;
  while (end > start && !isAsciiLetter(word.charCodeAt(end - 1))) end--;
  return word.slice(start, end).toLowerCase();
}

/**
 * Multi-word human prose sentences (UI copy, error messages, descriptions) are not
 * credentials, while 4-word and 6-word diceware passphrases like
 * `"correct horse battery staple river stone"` and PEM strings remain detected.
 */
function isHumanProse(value: string): boolean {
  if (value.includes("-----BEGIN")) return false;
  const words = value.trim().split(/\s+/).filter(Boolean);
  if (words.length < 3) return false;
  let stopCount = 0;
  for (const w of words) {
    if (PROSE_STOP_WORDS.has(stripNonAsciiLetters(w))) {
      stopCount++;
      if (stopCount >= 2) return true;
    }
  }
  return stopCount >= 1 && /[.?!](?:\s|$)|[—–]/.test(value);
}

/** Explicit credential key names where a 40-char lowercase hex value is a real HMAC/secret, not a git SHA. */
const EXPLICIT_SECRET_KEY_NAME =
  /pass(?:word|wd)|api[-_]?key|private[-_]?key|secret/i;

/** Explicit non-secret values excluded from assignment matches (well-known shapes bypass this). */
function isNonSecretValue(value: string, name: string): boolean {
  return (
    PLACEHOLDER.test(value) ||
    GENERIC_LABEL_ECHO.test(value) ||
    REPEATED.test(value) ||
    ALREADY_SCRUBBED.test(value) ||
    ALL_DIGITS.test(value) ||
    (GIT_SHA.test(value) && !EXPLICIT_SECRET_KEY_NAME.test(name)) ||
    CONTAINER_DIGEST.test(value) ||
    SRI_HASH.test(value) ||
    UUID.test(value) ||
    BOKYBOT_INTERNAL_ID.test(value) ||
    UNTRUSTED_MARKER.test(value) ||
    SSH_FINGERPRINT.test(value) ||
    SSH_PUBLIC_KEY.test(value) ||
    BUILD_ASSET_HASH.test(value) ||
    FILE_PATH.test(value) ||
    SCREAMING_SNAKE_CONST.test(value) ||
    SHELL_CMD_SUBST.test(value) ||
    isPlainUrlWithoutCredentials(value) ||
    isHumanProse(value)
  );
}

/**
 * Unquoted source-code expressions and type annotations that appear next to a sensitive
 * identifier in diffs, greps, or logs (`token: SecretQuarantine;`,
 * `envSecret: Buffer.alloc(32).toString(`, `secret = options.secret`). Only applied to
 * unquoted ENV/YAML values — quoted strings and well-known credential shapes are untouched.
 */
/** Password-characteristic symbols that never belong inside unquoted JS/TS expressions (`#` outside `.#`). */
const NON_CODE_SYMBOL = /[!@%^*~]|(?<!\.)#/;
const CODE_IDENT_CHAIN =
  "[A-Za-z_$][A-Za-z_$]*(?:\\??\\.#?[A-Za-z_$][A-Za-z_$]*)*";
const CODE_CALLEE_CHAIN =
  "[A-Za-z_$][A-Za-z0-9_$]*(?:\\??\\.#?[A-Za-z_$][A-Za-z0-9_$]*)*";
/**
 * Complete JS/TS call expressions (allowing nested/chained calls and `base64`/`base32`
 * callees, plus trailing `(`/`({`/`(/` when a regex/quote/newline splits the call) or
 * digit-free arrow/argument starts (`useHubSelector((s)`, `secrets.getSecret(userId,`).
 * Rejects passwords containing an unclosed `(` like `kP9x(mQ2#zL`.
 */
const CODE_CALL = new RegExp(
  `^(?:${CODE_CALLEE_CHAIN}(?:\\((?:[^()]*|\\([^()]*\\))*\\)(?:\\??\\.#?${CODE_CALLEE_CHAIN})*)+(?:\\([{/]?)?|${CODE_IDENT_CHAIN}\\((?:[{/]|${CODE_IDENT_CHAIN}\\(${CODE_IDENT_CHAIN},?|\\([A-Za-z_$][A-Za-z_$]*\\)?|\\(|${CODE_IDENT_CHAIN},?)?)[;,)}]?$`,
);
const CODE_PAREN_OR_ARROW = /^\([A-Za-z_$][A-Za-z_$.?]*[:?,)[\].]|=>/;
/** Digit-free JS object indexed cleanly (`extra[i];`, `match?.[1];`, `b[ENV.token];`, or `SecretRequest[` before `"id"`). */
const CODE_INDEX = new RegExp(
  `^${CODE_IDENT_CHAIN}\\??\\.(?:\\[|\\[\\d+\\])|^${CODE_IDENT_CHAIN}\\[(?:${CODE_IDENT_CHAIN}|\\d+)\\][;,)}]?$`,
);
const CODE_INDEX_BEFORE_QUOTE = new RegExp(`^${CODE_IDENT_CHAIN}\\??\\.?\\[$`);
const CODE_TEMPLATE_OR_REGEX =
  /`|\$\{|^\/(?:[^/\r\n\\]|\\.)+\/[a-z]*[;,]?$|^\/\^/;
/** JS/TS method call taking a regex literal (`z.string().regex(/^...`, `token.replace(/\.$/,`). */
const CODE_CALL_WITH_REGEX = new RegExp(
  `^${CODE_IDENT_CHAIN}(?:\\([^()]*\\))?(?:\\??\\.#?${CODE_IDENT_CHAIN})+\\(/`,
);
const CODE_TYPE_SYNTAX =
  /^(?:string|number|boolean|unknown|undefined|null|void|never|any|object|symbol|bigint|readonly|typeof|keyof|infer|function|interface|class|enum|const|let|var|new|await|async|return|throw|true|false|Uint8Array|Int8Array|Buffer|Date|RegExp|Error|Map|Set|WeakMap|WeakSet|ReturnType|Parameters|Awaited|Promise|Record|Array|ReadonlyArray|Partial|Required|Readonly|Pick|Omit|Exclude|Extract|NonNullable|ReactNode|ReactElement|JSX)(?:[;<,[\]|?):]|$)/;
const CODE_GENERIC_TYPE = /^[A-Z][A-Za-z0-9_]*</;
const CODE_PASCAL_PUNCT = /^[A-Z][A-Za-z_]*(?:\[\])?[;,:)|?]+$/;
const CODE_ENV_OR_META =
  /^(?:process\.env|import\.meta)\.[A-Za-z0-9_$.?]+[;,)}]?$/;
/** Strictly digit-free member chains (`this.#lastToken`, `config.token`, `parsed.data.access_token`). */
const CODE_MEMBER_CHAIN =
  /^[A-Za-z_$][A-Za-z_$]*(?:\??\.#?[A-Za-z_$][A-Za-z_$]*)+[;,)}]?$/;
/** Digit-free identifier/member ending with statement/param punctuation (`config.token,`, `item.token;`). */
const CODE_TRAILING_PUNCT =
  /^[A-Za-z_$][A-Za-z_$]*(?:\??\.#?[A-Za-z_$][A-Za-z_$]*)*[;,)}]$/;
const CODE_JSX_EXPR = /^\{[A-Za-z_$][A-Za-z0-9_$.?()[\]]*\}$/;
/** Digit-free, non-hex JS identifier followed by a code operator/delimiter (`MarkedField | null`, `nextToken;`). */
const CODE_PURE_IDENT = /^[A-Za-z_$][A-Za-z_$]*$/;
const HEX_ONLY_16 = /^[0-9a-f]{16,}$/i;
const CODE_FOLLOWED_BY_OP =
  /^[ \t]*(?:[,;)|}]|\?\?|&&|\|\||===|!==|==|!=|<=|>=|\?|as\b)/;

function isUnquotedCodeValue(
  value: string,
  textAfter: string,
  isTightEnvAssign: boolean,
): boolean {
  if (CODE_TEMPLATE_OR_REGEX.test(value) || CODE_CALL_WITH_REGEX.test(value)) {
    return true;
  }
  if (NON_CODE_SYMBOL.test(value)) return false;
  if (
    CODE_CALL.test(value) ||
    CODE_PAREN_OR_ARROW.test(value) ||
    CODE_INDEX.test(value) ||
    (CODE_INDEX_BEFORE_QUOTE.test(value) && /^["']/.test(textAfter)) ||
    CODE_TYPE_SYNTAX.test(value) ||
    CODE_GENERIC_TYPE.test(value) ||
    CODE_PASCAL_PUNCT.test(value) ||
    CODE_ENV_OR_META.test(value) ||
    CODE_MEMBER_CHAIN.test(value) ||
    CODE_TRAILING_PUNCT.test(value) ||
    CODE_JSX_EXPR.test(value)
  ) {
    return true;
  }
  // Never treat shell `NAME=value` (without spaces around `=`) followed by `;`/`&&` as a JS variable.
  if (isTightEnvAssign) return false;
  return (
    CODE_PURE_IDENT.test(value) &&
    !HEX_ONLY_16.test(value) &&
    CODE_FOLLOWED_BY_OP.test(textAfter)
  );
}

/** Whether `text[0..index)` ends with `?` (ignoring whitespace), indicating a JS ternary. */
function isPrecededByQuestionMark(text: string, index: number): boolean {
  let i = index - 1;
  while (i >= 0 && /[ \t\r\n]/.test(text[i] ?? "")) i--;
  return i >= 0 && text[i] === "?";
}

/**
 * Finite allowlist of canonical static labels for common credential assignment names
 * (INV-07: zero untrusted input bytes may ever enter `hit.label`).
 */
const CANONICAL_ASSIGNMENT_LABELS = new Map<string, string>([
  ["db_password", "DB password"],
  ["database_password", "DB password"],
  ["postgres_password", "Postgres password"],
  ["pg_password", "Postgres password"],
  ["mysql_password", "MySQL password"],
  ["mariadb_password", "MySQL password"],
  ["redis_password", "Redis password"],
  ["mongo_password", "MongoDB password"],
  ["mongodb_password", "MongoDB password"],
  ["smtp_password", "SMTP password"],
  ["mail_password", "SMTP password"],
  ["email_password", "SMTP password"],
  ["sudo_password", "Sudo password"],
  ["ssh_password", "SSH password"],
  ["vault_password", "Vault password"],
  ["keystore_password", "Keystore password"],
  ["store_password", "Keystore password"],
  ["admin_password", "Admin password"],
  ["root_password", "Root password"],
  ["openai_api_key", "OpenAI API key"],
  ["anthropic_api_key", "Anthropic API key"],
  ["gemini_api_key", "Google API key"],
  ["google_api_key", "Google API key"],
  ["xai_api_key", "xAI API key"],
  ["groq_api_key", "Groq API key"],
  ["tavily_api_key", "Tavily API key"],
  ["openrouter_api_key", "OpenRouter API key"],
  ["read_api_key", "Read API key"],
  ["github_token", "GitHub token"],
  ["gh_token", "GitHub token"],
  ["gitlab_token", "GitLab token"],
  ["npm_token", "npm token"],
  ["hf_token", "Hugging Face token"],
  ["huggingface_token", "Hugging Face token"],
  ["slack_token", "Slack token"],
  ["slack_bot_token", "Slack token"],
  ["discord_token", "Discord token"],
  ["discord_bot_token", "Discord token"],
  ["telegram_token", "Telegram token"],
  ["telegram_bot_token", "Telegram token"],
  ["stripe_secret_key", "Stripe secret key"],
  ["stripe_api_key", "Stripe secret key"],
  ["stripe_webhook_secret", "Stripe webhook secret"],
  ["webhook_secret", "Webhook secret"],
  ["webhook_signing_secret", "Webhook secret"],
  ["webhook_request_secret", "Webhook secret"],
  ["webhook_url", "Webhook URL"],
  ["slack_webhook_url", "Slack webhook URL"],
  ["discord_webhook_url", "Discord webhook URL"],
  ["jwt_secret", "JWT secret"],
  ["jwt_token", "JWT token"],
  ["session_secret", "Session secret"],
  ["cookie_secret", "Session secret"],
  ["signing_secret", "Signing secret"],
  ["url_signing_secret", "Signing secret"],
  ["encryption_secret", "Encryption secret"],
  ["master_secret", "Encryption secret"],
  ["client_secret", "OAuth client secret"],
  ["oauth_client_secret", "OAuth client secret"],
  ["oauth_token", "OAuth token"],
  ["bot_token", "Bot token"],
  ["access_token", "Access token"],
  ["refresh_token", "Refresh token"],
  ["service_token", "Service token"],
  ["api_token", "API token"],
  ["auth_token", "Auth token"],
  ["bearer_token", "Auth token"],
  ["reset_token", "Reset token"],
  ["password_reset_token", "Reset token"],
  ["verify_token", "Verify token"],
  ["build_token", "Build token"],
  ["write_token", "Write token"],
  ["create_token", "Create token"],
  ["aws_secret_access_key", "AWS secret key"],
  ["aws_secret_key", "AWS secret key"],
  ["aws_access_key", "AWS access key"],
  ["aws_session_token", "AWS session token"],
  ["ssh_private_key", "SSH private key"],
  ["tls_private_key", "TLS private key"],
  ["ssl_private_key", "TLS private key"],
]);

/** The kind and strictly static label an assignment's name implies (INV-07). */
function assignmentKind(name: string): { kind: QuarantineKind; label: string } {
  let kind: QuarantineKind;
  let baseLabel: string;
  if (/private[-_]?key/i.test(name)) {
    kind = "private_key";
    baseLabel = "private key";
  } else if (/pass(?:word|wd)/i.test(name)) {
    kind = "password";
    baseLabel = "password";
  } else if (/api[-_]?key/i.test(name)) {
    kind = "api_key";
    baseLabel = "API key";
  } else if (/secret/i.test(name)) {
    kind = "token";
    baseLabel = "secret";
  } else {
    kind = "token";
    baseLabel = "token";
  }
  const canonical = CANONICAL_ASSIGNMENT_LABELS.get(nameWords(name).join("_"));
  return { kind, label: canonical ?? baseLabel };
}

/** Every credential span in `text`, non-overlapping and in order. */
export function detectSecrets(text: string): SecretHit[] {
  const hits: SecretHit[] = [];

  for (const range of pemRanges(text)) {
    hits.push({
      kind: "private_key",
      label: "PEM private key",
      value: text.slice(range.start, range.end),
      start: range.start,
      end: range.end,
    });
  }

  for (const rule of CREDENTIAL_RULES) {
    rule.pattern.lastIndex = 0;
    for (let m = rule.pattern.exec(text); m; m = rule.pattern.exec(text)) {
      if (m[0] === "") {
        rule.pattern.lastIndex++;
        continue;
      }
      // A rule's one capture group is context to keep (`Bearer `), as in `scrubCredentials`.
      const keep = m[1]?.length ?? 0;
      hits.push({
        kind: rule.kind,
        label: rule.label,
        value: m[0].slice(keep),
        start: m.index + keep,
        end: m.index + m[0].length,
      });
    }
  }

  const matchesAssignment = (name: string, value: string): boolean => {
    if (isSensitiveName(name)) {
      return !isNonSecretValue(value, name);
    }
    return isWebhookUrlName(name) && isSecretBearingUrl(value);
  };

  // Quoted ENV (`NAME="value"` / `NAME='value'`) and YAML (`name: "value"` / `name: 'value'`).
  for (const pattern of [
    ASSIGN_ENV_DOUBLE,
    ASSIGN_ENV_SINGLE,
    ASSIGN_YAML_DOUBLE,
    ASSIGN_YAML_SINGLE,
  ]) {
    pattern.lastIndex = 0;
    for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
      const name = m[1] ?? "";
      const value = m[2] ?? "";
      if (!matchesAssignment(name, value)) continue;
      pushAssignment(hits, m, name, value, 1);
    }
  }

  // Unquoted ENV (`NAME=value`): distinguish tight shell assignments (`NAME=val`) from spaced JS (`x = val;`).
  ASSIGN_ENV_UNQUOTED.lastIndex = 0;
  for (
    let m = ASSIGN_ENV_UNQUOTED.exec(text);
    m;
    m = ASSIGN_ENV_UNQUOTED.exec(text)
  ) {
    const name = m[1] ?? "";
    const assignOp = m[2] ?? "";
    const value = m[3] ?? "";
    const isTightEnvAssign = assignOp === "=";
    const textAfter = text.slice(m.index + m[0].length);
    if (
      !matchesAssignment(name, value) ||
      isUnquotedCodeValue(value, textAfter, isTightEnvAssign)
    ) {
      continue;
    }
    pushAssignment(hits, m, name, value, 0);
  }

  // Unquoted YAML (`name: value`).
  ASSIGN_YAML_UNQUOTED.lastIndex = 0;
  for (
    let m = ASSIGN_YAML_UNQUOTED.exec(text);
    m;
    m = ASSIGN_YAML_UNQUOTED.exec(text)
  ) {
    const name = m[1] ?? "";
    const value = m[2] ?? "";
    const textAfter = text.slice(m.index + m[0].length);
    if (
      !matchesAssignment(name, value) ||
      isUnquotedCodeValue(value, textAfter, false)
    ) {
      continue;
    }
    pushAssignment(hits, m, name, value, 0);
  }

  // JSON (`"name": "value"`) and Python (`'name': 'value'`), excluding JS ternaries.
  for (const pattern of [ASSIGN_JSON, ASSIGN_PY]) {
    pattern.lastIndex = 0;
    for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
      if (isPrecededByQuestionMark(text, m.index)) continue;
      const name = m[1] ?? "";
      const value = m[2] ?? "";
      if (!matchesAssignment(name, value)) continue;
      pushAssignment(hits, m, name, value, 1);
    }
  }

  return dedupe(hits);
}

/** Records one assignment hit, at the value's exact offset at the end of the match. */
function pushAssignment(
  hits: SecretHit[],
  m: RegExpExecArray,
  name: string,
  value: string,
  quoteLen: number,
): void {
  const at = m.index + m[0].length - quoteLen - value.length;
  const { kind, label } = assignmentKind(name);
  hits.push({ kind, label, value, start: at, end: at + value.length });
}

/** Sorts by position and drops overlaps, keeping the longer of two at the same start. */
function dedupe(hits: SecretHit[]): SecretHit[] {
  hits.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));
  const out: SecretHit[] = [];
  let lastEnd = -1;
  for (const hit of hits) {
    if (hit.start < lastEnd) continue;
    out.push(hit);
    lastEnd = hit.end;
  }
  return out;
}

/**
 * Replace every detected value in `text` with its placeholder, keeping the rest. `holder` is
 * given a hit and returns what to put in its place (a vault placeholder or `[redacted]`).
 */
export function replaceHits(
  text: string,
  hits: readonly SecretHit[],
  holder: (hit: SecretHit) => string,
): string {
  let out = "";
  let at = 0;
  for (const hit of hits) {
    out += text.slice(at, hit.start) + holder(hit);
    at = hit.end;
  }
  return out + text.slice(at);
}
