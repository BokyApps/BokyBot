import { describe, expect, test } from "bun:test";
import type { PinnedFetch } from "../net/egress.ts";
import {
  createCalendarReader,
  normalizeFeedUrl,
  parseIcs,
} from "./calendar.ts";

const publicLookup = async (): Promise<string[]> => ["93.184.216.34"];

const WEEKLY = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//BokyBot test//EN
BEGIN:VEVENT
UID:standup-1
DTSTAMP:20261101T000000Z
DTSTART:20261102T090000Z
DTEND:20261102T100000Z
RRULE:FREQ=WEEKLY;COUNT=5
SUMMARY:Standup
LOCATION:Room 1
DESCRIPTION:Agenda\u202Ehidden
END:VEVENT
END:VCALENDAR`;

const ALL_DAY = `BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:holiday-1
DTSTAMP:20261101T000000Z
DTSTART;VALUE=DATE:20261110
DTEND;VALUE=DATE:20261111
SUMMARY:Holiday
END:VEVENT
END:VCALENDAR`;

const NOV_9 = Date.parse("2026-11-09T00:00:00Z");
const NOV_16 = Date.parse("2026-11-16T00:00:00Z");

function feed(body: string): PinnedFetch {
  return async () =>
    new Response(body, {
      status: 200,
      headers: { "content-type": "text/calendar" },
    });
}

describe("CN-04a: calendar feeds", () => {
  test("a webcal link is the same feed over https, and http is refused", () => {
    expect(normalizeFeedUrl("webcal://calendar.example/feed.ics")).toEqual({
      url: "https://calendar.example/feed.ics",
      host: "calendar.example",
    });
    expect(
      "error" in normalizeFeedUrl("http://calendar.example/feed.ics"),
    ).toBe(true);
    expect("error" in normalizeFeedUrl("ftp://calendar.example/feed.ics")).toBe(
      true,
    );
  });

  test("an old daily series still shows today's occurrence (Sol's review of #494)", () => {
    const OLD = `BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:daily-2010
DTSTAMP:20100101T000000Z
DTSTART:20100101T090000Z
DTEND:20100101T100000Z
RRULE:FREQ=DAILY
SUMMARY:Daily check-in
END:VEVENT
END:VCALENDAR`;
    const parsed = parseIcs(
      OLD,
      Date.parse("2026-11-14T00:00:00Z"),
      Date.parse("2026-11-15T00:00:00Z"),
    );
    expect("error" in parsed).toBe(false);
    if ("error" in parsed) return;
    expect(parsed.map((e) => e.start)).toEqual(["2026-11-14T09:00:00.000Z"]);
  });

  test("a series too dense to walk to the window says so instead of returning an empty agenda", () => {
    const DENSE = `BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:every-minute
DTSTAMP:20000101T000000Z
DTSTART:20000101T000000Z
DTEND:20000101T000100Z
RRULE:FREQ=MINUTELY
SUMMARY:Tick
END:VEVENT
END:VCALENDAR`;
    const parsed = parseIcs(
      DENSE,
      Date.parse("2026-11-14T00:00:00Z"),
      Date.parse("2026-11-15T00:00:00Z"),
    );
    expect("error" in parsed).toBe(true);
  });

  test("a recurring event is expanded inside the asked window", () => {
    const parsed = parseIcs(WEEKLY, NOV_9, NOV_16);
    expect("error" in parsed).toBe(false);
    if ("error" in parsed) return;
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.title).toBe("Standup");
    expect(parsed[0]?.start).toBe("2026-11-09T09:00:00.000Z");
    expect(parsed[0]?.end).toBe("2026-11-09T10:00:00.000Z");
    expect(parsed[0]?.allDay).toBe(false);
  });

  test("an all-day event keeps both days' meaning and no time", () => {
    const parsed = parseIcs(ALL_DAY, NOV_9, NOV_16);
    expect("error" in parsed).toBe(false);
    if ("error" in parsed) return;
    expect(parsed[0]?.allDay).toBe(true);
  });

  test("calendar text has invisible characters removed before a model sees it", () => {
    const parsed = parseIcs(WEEKLY, NOV_9, NOV_16);
    expect("error" in parsed).toBe(false);
    if ("error" in parsed) return;
    expect(parsed[0]?.description ?? "").not.toContain("\u202e");
    expect(parsed[0]?.description).toBe("Agendahidden");
  });

  test("a feed on a private address is refused, so the Hub can't be pointed at itself", async () => {
    const reader = createCalendarReader({
      lookup: async () => ["127.0.0.1"],
      fetch: feed(WEEKLY),
      now: () => NOV_9,
    });
    const events = await reader.events(
      "https://localhost.example/secret.ics",
      NOV_9,
      NOV_16,
    );
    expect("error" in events).toBe(true);
    if (!("error" in events)) return;
    expect(events.error).toContain("private");
  });

  test("an oversized feed is refused before it is read whole", async () => {
    const reader = createCalendarReader({
      lookup: publicLookup,
      fetch: feed("x".repeat(2_000)),
      now: () => NOV_9,
      maxBytes: 1_000,
    });
    const events = await reader.events(
      "https://calendar.example/big.ics",
      NOV_9,
      NOV_16,
    );
    expect("error" in events).toBe(true);
    if (!("error" in events)) return;
    expect(events.error).toContain("too large");
  });

  test("a feed is fetched once and reused for ten minutes, until asked to check again", async () => {
    let calls = 0;
    const fetch: PinnedFetch = async () => {
      calls += 1;
      return new Response(WEEKLY, { status: 200 });
    };
    let clock = NOV_9;
    const reader = createCalendarReader({
      lookup: publicLookup,
      fetch,
      now: () => clock,
    });
    const url = "https://calendar.example/feed.ics";
    await reader.events(url, NOV_9, NOV_16);
    clock += 60_000;
    await reader.events(url, NOV_9, NOV_16);
    expect(calls).toBe(1);
    await reader.events(url, NOV_9, NOV_16, { force: true });
    expect(calls).toBe(2);
  });

  test("a redirect is not followed: the person is asked for the real address", async () => {
    const reader = createCalendarReader({
      lookup: publicLookup,
      fetch: async () =>
        new Response("", {
          status: 302,
          headers: { location: "https://elsewhere.example/feed.ics" },
        }),
      now: () => NOV_9,
    });
    const events = await reader.events(
      "https://calendar.example/moved.ics",
      NOV_9,
      NOV_16,
    );
    expect("error" in events).toBe(true);
    if (!("error" in events)) return;
    expect(events.error).toContain("redirects");
  });
});
