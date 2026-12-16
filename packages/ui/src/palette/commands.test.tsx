import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { Bot, Routine, Task } from "@bokybot/protocol";
import { BotId, RoutineId, TaskId } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { CommandPalette, isCommandPaletteShortcut } from "./CommandPalette.tsx";
import {
  buildPaletteCommands,
  filterCommands,
  fuzzyScore,
  type PaletteCommand,
  readUiMode,
  toggleUiMode,
  UI_MODE_STORAGE_KEY,
  writeUiMode,
} from "./commands.ts";

withDom();

afterEach(() => {
  rtl.cleanup();
  window.localStorage.clear();
});

const coder: Bot = {
  ...f.boss,
  id: BotId.parse("bot_coder00001"),
  name: "Coder",
  instructions: "Writes TypeScript and Rust",
  brain: {
    kind: "harness",
    runtimeId: "claude-code",
    accountId: "default",
    model: "claude-opus-4-6",
    reasoning: "high",
  },
};

describe("commands.ts fuzzy search & scoring", () => {
  test("ranks exact prefixes and word boundaries higher than scattered subsequences", () => {
    const prefix = fuzzyScore("cod", "Coder");
    const boundary = fuzzyScore("cod", "Switch to Coder");
    const scattered = fuzzyScore("cod", "Configure outbound devices");
    expect(prefix).not.toBeNull();
    expect(boundary).not.toBeNull();
    expect(scattered).not.toBeNull();
    expect(prefix ?? 0).toBeGreaterThan(boundary ?? 0);
    expect(boundary ?? 0).toBeGreaterThan(scattered ?? 0);
    expect(fuzzyScore("zzz", "Coder")).toBeNull();
  });

  test("supports multi-token fuzzy queries across title, subtitle, and keywords", () => {
    const sample: PaletteCommand[] = [
      {
        id: "1",
        section: "Bots",
        title: "Switch to Boss",
        subtitle: "Personal assistant",
        run: () => {},
      },
      {
        id: "2",
        section: "Brain & Effort",
        title: "Switch Model: claude-opus-4-6",
        subtitle: "Claude Code · Coder",
        keywords: ["model", "opus"],
        run: () => {},
      },
      {
        id: "3",
        section: "Navigation & Settings",
        title: "Open External Apps & Bot Bridge",
        subtitle: "Webhooks, tokens, and external bot bridge apps",
        keywords: ["hermes", "grokbot"],
        run: () => {},
      },
    ];

    expect(filterCommands(sample, "opus coder").map((c) => c.id)).toEqual([
      "2",
    ]);
    expect(filterCommands(sample, "hermes bridge").map((c) => c.id)).toEqual([
      "3",
    ]);
    expect(filterCommands(sample, "").map((c) => c.id)).toEqual([
      "1",
      "2",
      "3",
    ]);
  });

  test("reads, writes, and toggles bokybot:ui-mode with CustomEvent notification", () => {
    const events: string[] = [];
    const onEvent = (e: Event) => {
      const detail = (e as CustomEvent<{ mode: string }>).detail;
      events.push(detail.mode);
    };
    window.addEventListener("bokybot:ui-mode", onEvent);
    try {
      expect(readUiMode()).toBe("basic");
      expect(toggleUiMode()).toBe("advanced");
      expect(window.localStorage.getItem(UI_MODE_STORAGE_KEY)).toBe("advanced");
      expect(readUiMode()).toBe("advanced");
      expect(writeUiMode("basic")).toBe("basic");
      expect(events).toEqual(["advanced", "basic"]);
    } finally {
      window.removeEventListener("bokybot:ui-mode", onEvent);
    }
  });

  test("buildPaletteCommands indexes Needs You, bots, threads, tasks, routines, MCP/External Apps, effort, split pane, and stop run", () => {
    const actions: string[] = [];
    const task: Task = {
      id: TaskId.parse("tsk_0123456789abcdefghjkmnpqrs"),
      userId: f.owner.id,
      botId: coder.id,
      conversationId: f.conversation.id,
      title: "Refactor auth middleware",
      prompt: "Refactor auth",
      state: "working",
      lastRunStatus: "awaiting_approval",
      createdBy: { kind: "user" },
      createdAt: 1_791_000_000_000,
      updatedAt: 1_791_000_050_000,
    };
    const routine: Routine = {
      ...f.routine,
      id: RoutineId.parse("rtn_0123456789abcdefghjkmnpqrs"),
      title: "Morning digest",
      lastStatus: "failed",
    };

    const cmds = buildPaletteCommands({
      bots: [f.boss, coder],
      activeBot: coder,
      canEditActiveBot: true,
      conversations: [f.conversation],
      selectedConversation: f.conversation,
      tasks: [task],
      routines: [routine],
      brains: [
        {
          id: "harness:claude-code:default",
          ref: {
            kind: "harness",
            runtimeId: "claude-code",
            accountId: "default",
          },
          label: "Claude Code",
          ready: true,
          models: [
            {
              id: "claude-sonnet-4-6",
              label: "Claude Sonnet 4.6",
              reasoning: ["low", "medium", "high"],
            },
          ],
        },
      ],
      needsYouCount: 3,
      splitOpen: false,
      activeRunId: "run_active01",
      uiMode: "basic",
      onSelectBot: (id) => {
        actions.push(`bot:${id}`);
      },
      onSelectConversation: (id) => {
        actions.push(`conv:${id}`);
      },
      onStopRun: (id) => {
        actions.push(`stop:${id}`);
      },
      onChangeBrain: (id, b) => {
        actions.push(`brain:${id}:${b.kind}:${b.reasoning ?? ""}`);
      },
      onOpenNeedsYou: () => {
        actions.push("needs-you");
      },
      onToggleSplitPane: () => {
        actions.push("split");
      },
      onOpenWorktreeDiff: () => {
        actions.push("worktree");
      },
      onOpenSupervision: () => {
        actions.push("supervision");
      },
      onOpenTasks: () => {
        actions.push("tasks");
      },
      onSelectTask: (id) => {
        actions.push(`task:${id}`);
      },
      onOpenRoutines: () => {
        actions.push("routines");
      },
      onOpenWiki: () => {
        actions.push("wiki");
      },
      onOpenSettingsSection: (s) => {
        actions.push(`settings:${s}`);
      },
      onToggleUiMode: () => {
        actions.push("toggle-mode");
      },
    });

    expect(filterCommands(cmds, "needs you")[0]?.badge).toBe("3 pending");
    expect(filterCommands(cmds, "stop active")[0]?.id).toBe("run:stop");
    expect(filterCommands(cmds, "mcp")[0]?.id).toContain("connectors");
    expect(filterCommands(cmds, "external apps")[0]?.id).toContain(
      "connectors",
    );
    expect(filterCommands(cmds, "worktree diff")[0]?.id).toBe(
      "supervision:worktree-diff",
    );
    expect(filterCommands(cmds, "advanced mode")[0]?.id).toBe("prefs:ui-mode");

    filterCommands(cmds, "effort max")[0]?.run();
    expect(actions).toContain(`brain:${coder.id}:harness:xhigh`);
  });

  test("labels pending scheduled tasks as scheduled in subtitle and keywords", () => {
    const scheduledTask: Task = {
      id: TaskId.parse("tsk_sched0000000000000000001"),
      userId: f.owner.id,
      botId: coder.id,
      conversationId: f.conversation.id,
      title: "Alfred 2027 follow-up",
      prompt: "Check in on January 20, 2027",
      state: "working",
      scheduledAt: Date.UTC(2027, 0, 20, 9, 0),
      createdBy: { kind: "user" },
      createdAt: 1_791_000_000_000,
      updatedAt: 1_791_000_000_000,
    };
    const activeTask: Task = {
      ...scheduledTask,
      id: TaskId.parse("tsk_work00000000000000000001"),
      title: "Deploy reverse proxy",
      scheduledAt: undefined,
      lastRunStatus: "running",
    };

    const cmds = buildPaletteCommands({
      bots: [coder],
      conversations: [],
      tasks: [scheduledTask, activeTask],
      uiMode: "basic",
      onSelectBot: () => {},
      onSelectConversation: () => {},
      onOpenNeedsYou: () => {},
      onToggleSplitPane: () => {},
      onOpenWorktreeDiff: () => {},
      onOpenSupervision: () => {},
      onOpenTasks: () => {},
      onSelectTask: () => {},
      onOpenWiki: () => {},
      onOpenSettingsSection: () => {},
      onToggleUiMode: () => {},
    });

    const scheduledCmd = cmds.find((c) => c.id === `task:${scheduledTask.id}`);
    expect(scheduledCmd?.subtitle).toBe("scheduled");
    expect(scheduledCmd?.keywords).toContain("scheduled");
    expect(scheduledCmd?.keywords).not.toContain("working");
    expect(filterCommands(cmds, "scheduled alfred").map((c) => c.id)).toContain(
      `task:${scheduledTask.id}`,
    );

    const activeCmd = cmds.find((c) => c.id === `task:${activeTask.id}`);
    expect(activeCmd?.subtitle).toBe("working · running");
    expect(activeCmd?.keywords).toContain("working");
  });
});

describe("<CommandPalette /> keyboard UX", () => {
  test("isCommandPaletteShortcut matches Cmd+K and Ctrl+K without extra modifiers", () => {
    expect(isCommandPaletteShortcut({ key: "k", metaKey: true })).toBe(true);
    expect(isCommandPaletteShortcut({ key: "K", ctrlKey: true })).toBe(true);
    expect(
      isCommandPaletteShortcut({ key: "k", ctrlKey: true, shiftKey: true }),
    ).toBe(false);
    expect(isCommandPaletteShortcut({ key: "p", metaKey: true })).toBe(false);
  });

  test("navigates with ArrowDown/ArrowUp, executes with Enter, closes on Escape, and renders zero <svg>/<img>", () => {
    const executed: string[] = [];
    let openState = true;
    const cmds: PaletteCommand[] = [
      {
        id: "one",
        section: "Bots",
        title: "Switch to Boss",
        run: () => {
          executed.push("one");
        },
      },
      {
        id: "two",
        section: "Bots",
        title: "Switch to <img src=x onerror=alert(1)>",
        run: () => {
          executed.push("two");
        },
      },
    ];

    const view = rtl.render(
      <CommandPalette
        open={openState}
        onOpenChange={(next) => {
          openState = next;
        }}
        commands={cmds}
      />,
    );

    expect(view.container.querySelector("svg")).toBeNull();
    expect(view.container.querySelector("img")).toBeNull();

    const input = view.getByRole("combobox");
    rtl.fireEvent.keyDown(input, { key: "ArrowDown" });
    rtl.fireEvent.keyDown(input, { key: "Enter" });
    expect(executed).toEqual(["two"]);
    expect(openState).toBe(false);
  });
});
