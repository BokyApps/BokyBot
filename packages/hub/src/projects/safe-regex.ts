/**
 * ReDoS-safe regular expression validation and bounded execution for
 * Hub-side deterministic task check-in watches.
 */
import { TASK_WATCH_REGEX_MAX } from "@bokybot/protocol";
import { normalizeCarriageReturns } from "../agent/watchdog.ts";

export const MAX_WATCH_MATCH_CHARS = 16_384;
const MAX_GROUP_DEPTH = 6;
const MAX_QUANTIFIER_BOUND = 100;
const MAX_UNBOUNDED_QUANTIFIERS = 2;
const MAX_VARIABLE_QUANTIFIERS = 5;
const MAX_BOUNDED_BRANCHING_PRODUCT = 256;
const MAX_BRANCHING_WITH_ONE_UNBOUNDED = 128;
const MAX_BRANCHING_WITH_TWO_UNBOUNDED = 8;

export type SafeRegexValidation =
  | { ok: true; regex: RegExp }
  | { ok: false; error: string };

interface GroupFrame {
  hasQuantifier: boolean;
  hasAlternation: boolean;
  branches: number;
}

/**
 * Validates that a regex pattern is bounded and free of exponential or severe
 * polynomial backtracking primitives (backreferences, lookarounds, nested
 * quantifiers including `?`/`{0,1}`, quantified alternations, or >2 unbounded
 * quantifiers such as `.*.*.*`).
 */
export function validateSafeRegex(pattern: string): SafeRegexValidation {
  if (typeof pattern !== "string" || pattern.length === 0) {
    return { ok: false, error: "Regex pattern cannot be empty" };
  }
  if (pattern.length > TASK_WATCH_REGEX_MAX) {
    return {
      ok: false,
      error: `Regex pattern exceeds maximum length of ${TASK_WATCH_REGEX_MAX} characters`,
    };
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional check for disallowed control chars
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(pattern)) {
    return {
      ok: false,
      error: "Regex pattern contains disallowed control characters",
    };
  }

  const stack: GroupFrame[] = [];
  let inCharClass = false;
  let lastTokenWasQuantifier = false;
  let lastClosedGroup: GroupFrame | null = null;
  let unboundedQuantifierCount = 0;
  let variableQuantifierCount = 0;
  let boundedBranchingProduct = 1;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === undefined) break;

    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) {
        return { ok: false, error: "Trailing backslash in regex pattern" };
      }
      if (!inCharClass) {
        if ((next >= "1" && next <= "9") || next === "k") {
          return {
            ok: false,
            error: "Backreferences are not allowed in watch regexes",
          };
        }
      }
      i++;
      lastTokenWasQuantifier = false;
      lastClosedGroup = null;
      continue;
    }

    if (inCharClass) {
      if (ch === "]") {
        inCharClass = false;
        lastTokenWasQuantifier = false;
        lastClosedGroup = null;
      }
      continue;
    }

    if (ch === "[") {
      inCharClass = true;
      lastTokenWasQuantifier = false;
      lastClosedGroup = null;
      continue;
    }

    if (ch === "(") {
      if (pattern[i + 1] === "?") {
        const afterQ = pattern[i + 2];
        if (afterQ === "=" || afterQ === "!" || afterQ === "<") {
          return {
            ok: false,
            error: "Lookaround assertions are not allowed in watch regexes",
          };
        }
        // Advance past non-capturing / flag group prefix `(?...:` so the `?`
        // syntax marker is not miscounted as an optional quantifier.
        let j = i + 2;
        while (j < pattern.length && /[imsux-]+/.test(pattern[j] ?? "")) j++;
        if (pattern[j] === ":") {
          i = j;
        }
      }
      if (stack.length >= MAX_GROUP_DEPTH) {
        return {
          ok: false,
          error: `Regex group nesting exceeds maximum depth of ${MAX_GROUP_DEPTH}`,
        };
      }
      stack.push({ hasQuantifier: false, hasAlternation: false, branches: 1 });
      lastTokenWasQuantifier = false;
      lastClosedGroup = null;
      continue;
    }

    if (ch === ")") {
      const closed = stack.pop();
      if (!closed) {
        return { ok: false, error: "Unmatched closing parenthesis in regex" };
      }
      if (closed.branches > 1) {
        boundedBranchingProduct *= closed.branches;
        if (boundedBranchingProduct > MAX_BOUNDED_BRANCHING_PRODUCT) {
          return {
            ok: false,
            error: `Watch regex alternation branching exceeds maximum of ${MAX_BOUNDED_BRANCHING_PRODUCT}`,
          };
        }
      }
      const parent = stack.at(-1);
      if (parent) {
        if (closed.hasQuantifier) parent.hasQuantifier = true;
        if (closed.hasAlternation) parent.hasAlternation = true;
      }
      lastClosedGroup = closed;
      lastTokenWasQuantifier = false;
      continue;
    }

    if (ch === "|") {
      const top = stack.at(-1);
      if (top) {
        top.hasAlternation = true;
        top.branches += 1;
      }
      lastTokenWasQuantifier = false;
      lastClosedGroup = null;
      continue;
    }

    const isQuant = ch === "*" || ch === "+" || ch === "?" || ch === "{";
    if (isQuant) {
      // Allow lazy modifier '?' immediately after a quantifier (*?, +?, ??, {m,n}?).
      if (ch === "?" && lastTokenWasQuantifier) {
        lastTokenWasQuantifier = false;
        lastClosedGroup = null;
        continue;
      }
      if (lastTokenWasQuantifier) {
        return {
          ok: false,
          error:
            "Adjacent stacked quantifiers are not allowed in watch regexes",
        };
      }

      let isRepeatingQuant = ch === "*" || ch === "+";
      let isUnbounded = ch === "*" || ch === "+";
      let isVariableWidth = ch === "*" || ch === "+" || ch === "?";
      let boundedSpan = ch === "?" ? 1 : 0;
      if (ch === "{") {
        const closeIdx = pattern.indexOf("}", i + 1);
        if (closeIdx === -1) {
          lastTokenWasQuantifier = false;
          lastClosedGroup = null;
          continue;
        }
        const body = pattern.slice(i + 1, closeIdx);
        const m = /^(\d+)(?:,(\d*))?$/.exec(body);
        if (!m) {
          lastTokenWasQuantifier = false;
          lastClosedGroup = null;
          continue;
        }
        const min = Number(m[1]);
        const maxStr = m[2];
        const max =
          maxStr === undefined
            ? min
            : maxStr === ""
              ? Number.POSITIVE_INFINITY
              : Number(maxStr);
        if (
          min > MAX_QUANTIFIER_BOUND ||
          (Number.isFinite(max) && max > MAX_QUANTIFIER_BOUND)
        ) {
          return {
            ok: false,
            error: `Regex repetition bound exceeds maximum of ${MAX_QUANTIFIER_BOUND}`,
          };
        }
        if (max < min) {
          return { ok: false, error: "Invalid regex repetition range" };
        }
        isRepeatingQuant = max > 1;
        isUnbounded = !Number.isFinite(max);
        isVariableWidth = max > min;
        boundedSpan = Number.isFinite(max) ? max - min : 0;
        i = closeIdx;
      }

      if (isUnbounded) {
        unboundedQuantifierCount++;
        if (unboundedQuantifierCount > MAX_UNBOUNDED_QUANTIFIERS) {
          return {
            ok: false,
            error: `Watch regex exceeds maximum of ${MAX_UNBOUNDED_QUANTIFIERS} unbounded quantifiers`,
          };
        }
      }

      if (isVariableWidth) {
        variableQuantifierCount++;
        if (variableQuantifierCount > MAX_VARIABLE_QUANTIFIERS) {
          return {
            ok: false,
            error: `Watch regex exceeds maximum of ${MAX_VARIABLE_QUANTIFIERS} variable-width quantifiers`,
          };
        }
        if (!isUnbounded && boundedSpan > 0) {
          boundedBranchingProduct *= boundedSpan + 1;
          if (boundedBranchingProduct > MAX_BOUNDED_BRANCHING_PRODUCT) {
            return {
              ok: false,
              error: `Watch regex bounded quantifier branching exceeds maximum of ${MAX_BOUNDED_BRANCHING_PRODUCT}`,
            };
          }
        }
      }

      if (isRepeatingQuant && lastClosedGroup?.hasQuantifier) {
        return {
          ok: false,
          error: "Nested quantifiers are not allowed in watch regexes",
        };
      }
      if (
        (isRepeatingQuant || isVariableWidth) &&
        lastClosedGroup?.hasAlternation
      ) {
        return {
          ok: false,
          error:
            "Quantified alternation groups are not allowed in watch regexes",
        };
      }

      // Mark ANY quantifier (including `?` and `{0,1}`) on the enclosing group so `(?:a?a?)+` is caught!
      const top = stack.at(-1);
      if (top) top.hasQuantifier = true;

      lastTokenWasQuantifier = true;
      lastClosedGroup = null;
      continue;
    }

    lastTokenWasQuantifier = false;
    lastClosedGroup = null;
  }

  if (inCharClass || stack.length > 0) {
    return { ok: false, error: "Unclosed group or character class in regex" };
  }

  // Enforce order-independent amplification caps when unbounded quantifiers combine
  // with bounded variable-width quantifiers or alternation groups.
  if (unboundedQuantifierCount >= 2) {
    if (variableQuantifierCount > unboundedQuantifierCount) {
      return {
        ok: false,
        error:
          "Watch regex cannot combine 2 unbounded quantifiers with additional variable-width quantifiers",
      };
    }
    if (boundedBranchingProduct > MAX_BRANCHING_WITH_TWO_UNBOUNDED) {
      return {
        ok: false,
        error: `Watch regex branching with 2 unbounded quantifiers exceeds maximum of ${MAX_BRANCHING_WITH_TWO_UNBOUNDED}`,
      };
    }
  } else if (
    unboundedQuantifierCount === 1 &&
    boundedBranchingProduct > MAX_BRANCHING_WITH_ONE_UNBOUNDED
  ) {
    return {
      ok: false,
      error: `Watch regex branching with an unbounded quantifier exceeds maximum of ${MAX_BRANCHING_WITH_ONE_UNBOUNDED}`,
    };
  }

  try {
    const regex = new RegExp(pattern, "m");
    return { ok: true, regex };
  } catch (err) {
    return {
      ok: false,
      error: `Invalid regex syntax: ${err instanceof Error ? err.message : "unknown error"}`,
    };
  }
}

/** Match a validated safe regex against a bounded, CR-normalized tail of probe output. */
export function testSafeRegex(pattern: string, input: string): boolean {
  const validated = validateSafeRegex(pattern);
  if (!validated.ok) return false;
  const normalized = normalizeCarriageReturns(input);
  const bounded =
    normalized.length > MAX_WATCH_MATCH_CHARS
      ? normalized.slice(-MAX_WATCH_MATCH_CHARS)
      : normalized;
  return validated.regex.test(bounded);
}
