import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mergeMonotonicUsage,
  parseAntigravityTranscriptUsage,
  readAntigravityTranscriptUsage,
  readAntigravityTranscriptUsageSync,
} from "./antigravity-transcript.ts";

const dirs: string[] = [];
async function makeTemp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "boky-agy-transcript-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("antigravity-transcript per-turn usage parsing & reconciliation", () => {
  test("parses completed PLANNER_RESPONSE turns into BokyBot total inputTokens + cachedInputTokens and respects watermarks & time windows", () => {
    const lines = [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-24T00:00:00Z",
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-24T00:00:05Z",
        input_tokens: 10_000,
        cache_read_tokens: 0,
        output_tokens: 500,
      }),
      JSON.stringify({
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-24T00:00:06Z",
      }),
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-24T00:00:10Z",
        input_tokens: 2_000,
        cache_read_tokens: 10_000,
        output_tokens: 350,
      }),
      // Duplicate step_index must not double-count, and IN_PROGRESS must be skipped.
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-24T00:00:10Z",
        input_tokens: 2_000,
        cache_read_tokens: 10_000,
        output_tokens: 350,
      }),
      JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        status: "IN_PROGRESS",
        created_at: "2026-12-24T00:00:15Z",
        input_tokens: 9_999,
        output_tokens: 999,
      }),
      '{"step_index":5,"truncated_line":',
    ].join("\n");

    const all = parseAntigravityTranscriptUsage(lines);
    expect(all.maxStepIndex).toBe(4);
    expect(all.turns).toBe(2);
    expect(all.usage).toEqual({
      inputTokens: 22_000,
      outputTokens: 850,
      cachedInputTokens: 10_000,
    });

    const delta = parseAntigravityTranscriptUsage(lines, { afterStepIndex: 1 });
    expect(delta.turns).toBe(1);
    expect(delta.usage).toEqual({
      inputTokens: 12_000,
      outputTokens: 350,
      cachedInputTokens: 10_000,
    });

    const windowed = parseAntigravityTranscriptUsage(lines, {
      minCreatedAtMs: Date.parse("2026-12-24T00:00:08Z"),
      maxCreatedAtMs: Date.parse("2026-12-24T00:00:12Z"),
    });
    expect(windowed.turns).toBe(1);
    expect(windowed.usage.inputTokens).toBe(12_000);
  });

  test("reads transcript async & sync cleanly and refuses symlinked files or traversal sessionIds", async () => {
    const home = await makeTemp();
    const sid = "sess_valid_123";
    const logsDir = join(
      home,
      "antigravity-acp",
      "brain",
      sid,
      ".system_generated",
      "logs",
    );
    await mkdir(logsDir, { recursive: true });
    const file = join(logsDir, "transcript.jsonl");
    await writeFile(
      file,
      `${JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-24T00:01:00Z",
        input_tokens: 1_500,
        cache_read_tokens: 5_000,
        output_tokens: 250,
      })}\n`,
    );

    const asyncSnap = await readAntigravityTranscriptUsage(home, sid);
    const syncSnap = readAntigravityTranscriptUsageSync(home, sid);
    expect(asyncSnap?.usage).toEqual({
      inputTokens: 6_500,
      outputTokens: 250,
      cachedInputTokens: 5_000,
    });
    expect(syncSnap?.usage).toEqual(asyncSnap?.usage);

    // Path traversal session IDs fail closed.
    expect(await readAntigravityTranscriptUsage(home, "../escape")).toBeNull();
    expect(readAntigravityTranscriptUsageSync(home, "../escape")).toBeNull();

    // Symlinked transcript.jsonl fails closed in both async and sync readers.
    const symlinkSid = "sess_symlink";
    const symLogsDir = join(
      home,
      "antigravity-acp",
      "brain",
      symlinkSid,
      ".system_generated",
      "logs",
    );
    await mkdir(symLogsDir, { recursive: true });
    await symlink(file, join(symLogsDir, "transcript.jsonl"));
    expect(await readAntigravityTranscriptUsage(home, symlinkSid)).toBeNull();
    expect(readAntigravityTranscriptUsageSync(home, symlinkSid)).toBeNull();
  });

  test("mergeMonotonicUsage never regresses counters and preserves auxiliary utility usage", () => {
    const merged = mergeMonotonicUsage(
      {
        inputTokens: 10_000,
        outputTokens: 500,
        cachedInputTokens: 4_000,
        approvalJudge: { calls: 1, inputTokens: 300, outputTokens: 20 },
        watchdog: { calls: 1, inputTokens: 400, outputTokens: 30 },
      },
      {
        inputTokens: 8_000,
        outputTokens: 700,
        cachedInputTokens: 6_000,
      },
    );
    expect(merged).toEqual({
      inputTokens: 10_000,
      outputTokens: 700,
      cachedInputTokens: 6_000,
      approvalJudge: { calls: 1, inputTokens: 300, outputTokens: 20 },
      watchdog: { calls: 1, inputTokens: 400, outputTokens: 30 },
    });
  });

  test("extracts the latest executed model ID from completed PLANNER_RESPONSE turns", () => {
    const lines = [
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-high",
        input_tokens: 1000,
        output_tokens: 50,
      }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-helium",
        input_tokens: 0,
        output_tokens: 0,
      }),
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "IN_PROGRESS",
        model: "should-ignore-in-progress",
      }),
      JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "sk-secret-must-be-rejected",
      }),
    ].join("\n");

    const snap = parseAntigravityTranscriptUsage(lines);
    expect(snap.model).toBe("gemini-helium");
  });
});
