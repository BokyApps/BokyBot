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
