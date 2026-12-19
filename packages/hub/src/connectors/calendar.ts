/**
 * CN-04a: read-only iCal feed reader (secret URL stays in the vault, never logged or returned).
 * Pinned HTTPS egress, no redirects, capped body, LRU cache, bounded RRULE expansion.
 */
import { createRequire } from "node:module";
import type ICALNamespace from "ical.js";

let icalMod: typeof ICALNamespace | undefined;
function getIcal(): typeof ICALNamespace {
  if (!icalMod) {
    const req = createRequire(import.meta.url);
    const loaded = req("ical.js");
    icalMod = (loaded.default ?? loaded) as typeof ICALNamespace;
  }
  return icalMod;
}

import { type PinnedFetch, pinnedFetch } from "../net/egress.ts";
import { defaultLookup, type Lookup } from "../providers/hosts.ts";
import { stripInvisible } from "../tools/types.ts";
import {
  cancelBody,
  httpsUrlStrict,
  pinnedSend,
  readStreamText,
  resolveChecked,
  setBounded,
  withTimeout,
} from "./shared.ts";

export const MAX_ICS_BYTES = 4 * 1024 * 1024;
export const CALENDAR_CACHE_MS = 10 * 60_000;
export const MAX_EVENTS = 200;
export const MAX_WINDOW_MS = 90 * 24 * 60 * 60_000;
const MAX_EXPANSION_STEPS = 200_000;
const MAX_CACHE_ENTRIES = 16;
const RE_WEBCAL = /^webcal:/i;

export interface CalendarEvent {
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  location?: string;
  description?: string;
}

export interface CalendarReaderOptions {
  lookup?: Lookup;
  fetch?: PinnedFetch;
  now?: () => number;
  timeoutMs?: number;
  maxBytes?: number;
  cacheMs?: number;
}

export interface CalendarReader {
  events(
    url: string,
    from: number,
    to: number,
    options?: { force?: boolean },
  ): Promise<CalendarEvent[] | { error: string }>;
}

export function normalizeFeedUrl(
  raw: string,
): { url: string; host: string } | { error: string } {
  let text = raw.trim();
  if (text.length === 0 || text.length > 2048) {
    return { error: "that calendar link is empty or too long" };
  }
  if (RE_WEBCAL.test(text)) text = `https:${text.slice(7)}`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { error: "that doesn't look like a calendar link" };
  }
  if (url.protocol !== "https:") {
    return { error: "a calendar link must start with https:// or webcal://" };
  }
  if (url.username || url.password) {
    return { error: "a calendar link with a user or password is refused" };
  }
  if (!url.hostname || url.hostname.length > 253) {
    return { error: "that calendar link has no server" };
  }
  return { url: url.href, host: url.hostname.toLowerCase() };
}

function clean(
  value: string | null | undefined,
  max: number,
): string | undefined {
  if (value == null) return undefined;
  const text = stripInvisible(value).trim();
  if (text === "") return undefined;
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function parseIcs(
  text: string,
  from: number,
  to: number,
): CalendarEvent[] | { error: string } {
  const ICAL = getIcal();
  let component: ICALNamespace.Component;
  try {
    component = new ICAL.Component(ICAL.parse(text));
  } catch {
    return { error: "that link isn't a calendar file" };
  }
  if (component.name !== "vcalendar") {
    return { error: "that link isn't a calendar file" };
  }
  for (const zone of component.getAllSubcomponents("vtimezone")) {
    try {
      ICAL.TimezoneService.register(zone);
    } catch {
      // Broken VTIMEZONE floats its events in UTC; keep parsing the rest.
    }
  }
  const events = component
    .getAllSubcomponents("vevent")
    .map((sub) => new ICAL.Event(sub));
  const replaced = new Set<string>();
  for (const event of events) {
    if (event.isRecurrenceException()) {
      replaced.add(`${event.uid}:${event.startDate.toUnixTime()}`);
    }
  }

  const out: CalendarEvent[] = [];
  let steps = 0;
  const push = (event: ICALNamespace.Event, start: number, end: number) => {
    if (out.length >= MAX_EVENTS || end < from || start >= to) return;
    const location = clean(event.location, 300);
    const description = clean(event.description, 2_000);
    out.push({
      title: clean(event.summary, 300) ?? "(no title)",
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
      allDay: event.startDate.isDate,
      ...(location !== undefined ? { location } : {}),
      ...(description !== undefined ? { description } : {}),
    });
  };

  for (const event of events) {
    let start: number;
    let end: number;
    try {
      start = event.startDate.toJSDate().getTime();
      end = event.endDate.toJSDate().getTime();
    } catch {
      continue;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (!event.isRecurring()) {
      push(event, start, end);
      continue;
    }
    const duration = Math.max(0, end - start);
    let iterator: ICALNamespace.RecurExpansion;
    try {
      iterator = event.iterator();
    } catch {
      push(event, start, end);
      continue;
    }
    for (;;) {
      if (++steps > MAX_EXPANSION_STEPS) {
        return {
          error:
            "a repeating event in this calendar repeats too often to list; ask for a shorter window or check the calendar",
        };
      }
      if (out.length >= MAX_EVENTS) break;
      const next = iterator.next();
      if (!next) break;
      const when = next.toJSDate().getTime();
      if (!Number.isFinite(when) || when >= to) break;
      if (!replaced.has(`${event.uid}:${next.toUnixTime()}`)) {
        push(event, when, when + duration);
      }
    }
  }
  out.sort((a, b) => a.start.localeCompare(b.start));
  return out;
}

const STREAM_ERR = () => new Error("too_large");
const STREAM_ERRORS = {
  timeout: STREAM_ERR,
  tooLarge: STREAM_ERR,
  unreachable: STREAM_ERR,
};

export function createCalendarReader(
  options: CalendarReaderOptions = {},
): CalendarReader {
  const lookup = options.lookup ?? defaultLookup;
  const fetchFn = options.fetch ?? pinnedFetch;
  const now = options.now ?? Date.now;
  const maxBytes = options.maxBytes ?? MAX_ICS_BYTES;
  const cacheMs = options.cacheMs ?? CALENDAR_CACHE_MS;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const cache = new Map<string, { at: number; text: string }>();

  async function fetchFeed(url: string): Promise<string | { error: string }> {
    const target = httpsUrlStrict(url, { allowQuery: true, allowHash: true });
    if (target === null) {
      return { error: "that calendar link isn't a plain https address" };
    }
    const resolved = await resolveChecked(target.hostname, lookup);
    if (resolved.status !== "ok") {
      return { error: "that calendar is on a private or reserved network" };
    }
    return withTimeout(timeoutMs, async (signal) => {
      let response: Response;
      try {
        response = await pinnedSend(
          url,
          {
            method: "GET",
            headers: {
              accept: "text/calendar,text/plain;q=0.5,*/*;q=0.1",
              "user-agent": "BokyBot/0.1 (calendar)",
            },
            signal,
          },
          resolved.addresses,
          fetchFn,
        );
      } catch {
        return { error: "the calendar didn't answer" };
      }
      if (response.status >= 300 && response.status < 400) {
        cancelBody(response);
        return {
          error: "the calendar link redirects; paste the address it goes to",
        };
      }
      if (!response.ok) {
        cancelBody(response);
        return { error: `the calendar answered HTTP ${response.status}` };
      }
      const declared = Number(response.headers.get("content-length") ?? "0");
      if (Number.isFinite(declared) && declared > maxBytes) {
        cancelBody(response);
        return { error: "that calendar is too large" };
      }
      try {
        return await readStreamText(response, maxBytes, signal, STREAM_ERRORS);
      } catch {
        return { error: "that calendar is too large" };
      }
    });
  }

  return {
    async events(url, from, to, runOptions = {}) {
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
        return { error: "give the calendar a start and an end" };
      }
      if (to - from > MAX_WINDOW_MS) {
        return {
          error: "that window is too long; ask for three months or less",
        };
      }
      const at = now();
      const cached = cache.get(url);
      let text: string;
      if (!runOptions.force && cached && at - cached.at < cacheMs) {
        text = cached.text;
        // Refresh insertion order for O(1) LRU eviction.
        setBounded(cache, url, cached, MAX_CACHE_ENTRIES);
      } else {
        const fetched = await fetchFeed(url);
        if (typeof fetched !== "string") return fetched;
        text = fetched;
        setBounded(cache, url, { at, text }, MAX_CACHE_ENTRIES);
      }
      const parsed = parseIcs(text, from, to);
      return "error" in parsed ? parsed : parsed.slice(0, MAX_EVENTS);
    },
  };
}
