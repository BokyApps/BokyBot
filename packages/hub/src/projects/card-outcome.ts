import { createHash } from "node:crypto";
import { CARD_OUTPUT_MAX, CardOutput } from "@bokybot/protocol";
/**
 * H-80: the worker outcome contract.
 *
 * Every card run ends with exactly one outcome:
 *
 *     DONE <sha>        the work is committed, at this commit
 *     FAILED <reason>   the worker could not finish
 *     BLOCKED <need>    the worker needs the owner to decide something
 *
 * The worker writes the outcome as the last line of its answer, and the Hub parses that
 * line against the closed shape above. It obeys nothing else in the answer (INV-15): a
 * card never reaches review because prose said so.
 *
 * The contract is what makes a silent failure loud (docs/project-mode-autonomy.md): a run
 * with no outcome, a malformed one, a crash, a run deadline, or a sha the Hub cannot find
 * on the card's ref all count as FAILED. A card that fails is retried once, and the second
 * failure counts for H-71's escalation.
 */
import { stripInvisible } from "../tools/types.ts";
import { SHA_RE } from "./workspace.ts";

/** Longest reason or need a worker may state. */
export const OUTCOME_TEXT_MAX = 1000;

/** The outcome a card run ended with. Exactly one of these per run (H-80). */
export type CardOutcome =
  | { kind: "done"; sha: string }
  | { kind: "failed"; reason: string }
  | { kind: "blocked"; need: string };

/**
 * What the worker's answer said, before the Hub has checked it. `missing`: the answer
 * carried no outcome line. `malformed`: it carried one that is not one of the three
 * shapes. Both count as FAILED.
 */
export type ParsedOutcome =
  | CardOutcome
  | { kind: "missing" }
  | { kind: "malformed" };

const DONE = /^DONE (\S+)$/;
const FAILED = /^FAILED (.+)$/;
const BLOCKED = /^BLOCKED (.+)$/;

/** The keyword an outcome line starts with: the three shapes and nothing else. */
const KEYWORD = /^(?:DONE|FAILED|BLOCKED)\b/;

/**
 * Markdown's wrapping: a model writes its outcome as `DONE <sha>` or **DONE <sha>**, the
 * way the prompt shows it. That is the same outcome, so the wrapping comes off before the
 * line is read. Only the wrapping: what is inside it is read as it is.
 */
const WRAPPED = /^[`*]+|[`*]+$/g;

/**
 * Model text as one clean line: no control characters, no invisible or reordering
 * characters (INV-15), no runs of spaces. A worker's reason is shown to the owner and
 * stored; it is never obeyed, so it is text and text only.
 */
export function cleanOutcomeText(text: string): string {
  return stripInvisible(text).replace(/\s+/g, " ").trim();
}

/**
 * Parses the outcome out of a card run's answer.
 *
 * The three shapes are closed: `DONE` takes a full commit id (the Hub checks it against
 * the card's ref), `FAILED` and `BLOCKED` take one line of text. A last line that carries
 * no outcome keyword at all is a run with no outcome; one that carries a keyword but not
 * the shape behind it is a malformed outcome. Both count as FAILED.
 */
export function parseCardOutcome(answer: string | undefined): ParsedOutcome {
  if (answer === undefined) return { kind: "missing" };
  const lines = answer
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim().replace(WRAPPED, "").trim());
  // H-80: conflicting or repeated declarations cannot become success by putting DONE last.
  if (lines.filter((line) => KEYWORD.test(line)).length > 1) {
    return { kind: "malformed" };
  }
  const bare = lines.at(-1) ?? "";
  if (!KEYWORD.test(bare)) return { kind: "missing" };
  const done = DONE.exec(bare);
  if (done) {
    const sha = done[1] ?? "";
    return SHA_RE.test(sha) ? { kind: "done", sha } : { kind: "malformed" };
  }
  const failed = FAILED.exec(bare);
  if (failed) {
    const reason = cleanOutcomeText(failed[1] ?? "");
    return reason === ""
      ? { kind: "malformed" }
      : { kind: "failed", reason: reason.slice(0, OUTCOME_TEXT_MAX) };
  }
  const blocked = BLOCKED.exec(bare);
  if (blocked) {
    const need = cleanOutcomeText(blocked[1] ?? "");
    return need === ""
      ? { kind: "malformed" }
      : { kind: "blocked", need: need.slice(0, OUTCOME_TEXT_MAX) };
  }
  return { kind: "malformed" };
}

/**
 * The outcome a run ended with when it never got one: a crash, a run deadline, a folder
 * that could not be made. The Hub's own words, never the model's.
 */
export function failedOutcome(reason: string): CardOutcome {
  return { kind: "failed", reason: reason.slice(0, OUTCOME_TEXT_MAX) };
}

/** One line about an outcome, for a log or a note. Never the model's text verbatim. */
export function outcomeSummary(outcome: CardOutcome): string {
  switch (outcome.kind) {
    case "done":
      return `DONE ${outcome.sha.slice(0, 12)}`;
    case "failed":
      return `FAILED ${outcome.reason}`;
    case "blocked":
      return "BLOCKED";
  }
}

export function boardOutputDigest(output: string): string {
  return createHash("sha256").update(output).digest("hex");
}

function unwrapBoardMarker(rawLine: string): RegExpMatchArray | null {
  const unwrapped = rawLine
    .trim()
    .replace(/^[`*_]+|[`*_]+$/g, "")
    .trim()
    .replace(/^(DONE)[`*_]*:\s*[`*_]*/i, "$1: ")
    .trim();
  return unwrapped.match(/^DONE:\s*(.*)$/i);
}

export function parseBoardOutcome(finalText?: string) {
  const lines = stripInvisible((finalText ?? "").replace(/\r\n/g, "\n"))
    .trim()
    .split("\n");
  while (
    lines.length > 0 &&
    (lines.at(-1)?.trim() === "" ||
      /^(?:-{3,}|\*{3,}|_{3,})$/.test(lines.at(-1)?.trim() ?? ""))
  ) {
    lines.pop();
  }
  const marker =
    lines.length > 0 ? unwrapBoardMarker(lines.at(-1) ?? "") : null;
  if (marker) lines.pop();
  const output = lines.join("\n").trim();
  if (!output) return { kind: "zero-result" } as const;
  if (output.length > CARD_OUTPUT_MAX || !CardOutput.safeParse(output).success)
    return { kind: "malformed" } as const;
  const cleaned = cleanOutcomeText(output);
  return {
    kind: "done",
    summary: marker
      ? cleanOutcomeText(marker[1] ?? "").slice(0, OUTCOME_TEXT_MAX)
      : cleaned.slice(0, 200),
    output,
    outputDigest: boardOutputDigest(output),
    outputPreview: cleaned.slice(0, 280),
  } as const;
}
