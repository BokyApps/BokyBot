/**
 * Heuristic credential detector (H-64): matches SEC-23's {@link CREDENTIAL_RULES},
 * PEM private key blocks, and sensitive-named assignments (`NAME=val`, `"k": "v"`, `k: v`).
 */
import { ID_PREFIXES, type QuarantineKind } from "@bokybot/protocol";
import { CREDENTIAL_RULES } from "../log.ts";

export type SecretHitSourceType =
  | "pem"
  | "pattern"
  | "canonical_assignment"
  | "generic_assignment";

export interface SecretHit {
  kind: QuarantineKind;
  /** Static rule/canonical label (INV-07: never derived from the value or key text). */
  label: string;
  value: string;
  start: number;
  end: number;
  /** How this hit was detected, used to separate defensive redaction from user save prompts. */
  sourceType?: SecretHitSourceType;
}

const wordSet = (words: string): Set<string> => new Set(words.split(" "));

const PEM_BEGIN = /-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_END = /-----END[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_HEADER_LINE = /^[ \t]*[A-Za-z][A-Za-z0-9_-]*:[ \t][^\r\n]*$/;
const PEM_BLANK_LINE = /^[ \t]*$/;
const PEM_TRUNCATED_BODY_LINE =
  /^(?:[ \t]*[+-][ \t]*|[ \t]*\d+[\t :]+|\[[^\]]+\][ \t]*|\d{4}-\d{2}-\d{2}[T ][^\s]+[ \t]+(?:[A-Z]+[ \t]+)?)?[ \t]*([A-Za-z0-9+/=]{4,})[ \t]*$/;
const PEM_ESCAPED_BODY = /(?:\\[rn]|[A-Za-z0-9+/= \t])+/y;
const PEM_SINGLE_LINE_BODY = /[ \t]+(?:[A-Za-z0-9+/=]+[ \t]*)+/y;
const PEM_MIN_BASE64 = /[A-Za-z0-9+/]{12}/;

function trimTrailingSpaces(text: string, floor: number, stop: number): number {
  let s = stop;
  while (s > floor && (text[s - 1] === " " || text[s - 1] === "\t")) s--;
  return s;
}

/** Linear O(n) scan for PEM private key blocks containing real base64 key material. */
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
      if (cachedNextBegin === -1 || cachedNextBegin > cachedEnd.index) {
        const endStop = cachedEnd.index + cachedEnd[0].length;
        if (PEM_MIN_BASE64.test(text.slice(beginEnd, cachedEnd.index))) {
          out.push({ start: begin.index, end: endStop });
        }
        PEM_BEGIN.lastIndex = endStop;
        continue;
      }
    }

    const limit =
      cachedNextBegin !== -1 && cachedNextBegin > beginEnd
        ? cachedNextBegin
        : text.length;

    if (isEscapedNl) {
      PEM_ESCAPED_BODY.lastIndex = beginEnd;
      const m = PEM_ESCAPED_BODY.exec(text);
      if (m) {
        const stop = trimTrailingSpaces(
          text,
          beginEnd,
          Math.min(PEM_ESCAPED_BODY.lastIndex, limit),
        );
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
    if (text[cursor] === "\r" && text[cursor + 1] === "\n") cursor += 2;
    else if (text[cursor] === "\n") cursor += 1;
    else {
      PEM_SINGLE_LINE_BODY.lastIndex = beginEnd;
      const m = PEM_SINGLE_LINE_BODY.exec(text);
      if (m) {
        const stop = trimTrailingSpaces(
          text,
          beginEnd,
          Math.min(PEM_SINGLE_LINE_BODY.lastIndex, limit),
        );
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
        lastBodyEnd = trimTrailingSpaces(text, cursor, rawLineEnd);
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

const ASSIGN_NAME = "[A-Za-z_][A-Za-z0-9_.-]{0,63}";
const YAML_PREFIX = `(?:(?:^|\\r?\\n)[ \\t]*(?:-[ \\t]+)?|[{,][ \\t]*)`;

const ASSIGN_ENV_DOUBLE = new RegExp(
  `(?:^|[\\s;,])(${ASSIGN_NAME})[ \\t]*=(?![=>])[ \\t]*"([^"\\r\\n]{8,})"`,
  "g",
);
const ASSIGN_ENV_SINGLE = new RegExp(
  `(?:^|[\\s;,])(${ASSIGN_NAME})[ \\t]*=(?![=>])[ \\t]*'([^'\\r\\n]{8,})'`,
  "g",
);
const ASSIGN_ENV_UNQUOTED = new RegExp(
  `(?:^|[\\s;,])(${ASSIGN_NAME})([ \\t]*=(?![=>])[ \\t]*)(?!["'\`])([^\\s"'\`&|;<>]{8,})`,
  "g",
);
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
const ASSIGN_PY = /'([A-Za-z0-9_.-]{1,64})'\s*:\s*'([^'\r\n]{8,})'/g;

const SENSITIVE_NAME_HINT = /pass(?:word|wd)|secret|token|key/i;
const WEBHOOK_NAME_HINT = /webhook/i;
const URL_NAME_HINT = /url/i;

function nameWords(name: string): string[] {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .map((w) => w.toLowerCase())
    .filter(Boolean);
}

const NON_SECRET_PREFIXES = wordSet(
  "use uses on is has have had can should no non without missing wrong invalid bad empty expected max min begin end silent",
);
const NON_SECRET_ANYWHERE = wordSet(
  "uses feature features quarantine quarantines quarantined requested",
);
const CREDENTIAL_HEAD_WORDS = wordSet(
  "password passwd secret token apikey accesskey privatekey",
);
const CREDENTIAL_KEY_MODIFIERS = wordSet("api private access secret");
const NON_SECRET_TRAILING = wordSet(
  "request requests requested source sources item items record records row rows list map set index store repo service panel card chip form modal view screen tab section drawer notice delivery sweep mask redactor rule rules detector tool tools id ids ref refs handle handles name names label labels title kind kinds type types status state error errors code message msg reason summary hint help note description placeholder placeholders pattern regex prefix prefixes suffix chars length len size count total limit budget cost usage rate ttl timeout expiry expires age at time date ms sec seconds path paths file files dir dirs folder url urls uri endpoint endpoints host origin header headers query fragment field fields column hash hashes digest fingerprint alg algorithm method methods mode scope scopes policy option options place places env entered multiline required optional enabled disabled rejected expired revoked cancel anomaly use used schema schemas event events handler handlers guard guards check checks validator parser context ctx action actions button dialog banner badge meta metadata info detail details props hook selector fixture fixtures mock mocks stub fake sample example",
);

function isSensitiveName(name: string): boolean {
  if (!SENSITIVE_NAME_HINT.test(name)) return false;
  const words = nameWords(name);
  if (words.length === 0) return false;
  if (NON_SECRET_PREFIXES.has(words[0] ?? "")) return false;
  if (words.some((w) => NON_SECRET_ANYWHERE.has(w))) return false;
  if (CANONICAL_ASSIGNMENT_LABELS.has(words.join("_"))) return true;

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
  if (lastSensitiveWord === "token" && trailing[0] === "key") return false;
  return !trailing.some((w) => NON_SECRET_TRAILING.has(w));
}

function isWebhookUrlName(name: string): boolean {
  if (!WEBHOOK_NAME_HINT.test(name) || !URL_NAME_HINT.test(name)) return false;
  const words = nameWords(name);
  if (words.length < 2) return false;
  if (NON_SECRET_PREFIXES.has(words[0] ?? "")) return false;
  if (words.some((w) => NON_SECRET_ANYWHERE.has(w))) return false;
  return words.includes("webhook") && words.at(-1) === "url";
}

const PLACEHOLDER =
  /^(?:\*+|[xX]+|\.{3,}|<[^>]*>|\$\{[^}]*\}|\$\([^)]*\)|changeme|change[-_]?me|your[-_](?:api[-_]?)?(?:key|token|secret|password)(?:[-_]here)?|example|placeholder|replace[-_]?me|redacted|\[redacted\]|some[-_]?value|todo|none|null|undefined|value|password|secret|token|api[-_]?key)$/i;
const GENERIC_LABEL_ECHO =
  /^(?:(?:detected|held|new|current)[- _]+)?(?:api|private|public|secret|access|refresh|auth|bearer|client|session|webhook|bot|user|sudo|ssh|db|current|new|held|detected)[- _]?(?:key|token|secret|password|credential)s?$/i;
const REPEATED = /^(.)\1{7,}$/s;
const ALREADY_SCRUBBED = /\[redacted\]|\[secret held: /i;
const ALL_DIGITS = /^\d+$/;
const GIT_SHA = /^[0-9a-f]{40}$/;
const CONTAINER_DIGEST = /^(?:sha(?:256|384|512)):[0-9a-f]{64,128}$/i;
const SRI_HASH = /^sha(?:1|256|384|512)-[A-Za-z0-9+/]{20,}={0,2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BOKYBOT_ID_PREFIXES = [
  ...new Set([...Object.values(ID_PREFIXES), "vlt", "nup", "term", "dtl"]),
];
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

const PROSE_STOP_WORDS = wordSet(
  "the a an to of in for on with is are was were be been or and not no your this that from by as at it its can will must should may do does did has have had if when where enter paste please click use used using only never always before after into onto about without instead already still here there you we they",
);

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

function classifyUrl(value: string): "plain" | "secret" | "none" {
  if (!/^(?:https?|wss?):\/\//i.test(value)) return "none";
  try {
    const url = new URL(value);
    if (
      (url.protocol === "http:" ||
        url.protocol === "https:" ||
        url.protocol === "ws:" ||
        url.protocol === "wss:") &&
      url.username === "" &&
      url.password === "" &&
      url.search === "" &&
      url.hash === "" &&
      url.pathname.split("/").filter(Boolean).every(isSimpleRouteSegment)
    ) {
      return "plain";
    }
    return "secret";
  } catch {
    return "none";
  }
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/** O(n) trim of non-ASCII-letter edges without regex backtracking. */
function stripNonAsciiLetters(word: string): string {
  let start = 0;
  let end = word.length;
  while (start < end && !isAsciiLetter(word.charCodeAt(start))) start++;
  while (end > start && !isAsciiLetter(word.charCodeAt(end - 1))) end--;
  return word.slice(start, end).toLowerCase();
}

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

const EXPLICIT_SECRET_KEY_NAME =
  /pass(?:word|wd)|api[-_]?key|private[-_]?key|secret/i;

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
    classifyUrl(value) === "plain" ||
    isHumanProse(value)
  );
}

const NON_CODE_SYMBOL = /[!@%^*~]|(?<!\.)#/;
const CODE_IDENT_CHAIN =
  "[A-Za-z_$][A-Za-z_$]*(?:\\??\\.#?[A-Za-z_$][A-Za-z_$]*)*";
const CODE_CALLEE_CHAIN =
  "[A-Za-z_$][A-Za-z0-9_$]*(?:\\??\\.#?[A-Za-z_$][A-Za-z0-9_$]*)*";
/** Zero-backtracking call matcher (`\\([^()]*(?:\\([^()]*\\)[^()]*)*\\)`) prevents ReDoS on unclosed `(`. */
const CODE_CALL = new RegExp(
  `^(?:${CODE_CALLEE_CHAIN}(?:\\([^()]*(?:\\([^()]*\\)[^()]*)*\\)(?:\\??\\.#?${CODE_CALLEE_CHAIN})*)+(?:\\([{/]?)?|${CODE_IDENT_CHAIN}\\((?:[{/]|${CODE_IDENT_CHAIN}\\(${CODE_IDENT_CHAIN},?|\\([A-Za-z_$][A-Za-z_$]*\\)?|\\(|${CODE_IDENT_CHAIN},?)?)[;,)}]?$`,
);
const CODE_PAREN_OR_ARROW = /^\([A-Za-z_$][A-Za-z_$.?]*[:?,)[\].]|=>/;
const CODE_INDEX = new RegExp(
  `^${CODE_IDENT_CHAIN}\\??\\.(?:\\[|\\[\\d+\\])|^${CODE_IDENT_CHAIN}\\[(?:${CODE_IDENT_CHAIN}|\\d+)\\][;,)}]?$`,
);
const CODE_INDEX_BEFORE_QUOTE = new RegExp(`^${CODE_IDENT_CHAIN}\\??\\.?\\[$`);
const CODE_TEMPLATE_OR_REGEX =
  /`|\$\{|^\/(?:[^/\r\n\\]|\\.)+\/[a-z]*[;,]?$|^\/\^/;
const CODE_CALL_WITH_REGEX = new RegExp(
  `^${CODE_IDENT_CHAIN}(?:\\([^()]*\\))?(?:\\??\\.#?${CODE_IDENT_CHAIN})+\\(/`,
);
const CODE_TYPE_SYNTAX =
  /^(?:string|number|boolean|unknown|undefined|null|void|never|any|object|symbol|bigint|readonly|typeof|keyof|infer|function|interface|class|enum|const|let|var|new|await|async|return|throw|true|false|Uint8Array|Int8Array|Buffer|Date|RegExp|Error|Map|Set|WeakMap|WeakSet|ReturnType|Parameters|Awaited|Promise|Record|Array|ReadonlyArray|Partial|Required|Readonly|Pick|Omit|Exclude|Extract|NonNullable|ReactNode|ReactElement|JSX)(?:[;<,[\]|?):]|$)/;
const CODE_GENERIC_TYPE = /^[A-Z][A-Za-z0-9_]*</;
const CODE_PASCAL_PUNCT = /^[A-Z][A-Za-z_]*(?:\[\])?[;,:)|?]+$/;
const CODE_ENV_OR_META =
  /^(?:process\.env|import\.meta)\.[A-Za-z0-9_$.?]+[;,)}]?$/;
const CODE_MEMBER_CHAIN =
  /^[A-Za-z_$][A-Za-z_$]*(?:\??\.#?[A-Za-z_$][A-Za-z_$]*)+[;,)}]?$/;
const CODE_TRAILING_PUNCT =
  /^[A-Za-z_$][A-Za-z_$]*(?:\??\.#?[A-Za-z_$][A-Za-z_$]*)*[;,)}]$/;
const CODE_JSX_EXPR = /^\{[A-Za-z_$][A-Za-z0-9_$.?()[\]]*\}$/;
const CODE_PURE_IDENT = /^[A-Za-z_$][A-Za-z_$]*$/;
const HEX_ONLY_16 = /^[0-9a-f]{16,}$/i;
const CODE_FOLLOWED_BY_OP =
  /^[ \t]*(?:[,;)|}]|\?\?|&&|\|\||===|!==|==|!=|<=|>=|\?|as\b)/;
/** Unclosed function/method call token split by a quote or newline (e.g. `event(`, `z.object({`, `z.discriminatedUnion(`). */
const CODE_OPEN_CALL = new RegExp(
  `^${CODE_CALLEE_CHAIN}\\((?:[{[(]?|${CODE_CALLEE_CHAIN},?)$`,
);
const CODE_DECL_PREFIX =
  /(?:^|[\n;{])\s*(?:export\s+)?(?:const|let|var|type|interface|readonly|static|public|private|protected)\s+$/;
const JSON_TRAILING_ESCAPES = /(?:\\+[nrt"'\\])+$/;

function isUnquotedCodeValue(
  value: string,
  textAfter: string,
  isTightEnvAssign: boolean,
  isCodeDecl = false,
): boolean {
  const normalized = value
    .replace(JSON_TRAILING_ESCAPES, "")
    .replace(/\\+$/, "");
  const normalizedAfter = textAfter.replace(/^\\+(?=["'])/, "");
  const candidate = normalized.length > 0 ? normalized : value;
  if (
    CODE_TEMPLATE_OR_REGEX.test(candidate) ||
    CODE_CALL_WITH_REGEX.test(candidate) ||
    CODE_OPEN_CALL.test(candidate)
  ) {
    return true;
  }
  if (isCodeDecl && /^[A-Za-z_$][A-Za-z0-9_$.]*[(<[{]/.test(candidate)) {
    return true;
  }
  if (NON_CODE_SYMBOL.test(candidate)) return false;
  if (
    CODE_CALL.test(candidate) ||
    CODE_PAREN_OR_ARROW.test(candidate) ||
    CODE_INDEX.test(candidate) ||
    (CODE_INDEX_BEFORE_QUOTE.test(candidate) &&
      /^["']/.test(normalizedAfter)) ||
    CODE_TYPE_SYNTAX.test(candidate) ||
    CODE_GENERIC_TYPE.test(candidate) ||
    CODE_PASCAL_PUNCT.test(candidate) ||
    CODE_ENV_OR_META.test(candidate) ||
    CODE_MEMBER_CHAIN.test(candidate) ||
    CODE_TRAILING_PUNCT.test(candidate) ||
    CODE_JSX_EXPR.test(candidate)
  ) {
    return true;
  }
  if (isTightEnvAssign) return false;
  return (
    CODE_PURE_IDENT.test(candidate) &&
    !HEX_ONLY_16.test(candidate) &&
    CODE_FOLLOWED_BY_OP.test(normalizedAfter)
  );
}

function isPrecededByQuestionMark(text: string, index: number): boolean {
  let i = index - 1;
  while (i >= 0 && /[ \t\r\n]/.test(text[i] ?? "")) i--;
  return i >= 0 && text[i] === "?";
}

/** Finite static label allowlist (INV-07: untrusted input never enters `hit.label`). */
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
  ["deepseek_api_key", "DeepSeek API key"],
  ["mistral_api_key", "Mistral API key"],
  ["cohere_api_key", "Cohere API key"],
  ["perplexity_api_key", "Perplexity API key"],
  ["brave_api_key", "Brave API key"],
  ["exa_api_key", "Exa API key"],
  ["resend_api_key", "Resend API key"],
  ["sendgrid_api_key", "SendGrid API key"],
  ["firebase_api_key", "Firebase API key"],
  ["linear_api_key", "Linear API key"],
  ["notion_api_key", "Notion API key"],
  ["notion_token", "Notion token"],
  ["cloudflare_api_token", "Cloudflare API token"],
  ["cloudflare_api_key", "Cloudflare API key"],
  ["cloudflare_tunnel_token", "Cloudflare tunnel token"],
  ["vercel_token", "Vercel token"],
  ["supabase_service_role_key", "Supabase service key"],
  ["supabase_anon_key", "Supabase API key"],
  ["twilio_auth_token", "Twilio auth token"],
  ["tailscale_auth_key", "Tailscale auth key"],
  ["digitalocean_token", "DigitalOcean token"],
  ["sentry_auth_token", "Sentry auth token"],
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

function assignmentKind(name: string): {
  kind: QuarantineKind;
  label: string;
  canonical: boolean;
} {
  let kind: QuarantineKind = "token";
  let baseLabel = "token";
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
    baseLabel = "secret";
  }
  const canonical = CANONICAL_ASSIGNMENT_LABELS.get(nameWords(name).join("_"));
  return {
    kind,
    label: canonical ?? baseLabel,
    canonical: canonical !== undefined,
  };
}

function matchesAssignment(name: string, value: string): boolean {
  if (isSensitiveName(name)) return !isNonSecretValue(value, name);
  return isWebhookUrlName(name) && classifyUrl(value) === "secret";
}

function pushAssignment(
  hits: SecretHit[],
  m: RegExpExecArray,
  name: string,
  value: string,
  quoteLen: number,
): void {
  const at = m.index + m[0].length - quoteLen - value.length;
  const { kind, label, canonical } = assignmentKind(name);
  hits.push({
    kind,
    label,
    value,
    start: at,
    end: at + value.length,
    sourceType: canonical ? "canonical_assignment" : "generic_assignment",
  });
}

const QUOTED_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  skipTernary?: boolean;
}> = [
  { pattern: ASSIGN_ENV_DOUBLE },
  { pattern: ASSIGN_ENV_SINGLE },
  { pattern: ASSIGN_YAML_DOUBLE },
  { pattern: ASSIGN_YAML_SINGLE },
  { pattern: ASSIGN_JSON, skipTernary: true },
  { pattern: ASSIGN_PY, skipTernary: true },
];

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
      sourceType: "pem",
    });
  }

  for (const rule of CREDENTIAL_RULES) {
    rule.pattern.lastIndex = 0;
    for (let m = rule.pattern.exec(text); m; m = rule.pattern.exec(text)) {
      if (m[0] === "") {
        rule.pattern.lastIndex++;
        continue;
      }
      const keep = m[1]?.length ?? 0;
      hits.push({
        kind: rule.kind,
        label: rule.label,
        value: m[0].slice(keep),
        start: m.index + keep,
        end: m.index + m[0].length,
        sourceType: "pattern",
      });
    }
  }

  const hasEq = text.includes("=");
  const hasColon = text.includes(":");

  for (const { pattern, skipTernary } of QUOTED_PATTERNS) {
    if (pattern === ASSIGN_ENV_DOUBLE || pattern === ASSIGN_ENV_SINGLE) {
      if (!hasEq) continue;
    } else if (!hasColon) {
      continue;
    }
    pattern.lastIndex = 0;
    for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
      if (skipTernary && isPrecededByQuestionMark(text, m.index)) continue;
      const name = m[1] ?? "";
      const value = m[2] ?? "";
      if (matchesAssignment(name, value))
        pushAssignment(hits, m, name, value, 1);
    }
  }

  for (const [pattern, isEnv] of [
    [ASSIGN_ENV_UNQUOTED, true],
    [ASSIGN_YAML_UNQUOTED, false],
  ] as const) {
    if (isEnv ? !hasEq : !hasColon) continue;
    pattern.lastIndex = 0;
    for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
      const name = m[1] ?? "";
      const value = (isEnv ? m[3] : m[2]) ?? "";
      if (!matchesAssignment(name, value)) continue;
      const after = m.index + m[0].length;
      const before = text.slice(Math.max(0, m.index - 48), m.index + 1);
      if (
        isUnquotedCodeValue(
          value,
          text.slice(after, after + 32),
          isEnv && m[2] === "=",
          isEnv && CODE_DECL_PREFIX.test(before),
        )
      ) {
        continue;
      }
      pushAssignment(hits, m, name, value, 0);
    }
  }

  return dedupe(hits);
}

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

/** Replace every detected value in `text` with its placeholder, keeping the rest. */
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
