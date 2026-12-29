import { describe, expect, test } from "bun:test";
import * as f from "../testing/fixtures.ts";
import { STARTER_BOT_PRESETS } from "./bot-presets.ts";
import { Bot } from "./domain.ts";
import { EVENT_TYPES, Event } from "./events.ts";
import { newId } from "./ids.ts";
import { ClientToHub } from "./methods.ts";
import {
  MAX_TASK_CHECKINS,
  MAX_TASK_STALL_RECOVERIES,
  TASK_CHECKIN_DEFAULT_SECONDS,
  TASK_CHECKIN_MAX_SECONDS,
  TASK_CHECKIN_MIN_SECONDS,
  TASK_NOTE_MAX,
  TASK_PROMPT_MAX,
  TASK_TITLE_MAX,
  TASKS_MAX,
  Task,
  TaskAuthor,
  TaskOutcome,
  TaskState,
  taskProse,
} from "./projects.ts";

describe("tasks protocol", () => {
  test("defines expected task limits", () => {
    expect(TASKS_MAX).toBe(200);
    expect(TASK_TITLE_MAX).toBe(200);
    expect(TASK_PROMPT_MAX).toBe(8_000);
    expect(TASK_NOTE_MAX).toBe(4_000);
    expect(TASK_CHECKIN_MIN_SECONDS).toBe(30);
    expect(TASK_CHECKIN_DEFAULT_SECONDS).toBe(300);
    expect(TASK_CHECKIN_MAX_SECONDS).toBe(86_400);
    expect(MAX_TASK_CHECKINS).toBe(12);
    expect(MAX_TASK_STALL_RECOVERIES).toBe(2);
  });

  test("taskProse allows multiline newlines/tabs and rejects control/spoofing chars", () => {
    const schema = taskProse(200);
    expect(schema.parse("  Line 1\n\tIndented line 2  ")).toBe(
      "Line 1\n\tIndented line 2",
    );

    expect(schema.safeParse("").success).toBe(false);
    expect(schema.safeParse("  \n\t  ").success).toBe(false);
    expect(schema.safeParse("a".repeat(201)).success).toBe(false);

    // Control characters besides \n and \t are rejected.
    expect(schema.safeParse("hello\u0000world").success).toBe(false);
    expect(schema.safeParse("hello\rworld").success).toBe(false);
    expect(schema.safeParse("hello\u0007world").success).toBe(false);
    expect(schema.safeParse("hello\u202Eworld").success).toBe(false);
    expect(schema.safeParse("hello\u200Bworld").success).toBe(false);

    // Variation-selector smuggling is rejected; lone selector is permitted.
    expect(schema.safeParse("hello\uFE00world").success).toBe(false);
    expect(schema.safeParse("hello\u{E0100}world").success).toBe(false);
    expect(schema.safeParse("hello\uFE0E\uFE0Eworld").success).toBe(false);
    expect(schema.safeParse("Check \u2705\uFE0F").success).toBe(true);
  });

  test("Task schema validates valid records and rejects invalid ones", () => {
    expect(Task.parse(f.taskWorking)).toEqual(f.taskWorking);
    expect(Task.parse(f.task)).toEqual(f.task);
    expect(
      Task.parse({
        ...f.taskWorking,
        checkinAt: f.taskWorking.updatedAt + 300_000,
        checkinPrompt: "Verify package install finished.",
        checkinCount: 2,
        stallRecoveries: 1,
        crashRecoveries: 3,
      }),
    ).toMatchObject({
      checkinCount: 2,
      stallRecoveries: 1,
      crashRecoveries: 3,
    });

    expect(TaskState.options).toEqual(["working", "settled"]);
    expect(TaskOutcome.options).toEqual(["completed", "not_completed"]);
    expect(Task.parse({ ...f.task, outcome: "not_completed" }).outcome).toBe(
      "not_completed",
    );
    expect(Task.parse({ ...f.task, outcome: "completed" }).outcome).toBe(
      "completed",
    );
    expect(Task.safeParse({ ...f.task, outcome: "bogus" }).success).toBe(false);

    expect(TaskAuthor.parse({ kind: "user" })).toEqual({ kind: "user" });
    expect(TaskAuthor.parse({ kind: "bot", botId: f.ids.boss })).toEqual({
      kind: "bot",
      botId: f.ids.boss,
    });

    // Reject newline/control chars in single-line fields.
    expect(Task.safeParse({ ...f.task, title: "Line1\nLine2" }).success).toBe(
      false,
    );
    expect(
      Task.safeParse({ ...f.task, prompt: "Line1\u0000Line2" }).success,
    ).toBe(false);
  });

  test("task and brain.swarm.set RPC schemas validate params and results", () => {
    expect(
      ClientToHub["task.list"].params.safeParse({
        state: "working",
        botId: f.ids.boss,
      }).success,
    ).toBe(true);
    expect(
      ClientToHub["task.get"].result.safeParse({ task: f.task }).success,
    ).toBe(true);
    expect(
      ClientToHub["task.create"].params.safeParse({
        title: "Configure Caddy",
        prompt: "Check Caddyfile and reload service.",
        botId: f.ids.boss,
        sourceConversationId: f.ids.conversation,
        scheduledAt: 1_791_001_000_000,
      }).success,
    ).toBe(true);
    expect(
      ClientToHub["task.update"].params.safeParse({
        taskId: f.ids.task2,
        title: "Updated title",
        state: "settled",
        outcome: "not_completed",
        scheduledAt: null,
      }).success,
    ).toBe(true);
    expect(
      ClientToHub["task.update"].params.safeParse({
        taskId: f.ids.task2,
        state: "settled",
        outcome: "invalid_outcome",
      }).success,
    ).toBe(false);
    expect(
      ClientToHub["task.handoff"].params.safeParse({
        taskId: f.ids.task2,
        botId: f.ids.boss,
        note: "Please verify the Nginx config.",
      }).success,
    ).toBe(true);
    expect(
      ClientToHub["task.run"].params.safeParse({
        taskId: f.ids.task2,
        prompt: "Run checks again.",
      }).success,
    ).toBe(true);
    expect(
      ClientToHub["task.delete"].result.safeParse({
        ok: true,
        taskId: f.ids.task2,
      }).success,
    ).toBe(true);
    expect(
      ClientToHub["brain.swarm.set"].params.safeParse({
        brain: {
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "default",
        },
        allowSwarm: true,
      }).success,
    ).toBe(true);
    expect(
      ClientToHub["brain.swarm.set"].params.safeParse({
        brain: { kind: "api", providerId: f.ids.provider },
        allowSwarm: false,
      }).success,
    ).toBe(true);
  });

  test("task events are registered and validate cleanly", () => {
    expect(EVENT_TYPES).toContain("task.updated");
    expect(EVENT_TYPES).toContain("task.deleted");
    expect(EVENT_TYPES).not.toContain("project.updated");
    expect(EVENT_TYPES).not.toContain("project.deleted");
    expect(EVENT_TYPES).not.toContain("task.comment.created");
    expect(EVENT_TYPES).not.toContain("task.comment.deleted");

    expect(
      Event.parse({
        seq: 1,
        ts: f.task.updatedAt,
        type: "task.updated",
        data: { task: f.task },
      }).type,
    ).toBe("task.updated");

    expect(
      Event.parse({
        seq: 2,
        ts: f.task.updatedAt,
        type: "task.deleted",
        data: { taskId: f.ids.task2, userId: f.ids.owner },
      }).type,
    ).toBe("task.deleted");
  });

  test("starter presets include background task tools and omit old project tools", () => {
    expect(STARTER_BOT_PRESETS.length).toBeGreaterThan(0);
    for (const preset of STARTER_BOT_PRESETS) {
      expect(preset.tools).toContain("task_spawn");
      expect(preset.tools).toContain("task_list");
      expect(preset.tools).toContain("task_inspect");
      expect(preset.tools).toContain("task_steer");
      expect(preset.tools).toContain("task_checkin");
      expect(preset.tools).toContain("task_handoff");
      expect(preset.tools).toContain("task_settle");
      expect(preset.tools).toContain("task_cancel");
      expect(preset.tools as readonly string[]).not.toContain("project_list");
      expect(preset.tools as readonly string[]).not.toContain("project_manage");
      expect(preset.tools as readonly string[]).not.toContain("task_manage");
      expect(preset.tools as readonly string[]).not.toContain("task_comment");
      expect("projectRole" in preset).toBe(false);
      expect("specialties" in preset).toBe(false);
    }
    expect("projectRole" in Bot.shape).toBe(false);
    expect("specialties" in Bot.shape).toBe(false);
  });

  test("Boss starter preset enables desktop tool by default while specialist presets leave it off", () => {
    const boss = STARTER_BOT_PRESETS.find((p) => p.id === "boss");
    expect(boss).toBeDefined();
    expect(boss?.tools).toContain("desktop");
    for (const preset of STARTER_BOT_PRESETS) {
      if (preset.id === "boss") continue;
      expect(preset.tools as readonly string[]).not.toContain("desktop");
    }
  });

  test("Task schema and task.create accept optional brainOverride", () => {
    const providerId = newId("provider");
    const created = ClientToHub["task.create"].params.parse({
      prompt: "Run fast GUI task",
      botId: newId("bot"),
      brainOverride: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
        model: "gemini-4-helium",
        reasoning: "low",
      },
    });
    expect(created.brainOverride).toEqual({
      kind: "harness",
      runtimeId: "antigravity",
      accountId: "default",
      model: "gemini-4-helium",
      reasoning: "low",
    });

    const parsedTask = Task.parse({
      id: newId("task"),
      userId: newId("user"),
      botId: newId("bot"),
      conversationId: newId("conversation"),
      title: "Cross-brain task",
      prompt: "Analyze with DeepSeek",
      state: "working",
      brainOverride: {
        kind: "api",
        providerId,
        model: "deepseek/deepseek-r1",
        reasoning: "medium",
      },
      createdBy: { kind: "user" },
      createdAt: 1,
      updatedAt: 1,
    });
    expect(parsedTask.brainOverride).toEqual({
      kind: "api",
      providerId,
      model: "deepseek/deepseek-r1",
      reasoning: "medium",
    });
  });

  test("brain.subtaskGuardrails.set RPC schema validates partial toggles and rejects empty patches", () => {
    const ref = {
      kind: "harness" as const,
      runtimeId: "antigravity" as const,
      accountId: "default",
    };
    expect(
      ClientToHub["brain.subtaskGuardrails.set"].params.safeParse({
        brain: ref,
        allowSubtaskModels: true,
      }).success,
    ).toBe(true);
    expect(
      ClientToHub["brain.subtaskGuardrails.set"].params.safeParse({
        brain: ref,
        allowOtherBrains: false,
      }).success,
    ).toBe(true);
    expect(
      ClientToHub["brain.subtaskGuardrails.set"].params.safeParse({
        brain: ref,
      }).success,
    ).toBe(false);
    expect(
      ClientToHub["brain.subtaskGuardrails.set"].result.safeParse({
        brain: ref,
        allowSubtaskModels: true,
        allowOtherBrains: false,
      }).success,
    ).toBe(true);
  });
});
