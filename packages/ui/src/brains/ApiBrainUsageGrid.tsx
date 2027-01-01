import type { ApiBrainUsage, ApiBrainUsageWindow } from "@bokybot/protocol";
import {
  type BrainMark,
  BrainMarkGlyph,
  initials,
  providerMark,
} from "./brain-logos.tsx";

const COMPACT_UNITS = ["", "K", "M", "B", "T"] as const;

const WINDOWS = [
  { id: "day", short: "Day", long: "Last 24 hours" },
  { id: "week", short: "Week", long: "Last 7 days" },
  { id: "month", short: "Month", long: "Last 30 days" },
  { id: "year", short: "Year", long: "Last 365 days" },
] as const;

/** Compact SI number formatter (1.1K, 14.2K, 142K, 3.4M, 1.2B) with rollover safety. */
export function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value < 1_000) return String(Math.round(value));
  let unit = 0;
  let scaled = value;
  while (scaled >= 1_000 && unit < COMPACT_UNITS.length - 1) {
    scaled /= 1_000;
    unit += 1;
  }
  let formatted: string;
  if (scaled >= 100) {
    const rounded = Math.round(scaled);
    if (rounded >= 1_000 && unit < COMPACT_UNITS.length - 1) {
      scaled = rounded / 1_000;
      unit += 1;
      formatted = scaled.toFixed(1).replace(/\.0$/, "");
    } else {
      formatted = String(rounded);
    }
  } else {
    const rounded = Math.round(scaled * 10) / 10;
    if (rounded >= 100) {
      formatted = String(Math.round(rounded));
    } else {
      formatted = rounded.toFixed(1).replace(/\.0$/, "");
    }
  }
  return `${formatted}${COMPACT_UNITS[unit] ?? ""}`;
}

/** Compact USD cell formatter matching Opus 5.6's usage-grid spec. */
export function formatApiCost(
  window: Pick<ApiBrainUsageWindow, "costUsd" | "hasUnpriced">,
): string {
  const { costUsd, hasUnpriced } = window;
  if (costUsd === null || !Number.isFinite(costUsd) || costUsd < 0) {
    return "—";
  }
  const plus = hasUnpriced ? "+" : "";
  if (costUsd === 0) return `$0${plus}`;
  if (costUsd < 0.01) return `<$0.01${plus}`;
  if (costUsd < 10) return `$${costUsd.toFixed(2)}${plus}`;
  if (costUsd < 100) {
    return hasUnpriced ? `$${Math.round(costUsd)}+` : `$${costUsd.toFixed(2)}`;
  }
  if (costUsd < 1_000) return `$${Math.round(costUsd)}${plus}`;
  return `$${formatCompactNumber(costUsd)}${plus}`;
}

/** Compact total-token cell formatter (`—` for empty windows, `0`, `850`, `14.2K`, `3.4M`). */
export function formatApiTokens(
  window: Pick<ApiBrainUsageWindow, "runCount" | "totalTokens">,
): string {
  if (window.runCount <= 0) return "—";
  if (window.totalTokens <= 0) return "0";
  return formatCompactNumber(window.totalTokens);
}

/** Weighted average cache-hit formatter (`—`, `0%`, `<1%`, `94%`, `100%` only when exact). */
export function formatApiCacheHit(
  window: Pick<ApiBrainUsageWindow, "cacheHitPct">,
): string {
  const pct = window.cacheHitPct;
  if (pct === null || !Number.isFinite(pct) || pct < 0) return "—";
  if (pct === 0) return "0%";
  if (pct < 1) return "<1%";
  if (pct >= 100) return "100%";
  return `${Math.min(99, Math.round(pct))}%`;
}

/** True when the API brain has recorded at least one run across the rolling windows. */
export function apiBrainHasUsage(brain: ApiBrainUsage): boolean {
  return (
    brain.year.runCount > 0 ||
    brain.month.runCount > 0 ||
    brain.week.runCount > 0 ||
    brain.day.runCount > 0
  );
}

/** Compact summary shown on the closed Usage button when the user has only API brains. */
export function apiButtonSummary(brain: ApiBrainUsage): {
  kind: "api";
  name: string;
  value: string;
  mark: BrainMark;
} {
  const mark = providerMark({ name: brain.label, baseUrl: brain.baseUrl });
  let value = "—";
  if (brain.day.costUsd !== null) {
    value = formatApiCost(brain.day);
  } else if (brain.day.runCount > 0) {
    value = formatApiTokens(brain.day);
  } else if (brain.year.costUsd !== null) {
    value = formatApiCost(brain.year);
  } else if (brain.year.runCount > 0) {
    value = formatApiTokens(brain.year);
  }
  return { kind: "api", name: brain.label, value, mark };
}

/** Small 14px brand icon or initials badge for an API brain row or button. */
export function ApiBrainMark({ mark }: { mark: BrainMark }) {
  if (mark.icon) {
    return <BrainMarkGlyph icon={mark.icon} size={14} />;
  }
  return (
    <span
      aria-hidden="true"
      className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-sm bg-surface-2 text-[9px] font-semibold leading-none text-muted"
    >
      {initials(mark.name)}
    </span>
  );
}

type MetricRow = {
  label: string;
  format: (window: ApiBrainUsageWindow) => string;
  cellClass: (empty: boolean) => string;
};

const METRICS: readonly MetricRow[] = [
  {
    label: "Cost",
    format: formatApiCost,
    cellClass: (empty) =>
      empty ? "font-normal text-muted" : "font-medium text-fg",
  },
  {
    label: "Tokens",
    format: formatApiTokens,
    cellClass: (empty) =>
      empty ? "font-normal text-muted" : "font-normal text-fg",
  },
  {
    label: "Cache",
    format: formatApiCacheHit,
    cellClass: () => "font-normal text-muted",
  },
];

/**
 * Day / Week / Month / Year header cells: small, italic and semibold over a faint hairline
 * (lighter than the dividers between accounts), so they read as labels for the numbers below
 * and not as another brain name, metric row or account break.
 */
const COLUMN_HEADER_CELL =
  "border-b border-border/50 pb-0.5 text-[11px] font-semibold italic tracking-wide text-muted";

/** An API brain's icon, name, shared badge and an optional trailing note. */
function ApiBrainName({
  brain,
  note,
}: {
  brain: ApiBrainUsage;
  note?: string;
}) {
  const mark = providerMark({ name: brain.label, baseUrl: brain.baseUrl });
  return (
    <span className="flex items-center gap-1.5 text-sm font-medium text-fg">
      <ApiBrainMark mark={mark} />
      <span className="min-w-0 wrap-anywhere">{brain.label}</span>
      {brain.sharedBy ? (
        <span className="shrink-0 text-xs font-normal text-muted">
          from {brain.sharedBy}
        </span>
      ) : null}
      {note ? (
        <span className="ms-auto shrink-0 text-xs font-normal text-muted">
          {note}
        </span>
      ) : null}
    </span>
  );
}

/**
 * One active API brain: its name first, then its own Day / Week / Month / Year header, then
 * the Cost, Tokens and Cache rows. Every brain's table shares the same fixed column widths,
 * so the numbers stay aligned from one brain to the next.
 */
function ApiBrainTable({ brain }: { brain: ApiBrainUsage }) {
  return (
    <table className="w-full table-fixed text-xs leading-4 tabular-nums">
      <caption className="pb-0.5 text-start">
        <ApiBrainName brain={brain} />
      </caption>
      <thead>
        <tr>
          <td className={`w-12 ${COLUMN_HEADER_CELL}`} />
          {WINDOWS.map((w) => (
            <th
              key={w.id}
              scope="col"
              className={`text-end ${COLUMN_HEADER_CELL}`}
            >
              <span aria-hidden="true">{w.short}</span>
              <span className="sr-only">{w.long}</span>
            </th>
          ))}
        </tr>
      </thead>
      <tbody className="[&>tr:first-child>*]:pt-0.5">
        {METRICS.map((metric) => (
          <tr key={metric.label}>
            <th scope="row" className="text-start font-normal text-muted">
              {metric.label}
            </th>
            {WINDOWS.map((w) => {
              const text = metric.format(brain[w.id]);
              return (
                <td
                  key={w.id}
                  className={`whitespace-nowrap text-end ${metric.cellClass(text === "—")}`}
                >
                  <bdi dir="ltr">{text}</bdi>
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * Compact 3×4 usage grid for API brains (Cost, Tokens, Cache × Day, Week, Month, Year),
 * grouped by brain: name, then its column header, then its numbers. Brains with no usage in
 * the past year collapse to one `No usage` line with no header. A hairline separates every
 * API account. Intentionally renders no
 * health/quota bar and no pixel heart.
 */
export function ApiUsageGrid({
  apiBrains,
  hasSubscriptions,
}: {
  apiBrains: readonly ApiBrainUsage[];
  hasSubscriptions: boolean;
}) {
  if (!apiBrains.length) return null;
  return (
    <section
      aria-label="API usage"
      className={`flex flex-col gap-1.5 ${
        hasSubscriptions ? "border-t border-border pt-2" : ""
      }`}
    >
      <h3 className="text-xs font-medium text-muted">API</h3>
      {/* Keep table-fixed from stretching the desktop `w-max` popover to viewport width. */}
      {/* A hairline between every API account, idle ones included. The padding sits on a
          wrapper because a collapsed-border table ignores its own padding. */}
      <div className="flex w-0 min-w-full flex-col divide-y divide-border">
        {apiBrains.map((brain) => (
          <div key={brain.providerId} className="py-2 first:pt-0 last:pb-0">
            {apiBrainHasUsage(brain) ? (
              <ApiBrainTable brain={brain} />
            ) : (
              <ApiBrainName brain={brain} note="No usage" />
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
