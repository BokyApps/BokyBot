/**
 * Upstream model transparency helpers: safe sanitization of untrusted upstream model IDs
 * and comparison of requested vs. actual upstream-reported models to separate benign alias
 * / snapshot resolution from genuine silent substitutions or downgrades.
 */
import { hasControlChars, LIMITS } from "./common.ts";

const WHITESPACE_RE = /\s/;
// Reject Unicode bidirectional override/isolate controls that can spoof model IDs in UI.
const BIDI_CONTROL_RE = /[\u202a-\u202e\u2066-\u2069]/;
// Defense in depth: never persist secret-looking tokens as model identifiers.
const SECRET_PREFIX_RE =
  /^(?:sk-|gh[pousr]_|glpat-|aiza|xox[a-z]-|vlt_|akia|asia|bearer|eyj)/i;

const GENERIC_AUTO_ALIASES = new Set([
  "default",
  "auto",
  "best",
  "router",
  "recommended",
  "openrouter/auto",
  "openrouter/free",
  "openrouter/bodybuilder",
]);

const ROUTING_TAG_RE =
  /:(?:free|extended|thinking|nitro|floor|online|exacto|beta|alpha)$/i;
const CONTEXT_BRACKET_RE = /\[\d+[km]\]$/i;
const BEDROCK_REGION_RE = /^(?:us|eu|apac|global)\./;
const VENDOR_DOT_RE =
  /^(?:anthropic|openai|google|meta|mistral|amazon|cohere|deepseek|xai)\./;
const EFFORT_SUFFIXES = new Set([
  "none",
  "off",
  "minimal",
  "low",
  "medium",
  "med",
  "high",
  "xhigh",
  "max",
]);
const BENIGN_TAG_RE =
  /-(?:latest|preview|exp|experimental|beta|alpha|rc\d*|v\d+(?::\d+)?|00\d|1m|200k|128k|thinking)$/;
const ISO_DATE_SUFFIX_RE = /-20\d{2}-\d{2}-\d{2}$/;
const COMPACT_DATE_SUFFIX_RE = /-20\d{6}$/;
const MMDD_SUFFIX_RE = /-(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/;
const EFFORT_TAIL_RE = /-(none|off|minimal|low|medium|med|high|xhigh|max)$/;
const CLAUDE_TIER_FIRST_RE =
  /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+(?:-\d+)?)$/;
const CLAUDE_VER_FIRST_RE =
  /^claude-(\d+(?:-\d+)?)-(opus|sonnet|haiku|fable|mythos)$/;

export type ModelMatchKind =
  | "unknown"
  | "exact"
  | "alias_resolved"
  | "mismatch";

export interface ModelComparisonInput {
  readonly requestedModel?: string | undefined;
  readonly resolvedModel?: string | undefined;
  readonly requestedReasoning?: string | undefined;
  readonly runtimeId?: string | undefined;
}

export interface ModelComparisonResult {
  readonly kind: ModelMatchKind;
  readonly mismatch: boolean;
  readonly requested?: string | undefined;
  readonly resolved?: string | undefined;
}

/**
 * Validates and normalizes an untrusted upstream model identifier (from provider SSE/JSON
 * responses, harness transcripts, or CLI/ACP metadata). Rejects whitespace, control/bidi
 * characters, URLs, secret-shaped prefixes, and oversized strings.
 */
export function sanitizeUpstreamModelId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > LIMITS.name) return undefined;
  if (
    hasControlChars(trimmed) ||
    WHITESPACE_RE.test(trimmed) ||
    BIDI_CONTROL_RE.test(trimmed) ||
    trimmed.includes("://") ||
    SECRET_PREFIX_RE.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function normalizeEffortTag(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  if (lower === "off") return "none";
  if (lower === "med") return "medium";
  return EFFORT_SUFFIXES.has(lower) ? lower : undefined;
}

function stripNamespaceAndTags(raw: string): string {
  let s = raw.toLowerCase().trim();
  s = s.replace(CONTEXT_BRACKET_RE, "");
  s = s.replace(ROUTING_TAG_RE, "");
  const slash = s.lastIndexOf("/");
  if (slash >= 0 && slash < s.length - 1) {
    s = s.slice(slash + 1);
  }
  s = s.replace(BEDROCK_REGION_RE, "");
  s = s.replace(VENDOR_DOT_RE, "");
  return s;
}

function canonicalizeModelCore(raw: string): {
  base: string;
  effort?: string | undefined;
} {
  let s = stripNamespaceAndTags(raw)
    .replaceAll("_", "-")
    .replace(/(?<=\d)\.(?=\d)/g, "-");

  let effort: string | undefined;
  for (let i = 0; i < 6; i++) {
    const prev = s;
    const effortMatch = EFFORT_TAIL_RE.exec(s);
    if (effortMatch?.[1]) {
      effort ??= normalizeEffortTag(effortMatch[1]);
      s = s.slice(0, -effortMatch[0].length);
      continue;
    }
    if (ISO_DATE_SUFFIX_RE.test(s)) {
      s = s.replace(ISO_DATE_SUFFIX_RE, "");
      continue;
    }
    if (COMPACT_DATE_SUFFIX_RE.test(s)) {
      s = s.replace(COMPACT_DATE_SUFFIX_RE, "");
      continue;
    }
    if (MMDD_SUFFIX_RE.test(s)) {
      s = s.replace(MMDD_SUFFIX_RE, "");
      continue;
    }
    if (BENIGN_TAG_RE.test(s)) {
      s = s.replace(BENIGN_TAG_RE, "");
      continue;
    }
    if (s === prev) break;
  }

  const verFirst = CLAUDE_VER_FIRST_RE.exec(s);
  if (verFirst) {
    s = `claude-${verFirst[2]}-${verFirst[1]}`;
  } else {
    const tierFirst = CLAUDE_TIER_FIRST_RE.exec(s);
    if (tierFirst) {
      s = `claude-${tierFirst[1]}-${tierFirst[2]}`;
    }
  }

  return { base: s, ...(effort ? { effort } : {}) };
}

function isGenericAutoAlias(requested: string): boolean {
  const lower = requested.toLowerCase().trim();
  if (GENERIC_AUTO_ALIASES.has(lower)) return true;
  return /\/(?:auto|default|best|router|recommended|free)$/.test(lower);
}

function matchesShortFamilyAlias(
  requestedBase: string,
  resolvedBase: string,
): boolean {
  const isClaudeTier = (tier: string): boolean =>
    resolvedBase === `claude-${tier}` ||
    resolvedBase.startsWith(`claude-${tier}-`) ||
    (resolvedBase.startsWith("claude-") &&
      (resolvedBase.endsWith(`-${tier}`) ||
        resolvedBase.includes(`-${tier}-`)));

  switch (requestedBase) {
    case "opus":
    case "claude-opus":
      return isClaudeTier("opus");
    case "sonnet":
    case "claude-sonnet":
      return isClaudeTier("sonnet");
    case "haiku":
    case "claude-haiku":
      return isClaudeTier("haiku");
    case "opusplan":
      return isClaudeTier("opus") || isClaudeTier("sonnet");
    case "codex":
      return resolvedBase.includes("codex");
    case "grok":
      return resolvedBase === "grok" || resolvedBase.startsWith("grok-");
    case "gemini":
      return resolvedBase === "gemini" || resolvedBase.startsWith("gemini-");
    case "deepseek":
      return (
        resolvedBase === "deepseek" || resolvedBase.startsWith("deepseek-")
      );
    default:
      return false;
  }
}

/**
 * Compares the requested model ID against the upstream-reported resolved model ID.
 * Distinguishes harmless alias/provider-prefix/snapshot/effort-suffix resolution from
 * genuine unexpected substitutions or silent tier downgrades.
 */
export function compareRequestedVsResolvedModel(
  input: ModelComparisonInput,
): ModelComparisonResult {
  const requested = sanitizeUpstreamModelId(input.requestedModel);
  const resolved = sanitizeUpstreamModelId(input.resolvedModel);
  if (!requested || !resolved) {
    return {
      kind: "unknown",
      mismatch: false,
      ...(requested ? { requested } : {}),
      ...(resolved ? { resolved } : {}),
    };
  }

  if (requested.toLowerCase() === resolved.toLowerCase()) {
    return { kind: "exact", mismatch: false, requested, resolved };
  }

  if (isGenericAutoAlias(requested)) {
    return { kind: "alias_resolved", mismatch: false, requested, resolved };
  }

  const req = canonicalizeModelCore(requested);
  const res = canonicalizeModelCore(resolved);

  if (matchesShortFamilyAlias(req.base, res.base)) {
    return { kind: "alias_resolved", mismatch: false, requested, resolved };
  }

  if (req.base === res.base) {
    if (req.effort && res.effort && req.effort !== res.effort) {
      return { kind: "mismatch", mismatch: true, requested, resolved };
    }
    return { kind: "alias_resolved", mismatch: false, requested, resolved };
  }

  return { kind: "mismatch", mismatch: true, requested, resolved };
}

const INHERIT_MODEL_ALIASES = new Set([
  "inherit",
  "default",
  "auto",
  "parent",
  "same",
]);

const SHORT_MODEL_ALIASES: Readonly<Record<string, string>> = {
  flash_lite: "Gemini Flash Lite",
  "flash-lite": "Gemini Flash Lite",
  flash: "Gemini Flash",
  pro: "Gemini Pro",
  opus: "Claude Opus",
  sonnet: "Claude Sonnet",
  haiku: "Claude Haiku",
  fable: "Claude Fable",
  mythos: "Claude Mythos",
  opusplan: "Claude Opus",
};

const KNOWN_BRAND_CASING: Readonly<Record<string, string>> = {
  claude: "Claude",
  gemini: "Gemini",
  gpt: "GPT",
  grok: "Grok",
  deepseek: "DeepSeek",
  llama: "Llama",
  qwen: "Qwen",
  mistral: "Mistral",
  codestral: "Codestral",
  devstral: "Devstral",
  kimi: "Kimi",
  glm: "GLM",
  minimax: "MiniMax",
  sonnet: "Sonnet",
  opus: "Opus",
  haiku: "Haiku",
  fable: "Fable",
  mythos: "Mythos",
  flash: "Flash",
  lite: "Lite",
  pro: "Pro",
  mini: "Mini",
  nano: "Nano",
  fast: "Fast",
  codex: "Codex",
  coder: "Coder",
  chat: "Chat",
  reasoner: "Reasoner",
  neon: "Neon",
  helium: "Helium",
  argon: "Argon",
  carbon: "Carbon",
  luna: "Luna",
  max: "Max",
  plus: "Plus",
  turbo: "Turbo",
  ultra: "Ultra",
};

const STRIPPABLE_DISPLAY_TAIL_RE =
  /-(?:latest|preview|exp|experimental|beta|alpha|rc\d*|v\d+(?::\d+)?|00\d|1m|200k|128k|thinking|instruct|none|off|minimal|low|medium|med|high|xhigh|max)$/i;
const PARAM_SIZE_RE = /^(\d+(?:\.\d+)?)([bm])$/i;
const SHORT_VERSION_TOKEN_RE = /^([rv])(\d+(?:\.\d+)?)$/i;

function formatWordToken(token: string): string {
  const lower = token.toLowerCase();
  const known = KNOWN_BRAND_CASING[lower];
  if (known) return known;
  const param = PARAM_SIZE_RE.exec(lower);
  if (param?.[1] && param[2]) {
    return `${param[1]}${param[2].toUpperCase()}`;
  }
  const shortVer = SHORT_VERSION_TOKEN_RE.exec(lower);
  if (shortVer?.[1] && shortVer[2]) {
    return `${shortVer[1].toUpperCase()}${shortVer[2]}`;
  }
  if (/^\d+(?:\.\d+)*$/.test(token)) return token;
  return token.length > 0
    ? `${token.charAt(0).toUpperCase()}${token.slice(1)}`
    : token;
}

function sanitizeDisplayLabel(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (trimmed.length === 0 || trimmed.length > LIMITS.name) return undefined;
  if (
    hasControlChars(trimmed) ||
    BIDI_CONTROL_RE.test(trimmed) ||
    trimmed.includes("://") ||
    SECRET_PREFIX_RE.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

export interface FormatReadableModelOptions {
  /** Optional catalog ID -> display label lookup (from live runtime/provider catalogs). */
  readonly catalogLabels?: ReadonlyMap<string, string> | undefined;
}

/**
 * Resolves a raw upstream/runtime model ID or subagent alias into a concise, human-readable
 * display label (e.g. `claude-sonnet-4-6` -> `"Claude Sonnet 4.6"`, `gpt-5.4-mini` ->
 * `"GPT-5.4 Mini"`, `flash_lite` -> `"Gemini Flash Lite"`).
 *
 * Returns `undefined` for empty/invalid/secret-shaped values and for inheritance aliases
 * (`"inherit"`, `"default"`, `"auto"`) so callers fall back cleanly to the parent model.
 */
export function formatReadableModelName(
  raw: unknown,
  options?: FormatReadableModelOptions,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const lowerTrimmed = trimmed.toLowerCase();
  if (INHERIT_MODEL_ALIASES.has(lowerTrimmed)) return undefined;

  const shortAlias = SHORT_MODEL_ALIASES[lowerTrimmed];
  if (shortAlias) return shortAlias;

  // If the input already contains spaces (e.g. a display label passed directly to a swarm tool),
  // sanitize and return it directly without mangling.
  if (WHITESPACE_RE.test(trimmed)) {
    return sanitizeDisplayLabel(trimmed);
  }

  const cleanId = sanitizeUpstreamModelId(trimmed);
  if (!cleanId) return undefined;

  const catalogMatch =
    options?.catalogLabels?.get(cleanId) ??
    options?.catalogLabels?.get(cleanId.toLowerCase());
  if (catalogMatch) {
    const safeCatalog = sanitizeDisplayLabel(catalogMatch);
    if (safeCatalog) return safeCatalog;
  }

  let core = stripNamespaceAndTags(cleanId).replaceAll("_", "-");
  // Strip dated snapshots, effort suffixes, and benign preview/v1 tags for clean display.
  for (let i = 0; i < 6; i++) {
    const prev = core;
    if (ISO_DATE_SUFFIX_RE.test(core)) {
      core = core.replace(ISO_DATE_SUFFIX_RE, "");
      continue;
    }
    if (COMPACT_DATE_SUFFIX_RE.test(core)) {
      core = core.replace(COMPACT_DATE_SUFFIX_RE, "");
      continue;
    }
    if (MMDD_SUFFIX_RE.test(core)) {
      core = core.replace(MMDD_SUFFIX_RE, "");
      continue;
    }
    if (STRIPPABLE_DISPLAY_TAIL_RE.test(core)) {
      core = core.replace(STRIPPABLE_DISPLAY_TAIL_RE, "");
      continue;
    }
    if (core === prev) break;
  }

  const shortCore = SHORT_MODEL_ALIASES[core];
  if (shortCore) return shortCore;

  // Claude models: claude-opus-4-6 / claude-4-6-opus / claude-sonnet-4.5 -> "Claude Opus 4.6"
  const claudeTierFirst =
    /^claude-(opus|sonnet|haiku|fable|mythos)(?:-(\d+)(?:[-.](\d+))?)?$/.exec(
      core,
    );
  if (claudeTierFirst?.[1]) {
    const tier = formatWordToken(claudeTierFirst[1]);
    const ver = claudeTierFirst[2]
      ? claudeTierFirst[3]
        ? ` ${claudeTierFirst[2]}.${claudeTierFirst[3]}`
        : ` ${claudeTierFirst[2]}`
      : "";
    return `Claude ${tier}${ver}`;
  }
  const claudeVerFirst =
    /^claude-(\d+)(?:[-.](\d+))?-(opus|sonnet|haiku|fable|mythos)$/.exec(core);
  if (claudeVerFirst?.[1] && claudeVerFirst[3]) {
    const tier = formatWordToken(claudeVerFirst[3]);
    const ver = claudeVerFirst[2]
      ? `${claudeVerFirst[1]}.${claudeVerFirst[2]}`
      : claudeVerFirst[1];
    return `Claude ${tier} ${ver}`;
  }

  // OpenAI o-series: o1, o3, o3-mini, o4-mini
  const oSeries = /^(o\d+)(?:-(mini|pro|high|preview))?$/.exec(core);
  if (oSeries?.[1]) {
    return oSeries[2] ? `${oSeries[1]}-${oSeries[2]}` : oSeries[1];
  }

  // GPT models: gpt-5.4-mini -> "GPT-5.4 Mini", gpt-4o-mini -> "GPT-4o Mini"
  const gptMatch = /^gpt-(\d+(?:\.\d+)?o?)(?:-(.+))?$/.exec(core);
  if (gptMatch?.[1]) {
    const rest = gptMatch[2]
      ? ` ${gptMatch[2]
          .split("-")
          .filter(Boolean)
          .map(formatWordToken)
          .join(" ")}`
      : "";
    return `GPT-${gptMatch[1]}${rest}`;
  }

  // Gemini models: normalize adjacent single-digit version pairs like 2-5 -> 2.5
  if (core.startsWith("gemini-")) {
    const normalizedGemini = core.replace(
      /^gemini-(\d)-(\d)(?=-|$)/,
      "gemini-$1.$2",
    );
    return normalizedGemini
      .split("-")
      .filter(Boolean)
      .map(formatWordToken)
      .join(" ");
  }

  return core.split("-").filter(Boolean).map(formatWordToken).join(" ");
}
