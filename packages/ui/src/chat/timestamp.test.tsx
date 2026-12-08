import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { type Message, MessageId } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { TaskThreadPane } from "../projects/TaskThreadPane.tsx";
import {
  ChatView,
  formatMessageDayLabel,
  formatMessageFullTimestamp,
  formatMessageTime,
  localDayKey,
  messageDayLabels,
} from "./index.ts";

withDom();

afterEach(() => {
  rtl.cleanup();
});

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

describe("formatMessageTime", () => {
  test("formats the same instant differently across timezones and respects locale 12h/24h rules", () => {
    const at = Date.parse("2026-10-09T08:05:00Z");

    expect(
      formatMessageTime(at, { locale: "en-US", timeZone: "America/New_York" }),
    ).toMatch(/^4:05\sAM$/);
    expect(
      formatMessageTime(at, { locale: "en-GB", timeZone: "Europe/London" }),
    ).toBe("09:05");
    expect(
      formatMessageTime(at, {
        locale: "en-ZA",
        timeZone: "Africa/Johannesburg",
      }),
    ).toBe("10:05");
    expect(
      formatMessageTime(at, { locale: "ja-JP", timeZone: "Asia/Tokyo" }),
    ).toBe("17:05");
    expect(
      formatMessageTime(Date.parse("2026-10-09T14:32:00Z"), {
        locale: "nl-NL",
        timeZone: "Europe/Amsterdam",
      }),
    ).toBe("16:32");
  });

  test("returns empty string for invalid timestamps", () => {
    expect(formatMessageTime(Number.NaN)).toBe("");
    expect(formatMessageTime(Number.POSITIVE_INFINITY)).toBe("");
    expect(formatMessageTime(1e20)).toBe("");
  });
});

describe("formatMessageFullTimestamp", () => {
  test("includes local date and time in the requested timezone", () => {
    const at = Date.parse("2026-10-09T08:05:00Z");
    const ny = formatMessageFullTimestamp(at, {
      locale: "en-US",
      timeZone: "America/New_York",
    });
    expect(ny).toContain("2026");
    expect(ny).toMatch(/4:05\sAM/);
  });

  test("returns empty string for invalid timestamps", () => {
    expect(formatMessageFullTimestamp(Number.NaN)).toBe("");
  });
});

describe("localDayKey and formatMessageDayLabel", () => {
  test("computes calendar day boundaries in the user's timezone", () => {
    const at = Date.parse("2026-12-07T23:30:00Z");

    expect(localDayKey(at, { timeZone: "America/New_York" })).toBe(
      "2026-12-07",
    );
    expect(localDayKey(at, { timeZone: "Africa/Johannesburg" })).toBe(
      "2026-12-08",
    );
    expect(localDayKey(Number.NaN)).toBeUndefined();
  });

  test("labels Today, Yesterday, same-year dates, and prior-year dates accurately", () => {
    const now = Date.parse("2026-12-08T12:00:00Z");
    const opts = { locale: "en-GB", timeZone: "Europe/London" };

    expect(
      formatMessageDayLabel(Date.parse("2026-12-08T00:05:00Z"), now, opts),
    ).toBe("Today");
    expect(
      formatMessageDayLabel(Date.parse("2026-12-07T23:55:00Z"), now, opts),
    ).toBe("Yesterday");

    const sameYear = formatMessageDayLabel(
      Date.parse("2026-12-05T10:00:00Z"),
      now,
      opts,
    );
    expect(sameYear).toContain("5");
    expect(sameYear).toContain("Dec");
    expect(sameYear).not.toContain("2026");

    const priorYear = formatMessageDayLabel(
      Date.parse("2025-12-05T10:00:00Z"),
      now,
      opts,
    );
    expect(priorYear).toContain("2025");
  });

  test("handles year rollovers, DST transitions, and future clock skew cleanly", () => {
    // New Year's Day vs New Year's Eve in New York
    const nyNow = Date.parse("2026-01-01T10:00:00-05:00");
    const nyEve = Date.parse("2025-12-31T23:30:00-05:00");
    expect(
      formatMessageDayLabel(nyEve, nyNow, {
        locale: "en-US",
        timeZone: "America/New_York",
      }),
    ).toBe("Yesterday");

    // US DST spring-forward day (2026-03-08 is 23h long): March 8 23:30 -> March 9 00:30
    const afterDstNow = Date.parse("2026-03-09T01:00:00-04:00");
    const dstDay = Date.parse("2026-03-08T01:30:00-05:00");
    expect(
      formatMessageDayLabel(dstDay, afterDstNow, {
        locale: "en-US",
        timeZone: "America/New_York",
      }),
    ).toBe("Yesterday");

    // Future message (clock skew) must not say Today or Yesterday
    const future = nyNow + MS_PER_DAY;
    const futureLabel = formatMessageDayLabel(future, nyNow, {
      locale: "en-US",
      timeZone: "America/New_York",
    });
    expect(futureLabel).not.toBe("Today");
    expect(futureLabel).not.toBe("Yesterday");
    expect(futureLabel).toContain("Jan");
  });
});

describe("messageDayLabels", () => {
  test("marks only the first non-boundary message of each local calendar day", () => {
    const now = Date.parse("2026-12-08T15:00:00Z");
    const opts = { locale: "en-GB", timeZone: "UTC" };
    const messages: Message[] = [
      {
        ...f.userMessage,
        id: MessageId.parse("msg_day1a00001"),
        createdAt: Date.parse("2026-12-07T09:00:00Z"),
      },
      {
        ...f.answer,
        id: MessageId.parse("msg_day1b00001"),
        createdAt: Date.parse("2026-12-07T09:02:00Z"),
      },
      {
        id: MessageId.parse("msg_bound00001"),
        userId: f.answer.userId,
        conversationId: f.answer.conversationId,
        role: "system",
        text: "",
        final: true,
        boundary: { kind: "restart", label: "Boss restarted" },
        createdAt: Date.parse("2026-12-08T08:00:00Z"),
      },
      {
        ...f.userMessage,
        id: MessageId.parse("msg_day2a00001"),
        createdAt: Date.parse("2026-12-08T08:05:00Z"),
      },
      {
        ...f.answer,
        id: MessageId.parse("msg_day2b00001"),
        createdAt: Date.parse("2026-12-08T08:06:00Z"),
      },
    ];

    const labels = messageDayLabels(messages, now, opts);
    expect(labels.size).toBe(2);
    expect(labels.get("msg_day1a00001")).toEqual({
      key: "2026-12-07",
      label: "Yesterday",
    });
    expect(labels.get("msg_day1b00001")).toBeUndefined();
    expect(labels.get("msg_bound00001")).toBeUndefined();
    expect(labels.get("msg_day2a00001")).toEqual({
      key: "2026-12-08",
      label: "Today",
    });
    expect(labels.get("msg_day2b00001")).toBeUndefined();
  });
});

describe("ChatView and TaskThreadPane timestamp rendering", () => {
  test("renders compact timestamps inside bubbles and one day divider per local day without extra list items", () => {
    const now = Date.now();
    const yesterdayMsg: Message = {
      ...f.userMessage,
      id: MessageId.parse("msg_yest000001"),
      createdAt: now - MS_PER_DAY - MS_PER_HOUR,
    };
    const yesterdayReply: Message = {
      ...f.answer,
      id: MessageId.parse("msg_yest000002"),
      createdAt: now - MS_PER_DAY - MS_PER_HOUR + 60_000,
    };
    const todayMsg: Message = {
      ...f.userMessage,
      id: MessageId.parse("msg_today00001"),
      text: "Check today's status",
      createdAt: now - 5 * 60_000,
    };

    const view = rtl.render(
      <ChatView
        conversations={[f.conversation]}
        selected={f.conversation}
        messages={[yesterdayMsg, yesterdayReply, todayMsg]}
        clock={() => now}
        onOpenTrace={() => {}}
        onSelect={() => {}}
        onSend={async () => {}}
      />,
    );

    const list = view.container.querySelector('ul[aria-label="Messages"]');
    expect(list).toBeTruthy();
    const directItems = list?.querySelectorAll(":scope > li") ?? [];
    // Critical invariant (xss-e2e.ts): 1 <li> per visible message.
    expect(directItems.length).toBe(3);

    const dividers = view.container.querySelectorAll(
      '[data-testid="chat-day-divider"]',
    );
    expect([...dividers].map((d) => d.textContent)).toEqual([
      "Yesterday",
      "Today",
    ]);

    const timestamps = view.container.querySelectorAll(
      '[data-testid="message-timestamp"]',
    );
    expect(timestamps.length).toBe(3);
    expect(timestamps[0]?.textContent).toBe(
      formatMessageTime(yesterdayMsg.createdAt),
    );
    expect(timestamps[1]?.textContent).toBe(
      formatMessageTime(yesterdayReply.createdAt),
    );
    expect(timestamps[2]?.textContent).toBe(
      formatMessageTime(todayMsg.createdAt),
    );
    expect(timestamps[0]?.getAttribute("title")).toBe(
      formatMessageFullTimestamp(yesterdayMsg.createdAt),
    );
    expect(timestamps[0]?.getAttribute("dateTime")).toBe(
      new Date(yesterdayMsg.createdAt).toISOString(),
    );

    // Assistant message with runId and onOpenTrace renders both Show trace and its timestamp.
    const html = renderToStaticMarkup(
      <ChatView
        conversations={[f.conversation]}
        selected={f.conversation}
        messages={[yesterdayMsg, yesterdayReply]}
        clock={() => now}
        onOpenTrace={() => {}}
        onSelect={() => {}}
        onSend={async () => {}}
      />,
    );
    expect(html).toContain("Show trace");
    expect(html).toContain(formatMessageTime(yesterdayReply.createdAt));
  });

  test("renders timestamps and day dividers in TaskThreadPane", () => {
    const now = Date.now();
    const firstMsg: Message = {
      ...f.userMessage,
      conversationId: f.taskWorking.conversationId,
      id: MessageId.parse("msg_task000001"),
      createdAt: now - MS_PER_DAY - MS_PER_HOUR,
    };
    const replyMsg: Message = {
      ...f.answer,
      conversationId: f.taskWorking.conversationId,
      id: MessageId.parse("msg_task000002"),
      createdAt: now - 2 * 60_000,
    };

    const view = rtl.render(
      <TaskThreadPane
        task={f.taskWorking}
        bots={[f.boss]}
        messages={[firstMsg, replyMsg]}
        clock={() => now}
      />,
    );

    const dividers = view.container.querySelectorAll(
      '[data-testid="chat-day-divider"]',
    );
    expect([...dividers].map((d) => d.textContent)).toEqual([
      "Yesterday",
      "Today",
    ]);

    const timestamps = view.container.querySelectorAll(
      '[data-testid="message-timestamp"]',
    );
    expect([...timestamps].map((t) => t.textContent)).toEqual([
      formatMessageTime(firstMsg.createdAt),
      formatMessageTime(replyMsg.createdAt),
    ]);
  });
});
