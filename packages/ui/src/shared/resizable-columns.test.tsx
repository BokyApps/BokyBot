/**
 * OB-71 (Sarel 2026-11-13: "Make the two sidebars (one listing the bots and one listing the
 * chats) resizable. It can narrow down until it only shows avatars/icons without
 * names/titles."). The pure width rules are tested directly; the columns are driven through
 * the real `ChatView` so the separator's keyboard and pointer paths and the rails are pinned.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { Conversation } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { BOTS_COLUMN, ChatView } from "../chat/index.ts";
import {
  BOTS_WIDTH_KEY,
  type ColumnSize,
  resolveWidth,
  stepWidth,
  useColumnWidth,
  type WidthStore,
} from "./ResizableColumn.tsx";

withDom();

afterEach(() => {
  rtl.cleanup();
  window.localStorage.clear();
});

const main: Conversation = { ...f.conversation, kind: "main" };

const PROBE: ColumnSize = {
  default: 300,
  min: 150,
  max: 400,
  rail: 60,
  step: 10,
};

function render(props: Partial<Parameters<typeof ChatView>[0]> = {}) {
  const view = rtl.render(
    <ChatView
      conversations={[main]}
      selected={main}
      messages={[]}
      bots={[f.boss]}
      activeBotId={f.boss.id}
      clock={() => f.conversation.updatedAt}
      onSelect={() => {}}
      onSelectBot={() => {}}
      onSend={async () => {}}
      onCreateTopic={async () => {}}
      onUpdateTopic={async () => {}}
      {...props}
    />,
  );
  return { view, q: rtl.within(view.container) };
}

const botsHandle = (q: ReturnType<typeof rtl.within>) =>
  q.getByRole("separator", { name: "Resize the bot list" });

/** A component with only the hook, so the injected store and the fallbacks are visible. */
function Probe({
  size = PROBE,
  storage,
  initialWidth,
}: {
  size?: ColumnSize;
  storage?: WidthStore | null | undefined;
  initialWidth?: number | undefined;
}) {
  const column = useColumnWidth("probe.width", size, {
    storage,
    initialWidth,
  });
  return (
    <div>
      <span data-testid="width">{column.width}</span>
      <span data-testid="rail">{String(column.rail)}</span>
      <button type="button" onClick={() => column.setWidth(10_000)}>
        far right
      </button>
      <button type="button" onClick={() => column.setWidth(100)}>
        narrow
      </button>
      <button type="button" onClick={column.toggle}>
        toggle
      </button>
      <button type="button" onClick={column.reset}>
        reset
      </button>
    </div>
  );
}

describe("OB-71 the width rules", () => {
  test("a width outside the allowed range clamps, and anything under the minimum is the rail", () => {
    expect(resolveWidth(320, PROBE)).toBe(320);
    expect(resolveWidth(900, PROBE)).toBe(400);
    expect(resolveWidth(200, PROBE)).toBe(200);
    expect(resolveWidth(149, PROBE)).toBe(60);
    expect(resolveWidth(0, PROBE)).toBe(300);
    expect(resolveWidth(Number.NaN, PROBE)).toBe(300);
    expect(resolveWidth(320.6, PROBE)).toBe(321);
  });

  test("arrow steps move by the step, snap to the rail, and only leave the rail to the right", () => {
    expect(stepWidth(300, -1, PROBE)).toBe(290);
    expect(stepWidth(300, 1, PROBE)).toBe(310);
    // One step left from the narrowest expanded width is the rail.
    expect(stepWidth(150, -1, PROBE)).toBe(60);
    expect(stepWidth(60, 1, PROBE)).toBe(150);
    expect(stepWidth(60, -1, PROBE)).toBe(60);
    expect(stepWidth(400, 1, PROBE)).toBe(400);
  });

  test("a stored width is read back; junk and a missing store fall back to the default", () => {
    const values = new Map<string, string>([["probe.width", "220"]]);
    const store: WidthStore = {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => void values.set(key, value),
    };
    let view = rtl.render(<Probe storage={store} />);
    expect(view.getByTestId("width").textContent).toBe("220");
    view.unmount();
    values.set("probe.width", "potato");
    view = rtl.render(<Probe storage={store} />);
    expect(view.getByTestId("width").textContent).toBe("300");
    view.unmount();
    view = rtl.render(<Probe storage={null} />);
    expect(view.getByTestId("width").textContent).toBe("300");
  });

  test("a set width is persisted, clamped, snaps to the rail and comes back on the next mount", () => {
    const values = new Map<string, string>();
    const store: WidthStore = {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => void values.set(key, value),
    };
    const view = rtl.render(<Probe storage={store} />);
    rtl.fireEvent.click(view.getByRole("button", { name: "narrow" }));
    expect(view.getByTestId("width").textContent).toBe("60");
    expect(view.getByTestId("rail").textContent).toBe("true");
    expect(values.get("probe.width")).toBe("60");
    rtl.fireEvent.click(view.getByRole("button", { name: "far right" }));
    expect(values.get("probe.width")).toBe("400");
    view.unmount();
    const again = rtl.render(<Probe storage={store} />);
    expect(again.getByTestId("width").textContent).toBe("400");
  });

  test("collapsing keeps the width to come back to, and reset is the default", () => {
    const view = rtl.render(<Probe />);
    rtl.fireEvent.click(view.getByRole("button", { name: "narrow" }));
    expect(view.getByTestId("width").textContent).toBe("60");
    rtl.fireEvent.click(view.getByRole("button", { name: "toggle" }));
    // It went straight to the rail, so expanding goes back to the last expanded width: the
    // default it started at.
    expect(view.getByTestId("width").textContent).toBe("300");
    rtl.fireEvent.click(view.getByRole("button", { name: "reset" }));
    expect(view.getByTestId("width").textContent).toBe("300");
  });
});

describe("OB-71 the bot column in the chat", () => {
  test("the desktop column has a separator that says what it resizes and its value, and OB-86 left no second one", () => {
    const { q } = render();
    expect(q.getAllByRole("separator")).toHaveLength(1);
    for (const [handle, id, size] of [
      [botsHandle(q), "Resize the bot list", BOTS_COLUMN],
    ] as const) {
      expect(handle.getAttribute("aria-orientation")).toBe("vertical");
      expect(handle.getAttribute("aria-label")).toBe(id);
      expect(handle.getAttribute("aria-valuenow")).toBe(String(size.default));
      expect(handle.getAttribute("aria-valuemin")).toBe(String(size.rail));
      expect(handle.getAttribute("aria-valuemax")).toBe(String(size.max));
      expect(handle.getAttribute("tabindex")).toBe("0");
      // Phone screens do not show it: the drawer keeps today's behaviour.
      expect(handle.className).toContain("hidden");
      expect(handle.className).toContain("md:block");
      // OB-74 (Sarel 2026-11-14): the handle is absolutely placed on its column's right
      // edge, so the column itself must be positioned at desktop width. The chats column
      // was `md:static`, which put its handle on the page's edge instead.
      const column = handle.parentElement;
      expect(column?.className).toMatch(/(^|\s)(md:)?relative(\s|$)/);
      expect(column?.className).not.toContain("md:static");
    }
  });

  test("the arrow keys step a column, Home is its rail and End its widest, and the width is remembered", () => {
    const first = render();
    const handle = botsHandle(first.q);
    const oneStepLeft = String(BOTS_COLUMN.default - BOTS_COLUMN.step);
    rtl.fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(handle.getAttribute("aria-valuenow")).toBe(oneStepLeft);
    expect(window.localStorage.getItem(BOTS_WIDTH_KEY)).toBe(oneStepLeft);
    rtl.fireEvent.keyDown(handle, { key: "Home" });
    expect(handle.getAttribute("aria-valuenow")).toBe("64");
    expect(handle.getAttribute("aria-valuetext")).toBe("Icon rail");
    // The rail only widens through its own button or a rightward step.
    rtl.fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(handle.getAttribute("aria-valuenow")).toBe("64");
    rtl.fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(handle.getAttribute("aria-valuenow")).toBe("200");
    rtl.fireEvent.keyDown(handle, { key: "End" });
    expect(handle.getAttribute("aria-valuenow")).toBe("360");
    expect(window.localStorage.getItem(BOTS_WIDTH_KEY)).toBe("360");
    first.view.unmount();
    const again = render();
    expect(botsHandle(again.q).getAttribute("aria-valuenow")).toBe("360");
  });

  test("a pointer drag narrows a column and snaps it to the icon rail below the threshold", () => {
    const { q } = render();
    const handle = botsHandle(q);
    const narrowed = BOTS_COLUMN.default - 20;
    rtl.fireEvent.pointerDown(handle, {
      pointerId: 1,
      button: 0,
      clientX: BOTS_COLUMN.default,
    });
    rtl.fireEvent.pointerMove(handle, { pointerId: 1, clientX: narrowed });
    expect(handle.getAttribute("aria-valuenow")).toBe(String(narrowed));
    rtl.fireEvent.pointerMove(handle, { pointerId: 1, clientX: 150 });
    expect(handle.getAttribute("aria-valuenow")).toBe("64");
    rtl.fireEvent.pointerUp(handle, { pointerId: 1, clientX: 150 });
    // A drag out of the rail starts at the narrowest expanded width, never stuck on 64.
    rtl.fireEvent.pointerDown(handle, {
      pointerId: 2,
      button: 0,
      clientX: 150,
    });
    rtl.fireEvent.pointerMove(handle, { pointerId: 2, clientX: 170 });
    expect(handle.getAttribute("aria-valuenow")).toBe("220");
    rtl.fireEvent.pointerUp(handle, { pointerId: 2, clientX: 170 });
    expect(window.localStorage.getItem(BOTS_WIDTH_KEY)).toBe("220");
  });

  test("a double-click resets a column to its default width", () => {
    const { q } = render();
    const handle = botsHandle(q);
    rtl.fireEvent.keyDown(handle, { key: "End" });
    expect(handle.getAttribute("aria-valuenow")).toBe("360");
    rtl.fireEvent.doubleClick(handle);
    expect(handle.getAttribute("aria-valuenow")).toBe(
      String(BOTS_COLUMN.default),
    );
  });

  test("a junk stored width is the default, not a broken column", () => {
    window.localStorage.setItem(BOTS_WIDTH_KEY, "wide");
    const { q } = render();
    expect(botsHandle(q).getAttribute("aria-valuenow")).toBe(
      String(BOTS_COLUMN.default),
    );
  });

  test("the bot rail keeps only avatars, with each name as the tooltip and accessible name", () => {
    const { q } = render({
      initialBotsWidth: BOTS_COLUMN.rail,
      unread: { [main.id]: true },
    });
    const list = q.getByRole("list", { name: "Bots" });
    // No visible name text: the avatar is the row.
    expect(list.textContent).not.toContain("Boss");
    const row = rtl.within(list).getByRole("button", {
      name: /^Boss, primary bot,/,
    });
    expect(row.getAttribute("title")).toBe("Boss");
    expect(row.getAttribute("aria-current")).toBe("true");
    expect(row.querySelector("[data-avatar]")).toBeTruthy();
    // The unread mark stays on the rail.
    expect(row.querySelector(".bg-accent")).toBeTruthy();
    expect(q.getByRole("button", { name: "Show bot names" })).toBeTruthy();
  });

  test("a saved bot rail width never strips the phone's bot list of names, search or usage", () => {
    // Sol's review of #484: narrowing on desktop, then opening on a phone, must still show
    // the full list. The phone is the window below the md breakpoint.
    const media = window as unknown as { matchMedia?: unknown };
    const saved = media.matchMedia;
    media.matchMedia = (query: string) => ({
      matches: false,
      media: query,
      addEventListener() {},
      removeEventListener() {},
    });
    try {
      const { q } = render({ initialBotsWidth: BOTS_COLUMN.rail });
      const list = q.getByRole("list", { name: "Bots" });
      expect(list.textContent).toContain("Boss");
      expect(q.queryByRole("button", { name: "Show bot names" })).toBeNull();
    } finally {
      if (saved === undefined) delete media.matchMedia;
      else media.matchMedia = saved;
    }
  });

  test("OB-86: the rail keeps the open bot's chats as initials under its avatar, named, with + starting a new chat in one click", async () => {
    const topic: Conversation = {
      ...f.conversation,
      id: "cnv_topic0001" as Conversation["id"],
      kind: "topic",
      title: "Build notes",
      expiryDays: 7,
    };
    const created: unknown[] = [];
    const { q } = render({
      conversations: [main, topic],
      initialBotsWidth: BOTS_COLUMN.rail,
      onCreateTopic: async (botId, input) => {
        created.push({ botId, input });
      },
    });
    const chats = q.getByRole("list", { name: "Chats with Boss" });
    const row = rtl.within(chats).getByRole("button", {
      name: /^Build notes, /,
    });
    expect(row.textContent).toBe("B");
    expect(row.getAttribute("title")).toBe("Build notes");
    // The rail's own +, beside the chats (the chat header has one too).
    const plus = chats.parentElement as HTMLElement;
    await rtl.act(async () => {
      rtl.fireEvent.click(
        rtl.within(plus).getByRole("button", { name: "New chat" }),
      );
    });
    expect(created).toEqual([{ botId: f.boss.id, input: { expiryDays: 7 } }]);
  });
});
