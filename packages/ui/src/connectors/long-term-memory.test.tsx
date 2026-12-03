/** OB-60: the long-term memory browser: search, bot filter, date groups and paging. */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { BotId, RecallMemoryView } from "@bokybot/protocol";
import {
  groupByDate,
  LongTermMemorySection,
  memoryTime,
  relativeTime,
} from "./LongTermMemory.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const BOSS = "bot_boss0001" as BotId;
const HOUSE = "bot_household01" as BotId;
const NOW = new Date(2026, 10, 13, 12, 0, 0).getTime();

const daysBefore = (days: number, hour = 9): string => {
  const d = new Date(NOW);
  d.setDate(d.getDate() - days);
  d.setHours(hour, 0, 0, 0);
  return d.toISOString();
};

const memory = (
  id: string,
  content: string,
  extra: Partial<RecallMemoryView> = {},
): RecallMemoryView => ({
  id,
  content,
  kind: "working",
  ...extra,
});

function hub(answers: Record<string, (params: unknown) => unknown>) {
  const calls: [string, unknown][] = [];
  const client = {
    request: async (method: string, params: unknown) => {
      calls.push([method, params]);
      const answer = answers[method];
      if (!answer) throw new Error(`unexpected ${method}`);
      return answer(params);
    },
  } as never;
  return { client, calls };
}

const page = (
  memories: RecallMemoryView[],
  extra: {
    nextCursor?: string;
    total?: number;
    bots?: { id: BotId; name: string }[];
  } = {},
) => ({
  provider: "mnemosyne",
  editable: true,
  memories,
  total: extra.total ?? memories.length,
  ...(extra.nextCursor ? { nextCursor: extra.nextCursor } : {}),
  ...(extra.bots ? { bots: extra.bots } : {}),
});

describe("OB-60 date groups and ages", () => {
  test("Today, Yesterday, This week, This month and Older each hold the right memories", () => {
    const groups = groupByDate(
      [
        memory("t", "today", { createdAt: daysBefore(0, 10) }),
        memory("y", "yesterday", { createdAt: daysBefore(1, 10) }),
        memory("w", "this week", { createdAt: daysBefore(4, 10) }),
        memory("m", "this month", { createdAt: daysBefore(10, 10) }),
        memory("o", "older", { createdAt: daysBefore(40, 10) }),
        memory("n", "no date"),
      ],
      NOW,
    );
    expect(groups.map((g) => g.label)).toEqual([
      "Today",
      "Yesterday",
      "This week",
      "This month",
      "Older",
    ]);
    expect(groups.map((g) => g.memories.map((m) => m.id))).toEqual([
      ["t"],
      ["y"],
      ["w"],
      ["m"],
      ["o", "n"],
    ]);
  });

  test("a row's age is short and the same in every locale", () => {
    expect(relativeTime(NOW - 20_000, NOW)).toBe("just now");
    expect(relativeTime(NOW - 5 * 60_000, NOW)).toBe("5m ago");
    expect(relativeTime(NOW - 3 * 3_600_000, NOW)).toBe("3h ago");
    expect(relativeTime(NOW - 2 * 86_400_000, NOW)).toBe("2d ago");
    expect(relativeTime(NOW - 20 * 86_400_000, NOW)).toBe("3w ago");
    expect(relativeTime(undefined, NOW)).toBe("");
    expect(memoryTime("2026-11-13 10:00:00")).toBe(
      new Date(2026, 10, 13, 10, 0, 0).getTime(),
    );
    expect(memoryTime("2026-11-13")).toBe(new Date(2026, 10, 13).getTime());
  });
});

describe("OB-60 the long-term memory screen", () => {
  test("memories are grouped by day, with a bot chip and the provider named", async () => {
    const { client } = hub({
      "recall.list": () =>
        page(
          [
            memory("a", "Sarel likes tea", {
              createdAt: daysBefore(0, 10),
              botId: BOSS,
            }),
            memory("b", "The server is homelab", {
              createdAt: daysBefore(1, 10),
            }),
          ],
          { bots: [{ id: BOSS, name: "Boss" }] },
        ),
    });
    const view = rtl.render(
      <LongTermMemorySection client={client} debounceMs={0} now={NOW} />,
    );
    await rtl.waitFor(() =>
      expect(view.getByText("Sarel likes tea")).toBeTruthy(),
    );
    expect(view.getByText("Today")).toBeTruthy();
    expect(view.getByText("Yesterday")).toBeTruthy();
    expect(view.getByText("2 memories · stored in Mnemosyne")).toBeTruthy();
    expect(view.getAllByText("Boss").length).toBeGreaterThan(0);
  });

  test("search is debounced and sends the words and page size the Hub expects", async () => {
    const { client, calls } = hub({
      "recall.list": () => page([]),
    });
    const view = rtl.render(
      <LongTermMemorySection client={client} debounceMs={0} now={NOW} />,
    );
    await rtl.waitFor(() => expect(calls).toHaveLength(1));
    await rtl.act(async () => {
      rtl.fireEvent.change(view.getByLabelText("Search long-term memories"), {
        target: { value: "homelab" },
      });
    });
    await rtl.waitFor(() =>
      expect(calls.at(-1)?.[1]).toMatchObject({ query: "homelab", limit: 50 }),
    );
    expect(calls.at(-1)?.[1]).not.toHaveProperty("botId");
  });

  test("the bot filter asks the Hub for that bot and says so when nothing matches", async () => {
    const { client, calls } = hub({
      "recall.list": (params) =>
        (params as { botId?: string }).botId
          ? page([], { bots: [{ id: HOUSE, name: "Household" }] })
          : page([memory("a", "Sarel likes tea")], {
              bots: [{ id: HOUSE, name: "Household" }],
            }),
    });
    const view = rtl.render(
      <LongTermMemorySection client={client} debounceMs={0} now={NOW} />,
    );
    await rtl.waitFor(() => expect(view.getByText("Household")).toBeTruthy());
    await rtl.act(async () => {
      rtl.fireEvent.change(view.getByLabelText("Filter by bot"), {
        target: { value: HOUSE },
      });
    });
    await rtl.waitFor(() =>
      expect(calls.at(-1)?.[1]).toMatchObject({ botId: HOUSE, limit: 50 }),
    );
    await rtl.waitFor(() =>
      expect(view.getByText("No memories match.")).toBeTruthy(),
    );
  });

  test("Load more appends the next page and disappears on the last one", async () => {
    const pages = [
      page([memory("a", "first memory"), memory("b", "second memory")], {
        total: 4,
        nextCursor: "page-2",
      }),
      page([memory("c", "third memory"), memory("d", "fourth memory")], {
        total: 4,
      }),
    ];
    const { client, calls } = hub({
      "recall.list": () => pages.shift() ?? page([]),
    });
    const view = rtl.render(
      <LongTermMemorySection client={client} debounceMs={0} now={NOW} />,
    );
    await rtl.waitFor(() =>
      expect(view.getByText("first memory")).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Load more" }));
    });
    await rtl.waitFor(() =>
      expect(view.getByText("fourth memory")).toBeTruthy(),
    );
    expect(view.getByText("first memory")).toBeTruthy();
    expect(calls.at(-1)?.[1]).toMatchObject({ cursor: "page-2", limit: 50 });
    expect(view.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  test("a row opens to show its source, date and importance, and can be corrected", async () => {
    let list = [
      memory("a", "Sarel likes tea", {
        kind: "working",
        source: "conversation with the bot Boss",
        createdAt: daysBefore(0, 10),
        importance: 0.7,
      }),
    ];
    const { client, calls } = hub({
      "recall.list": () => page(list),
      "recall.update": (params) => {
        const { id, content } = params as { id: string; content: string };
        list = list.map((m) => (m.id === id ? { ...m, content } : m));
        return { ok: true };
      },
    });
    const view = rtl.render(
      <LongTermMemorySection client={client} debounceMs={0} now={NOW} />,
    );
    await rtl.waitFor(() =>
      expect(view.getByText("Sarel likes tea")).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByText("Sarel likes tea"));
    });
    expect(view.getByText(/conversation with the bot Boss/)).toBeTruthy();
    expect(view.getByText(/importance 70%/)).toBeTruthy();
    expect(view.getByRole("button", { name: "Edit" })).toBeTruthy();
    expect(
      view.getByRole("button", { name: "Forget: Sarel likes tea" }),
    ).toBeTruthy();
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Edit" }));
    });
    rtl.fireEvent.change(view.getByLabelText("Memory text"), {
      target: { value: "Sarel likes rooibos" },
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Save" }));
    });
    await rtl.waitFor(() =>
      expect(view.getAllByText("Sarel likes rooibos").length).toBeGreaterThan(
        0,
      ),
    );
    expect(calls).toContainEqual([
      "recall.update",
      { id: "a", content: "Sarel likes rooibos" },
    ]);
  });

  test("forgetting asks first and nothing is sent when the user says no", async () => {
    const { client, calls } = hub({
      "recall.list": () =>
        page([
          memory("a", "Sarel likes tea", { createdAt: daysBefore(0, 10) }),
        ]),
    });
    const confirm = window.confirm;
    window.confirm = () => false;
    try {
      const view = rtl.render(
        <LongTermMemorySection client={client} debounceMs={0} now={NOW} />,
      );
      await rtl.waitFor(() =>
        expect(view.getByText("Sarel likes tea")).toBeTruthy(),
      );
      await rtl.act(async () => {
        rtl.fireEvent.click(view.getByText("Sarel likes tea"));
      });
      rtl.fireEvent.click(
        view.getByRole("button", { name: "Forget: Sarel likes tea" }),
      );
      expect(calls.map(([m]) => m)).toEqual(["recall.list"]);
    } finally {
      window.confirm = confirm;
    }
  });

  test("memory text that looks like HTML is shown as characters, never as tags", async () => {
    const { client } = hub({
      "recall.list": () =>
        page([
          memory("a", "<b>not markup</b> & <script>x</script>", {
            createdAt: daysBefore(0, 10),
          }),
        ]),
    });
    const view = rtl.render(
      <LongTermMemorySection client={client} debounceMs={0} now={NOW} />,
    );
    await rtl.waitFor(() =>
      expect(
        view.getByText("<b>not markup</b> & <script>x</script>"),
      ).toBeTruthy(),
    );
    expect(view.container.querySelector("b")).toBeNull();
    expect(view.container.querySelector("script")).toBeNull();
    expect(view.container.innerHTML).toContain("&lt;b&gt;not markup");
  });

  test("an empty bank says nothing is remembered; a search with no hits says so", async () => {
    const { client } = hub({
      "recall.list": (params) =>
        (params as { query?: string }).query ? page([]) : page([]),
    });
    const view = rtl.render(
      <LongTermMemorySection client={client} debounceMs={0} now={NOW} />,
    );
    await rtl.waitFor(() =>
      expect(view.getByText("Nothing remembered yet.")).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.change(view.getByLabelText("Search long-term memories"), {
        target: { value: "nothing" },
      });
    });
    await rtl.waitFor(() =>
      expect(view.getByText("No memories match.")).toBeTruthy(),
    );
  });

  test("memory off, or a provider that can't list, is said plainly with no actions", async () => {
    const off = hub({
      "recall.list": () => ({ provider: null, editable: false, memories: [] }),
    });
    const a = rtl.render(
      <LongTermMemorySection client={off.client} debounceMs={0} now={NOW} />,
    );
    await rtl.waitFor(() =>
      expect(a.getByText(/is off on this Hub/)).toBeTruthy(),
    );
    rtl.cleanup();
    const plain = hub({
      "recall.list": () => ({
        provider: "hindsight",
        editable: false,
        memories: [],
      }),
    });
    const b = rtl.render(
      <LongTermMemorySection client={plain.client} debounceMs={0} now={NOW} />,
    );
    await rtl.waitFor(() =>
      expect(b.getByText(/can't show its memories here/)).toBeTruthy(),
    );
    expect(b.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(b.queryByRole("button", { name: "Forget" })).toBeNull();
  });

  test("an episodic memory offers Forget but no Edit (Sol, #409)", async () => {
    const { client } = hub({
      "recall.list": () =>
        page([
          memory("ep1", "Weekly summary", {
            kind: "episodic",
            createdAt: daysBefore(0, 10),
          }),
        ]),
    });
    const view = rtl.render(
      <LongTermMemorySection client={client} debounceMs={0} now={NOW} />,
    );
    await rtl.waitFor(() =>
      expect(view.getByText("Weekly summary")).toBeTruthy(),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByText("Weekly summary"));
    });
    expect(view.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(
      view.getByRole("button", { name: "Forget: Weekly summary" }),
    ).toBeTruthy();
  });
});
