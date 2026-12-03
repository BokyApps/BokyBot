/**
 * CN-04a: a read-only calendar feed, from the calendar's secret iCal address.
 *
 * The URL is a credential: anyone who has it can read the calendar. It lives in the vault,
 * never in a connector view, a log line or an error. Fetching it is the Hub's egress
 * (`net/egress.ts`), exactly like `web_fetch`: every hop resolves to public addresses only,
 * the socket connects to the address that was checked, and the body is read up to a cap
 * rather than buffered whole. A feed is cached for ten minutes, so a bot asking "what's on
 * tomorrow" twice doesn't hit the calendar twice.
 *
 * Parsing is `ical.js` (a maintained, zero-dependency parser that expands RRULEs). Events
 * come out as plain text: an ICS `DESCRIPTION` is untrusted content and may carry a prompt
 * injection, so the tool taints the run and the loop fences it.
 */
import ICAL from "ical.js";
import type { PinnedFetch } from "../net/egress.ts";
import { egressPolicy, pinnedFetch } from "../net/egress.ts";
import { defaultLookup, type Lookup, resolveHost } from "../providers/hosts.ts";
import { stripInvisible } from "../tools/types.ts";

/** Largest feed read: a year of a busy calendar fits; anything bigger is refused. */
export const MAX_ICS_BYTES = 4 * 1024 * 1024;
/** How long one feed's parsed events are reused. */
export const CALENDAR_CACHE_MS = 10 * 60_000;
/** Most events one call returns. */
export const MAX_EVENTS = 200;
/** Furthest window one call may ask for. */
export const MAX_WINDOW_MS = 90 * 24 * 60 * 60_000;
/** A recurring series is expanded at most this many times per call. */
/**
 * Sol's review of #494: occurrences before the window are walked past, not counted, so a
 * daily series from 2010 still shows today. The walk is bounded across the whole feed;
 * running out says so instead of returning an agenda that silently lacks events.
 */
const MAX_EXPANSION_STEPS = 200_000;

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
  /** Events that overlap `[from, to)`; a rejected feed is a fixed sentence, never the URL. */
  events(
    url: string,
    from: number,
    to: number,
    options?: { force?: boolean },
  ): Promise<CalendarEvent[] | { error: string }>;
}

/** A feed URL as the Hub will fetch it: `https:` only, no credentials. */
export function normalizeFeedUrl(
  raw: string,
): { url: string; host: string } | { error: string } {
  let text = raw.trim();
  if (text.length === 0 || text.length > 2048) {
    return { error: "that calendar link is empty or too long" };
  }
  if (/^webcal:/i.test(text)) text = `https:${text.slice(7)}`;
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

interface Cached {
  at: number;
  url: string;
  text: string;
}

async function readCapped(
  response: Response,
  max: number,
  signal: AbortSignal,
): Promise<string | null> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (signal.aborted) return null;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** Text from an untrusted calendar field: no controls and no invisible characters. */
function clean(
  value: string | null | undefined,
  max: number,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = stripInvisible(value).trim();
  if (text === "") return undefined;
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Parses one ICS document into the events overlapping the window. Recurring events are
 * expanded with `ical.js`, exceptions included; the description is clipped because it is
 * the field a long agenda or a prompt injection hides in.
 */
export function parseIcs(
  text: string,
  from: number,
  to: number,
): CalendarEvent[] | { error: string } {
  let component: ICAL.Component;
  try {
    const parsed = ICAL.parse(text);
    component = new ICAL.Component(parsed);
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
      // A broken VTIMEZONE makes its own events float in UTC; the rest still parse.
    }
  }
  const events = component
    .getAllSubcomponents("vevent")
    .map((sub) => new ICAL.Event(sub));

  // Modified instances (`RECURRENCE-ID`) replace the master's occurrence at that time.
  const replaced = new Set<string>();
  for (const event of events) {
    if (!event.isRecurrenceException()) continue;
    replaced.add(`${event.uid}:${event.startDate.toUnixTime()}`);
  }

  const out: CalendarEvent[] = [];
  let steps = 0;
  const push = (event: ICAL.Event, start: number, end: number) => {
    if (out.length >= MAX_EVENTS) return;
    if (end < from || start >= to) return;
    const allDay = event.startDate.isDate;
    const location = clean(event.location, 300);
    const description = clean(event.description, 2_000);
    out.push({
      title: clean(event.summary, 300) ?? "(no title)",
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
      allDay,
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
    let iterator: ICAL.RecurExpansion;
    try {
      iterator = event.iterator();
    } catch {
      push(event, start, end);
      continue;
    }
    for (;;) {
      if (++steps > MAX_EXPANSION_STEPS)
        return {
          error:
            "a repeating event in this calendar repeats too often to list; ask for a shorter window or check the calendar",
        };
      if (out.length >= MAX_EVENTS) break;
      const next = iterator.next();
      if (!next) break;
      const when = next.toJSDate().getTime();
      if (!Number.isFinite(when)) break;
      if (when >= to) break;
      if (replaced.has(`${event.uid}:${next.toUnixTime()}`)) continue;
      push(event, when, when + duration);
    }
  }

  out.sort((a, b) => a.start.localeCompare(b.start));
  return out;
}

export function createCalendarReader(
  options: CalendarReaderOptions = {},
): CalendarReader {
  const lookup = options.lookup ?? defaultLookup;
  const fetchFn = options.fetch ?? pinnedFetch;
  const now = options.now ?? Date.now;
  const maxBytes = options.maxBytes ?? MAX_ICS_BYTES;
  const cacheMs = options.cacheMs ?? CALENDAR_CACHE_MS;
  const cache = new Map<string, Cached>();

  async function fetchFeed(url: string): Promise<string | { error: string }> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      options.timeoutMs ?? 15_000,
    );
    try {
      const target = new URL(url);
      if (
        target.protocol !== "https:" ||
        target.username !== "" ||
        target.password !== ""
      ) {
        return { error: "that calendar link isn't a plain https address" };
      }
      let addresses: string[] | null;
      try {
        addresses = await resolveHost(target.hostname, lookup);
      } catch {
        addresses = null;
      }
      if (addresses === null || egressPolicy().check(addresses) !== "ok") {
        return { error: "that calendar is on a private or reserved network" };
      }
      let response: Response;
      try {
        response = await fetchFn(
          url,
          {
            method: "GET",
            headers: {
              accept: "text/calendar,text/plain;q=0.5,*/*;q=0.1",
              "user-agent": "BokyBot/0.1 (calendar)",
            },
            redirect: "manual",
            signal: controller.signal,
          },
          addresses,
        );
      } catch {
        return { error: "the calendar didn't answer" };
      }
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => {});
        return {
          error: "the calendar link redirects; paste the address it goes to",
        };
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return { error: `the calendar answered HTTP ${response.status}` };
      }
      const declared = Number(response.headers.get("content-length") ?? "0");
      if (Number.isFinite(declared) && declared > maxBytes) {
        void response.body?.cancel().catch(() => {});
        return { error: "that calendar is too large" };
      }
      const text = await readCapped(response, maxBytes, controller.signal);
      if (text === null) return { error: "that calendar is too large" };
      return text;
    } finally {
      clearTimeout(timer);
    }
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
      if (
        !runOptions.force &&
        cached &&
        cached.url === url &&
        at - cached.at < cacheMs
      ) {
        text = cached.text;
      } else {
        const fetched = await fetchFeed(url);
        if (typeof fetched !== "string") return fetched;
        text = fetched;
        // One user can reconnect many feeds over time; keep the cache from growing forever.
        if (cache.size >= 16) {
          const oldest = [...cache.entries()].sort(
            (a, b) => a[1].at - b[1].at,
          )[0];
          if (oldest) cache.delete(oldest[0]);
        }
        cache.set(url, { at, url, text });
      }
      const parsed = parseIcs(text, from, to);
      if ("error" in parsed) return parsed;
      return parsed.slice(0, MAX_EVENTS);
    },
  };
}
