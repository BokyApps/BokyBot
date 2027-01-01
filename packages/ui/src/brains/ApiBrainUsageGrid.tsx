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

/**
 * Shared-header compact 3×4 usage grid for API brains (Cost, Tokens, Cache × Day, Week,
 * Month, Year). Intentionally renders no health/quota bar and no pixel heart.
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
      className={hasSubscriptions ? "border-t border-border pt-2" : ""}
    >
      {/* Keep table-fixed from stretching the desktop `w-max` popover to viewport width. */}
      <div className="w-0 min-w-full">
        <table className="w-full table-fixed text-xs leading-4 tabular-nums">
          <caption className="sr-only">
            API brain cost, tokens and cache hit rate
          </caption>
          <thead className="text-muted">
            <tr>
              <th scope="col" className="w-12 text-start font-medium">
                API
              </th>
              {WINDOWS.map((w) => (
                <th key={w.id} scope="col" className="text-end font-normal">
                  <span aria-hidden="true">{w.short}</span>
                  <span className="sr-only">{w.long}</span>
                </th>
              ))}
            </tr>
          </thead>
          {apiBrains.map((brain) => {
            const mark = providerMark({
              name: brain.label,
              baseUrl: brain.baseUrl,
            });
            const hasUsage = apiBrainHasUsage(brain);
            return (
              <tbody key={brain.providerId}>
                <tr>
                  <th
                    scope="rowgroup"
                    colSpan={5}
                    className="pt-2 text-start text-sm font-medium"
                  >
                    <span className="flex items-center gap-1.5">
                      <ApiBrainMark mark={mark} />
                      <span className="min-w-0 wrap-anywhere">
                        {brain.label}
                      </span>
                      {brain.sharedBy ? (
                        <span className="shrink-0 text-xs font-normal text-muted">
                          from {brain.sharedBy}
                        </span>
                      ) : null}
                      {!hasUsage ? (
                        <span className="ms-auto shrink-0 text-xs font-normal text-muted">
                          No usage
                        </span>
                      ) : null}
                    </span>
                  </th>
                </tr>
                {hasUsage ? (
                  <>
                    <tr>
                      <th
                        scope="row"
                        className="text-start font-normal text-muted"
                      >
                        Cost
                      </th>
                      {WINDOWS.map((w) => {
                        const text = formatApiCost(brain[w.id]);
                        const empty = text === "—";
                        return (
                          <td
                            key={w.id}
                            className={`whitespace-nowrap text-end ${
                              empty
                                ? "font-normal text-muted"
                                : "font-medium text-fg"
                            }`}
                          >
                            <bdi dir="ltr">{text}</bdi>
                          </td>
                        );
                      })}
                    </tr>
                    <tr>
                      <th
                        scope="row"
                        className="text-start font-normal text-muted"
                      >
                        Tokens
                      </th>
                      {WINDOWS.map((w) => {
                        const text = formatApiTokens(brain[w.id]);
                        const empty = text === "—";
                        return (
                          <td
                            key={w.id}
                            className={`whitespace-nowrap text-end font-normal ${
                              empty ? "text-muted" : "text-fg"
                            }`}
                          >
                            <bdi dir="ltr">{text}</bdi>
                          </td>
                        );
                      })}
                    </tr>
                    <tr>
                      <th
                        scope="row"
                        className="text-start font-normal text-muted"
                      >
                        Cache
                      </th>
                      {WINDOWS.map((w) => {
                        const text = formatApiCacheHit(brain[w.id]);
                        return (
                          <td
                            key={w.id}
                            className="whitespace-nowrap text-end font-normal text-muted"
                          >
                            <bdi dir="ltr">{text}</bdi>
                          </td>
                        );
                      })}
                    </tr>
                  </>
                ) : null}
              </tbody>
            );
          })}
        </table>
      </div>
    </section>
  );
}
