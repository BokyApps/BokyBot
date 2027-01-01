/** OB-28: the sidebar's usage bars, one per limit, only for subscriptions the Hub lists. */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { ApiBrainUsage, SubscriptionUsage } from "@bokybot/protocol";
import {
  ApiUsageGrid,
  formatApiCacheHit,
  formatApiCost,
  formatApiTokens,
} from "./ApiBrainUsageGrid.tsx";
import {
  hpLevel,
  opensAbove,
  popoverPlace,
  resetsIn,
  SubscriptionUsagePanel,
  segmentFill,
  UsageBars,
  UsageButton,
  usageEntries,
} from "./SubscriptionUsage.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const NOW = Date.parse("2026-11-06T10:00:00Z");
const HOUR = 3_600_000;

const claude: SubscriptionUsage = {
  id: "claude-code",
  checkedAt: NOW,
  accounts: [
    {
      label: "sarel@example.com",
      windows: [
        { name: "5-hour", usedPercent: 37, resetsAt: NOW + 2 * HOUR + 600_000 },
        { name: "Weekly", usedPercent: 95, resetsAt: NOW + 76 * HOUR },
      ],
    },
  ],
};
const commandcode: SubscriptionUsage = {
  id: "commandcode",
  checkedAt: NOW,
  accounts: [
    {
      label: "sarel",
      windows: [
        { name: "5-hour", usedPercent: 1 },
        { name: "Weekly", usedPercent: 2 },
        { name: "Monthly", usedPercent: 3 },
      ],
    },
  ],
};

/** How full a health bar is drawn: its ten segments' fills, added up. */
const fillWidth = (bar: Element | undefined) =>
  `${
    [...(bar?.querySelectorAll(".hp-fill") ?? [])].reduce(
      (sum, f) => sum + Number.parseFloat((f as HTMLElement).style.width),
      0,
    ) / 10
  }%`;

describe("OB-28 usage bars", () => {
  test("each limit is its own bar, saying what's left and when it resets", () => {
    const view = rtl.render(<UsageBars subscriptions={[claude]} now={NOW} />);
    const bars = view.getAllByRole("progressbar");
    expect(bars).toHaveLength(2);
    expect(bars[0]?.getAttribute("aria-label")).toBe(
      "Claude Code – sarel@example.com 5-hour",
    );
    // A health bar: its value is what's left (Sarel 2026-11-07), not what's used.
    expect(bars[0]?.getAttribute("aria-valuenow")).toBe("63");
    expect(bars[0]?.getAttribute("aria-valuetext")).toBe("63% left, 37% used");
    expect(fillWidth(bars[0])).toBe("63%");
    expect(view.getByText("63% left")).toBeTruthy();
    expect(view.getByText("5-hour · resets in 2 h 10 min")).toBeTruthy();
    expect(view.getByText("Weekly · resets in 3 d 4 h")).toBeTruthy();
    // Nearly spent: the bar is all but empty, and red.
    expect(fillWidth(bars[1])).toBe("5%");
    expect(bars[1]?.className).toContain("hp-low");
    expect(bars[0]?.className).toContain("hp-high");
  });

  test("a subscription with three limits shows three bars, one with one shows one", () => {
    const one: SubscriptionUsage = {
      ...claude,
      id: "codex",
      accounts: [
        {
          label: "c@example.com",
          windows: [{ name: "5-hour", usedPercent: 5 }],
        },
      ],
    };
    const view = rtl.render(
      <UsageBars subscriptions={[one, commandcode]} now={NOW} />,
    );
    expect(view.getAllByRole("progressbar")).toHaveLength(4);
    expect(view.getByText("Command Code – sarel")).toBeTruthy();
    expect(view.getByText("Codex – c@example.com")).toBeTruthy();
  });

  test("with nothing turned on there is no usage section at all", () => {
    const view = rtl.render(<UsageBars subscriptions={[]} now={NOW} />);
    expect(view.queryByLabelText("Subscription usage")).toBeNull();
  });

  test("several accounts on one subscription are told apart, and an unreadable one says so", () => {
    const two: SubscriptionUsage = {
      ...claude,
      accounts: [
        ...claude.accounts,
        { label: "second@example.com", windows: [], unavailable: true },
      ],
    };
    const view = rtl.render(<UsageBars subscriptions={[two]} now={NOW} />);
    expect(view.getByText("Claude Code – second@example.com")).toBeTruthy();
    expect(view.getByText("Usage unavailable")).toBeTruthy();
    expect(
      view.getAllByRole("progressbar")[0]?.getAttribute("aria-label"),
    ).toBe("Claude Code – sarel@example.com 5-hour");
  });

  test("the panel is grouped by brain: each account is its own heading, and no bare subscription heading is left (Sarel 2026-11-15)", () => {
    const two: SubscriptionUsage = {
      ...claude,
      accounts: [
        ...claude.accounts,
        {
          label: "second@example.com",
          windows: [{ name: "5-hour", usedPercent: 0 }],
        },
      ],
    };
    const grok: SubscriptionUsage = {
      id: "grok",
      checkedAt: NOW,
      accounts: [
        { label: "Grok", windows: [{ name: "Weekly", usedPercent: 1 }] },
      ],
    };
    const view = rtl.render(
      <UsageBars subscriptions={[two, grok]} now={NOW} />,
    );
    const headings = [
      ...view.container.querySelectorAll("div.font-medium"),
    ].map((h) => h.textContent);
    expect(headings).toEqual([
      "Claude Code – sarel@example.com",
      "Claude Code – second@example.com",
      // An account whose label only repeats the name reads as the name alone.
      "Grok",
    ]);
    expect(view.queryByText("Claude Code")).toBeNull();
    expect(
      view
        .getByRole("progressbar", { name: "Grok Weekly" })
        .getAttribute("aria-valuenow"),
    ).toBe("99");
  });

  test("Antigravity displays Gemini and Claude and GPT bars and omits reset text when absent", () => {
    const antigravity: SubscriptionUsage = {
      id: "antigravity",
      checkedAt: NOW,
      accounts: [
        {
          label: "Antigravity",
          windows: [
            {
              name: "Gemini 5-hour",
              usedPercent: 10,
              resetsAt: NOW + 2 * HOUR,
            },
            {
              name: "Gemini Weekly",
              usedPercent: 35,
              resetsAt: NOW + 48 * HOUR,
            },
            { name: "Claude and GPT 5-hour", usedPercent: 0 },
            {
              name: "Claude and GPT Weekly",
              usedPercent: 73,
              resetsAt: NOW + 72 * HOUR,
            },
          ],
        },
      ],
    };
    const view = rtl.render(
      <UsageBars subscriptions={[antigravity]} now={NOW} />,
    );
    expect(view.getByText("Antigravity")).toBeTruthy();
    expect(view.getAllByRole("progressbar")).toHaveLength(4);
    expect(view.getByText("Gemini 5-hour · resets in 2 h")).toBeTruthy();
    expect(view.getByText("Claude and GPT 5-hour")).toBeTruthy();
    expect(usageEntries([antigravity])[0]).toEqual({
      name: "Antigravity · Gemini 5-hour",
      left: 90,
    });

    rtl.cleanup();
    const [firstAccount] = antigravity.accounts;
    if (!firstAccount) throw new Error("missing account");
    const renamed: SubscriptionUsage = {
      ...antigravity,
      accounts: [{ ...firstAccount, label: "Personal" }],
    };
    const renamedView = rtl.render(
      <UsageBars subscriptions={[renamed]} now={NOW} />,
    );
    expect(renamedView.getByText("Antigravity – Personal")).toBeTruthy();
  });

  test("two slots on one login get a heading and bars each (Sol, #507)", () => {
    const account = claude.accounts[0];
    if (!account) throw new Error("the fixture login has no account");
    const twin: SubscriptionUsage = {
      ...claude,
      accounts: [account, account],
    } as SubscriptionUsage;
    const view = rtl.render(<UsageBars subscriptions={[twin]} now={NOW} />);
    expect(view.getAllByText("Claude Code – sarel@example.com")).toHaveLength(
      2,
    );
    expect(view.getAllByRole("progressbar")).toHaveLength(4);
  });

  test("the panel asks the Hub, refreshes on request, and shows nothing when refused", async () => {
    const asked: unknown[] = [];
    const client = {
      request: async (method: string, params: unknown) => {
        asked.push([method, params]);
        return { subscriptions: [claude] };
      },
    } as never;
    const view = rtl.render(
      <SubscriptionUsagePanel client={client} clock={() => NOW} cycleMs={30} />,
    );
    // OB-U5: a button, and the bars only once it is opened. Sarel 2026-11-08: the button
    // steps through every limit in turn rather than showing the lowest.
    const button = await view.findByRole("button", { name: "Usage" });
    await rtl.waitFor(() =>
      expect(button.textContent).toBe("Claude Code · 5-hour63%"),
    );
    await rtl.waitFor(() =>
      expect(button.textContent).toBe("Claude Code · Weekly5%"),
    );
    // The heart's colour is the limit's on show: red at 5%.
    expect(button.querySelector(".hp-low")).not.toBeNull();
    // Round again to the first.
    await rtl.waitFor(() =>
      expect(button.textContent).toBe("Claude Code · 5-hour63%"),
    );
    expect(view.queryAllByRole("progressbar")).toHaveLength(0);
    await rtl.act(async () => {
      rtl.fireEvent.click(button);
    });
    expect(button.getAttribute("aria-expanded")).toBe("true");
    await rtl.waitFor(() =>
      expect(view.getAllByRole("progressbar")).toHaveLength(2),
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByLabelText("Refresh usage"));
    });
    await rtl.waitFor(() =>
      expect(asked).toEqual([
        ["usage.subscriptions", {}],
        ["usage.apiBrains", {}],
        ["usage.subscriptions", { refresh: true }],
        ["usage.apiBrains", { refresh: true }],
      ]),
    );
    rtl.cleanup();

    const refused = {
      request: async () => {
        throw new Error("not allowed");
      },
    } as never;
    const empty = rtl.render(<SubscriptionUsagePanel client={refused} />);
    await rtl.act(async () => {});
    expect(empty.queryByLabelText("Subscription usage")).toBeNull();
    expect(empty.queryByRole("button", { name: /Usage/ })).toBeNull();
  });

  test("Escape closes the popout and gives focus back to the button", async () => {
    const client = {
      request: async () => ({ subscriptions: [claude] }),
    } as never;
    const view = rtl.render(
      <SubscriptionUsagePanel client={client} clock={() => NOW} />,
    );
    const button = await view.findByRole("button", { name: /Usage/ });
    await rtl.act(async () => {
      rtl.fireEvent.click(button);
    });
    expect(view.getAllByRole("progressbar")).toHaveLength(2);
    await rtl.act(async () => {
      rtl.fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(view.queryAllByRole("progressbar")).toHaveLength(0);
    expect(document.activeElement).toBe(button);
  });

  test("each bar is ten equal segments, filled whole then partly then not at all", () => {
    expect(segmentFill(63)).toEqual([
      100, 100, 100, 100, 100, 100, 30, 0, 0, 0,
    ]);
    expect(segmentFill(100)).toEqual(Array(10).fill(100));
    expect(segmentFill(0)).toEqual(Array(10).fill(0));
    const view = rtl.render(<UsageBars subscriptions={[claude]} now={NOW} />);
    const [bar] = view.getAllByRole("progressbar");
    expect(bar?.querySelectorAll(".hp-seg")).toHaveLength(10);
  });

  test("a limit with nothing left gets a broken heart; any other gets a whole one", () => {
    const spent: SubscriptionUsage = {
      ...claude,
      accounts: [
        {
          label: "x",
          windows: [
            { name: "5-hour", usedPercent: 100 },
            { name: "Weekly", usedPercent: 40 },
          ],
        },
      ],
    };
    const view = rtl.render(<UsageBars subscriptions={[spent]} now={NOW} />);
    const hearts = [...view.container.querySelectorAll("svg.hp-heart")];
    expect(hearts.map((h) => h.hasAttribute("data-broken"))).toEqual([
      true,
      false,
    ]);
  });

  test("reset times read as minutes, hours or days", () => {
    expect(resetsIn(NOW + 5 * 60_000, NOW)).toBe("5 min");
    expect(resetsIn(NOW + 3 * HOUR, NOW)).toBe("3 h");
    expect(resetsIn(NOW + 48 * HOUR, NOW)).toBe("2 d");
    expect(resetsIn(NOW - HOUR, NOW)).toBe("0 min");
  });
});

test("a health bar is green over half, amber down to a fifth, then red", () => {
  expect([100, 51, 50, 21, 20, 0].map(hpLevel)).toEqual([
    "hp-high",
    "hp-high",
    "hp-mid",
    "hp-mid",
    "hp-low",
    "hp-low",
  ]);
});

test("the popout's top stays on screen: its height is the room above its bottom edge, in a short window too", () => {
  // A 400px window, the button's bottom at 280: the panel ends 120px up, so it may be 272 tall.
  expect(popoverPlace({ right: 256, bottom: 280 }, 400)).toEqual({
    position: "fixed",
    left: 264,
    bottom: 120,
    maxHeight: 272,
  });
  // A button below the window's edge: the panel is lifted to 8px from the bottom.
  expect(popoverPlace({ right: 256, bottom: 900 }, 600)).toMatchObject({
    bottom: 8,
    maxHeight: 584,
  });
});

test("on a phone, where the button fills the screen's width, the popout opens above it on screen, not off the right edge (Sarel 2026-11-16)", () => {
  // A 390px phone; the bot list's footer button spans 8..382, its top at 700, in an 844 tall window.
  const button = { top: 700, right: 382, bottom: 744 };
  expect(opensAbove(button, 390)).toBe(true);
  expect(popoverPlace(button, 844, 390)).toEqual({
    position: "fixed",
    left: 8,
    width: 374,
    bottom: 152,
    maxHeight: 684,
  });
  // On a desktop the sidebar's button has room beside it, and the panel still opens there.
  expect(opensAbove({ right: 256 }, 1280)).toBe(false);
  expect(popoverPlace({ ...button, right: 256 }, 844, 1280)).toMatchObject({
    left: 264,
  });
});

test("tapping Usage on a phone shows the bars inside the screen, and the chevron points up (Sarel 2026-11-16)", async () => {
  const client = {
    request: async () => ({ subscriptions: [claude] }),
  } as never;
  window.innerWidth = 390;
  window.innerHeight = 844;
  try {
    const view = rtl.render(<SubscriptionUsagePanel client={client} />);
    const button = await view.findByRole("button", { name: /Usage/ });
    button.getBoundingClientRect = () =>
      ({ left: 8, top: 700, right: 382, bottom: 744 }) as DOMRect;
    // The window's room is measured once the button is there.
    await rtl.act(async () => {
      window.dispatchEvent(new window.Event("resize"));
    });
    expect(
      button.querySelector(":scope > svg")?.getAttribute("class"),
    ).toContain("rotate-180");
    await rtl.act(async () => {
      rtl.fireEvent.click(button);
    });
    const panel = view
      .getByRole("progressbar", {
        name: "Claude Code – sarel@example.com 5-hour",
      })
      .closest("[id]") as HTMLElement;
    const left = Number.parseFloat(panel.style.left);
    const width = Number.parseFloat(panel.style.width);
    expect(left).toBeGreaterThanOrEqual(0);
    expect(left + width).toBeLessThanOrEqual(390);
    expect(panel.style.bottom).toBe("152px");
    expect(
      button.querySelector(":scope > svg")?.getAttribute("class"),
    ).not.toContain("rotate-180");
  } finally {
    window.innerWidth = 1024;
  }
});

test("resizing the window while the popout is open places it again", async () => {
  const client = {
    request: async () => ({ subscriptions: [claude] }),
  } as never;
  const view = rtl.render(<SubscriptionUsagePanel client={client} />);
  const button = await view.findByRole("button", { name: /Usage/ });
  let bottom = 280;
  button.getBoundingClientRect = () => ({ right: 256, bottom }) as DOMRect;
  window.innerHeight = 400;
  await rtl.act(async () => {
    rtl.fireEvent.click(button);
  });
  const panel = () =>
    view
      .getByRole("progressbar", {
        name: "Claude Code – sarel@example.com 5-hour",
      })
      .closest("[id]") as HTMLElement;
  expect(panel().style.bottom).toBe("120px");
  expect(panel().style.maxHeight).toBe("272px");
  bottom = 200;
  window.innerHeight = 300;
  await rtl.act(async () => {
    window.dispatchEvent(new window.Event("resize"));
  });
  expect(panel().style.bottom).toBe("100px");
  expect(panel().style.maxHeight).toBe("192px");
});

test("the closed usage control looks like a button: framed, filled, and a chevron that turns when it opens (Sarel 2026-11-08)", () => {
  const current = { name: "Codex · Weekly", left: 32 };
  const closed = rtl.render(
    <UsageButton
      current={current}
      open={false}
      opensTo="below"
      controls="p"
      onClick={() => {}}
    />,
  );
  const button = closed.getByRole("button", { name: "Usage" });
  expect(button.className).toContain("border-border");
  expect(button.className).toContain("bg-surface");
  expect(button.textContent).toBe("Codex · Weekly32% left");
  expect(
    [...button.querySelectorAll("svg")].at(-1)?.getAttribute("class"),
  ).not.toContain("rotate");
  rtl.cleanup();
  const open = rtl.render(
    <UsageButton
      current={current}
      open={true}
      opensTo="side"
      controls="p"
      onClick={() => {}}
    />,
  );
  const shown = open.getByRole("button", { name: "Usage" });
  expect(shown.getAttribute("aria-expanded")).toBe("true");
  expect(shown.className).toContain("border-accent");
  // The narrow sidebar keeps the number and drops "left".
  expect(shown.textContent).toBe("Codex · Weekly32%");
  expect(
    [...shown.querySelectorAll("svg")].at(-1)?.getAttribute("class"),
  ).toContain("rotate-90");
});

const emptyApiWindow = {
  runCount: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  costUsd: null,
  hasUnpriced: false,
  cacheHitPct: null,
};

const openRouterUsage: ApiBrainUsage = {
  providerId: "prv_0123456789ab" as ApiBrainUsage["providerId"],
  label: "OpenRouter",
  baseUrl: "https://openrouter.ai/api/v1",
  day: {
    runCount: 4,
    inputTokens: 120_000,
    cachedInputTokens: 112_800,
    outputTokens: 22_000,
    totalTokens: 142_000,
    costUsd: 0.42,
    hasUnpriced: false,
    cacheHitPct: 94,
  },
  week: {
    runCount: 15,
    inputTokens: 900_000,
    cachedInputTokens: 819_000,
    outputTokens: 200_000,
    totalTokens: 1_100_000,
    costUsd: 3.18,
    hasUnpriced: false,
    cacheHitPct: 91,
  },
  month: {
    runCount: 40,
    inputTokens: 2_800_000,
    cachedInputTokens: 2_464_000,
    outputTokens: 600_000,
    totalTokens: 3_400_000,
    costUsd: 12.5,
    hasUnpriced: false,
    cacheHitPct: 88,
  },
  year: {
    runCount: 180,
    inputTokens: 35_000_000,
    cachedInputTokens: 30_100_000,
    outputTokens: 6_200_000,
    totalTokens: 41_200_000,
    costUsd: 142,
    hasUnpriced: false,
    cacheHitPct: 86,
  },
};

const sharedGatewayUsage: ApiBrainUsage = {
  providerId: "prv_shared123456" as ApiBrainUsage["providerId"],
  label: "Vercel AI Gateway",
  sharedBy: "Boss",
  day: emptyApiWindow,
  week: {
    runCount: 1,
    inputTokens: 500,
    cachedInputTokens: 0,
    outputTokens: 350,
    totalTokens: 850,
    costUsd: 0.004,
    hasUnpriced: false,
    cacheHitPct: 0,
  },
  month: {
    runCount: 6,
    inputTokens: 12_000,
    cachedInputTokens: 1_440,
    outputTokens: 2_200,
    totalTokens: 14_200,
    costUsd: 4,
    hasUnpriced: true,
    cacheHitPct: 12,
  },
  year: {
    runCount: 6,
    inputTokens: 12_000,
    cachedInputTokens: 1_440,
    outputTokens: 2_200,
    totalTokens: 14_200,
    costUsd: 4,
    hasUnpriced: true,
    cacheHitPct: 12,
  },
};

const idleOllamaUsage: ApiBrainUsage = {
  providerId: "prv_ollama123456" as ApiBrainUsage["providerId"],
  label: "Ollama",
  baseUrl: "http://127.0.0.1:11434/v1",
  day: emptyApiWindow,
  week: emptyApiWindow,
  month: emptyApiWindow,
  year: emptyApiWindow,
};

describe("API brain compact 3x4 usage grid", () => {
  test("formats cost, tokens, and weighted cache hit concisely", () => {
    expect(formatApiCost({ costUsd: null, hasUnpriced: false })).toBe("—");
    expect(formatApiCost({ costUsd: 0, hasUnpriced: false })).toBe("$0");
    expect(formatApiCost({ costUsd: 0, hasUnpriced: true })).toBe("$0+");
    expect(formatApiCost({ costUsd: 0.004, hasUnpriced: false })).toBe(
      "<$0.01",
    );
    expect(formatApiCost({ costUsd: 0.04, hasUnpriced: false })).toBe("$0.04");
    expect(formatApiCost({ costUsd: 0.42, hasUnpriced: true })).toBe("$0.42+");
    expect(formatApiCost({ costUsd: 12.5, hasUnpriced: false })).toBe("$12.50");
    expect(formatApiCost({ costUsd: 12.5, hasUnpriced: true })).toBe("$13+");
    expect(formatApiCost({ costUsd: 142.4, hasUnpriced: false })).toBe("$142");
    expect(formatApiCost({ costUsd: 1_240, hasUnpriced: false })).toBe("$1.2K");
    expect(formatApiCost({ costUsd: 1_000, hasUnpriced: true })).toBe("$1K+");

    expect(formatApiTokens({ runCount: 0, totalTokens: 0 })).toBe("—");
    expect(formatApiTokens({ runCount: 1, totalTokens: 0 })).toBe("0");
    expect(formatApiTokens({ runCount: 1, totalTokens: 850 })).toBe("850");
    expect(formatApiTokens({ runCount: 1, totalTokens: 14_200 })).toBe("14.2K");
    expect(formatApiTokens({ runCount: 1, totalTokens: 142_000 })).toBe("142K");
    expect(formatApiTokens({ runCount: 1, totalTokens: 3_400_000 })).toBe(
      "3.4M",
    );
    expect(formatApiTokens({ runCount: 1, totalTokens: 1_200_000_000 })).toBe(
      "1.2B",
    );

    expect(formatApiCacheHit({ cacheHitPct: null })).toBe("—");
    expect(formatApiCacheHit({ cacheHitPct: 0 })).toBe("0%");
    expect(formatApiCacheHit({ cacheHitPct: 0.3 })).toBe("<1%");
    expect(formatApiCacheHit({ cacheHitPct: 94 })).toBe("94%");
    expect(formatApiCacheHit({ cacheHitPct: 99.9 })).toBe("99%");
    expect(formatApiCacheHit({ cacheHitPct: 100 })).toBe("100%");
  });

  test("puts each active brain's Day/Week/Month/Year header under its name, italic and bold, and collapses idle brains with no header", () => {
    const view = rtl.render(
      <ApiUsageGrid
        apiBrains={[openRouterUsage, sharedGatewayUsage, idleOllamaUsage]}
        hasSubscriptions={false}
      />,
    );
    expect(view.queryAllByRole("progressbar")).toHaveLength(0);
    expect(view.container.querySelectorAll(".hp-bar")).toHaveLength(0);
    expect(view.container.querySelectorAll(".hp-heart")).toHaveLength(0);

    // One clean `API` section heading on top, not a table column header.
    const heading = view.getByRole("heading", { name: "API" });
    expect(heading.tagName).toBe("H3");
    expect(
      view.queryAllByRole("columnheader").map((el) => el.textContent),
    ).not.toContain("API");

    // One table per active brain, named by its brain; the idle brain gets none.
    const tables = view.getAllByRole("table");
    expect(tables).toHaveLength(2);
    const openRouter = view.getByRole("table", { name: "OpenRouter" });
    const gateway = view.getByRole("table", {
      name: "Vercel AI Gateway from Boss",
    });

    for (const table of [openRouter, gateway]) {
      const rows = rtl.within(table).getAllByRole("row");
      // Header row, then Cost, Tokens and Cache.
      expect(rows).toHaveLength(4);
      const [headerRow, ...metricRows] = rows;
      const colHeaders = rtl
        .within(headerRow as HTMLElement)
        .getAllByRole("columnheader");
      expect(colHeaders.map((el) => el.textContent)).toEqual([
        "DayLast 24 hours",
        "WeekLast 7 days",
        "MonthLast 30 days",
        "YearLast 365 days",
      ]);
      for (const th of colHeaders) {
        expect(th.getAttribute("scope")).toBe("col");
        expect(th.className).toContain("italic");
        expect(th.className).toContain("font-semibold");
      }
      expect(
        metricRows.map(
          (row) => rtl.within(row).getByRole("rowheader").textContent,
        ),
      ).toEqual(["Cost", "Tokens", "Cache"]);

      // The brain's name comes first, then its column header, then its numbers.
      const caption = table.querySelector("caption");
      const thead = table.querySelector("thead");
      expect(caption?.nextElementSibling).toBe(thead);
      expect(thead?.contains(headerRow as HTMLElement)).toBe(true);
      expect(caption?.className ?? "").not.toContain("italic");
    }

    expect(rtl.within(openRouter).getByText("OpenRouter")).toBeTruthy();
    expect(view.getByText("$0.42")).toBeTruthy();
    expect(view.getByText("$3.18")).toBeTruthy();
    expect(view.getByText("$12.50")).toBeTruthy();
    expect(view.getByText("$142")).toBeTruthy();
    expect(view.getByText("142K")).toBeTruthy();
    expect(view.getByText("1.1M")).toBeTruthy();
    expect(view.getByText("3.4M")).toBeTruthy();
    expect(view.getByText("41.2M")).toBeTruthy();
    expect(view.getByText("94%")).toBeTruthy();
    expect(view.getByText("91%")).toBeTruthy();
    expect(view.getByText("88%")).toBeTruthy();
    expect(view.getByText("86%")).toBeTruthy();

    expect(rtl.within(gateway).getByText("from Boss")).toBeTruthy();
    expect(rtl.within(gateway).getByText("<$0.01")).toBeTruthy();
    expect(rtl.within(gateway).getAllByText("$4.00+")).toHaveLength(2);

    // The idle brain collapses to one name line with "No usage" and no header row.
    const idle = view.getByText("No usage").parentElement as HTMLElement;
    expect(rtl.within(idle).getByText("Ollama")).toBeTruthy();
    expect(idle.closest("table")).toBeNull();
    expect(rtl.within(idle).queryAllByRole("columnheader")).toHaveLength(0);
    expect(view.getAllByRole("columnheader")).toHaveLength(8);
    expect(view.getAllByRole("row")).toHaveLength(8);

    // Cost, Tokens and Cache values share one style; only empty dashes are muted.
    const valueCells = [...view.container.querySelectorAll("td")].filter((td) =>
      td.querySelector("bdi"),
    );
    expect(valueCells).toHaveLength(24);
    for (const td of valueCells) {
      const empty = td.textContent === "—";
      expect(td.className).toContain("font-normal");
      expect(td.className).not.toContain("font-medium");
      expect(td.className).toContain(empty ? "text-muted" : "text-fg");
      expect(td.className).not.toContain(empty ? "text-fg" : "text-muted");
    }
    for (const th of view.getAllByRole("rowheader")) {
      expect(th.className).toContain("text-muted");
    }

    // All numeric cells use <bdi dir="ltr"> for RTL safety.
    expect(view.container.querySelectorAll('td bdi[dir="ltr"]')).toHaveLength(
      24,
    );
  });

  test("renders subscription health bars alongside API brains without adding bars to API brains", () => {
    const view = rtl.render(
      <UsageBars
        subscriptions={[claude]}
        apiBrains={[openRouterUsage]}
        now={NOW}
      />,
    );
    // Only the 2 Claude Code subscription windows have health bars.
    expect(view.getAllByRole("progressbar")).toHaveLength(2);
    expect(view.container.querySelectorAll(".hp-heart")).toHaveLength(2);
    const apiSection = view.getByLabelText("API usage");
    expect(apiSection.className).toContain("border-t");
    expect(apiSection.querySelectorAll(".hp-bar")).toHaveLength(0);
    expect(view.getByText("OpenRouter")).toBeTruthy();
  });

  test("API-only member panel skips usage.subscriptions, renders no heart on button, and refreshes API usage", async () => {
    const asked: unknown[] = [];
    const client = {
      request: async (method: string, params: unknown) => {
        asked.push([method, params]);
        return { apiBrains: [openRouterUsage], checkedAt: NOW };
      },
    } as never;

    const view = rtl.render(
      <SubscriptionUsagePanel
        client={client}
        isOwner={false}
        clock={() => NOW}
      />,
    );
    const button = await view.findByRole("button", { name: "Usage" });
    expect(button.textContent).toBe("OpenRouter$0.42");
    expect(button.querySelector(".hp-heart")).toBeNull();
    expect(asked).toEqual([["usage.apiBrains", {}]]);

    await rtl.act(async () => {
      rtl.fireEvent.click(button);
    });
    expect(view.queryAllByRole("progressbar")).toHaveLength(0);
    expect(view.getByRole("table")).toBeTruthy();
    expect(view.getByText("$12.50")).toBeTruthy();

    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByLabelText("Refresh usage"));
    });
    await rtl.waitFor(() =>
      expect(asked).toEqual([
        ["usage.apiBrains", {}],
        ["usage.apiBrains", { refresh: true }],
      ]),
    );
  });
});

describe("a hairline between every account (Sarel 2027-01-01)", () => {
  test("every subscription account, sub-accounts included, is split by a divider", () => {
    const twoClaude: SubscriptionUsage = {
      ...claude,
      accounts: [
        ...claude.accounts,
        {
          label: "second@example.com",
          windows: [{ name: "5-hour", usedPercent: 10 }],
        },
      ],
    };
    const view = rtl.render(
      <UsageBars
        subscriptions={[twoClaude, commandcode]}
        apiBrains={[openRouterUsage]}
        now={NOW}
      />,
    );
    const accounts = [
      "Claude Code – sarel@example.com",
      "Claude Code – second@example.com",
      "Command Code – sarel",
    ].map((title) => view.getByTitle(title).parentElement as HTMLElement);
    const list = accounts[0]?.parentElement as HTMLElement;
    // All three accounts, both Claude sub-accounts included, share one divided list.
    for (const account of accounts) {
      expect(account.parentElement).toBe(list);
      expect(account.className).toContain("py-2");
      expect(account.className).toContain("first:pt-0");
      expect(account.className).toContain("last:pb-0");
    }
    expect(list.children).toHaveLength(3);
    expect(list.className).toContain("divide-y");
    expect(list.className).toContain("divide-border");
    // The API section still opens with its own hairline below the subscriptions.
    expect(view.getByLabelText("API usage").className).toContain("border-t");
  });

  test("every API account, idle ones included, is split by a divider", () => {
    const view = rtl.render(
      <ApiUsageGrid
        apiBrains={[openRouterUsage, sharedGatewayUsage, idleOllamaUsage]}
        hasSubscriptions={false}
      />,
    );
    const tables = view.getAllByRole("table");
    const idle = view.getByText("No usage").closest("div") as HTMLElement;
    const accounts = [
      ...tables.map((t) => t.parentElement as HTMLElement),
      idle,
    ];
    const list = accounts[0]?.parentElement as HTMLElement;
    for (const account of accounts) {
      expect(account.parentElement).toBe(list);
      expect(account.className).toContain("py-2");
    }
    expect(list.children).toHaveLength(3);
    expect(list.className).toContain("divide-y");
    expect(list.className).toContain("divide-border");
    // No top rule without subscriptions above, and the per-brain column header
    // hairline stays fainter than the account dividers.
    expect(view.getByLabelText("API usage").className).not.toContain(
      "border-t",
    );
    for (const th of view.getAllByRole("columnheader")) {
      expect(th.className).toContain("border-border/50");
    }
  });
});
