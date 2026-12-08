import type { Message } from "@bokybot/protocol";

const MS_PER_DAY = 86_400_000;
const FORMATTER_CACHE_LIMIT = 64;

export interface TimestampFormatOptions {
  locale?: string | undefined;
  timeZone?: string | undefined;
}

export interface DayDivider {
  key: string;
  label: string;
}

type FormatterKind = "dayKey" | "time" | "full" | "monthDay" | "yearMonthDay";

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function resolvedTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
  } catch {
    return "";
  }
}

function getFormatter(
  kind: FormatterKind,
  locale: string | undefined,
  timeZone: string | undefined,
  build: () => Intl.DateTimeFormat,
): Intl.DateTimeFormat {
  const effectiveTz = timeZone ?? resolvedTimeZone();
  const key = `${kind}\0${locale ?? ""}\0${effectiveTz}`;
  const cached = formatterCache.get(key);
  if (cached) return cached;
  if (formatterCache.size >= FORMATTER_CACHE_LIMIT) {
    formatterCache.clear();
  }
  const formatter = build();
  formatterCache.set(key, formatter);
  return formatter;
}

function validDate(at: number): Date | undefined {
  if (!Number.isFinite(at)) return undefined;
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

interface LocalDayParts {
  year: number;
  month: number;
  day: number;
  key: string;
}

function localDayParts(
  at: number,
  timeZone: string | undefined,
): LocalDayParts | undefined {
  const date = validDate(at);
  if (!date) return undefined;
  try {
    const formatter = getFormatter(
      "dayKey",
      "en-CA",
      timeZone,
      () =>
        new Intl.DateTimeFormat("en-CA", {
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          ...(timeZone ? { timeZone } : {}),
        }),
    );
    const parts = formatter.formatToParts(date);
    const yearStr = parts.find((p) => p.type === "year")?.value;
    const monthStr = parts.find((p) => p.type === "month")?.value;
    const dayStr = parts.find((p) => p.type === "day")?.value;
    if (yearStr && monthStr && dayStr) {
      const year = Number.parseInt(yearStr, 10);
      const month = Number.parseInt(monthStr, 10);
      const day = Number.parseInt(dayStr, 10);
      if (
        Number.isFinite(year) &&
        Number.isFinite(month) &&
        Number.isFinite(day)
      ) {
        return {
          year,
          month,
          day,
          key: `${yearStr}-${monthStr}-${dayStr}`,
        };
      }
    }
  } catch {
    // Fall back to UTC calendar day when Intl rejects a locale/timezone.
  }
  const key = date.toISOString().slice(0, 10);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    key,
  };
}

/**
 * Returns the YYYY-MM-DD local calendar day key for `at` in the user's (or
 * specified) timezone, or `undefined` when `at` is not a valid timestamp.
 */
export function localDayKey(
  at: number,
  options?: TimestampFormatOptions,
): string | undefined {
  return localDayParts(at, options?.timeZone)?.key;
}

/**
 * Formats a message's short local time (e.g. "15:32" or "3:32 PM") using
 * the browser's locale and timezone conventions when options are omitted.
 */
export function formatMessageTime(
  at: number,
  options?: TimestampFormatOptions,
): string {
  const date = validDate(at);
  if (!date) return "";
  const locale = options?.locale;
  const timeZone = options?.timeZone;
  try {
    const formatter = getFormatter(
      "time",
      locale,
      timeZone,
      () =>
        new Intl.DateTimeFormat(locale, {
          timeStyle: "short",
          ...(timeZone ? { timeZone } : {}),
        }),
    );
    return formatter.format(date);
  } catch {
    return date.toISOString().slice(11, 16);
  }
}

/**
 * Formats a message's full local date and time for tooltip hover text.
 */
export function formatMessageFullTimestamp(
  at: number,
  options?: TimestampFormatOptions,
): string {
  const date = validDate(at);
  if (!date) return "";
  const locale = options?.locale;
  const timeZone = options?.timeZone;
  try {
    const formatter = getFormatter(
      "full",
      locale,
      timeZone,
      () =>
        new Intl.DateTimeFormat(locale, {
          dateStyle: "medium",
          timeStyle: "short",
          ...(timeZone ? { timeZone } : {}),
        }),
    );
    return formatter.format(date);
  } catch {
    return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  }
}

function formatCalendarDate(
  date: Date,
  includeYear: boolean,
  fallback: string,
  options?: TimestampFormatOptions,
): string {
  const locale = options?.locale;
  const timeZone = options?.timeZone;
  const kind: FormatterKind = includeYear ? "yearMonthDay" : "monthDay";
  try {
    const formatter = getFormatter(
      kind,
      locale,
      timeZone,
      () =>
        new Intl.DateTimeFormat(locale, {
          ...(includeYear ? { year: "numeric" } : {}),
          month: "short",
          day: "numeric",
          ...(timeZone ? { timeZone } : {}),
        }),
    );
    return formatter.format(date);
  } catch {
    return fallback;
  }
}

/**
 * Formats the Telegram/WhatsApp-style day divider label ("Today", "Yesterday",
 * or a short local date) for a message at `at` relative to `now`.
 */
export function formatMessageDayLabel(
  at: number,
  now: number,
  options?: TimestampFormatOptions,
): string {
  const date = validDate(at);
  if (!date) return "";
  const msgParts = localDayParts(at, options?.timeZone);
  if (!msgParts) return "";
  const nowParts = localDayParts(now, options?.timeZone);
  if (!nowParts) {
    return formatCalendarDate(date, true, msgParts.key, options);
  }
  const dayDiff =
    Math.floor(
      Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day) / MS_PER_DAY,
    ) -
    Math.floor(
      Date.UTC(msgParts.year, msgParts.month - 1, msgParts.day) / MS_PER_DAY,
    );
  if (dayDiff === 0) return "Today";
  if (dayDiff === 1) return "Yesterday";
  return formatCalendarDate(
    date,
    msgParts.year !== nowParts.year,
    msgParts.key,
    options,
  );
}

/**
 * Maps the first non-boundary message of each local calendar day to its day
 * divider label so transcripts show one date separator per day group.
 */
export function messageDayLabels(
  messages: readonly Pick<Message, "id" | "createdAt" | "boundary">[],
  now: number,
  options?: TimestampFormatOptions,
): ReadonlyMap<string, DayDivider> {
  const dividers = new Map<string, DayDivider>();
  let prevDayKey: string | undefined;
  for (const message of messages) {
    if (message.boundary !== undefined) continue;
    const dayKey = localDayKey(message.createdAt, options);
    if (dayKey === undefined || dayKey === prevDayKey) continue;
    dividers.set(message.id, {
      key: dayKey,
      label: formatMessageDayLabel(message.createdAt, now, options),
    });
    prevDayKey = dayKey;
  }
  return dividers;
}
