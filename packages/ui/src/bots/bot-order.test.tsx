/**
 * OB-86 (Sarel 2026-11-17): "Allow to rearrange bots. Click and hold, it pops up like a card
 * and I can drag it around and drop it somewhere else to rearrange." and "Keep the star
 * showing that its the main bot, and always keep it at the top." The geometry is pure and
 * tested directly; the hold, the drag and the drop are driven through the real `ChatView`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { type Bot, BotId, type Conversation } from "@bokybot/protocol";
import { FakeHub, fixtures as f } from "@bokybot/protocol/testing";
import { App } from "../App.tsx";
import { ChatView } from "../chat/index.ts";
import { dropIndex, moveId, type RowBox, shiftFor } from "./bot-order.ts";

withDom();

afterEach(() => {
  rtl.cleanup();
  window.localStorage.clear();
});

const bot = (id: string, name: string): Bot => ({
  ...f.boss,
  id: BotId.parse(id),
  name,
  primary: undefined,
});
const boss: Bot = f.boss;
const coder = bot("bot_coder00000", "Coder");
const tutor = bot("bot_tutor00000", "Tutor");
const chef = bot("bot_chef000000", "Chef");
const main: Conversation = { ...f.conversation, kind: "main" };

/** Rows 80px tall, 4px apart, the first at 100. */
const ROW = 80;
const GAP = 4;
const boxes = (n: number): RowBox[] =>
  Array.from({ length: n }, (_, i) => ({
    top: 100 + i * (ROW + GAP),
    height: ROW,
  }));

describe("OB-86 the reorder geometry", () => {
  test("moveId puts the id at its new index and clamps past either end", () => {
    expect(moveId(["a", "b", "c"], "a", 2)).toEqual(["b", "c", "a"]);
    expect(moveId(["a", "b", "c"], "c", 0)).toEqual(["c", "a", "b"]);
    expect(moveId(["a", "b", "c"], "b", 99)).toEqual(["a", "c", "b"]);
    expect(moveId(["a", "b", "c"], "b", -3)).toEqual(["b", "a", "c"]);
    // An id that isn't there changes nothing.
    expect(moveId(["a", "b"], "z", 0)).toEqual(["a", "b"]);
  });

  test("a row passes another once its leading edge crosses that row's middle", () => {
    const b = boxes(3);
    expect(dropIndex(b, 0, 0)).toBe(0);
    // Not yet past the next row's middle.
    expect(dropIndex(b, 0, ROW / 2 + GAP - 1)).toBe(0);
    expect(dropIndex(b, 0, ROW / 2 + GAP + 1)).toBe(1);
    expect(dropIndex(b, 0, 2 * (ROW + GAP))).toBe(2);
    expect(dropIndex(b, 2, -2 * (ROW + GAP))).toBe(0);
    expect(dropIndex(b, 2, 1000)).toBe(2);
  });

  test("the rows between open a gap of the held row's height plus the gap, and the rest stay", () => {
    const b = boxes(4);
    // Row 0 held over 2: rows 1 and 2 move up, row 3 stays.
    expect([1, 2, 3].map((i) => shiftFor(b, 0, 2, i))).toEqual([
      -(ROW + GAP),
      -(ROW + GAP),
      0,
    ]);
    // Row 3 held over 1: rows 1 and 2 move down, row 0 stays.
    expect([0, 1, 2].map((i) => shiftFor(b, 3, 1, i))).toEqual([
      0,
      ROW + GAP,
      ROW + GAP,
    ]);
    expect(shiftFor(b, 1, 1, 0)).toBe(0);
  });
});

function render(props: Partial<Parameters<typeof ChatView>[0]> = {}) {
  const orders: string[][] = [];
  const picked: string[] = [];
  const view = rtl.render(
    <ChatView
      conversations={[main]}
      selected={main}
      messages={[]}
      bots={[boss, coder, tutor, chef]}
      activeBotId={boss.id}
      clock={() => f.conversation.updatedAt}
      onSelect={() => {}}
      onSelectBot={(id) => picked.push(id)}
      onSend={async () => {}}
      onReorderBots={(ids) => orders.push(ids)}
      reorderHoldMs={20}
      {...props}
    />,
  );
  const q = rtl.within(view.container);
  const list = q.getByRole("list", { name: "Bots" });
  // happy-dom has no layout: give each row the box a browser would.
  list.querySelectorAll<HTMLElement>("li[data-bot-row]").forEach((li, i) => {
    li.getBoundingClientRect = () =>
      ({ top: 100 + i * (ROW + GAP), height: ROW }) as DOMRect;
  });
  const row = (name: string) =>
    rtl.within(list).getByRole("button", { name: new RegExp(`^${name},`) });
  const names = () =>
    rtl
      .within(list)
      .getAllByRole("button")
      .map((b) => (b.getAttribute("aria-label") ?? "").split(",")[0]);
  return { view, q, list, row, names, orders, picked };
}

const hold = () => rtl.act(() => new Promise((r) => setTimeout(r, 40)));

describe("OB-86 the bot list", () => {
  test("Boss is a row like the others, starred and first, whatever the list's order", () => {
    const { row, names } = render({ bots: [coder, tutor, boss, chef] });
    expect(names()).toEqual(["Boss", "Coder", "Tutor", "Chef"]);
    const bossRow = row("Boss");
    const coderRow = row("Coder");
    // The same row: left-aligned, the same avatar size, a preview line. Boss's row is the
    // open one, so it alone carries the open highlight.
    const classes = (el: HTMLElement) =>
      el.className.split(/\s+/).filter((c) => c !== "" && c !== "bg-surface-2");
    expect(classes(bossRow)).toEqual(classes(coderRow));
    expect(bossRow.className).toContain("items-center");
    expect(bossRow.className).not.toContain("flex-col");
    expect(bossRow.querySelector(".size-24")).toBeNull();
    expect(bossRow.querySelector(".size-16")).toBeTruthy();
    expect(coderRow.querySelector(".size-16")).toBeTruthy();
    expect(bossRow.textContent).toContain("No messages yet");
    expect(bossRow.querySelector('[data-testid="primary-star"]')).toBeTruthy();
    expect(coderRow.querySelector('[data-testid="primary-star"]')).toBeNull();
  });

  test("a hold lifts a row like a card, a drag moves it, and the drop saves the new order with Boss first", async () => {
    const { row, list, orders, picked } = render();
    const coderRow = row("Coder");
    rtl.fireEvent.pointerDown(coderRow, {
      pointerId: 1,
      button: 0,
      isPrimary: true,
      clientX: 50,
      clientY: 200,
    });
    await hold();
    const li = coderRow.closest("li") as HTMLElement;
    expect(li.className).toContain("shadow-lg");
    expect(li.style.transform).toContain("scale(1.03)");
    // Two rows down, past Tutor's and Chef's middles.
    rtl.fireEvent.pointerMove(coderRow, {
      pointerId: 1,
      clientX: 50,
      clientY: 200 + 2 * (ROW + GAP),
    });
    expect(li.style.transform).toContain(`translateY(${2 * (ROW + GAP)}px)`);
    // The rows it passed make room for it.
    const tutorLi = row("Tutor").closest("li") as HTMLElement;
    expect(tutorLi.style.transform).toBe(`translateY(-${ROW + GAP}px)`);
    rtl.fireEvent.pointerUp(coderRow, { pointerId: 1, clientY: 368 });
    // The drop's own pointer click (detail 1: a mouse or a tap, not a key).
    rtl.fireEvent.click(coderRow, { detail: 1 });
    expect(orders).toEqual([[boss.id, tutor.id, chef.id, coder.id]]);
    // The drop is not a click: the chat didn't change.
    expect(picked).toEqual([]);
    expect(li.className).not.toContain("shadow-lg");
    expect(list.querySelector("[style*='scale']")).toBeNull();
  });

  test("a row can't be dropped above Boss, and Boss itself never lifts", async () => {
    const { row, orders, picked } = render();
    const chefRow = row("Chef");
    rtl.fireEvent.pointerDown(chefRow, {
      pointerId: 1,
      button: 0,
      isPrimary: true,
      clientY: 400,
    });
    await hold();
    rtl.fireEvent.pointerMove(chefRow, { pointerId: 1, clientY: -1000 });
    rtl.fireEvent.pointerUp(chefRow, { pointerId: 1 });
    expect(orders).toEqual([[boss.id, chef.id, coder.id, tutor.id]]);
    const bossRow = row("Boss");
    rtl.fireEvent.pointerDown(bossRow, {
      pointerId: 2,
      button: 0,
      isPrimary: true,
      clientY: 140,
    });
    await hold();
    expect((bossRow.closest("li") as HTMLElement).className).not.toContain(
      "shadow-lg",
    );
    rtl.fireEvent.pointerUp(bossRow, { pointerId: 2 });
    rtl.fireEvent.click(bossRow, { detail: 1 });
    expect(orders).toHaveLength(1);
    expect(picked).toEqual([boss.id]);
  });

  test("moving before the hold is a scroll or a click, never a drag", async () => {
    const { row, orders, picked } = render();
    const coderRow = row("Coder");
    rtl.fireEvent.pointerDown(coderRow, {
      pointerId: 1,
      button: 0,
      isPrimary: true,
      clientY: 200,
    });
    rtl.fireEvent.pointerMove(coderRow, { pointerId: 1, clientY: 230 });
    await hold();
    expect((coderRow.closest("li") as HTMLElement).className).not.toContain(
      "shadow-lg",
    );
    rtl.fireEvent.pointerUp(coderRow, { pointerId: 1 });
    // A quick tap still opens the bot.
    rtl.fireEvent.pointerDown(coderRow, {
      pointerId: 2,
      button: 0,
      isPrimary: true,
      clientY: 200,
    });
    rtl.fireEvent.pointerUp(coderRow, { pointerId: 2 });
    rtl.fireEvent.click(coderRow, { detail: 1 });
    expect(orders).toEqual([]);
    expect(picked).toEqual([coder.id]);
  });

  test("a press released outside the row before the hold never lifts it later (Sol, #511)", async () => {
    const { row, orders } = render();
    const coderRow = row("Coder");
    rtl.fireEvent.pointerDown(coderRow, {
      pointerId: 1,
      button: 0,
      isPrimary: true,
      clientY: 200,
    });
    // Released over the page, not the row: the row's own handlers never see it.
    rtl.fireEvent.pointerUp(document.body, { pointerId: 1, clientY: 200 });
    await hold();
    const li = coderRow.closest("li") as HTMLElement;
    expect(li.className).not.toContain("shadow-lg");
    // A hover back over the list with no button held moves nothing.
    rtl.fireEvent.pointerMove(document.body, { pointerId: 1, clientY: 400 });
    expect(li.style.transform).toBe("");
    expect(orders).toEqual([]);
  });

  test("a press that moves off the row before the hold is cancelled from wherever it moves", async () => {
    const { row } = render();
    const coderRow = row("Coder");
    rtl.fireEvent.pointerDown(coderRow, {
      pointerId: 1,
      button: 0,
      isPrimary: true,
      clientX: 50,
      clientY: 200,
    });
    rtl.fireEvent.pointerMove(document.body, {
      pointerId: 1,
      clientX: 500,
      clientY: 200,
    });
    await hold();
    expect((coderRow.closest("li") as HTMLElement).className).not.toContain(
      "shadow-lg",
    );
  });

  test("a lifted row released off the list still drops where it was shown", async () => {
    const { row, orders } = render();
    const coderRow = row("Coder");
    rtl.fireEvent.pointerDown(coderRow, {
      pointerId: 1,
      button: 0,
      isPrimary: true,
      clientY: 200,
    });
    await hold();
    rtl.fireEvent.pointerMove(document.body, {
      pointerId: 1,
      clientY: 200 + ROW + GAP,
    });
    rtl.fireEvent.pointerUp(document.body, { pointerId: 1 });
    expect(orders).toEqual([[boss.id, tutor.id, coder.id, chef.id]]);
  });

  test("a drop with no click of its own never eats the next activation: Enter, or a later tap (Sol, #511)", async () => {
    const { row, orders, picked } = render();
    const coderRow = row("Coder");
    rtl.fireEvent.pointerDown(coderRow, {
      pointerId: 1,
      button: 0,
      isPrimary: true,
      clientY: 200,
    });
    await hold();
    rtl.fireEvent.pointerMove(coderRow, {
      pointerId: 1,
      clientY: 200 + ROW + GAP,
    });
    // A touch drag whose touchmove was cancelled: the browser sends no click.
    rtl.fireEvent.pointerUp(coderRow, { pointerId: 1 });
    expect(orders).toHaveLength(1);
    // Enter on another row is a click with detail 0: it always activates.
    rtl.fireEvent.click(row("Chef"), { detail: 0 });
    expect(picked).toEqual([chef.id]);
    // And the guard expires: a tap a moment later is a tap.
    await rtl.act(() => new Promise((r) => setTimeout(r, 550)));
    rtl.fireEvent.click(row("Tutor"), { detail: 1 });
    expect(picked).toEqual([chef.id, tutor.id]);
  });

  test("a cancelled drag arms nothing: the next tap opens the bot", async () => {
    const { row, picked } = render();
    const coderRow = row("Coder");
    rtl.fireEvent.pointerDown(coderRow, {
      pointerId: 1,
      button: 0,
      isPrimary: true,
      clientY: 200,
    });
    await hold();
    rtl.fireEvent.pointerCancel(coderRow, { pointerId: 1 });
    rtl.fireEvent.click(row("Tutor"), { detail: 1 });
    expect(picked).toEqual([tutor.id]);
  });

  test("a lifted row stops the page scrolling under the finger; an unlifted one doesn't", async () => {
    const { row, list } = render();
    const coderRow = row("Coder");
    const before = new window.Event("touchmove", { cancelable: true });
    list.dispatchEvent(before);
    expect(before.defaultPrevented).toBe(false);
    rtl.fireEvent.pointerDown(coderRow, {
      pointerId: 1,
      button: 0,
      isPrimary: true,
      clientY: 200,
    });
    await hold();
    const during = new window.Event("touchmove", { cancelable: true });
    list.dispatchEvent(during);
    expect(during.defaultPrevented).toBe(true);
    rtl.fireEvent.pointerCancel(coderRow, { pointerId: 1 });
  });

  test("a cancelled drag saves nothing", async () => {
    const { row, orders } = render();
    const coderRow = row("Coder");
    rtl.fireEvent.pointerDown(coderRow, {
      pointerId: 1,
      button: 0,
      isPrimary: true,
      clientY: 200,
    });
    await hold();
    rtl.fireEvent.pointerMove(coderRow, { pointerId: 1, clientY: 400 });
    rtl.fireEvent.pointerCancel(coderRow, { pointerId: 1 });
    expect(orders).toEqual([]);
  });

  test("Alt+Down and Alt+Up move a focused row one place, never above Boss", () => {
    const { row, orders } = render();
    const coderRow = row("Coder");
    expect(coderRow.getAttribute("aria-keyshortcuts")).toBe(
      "Alt+ArrowUp Alt+ArrowDown",
    );
    rtl.fireEvent.keyDown(coderRow, { key: "ArrowDown", altKey: true });
    rtl.fireEvent.keyDown(coderRow, { key: "ArrowUp", altKey: true });
    // A plain arrow is not a move.
    rtl.fireEvent.keyDown(row("Tutor"), { key: "ArrowDown" });
    expect(orders).toEqual([[boss.id, tutor.id, coder.id, chef.id]]);
    expect(row("Boss").getAttribute("aria-keyshortcuts")).toBeNull();
  });

  test("while a search filters the list, rows don't move", async () => {
    const { q, row, orders } = render();
    rtl.fireEvent.click(q.getByRole("button", { name: "Search bots" }));
    rtl.fireEvent.change(q.getByRole("searchbox", { name: "Bot name" }), {
      target: { value: "o" },
    });
    const coderRow = row("Coder");
    rtl.fireEvent.keyDown(coderRow, { key: "ArrowDown", altKey: true });
    rtl.fireEvent.pointerDown(coderRow, {
      pointerId: 1,
      button: 0,
      isPrimary: true,
      clientY: 200,
    });
    await hold();
    rtl.fireEvent.pointerMove(coderRow, { pointerId: 1, clientY: 400 });
    rtl.fireEvent.pointerUp(coderRow, { pointerId: 1 });
    expect(orders).toEqual([]);
  });

  test("without a save handler the rows never lift", async () => {
    const { row } = render({ onReorderBots: undefined });
    const coderRow = row("Coder");
    expect(coderRow.getAttribute("aria-keyshortcuts")).toBeNull();
    rtl.fireEvent.pointerDown(coderRow, {
      pointerId: 1,
      button: 0,
      isPrimary: true,
      clientY: 200,
    });
    await hold();
    expect((coderRow.closest("li") as HTMLElement).className).not.toContain(
      "shadow-lg",
    );
  });
});

describe("OB-86 in the app against the fake Hub", () => {
  const hubs: FakeHub[] = [];
  const clients: HubClient[] = [];
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
    await Promise.all(hubs.splice(0).map((h) => h.stop()));
    window.history.replaceState(null, "", "/");
  });

  async function until<T>(
    check: () => T | undefined | null | false,
    label: string,
  ): Promise<T> {
    const deadline = Date.now() + 2000;
    for (;;) {
      const value = check();
      if (value !== undefined && value !== null && value !== false)
        return value;
      if (Date.now() > deadline)
        throw new Error(`timed out waiting for ${label}`);
      await rtl.act(() => new Promise((r) => setTimeout(r, 5)));
    }
  }

  async function app(save: (ids: readonly BotId[]) => Promise<unknown>) {
    const hub = await FakeHub.start({ bots: [boss, coder, tutor] });
    hubs.push(hub);
    const client = new HubClient({
      url: hub.clientUrl,
      token: hub.clientToken,
      cache: false,
      requestTimeoutMs: 2000,
    });
    clients.push(client);
    let reads = 0;
    client.botList = async () => {
      reads += 1;
      return { bots: [boss, coder, tutor] };
    };
    const saved: (readonly BotId[])[] = [];
    client.botReorder = async (ids) => {
      saved.push(ids);
      return (await save(ids)) as { botIds: BotId[] };
    };
    const view = rtl.render(<App client={client} initialTab="chats" />);
    const q = rtl.within(view.container);
    const names = () => {
      const list = q.queryByRole("list", { name: "Bots" });
      return list
        ? rtl
            .within(list)
            .getAllByRole("button")
            .map((b) => (b.getAttribute("aria-label") ?? "").split(",")[0])
        : [];
    };
    await until(() => names().length === 3 && names(), "the bot list");
    return { q, names, saved, reads: () => reads };
  }

  test("a moved bot stays where it was put and the whole order, Boss first, goes to the Hub", async () => {
    const { q, names, saved } = await app(async (ids) => ({ botIds: ids }));
    rtl.fireEvent.keyDown(q.getByRole("button", { name: /^Coder,/ }), {
      key: "ArrowDown",
      altKey: true,
    });
    await until(() => saved.length === 1, "the save");
    expect(saved).toEqual([[boss.id, tutor.id, coder.id]]);
    expect(names()).toEqual(["Boss", "Tutor", "Coder"]);
  });

  test("a save the Hub refuses reads the list again, so the rows go back to the Hub's order", async () => {
    const { q, names, saved, reads } = await app(async () => {
      throw new Error("refused");
    });
    const before = reads();
    rtl.fireEvent.keyDown(q.getByRole("button", { name: /^Coder,/ }), {
      key: "ArrowDown",
      altKey: true,
    });
    await until(() => saved.length === 1, "the save");
    await until(() => reads() > before, "the list read again");
    await until(
      () => names().join() === "Boss,Coder,Tutor",
      "the Hub's order back",
    );
  });
});
