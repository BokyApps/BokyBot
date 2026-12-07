import { describe, expect, test } from "bun:test";
import * as f from "../testing/fixtures.ts";
import { STARTER_BOT_PRESETS } from "./bot-presets.ts";
import { Bot } from "./domain.ts";
import { EVENT_TYPES, Event } from "./events.ts";
import { ClientToHub } from "./methods.ts";
import {
  PROJECT_DESCRIPTION_MAX,
  PROJECT_NAME_MAX,
  PROJECT_TASKS_MAX,
  PROJECTS_MAX,
  Project,
  ProjectAuthor,
  ProjectStatus,
  projectProse,
  TASK_BLOCKERS_MAX,
  TASK_COMMENT_MAX,
  TASK_COMMENTS_MAX,
  TASK_DESCRIPTION_MAX,
  TASK_SUBTASK_MAX_DEPTH,
  TASK_TITLE_MAX,
  Task,
  TaskComment,
  TaskPriority,
  TaskStatus,
} from "./projects.ts";

describe("projects protocol", () => {
  test("defines expected project and task limits", () => {
    expect(PROJECTS_MAX).toBe(100);
    expect(PROJECT_TASKS_MAX).toBe(200);
    expect(TASK_BLOCKERS_MAX).toBe(20);
    expect(TASK_COMMENTS_MAX).toBe(500);
    expect(TASK_SUBTASK_MAX_DEPTH).toBe(3);
    expect(PROJECT_NAME_MAX).toBe(120);
    expect(PROJECT_DESCRIPTION_MAX).toBe(4_000);
    expect(TASK_TITLE_MAX).toBe(200);
    expect(TASK_DESCRIPTION_MAX).toBe(8_000);
    expect(TASK_COMMENT_MAX).toBe(4_000);
  });

  test("projectProse allows multiline newlines/tabs and rejects control/spoofing chars", () => {
    const schema = projectProse(200);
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

  test("Project, Task, and TaskComment schemas validate valid records and reject invalid ones", () => {
    expect(Project.parse(f.project)).toEqual(f.project);
    expect(Task.parse(f.task)).toEqual(f.task);
    expect(TaskComment.parse(f.taskComment)).toEqual(f.taskComment);

    expect(ProjectStatus.options).toEqual(["active", "archived"]);
    expect(TaskStatus.options).toEqual([
      "todo",
      "in_progress",
      "blocked",
      "done",
    ]);
    expect(TaskPriority.options).toEqual(["low", "medium", "high", "urgent"]);

    expect(ProjectAuthor.parse({ kind: "user" })).toEqual({ kind: "user" });
    expect(ProjectAuthor.parse({ kind: "bot", botId: f.ids.boss })).toEqual({
      kind: "bot",
      botId: f.ids.boss,
    });

    // Reject newline/control chars in single-line fields.
    expect(
      Project.safeParse({ ...f.project, name: "Line1\nLine2" }).success,
    ).toBe(false);
    expect(Task.safeParse({ ...f.task, title: "Line1\nLine2" }).success).toBe(
      false,
    );

    // Reject negative position or >20 blockers.
    expect(Task.safeParse({ ...f.task, position: -1 }).success).toBe(false);
    expect(
      Task.safeParse({
        ...f.task,
        blockedBy: Array.from(
          { length: TASK_BLOCKERS_MAX + 1 },
          () => f.ids.task1,
        ),
      }).success,
    ).toBe(false);
  });

  test("project, task, and comment RPC schemas validate params and results", () => {
    expect(
      ClientToHub["project.list"].params.safeParse({ status: "active" })
        .success,
    ).toBe(true);
    expect(
      ClientToHub["project.create"].params.safeParse({
        name: "Website Launch",
        description: "Coordinate design, backend, and QA.\n\tTrack blockers.",
      }).success,
    ).toBe(true);
    expect(
      ClientToHub["project.update"].params.safeParse({
        projectId: f.ids.project,
        description: null,
        status: "archived",
      }).success,
    ).toBe(true);
    expect(
      ClientToHub["project.get"].result.safeParse({
        project: f.project,
        tasks: [f.task],
      }).success,
    ).toBe(true);

    expect(
      ClientToHub["task.list"].params.safeParse({
        projectId: f.ids.project,
        parentTaskId: null,
        status: "todo",
      }).success,
    ).toBe(true);
    expect(
      ClientToHub["task.create"].params.safeParse({
        projectId: f.ids.project,
        parentTaskId: f.ids.task1,
        title: "Write API tests",
        priority: "high",
        assigneeBotId: f.ids.boss,
        blockedBy: [f.ids.task1],
        position: 1,
      }).success,
    ).toBe(true);
    expect(
      ClientToHub["task.update"].params.safeParse({
        taskId: f.ids.task2,
        parentTaskId: null,
        assigneeBotId: null,
        description: null,
        status: "done",
      }).success,
    ).toBe(true);
    expect(
      ClientToHub["task.get"].result.safeParse({
        task: f.task,
        comments: [f.taskComment],
        blockers: [f.taskRoot],
        subtasks: [],
      }).success,
    ).toBe(true);
    expect(
      ClientToHub["task.comment.add"].params.safeParse({
        taskId: f.ids.task2,
        body: "First line\nSecond line",
      }).success,
    ).toBe(true);
    expect(
      ClientToHub["task.comment.delete"].result.safeParse({
        ok: true,
        projectId: f.ids.project,
        taskId: f.ids.task2,
        commentId: f.ids.taskComment,
      }).success,
    ).toBe(true);
  });

  test("project, task, and comment events are registered and validate cleanly", () => {
    for (const type of [
      "project.updated",
      "project.deleted",
      "task.updated",
      "task.deleted",
      "task.comment.created",
      "task.comment.deleted",
    ] as const) {
      expect(EVENT_TYPES).toContain(type);
    }
    expect(EVENT_TYPES).not.toContain("project.proposed");
    expect(EVENT_TYPES).not.toContain("card.updated");
    expect(EVENT_TYPES).not.toContain("card.deleted");
    expect(EVENT_TYPES).not.toContain("card.note");
    expect(EVENT_TYPES).not.toContain("janitor.alert");

    expect(
      Event.parse({
        seq: 1,
        ts: f.project.updatedAt,
        type: "task.comment.created",
        data: { comment: f.taskComment },
      }).type,
    ).toBe("task.comment.created");

    expect(
      Event.parse({
        seq: 2,
        ts: f.project.updatedAt,
        type: "project.deleted",
        data: { projectId: f.ids.project, userId: f.ids.owner },
      }).type,
    ).toBe("project.deleted");
  });

  test("starter presets include agent project tools and omit legacy projectRole/specialties", () => {
    expect(STARTER_BOT_PRESETS.length).toBeGreaterThan(0);
    for (const preset of STARTER_BOT_PRESETS) {
      expect(preset.tools).toContain("project_list");
      expect(preset.tools).toContain("project_manage");
      expect(preset.tools).toContain("task_list");
      expect(preset.tools).toContain("task_get");
      expect(preset.tools).toContain("task_manage");
      expect(preset.tools).toContain("task_comment");
      expect(preset.tools as readonly string[]).not.toContain(
        "project_propose",
      );
      expect("projectRole" in preset).toBe(false);
      expect("specialties" in preset).toBe(false);
    }
    expect("projectRole" in Bot.shape).toBe(false);
    expect("specialties" in Bot.shape).toBe(false);
  });
});
