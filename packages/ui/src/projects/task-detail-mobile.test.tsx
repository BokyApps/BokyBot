import { afterEach, describe, expect, test } from "bun:test";
import { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { Bot, BotId, Run, Task } from "@bokybot/protocol";
import { FakeHub, fixtures as f } from "@bokybot/protocol/testing";
import { phoneViewport } from "../../testing/phone.ts";
import { App } from "../App.tsx";
import { TaskThreadPane } from "./TaskThreadPane.tsx";

withDom();

const hubs: FakeHub[] = [];
const clients: HubClient[] = [];

afterEach(async () => {
  rtl.cleanup();
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(hubs.splice(0).map((h) => h.stop()));
});

async function until<T>(
  check: () => T | undefined | null | false,
  label: string,
): Promise<T> {
  const deadline = Date.now() + 2000;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await rtl.act(() => new Promise((r) => setTimeout(r, 5)));
  }
}

const terry: Bot = {
  ...f.boss,
  id: "bot_terry001" as BotId,
  name: "Terry",
};

const workingTask: Task = {
  ...f.taskWorking,
  botId: terry.id,
  createdBy: { kind: "bot", botId: terry.id },
  title: "Review PR #442 and tighten mobile layout",
};

const activeRun: Run = {
  ...f.run,
  conversationId: workingTask.conversationId,
  botId: terry.id,
  status: "running",
  finishedAt: undefined,
};

describe("Mobile Task detail chrome & header", () => {
  test("mobile full-bleed chrome hides brand header, MobileTabBar, and fallback Back to chats bar, then restores them on back", async () => {
    const restore = phoneViewport();
    window.history.replaceState(null, "", "/#tasks");
    try {
      const hub = await FakeHub.start({
        bots: [terry, f.boss],
        devices: [f.pc],
        user: f.owner,
        initialEvents: [
          {
            type: "conversation.created",
            data: { conversation: f.conversation },
          },
          { type: "task.updated", data: { task: workingTask } },
        ],
      });
      hubs.push(hub);
      const client = new HubClient({
        url: hub.clientUrl,
        token: hub.clientToken,
        cache: false,
        requestTimeoutMs: 2000,
      });
      clients.push(client);
      client.botList = async () => ({ bots: [terry, f.boss] });

      const view = rtl.render(<App client={client} initialTab="tasks" />);
      await until(() => client.connection.state === "live", "live connection");

      const list = await until(
        () => view.queryByLabelText("Tasks list"),
        "Tasks list",
      );
      const brandHeader = view.container.querySelector("main > header");
      expect(brandHeader).toBeTruthy();
      expect(brandHeader?.classList.contains("hidden")).toBe(false);
      expect(view.queryByRole("navigation", { name: "Primary" })).toBeTruthy();
      expect(view.queryByRole("button", { name: "Back to chats" })).toBeNull();

      // Open task detail
      const taskRow = await until(
        () => rtl.within(list).queryByText(workingTask.title),
        "working task row",
      );
      await rtl.act(async () => {
        rtl.fireEvent.click(taskRow);
      });

      await until(
        () => brandHeader?.classList.contains("hidden") === true,
        "brand header hidden in immersive task detail",
      );
      expect(view.queryByRole("navigation", { name: "Primary" })).toBeNull();
      expect(view.queryByRole("button", { name: "Back to chats" })).toBeNull();

      const detail = view.getByTestId("task-detail");
      expect(detail.classList.contains("hidden")).toBe(false);
      const backBtn = rtl
        .within(detail)
        .getByRole("button", { name: "Back to tasks" });
      expect(backBtn.closest("header")).toBeTruthy();

      // Go back to Tasks list: mobile chrome returns
      await rtl.act(async () => {
        rtl.fireEvent.click(backBtn);
      });

      await until(
        () => brandHeader?.classList.contains("hidden") === false,
        "brand header restored on Tasks list",
      );
      expect(view.queryByRole("navigation", { name: "Primary" })).toBeTruthy();
      expect(view.queryByRole("button", { name: "Back to chats" })).toBeNull();
    } finally {
      window.history.replaceState(null, "", "/");
      restore();
    }
  });

  test("overflow menu supports keyboard navigation, Escape focus return, Rename, Hand off, and Delete with mutual exclusivity", () => {
    const view = rtl.render(
      <TaskThreadPane
        task={workingTask}
        bots={[terry, f.boss]}
        swarmByBot={{ [terry.id]: true }}
        messages={[]}
        activeRun={activeRun}
        onBack={() => {}}
        onOpenSourceChat={() => {}}
        onStopRun={() => {}}
        onUpdateTask={() => {}}
        onHandoffTask={() => {}}
        onDeleteTask={() => {}}
      />,
    );

    const trigger = view.getByRole("button", { name: "More task actions" });
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    // Open menu -> focuses first item ("Rename task")
    rtl.fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const menu = view.getByRole("menu", { name: "More task actions" });
    const renameItem = rtl
      .within(menu)
      .getByRole("menuitem", { name: "Rename task" });
    const handoffItem = rtl
      .within(menu)
      .getByRole("menuitem", { name: "Hand off" });
    const deleteItem = rtl
      .within(menu)
      .getByRole("menuitem", { name: "Delete" });

    expect(document.activeElement).toBe(renameItem);

    // ArrowDown -> Hand off, ArrowDown -> Delete, Home -> Rename, End -> Delete
    rtl.fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(handoffItem);
    rtl.fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(deleteItem);
    rtl.fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(renameItem);
    rtl.fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(deleteItem);

    // Escape closes menu and returns focus to trigger
    rtl.fireEvent.keyDown(document, { key: "Escape" });
    expect(view.queryByRole("menu", { name: "More task actions" })).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Choose Rename task from menu
    rtl.fireEvent.click(trigger);
    rtl.fireEvent.click(view.getByRole("menuitem", { name: "Rename task" }));
    expect(view.queryByRole("menu", { name: "More task actions" })).toBeNull();
    const titleInput = view.getByLabelText("Task title");
    expect(titleInput).toBeTruthy();
    rtl.fireEvent.keyDown(titleInput, { key: "Escape" });
    expect(view.queryByLabelText("Task title")).toBeNull();

    // Choose Hand off from menu -> opens form
    rtl.fireEvent.click(
      view.getByRole("button", { name: "More task actions" }),
    );
    rtl.fireEvent.click(view.getByRole("menuitem", { name: "Hand off" }));
    expect(view.getByRole("form", { name: "Hand off task" })).toBeTruthy();

    // Opening Delete from menu closes Hand off form and focuses safe Cancel button
    rtl.fireEvent.click(
      view.getByRole("button", { name: "More task actions" }),
    );
    rtl.fireEvent.click(view.getByRole("menuitem", { name: "Delete" }));
    expect(view.queryByRole("form", { name: "Hand off task" })).toBeNull();
    const confirmGroup = view.getByRole("group", {
      name: "Confirm delete task",
    });
    const cancelBtn = rtl
      .within(confirmGroup)
      .getByRole("button", { name: "Cancel" });
    expect(document.activeElement).toBe(cancelBtn);
  });

  test("empty state (No task selected) still renders Back to tasks when onBack is provided", () => {
    let backed = false;
    const view = rtl.render(
      <TaskThreadPane
        bots={[terry]}
        messages={[]}
        onBack={() => {
          backed = true;
        }}
      />,
    );
    expect(view.getByText("No task selected")).toBeTruthy();
    const backBtn = view.getByRole("button", { name: "Back to tasks" });
    expect(backBtn.closest("header")).toBeTruthy();
    rtl.fireEvent.click(backBtn);
    expect(backed).toBe(true);
  });

  test("all metadata pills in TaskThreadPane have whitespace-nowrap and shrink-0", () => {
    const view = rtl.render(
      <TaskThreadPane
        task={workingTask}
        bots={[terry, f.boss]}
        swarmByBot={{ [terry.id]: true }}
        messages={[]}
        activeRun={activeRun}
        onBack={() => {}}
      />,
    );
    const list = view.getByRole("list", { name: "Task details" });
    const items = rtl.within(list).getAllByRole("listitem");
    expect(items.length).toBeGreaterThanOrEqual(4);
    for (const item of items) {
      expect(item.className).toContain("whitespace-nowrap");
      expect(item.className).toContain("shrink-0");
    }
  });
});
