/**
 * Post-merge integration verification guard for multi-worker / swarm tasks.
 *
 * Detects when a task performed a git merge / cherry-pick / rebase on a repository
 * and verifies that a real cross-slice import, typecheck, build, or test pass
 * succeeded afterward (syntax-only `node --check` is NOT sufficient because it
 * misses missing ESM named exports across slices).
 */
import type { TraceStep } from "@bokybot/protocol";
import type { TaskTraceStepRow } from "./repo.ts";

const MERGE_CMD_RE =
  /\bgit\b(?:\s+-[A-Za-z](?:\s+[^\s-]\S*)?|\s+--[\w-]+(?:=\S+)?){0,8}\s+(?:merge|cherry-pick|rebase)\b/i;
const MERGE_NON_INTEGRATION_RE =
  /\bgit\b[^\n;&|]*(?:--abort\b|--quit\b|\bmerge-base\b|\bmerge-tree\b|\blog\b)/i;

const SYNTAX_ONLY_CHECK_RE = /\bnode\s+(?:--check|-c)\b/i;

const REAL_INTEGRATION_CMD_RE =
  /(?:\b(?:bun|npm|pnpm|yarn|npx)\s+(?:run\s+)?(?:test|check|typecheck|build|gate|verify|e2e|integration|vitest|jest|playwright|tsc)\b|\b(?:tsc|vitest|jest|pytest|playwright|mocha|ava)\b|\bcargo\s+(?:test|check|build)\b|\bgo\s+(?:test|build|vet)\b|\b(?:python3?|uv\s+run)\s+(?:-m\s+)?(?:pytest|unittest)\b|\b(?:node|bun)\s+(?:-e|--eval|--input-type=module)\b[^\n]*\bimport\b)/i;

export interface PostMergeGuardResult {
  readonly blocked: boolean;
  readonly reason?: string | undefined;
  readonly onlySyntaxCheck?: boolean | undefined;
}

type GuardStepInput = TraceStep | TaskTraceStepRow;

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

function commandOfStep(step: GuardStepInput): string | undefined {
  if (step.kind !== "tool_call") return undefined;
  const data = stepData(step);
  const rawTool = typeof data.tool === "string" ? data.tool : "";
  const tool = rawTool.toLowerCase();
  if (
    tool !== "shell" &&
    tool !== "sandbox" &&
    tool !== "coding_cli" &&
    !tool.endsWith("_shell") &&
    !tool.endsWith("run_command")
  ) {
    return undefined;
  }
  const args = asRecord(data.args);
  if (!args) return undefined;
  const cmd =
    typeof args.command === "string"
      ? args.command
      : typeof args.CommandLine === "string"
        ? args.CommandLine
        : typeof args.prompt === "string"
          ? args.prompt
          : undefined;
  return cmd?.trim() || undefined;
}

export function isMergeCommand(command: string): boolean {
  if (!MERGE_CMD_RE.test(command)) return false;
  if (MERGE_NON_INTEGRATION_RE.test(command)) return false;
  return true;
}

export function isRealIntegrationCheckCommand(command: string): boolean {
  if (REAL_INTEGRATION_CMD_RE.test(command)) return true;
  return false;
}

export function isSyntaxOnlyCheckCommand(command: string): boolean {
  return (
    SYNTAX_ONLY_CHECK_RE.test(command) &&
    !isRealIntegrationCheckCommand(command)
  );
}

/**
 * Evaluates a task's ordered trace steps to determine whether a git merge occurred
 * without a subsequent passing cross-slice integration check.
 */
export function checkPostMergeIntegration(
  steps: readonly GuardStepInput[],
): PostMergeGuardResult {
  const succeededCalls = new Set<string>();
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
      succeededCalls.add(callId);
    }
  }

  let lastMergeIdx = -1;
  let passedIntegrationAfterMerge = false;
  let ranSyntaxOnlyAfterMerge = false;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step?.kind !== "tool_call") continue;
    const data = stepData(step);
    const callId = typeof data.callId === "string" ? data.callId : undefined;
    if (!callId || !succeededCalls.has(callId)) continue;
    const cmd = commandOfStep(step);
    if (!cmd) continue;

    if (isMergeCommand(cmd)) {
      lastMergeIdx = i;
      passedIntegrationAfterMerge = false;
      ranSyntaxOnlyAfterMerge = false;
      // A single chained shell command like `git merge foo && bun test` counts as verified
      // only if the real integration command appears AFTER the LAST merge in that command.
      const globalMergeRe = new RegExp(MERGE_CMD_RE.source, "gi");
      let lastEnd = -1;
      for (
        let m = globalMergeRe.exec(cmd);
        m !== null;
        m = globalMergeRe.exec(cmd)
      ) {
        lastEnd = m.index + m[0].length;
      }
      if (lastEnd >= 0) {
        const afterMerge = cmd.slice(lastEnd);
        if (isRealIntegrationCheckCommand(afterMerge)) {
          passedIntegrationAfterMerge = true;
        } else if (isSyntaxOnlyCheckCommand(afterMerge)) {
          ranSyntaxOnlyAfterMerge = true;
        }
      }
      continue;
    }

    if (lastMergeIdx >= 0) {
      if (isRealIntegrationCheckCommand(cmd)) {
        passedIntegrationAfterMerge = true;
      } else if (isSyntaxOnlyCheckCommand(cmd)) {
        ranSyntaxOnlyAfterMerge = true;
      }
    }
  }

  if (lastMergeIdx < 0 || passedIntegrationAfterMerge) {
    return { blocked: false };
  }

  if (ranSyntaxOnlyAfterMerge) {
    return {
      blocked: true,
      onlySyntaxCheck: true,
      reason:
        "Post-merge integration check required: syntax-only `node --check` does not catch cross-slice ESM export or runtime mismatches. Run a real import/typecheck/build/test pass on the merged tree before calling task_settle.",
    };
  }

  return {
    blocked: true,
    reason:
      "Post-merge integration check required: a git merge/cherry-pick/rebase ran without a subsequent passing cross-slice import, typecheck, build, or test pass. Run integration verification on the merged tree before calling task_settle.",
  };
}
