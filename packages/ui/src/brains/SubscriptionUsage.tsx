/**
 * OB-28: usage left on the owner's subscriptions, as bars in the sidebar (Sarel 2026-11-06:
 * "For any subs not enabled, don't show the usage. Make bars. For subs with multiple limits
 * ... show all 3 bars, or 2 bars, or 1 bar as appropriate.").
 *
 * The Hub leaves out every subscription that is off or has no account, so an empty answer
 * shows nothing at all. Names, labels and numbers came from providers: rendered as text.
 *
 * OB-U5 (Sarel 2026-11-07: "taking a lot of space ... better as a kind of popout"): the
 * sidebar shows one "Usage" button with the lowest limit's heart, and the bars open beside it.
 * The bars are ten fixed-width segments with a fixed gap, so every gap is the same width at
 * any zoom (a percentage gradient rounded them unevenly), half as tall again since
 * 2026-11-15. A limit with nothing left gets a broken heart. The panel groups the bars by
 * brain, one heading per account (Sarel 2026-11-15).
 */
import type { HubClient } from "@bokybot/client";
import type {
  ApiBrainUsage,
  SubscriptionId,
  SubscriptionUsage,
} from "@bokybot/protocol";
import {
  type CSSProperties,
  type Ref,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import {
  ApiBrainMark,
  ApiUsageGrid,
  apiButtonSummary,
} from "./ApiBrainUsageGrid.tsx";
import {
  type BrainMark,
  BrainMarkGlyph,
  subscriptionMark,
} from "./brain-logos.tsx";

export const SUBSCRIPTION_LABEL: Record<SubscriptionId, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  grok: "Grok",
  antigravity: "Antigravity",
  "opencode-go": "OpenCode Go",
  commandcode: "Command Code",
  "vercel-token-pass": "Vercel Token Pass",
};

/** How often the sidebar asks again; the Hub caches for as long. */
export const USAGE_POLL_MS = 5 * 60_000;

/** "2 h 10 min", "3 d 4 h": how long until a window resets. */
export function resetsIn(at: number, now: number): string {
  const min = Math.max(0, Math.round((at - now) / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`;
}

/** A health bar's colour from what's left: green, then amber at half, red at a fifth. */
export function hpLevel(leftPercent: number): "hp-high" | "hp-mid" | "hp-low" {
  return leftPercent > 50 ? "hp-high" : leftPercent > 20 ? "hp-mid" : "hp-low";
}

/** A 7×6 pixel heart, in the bar's colour. */
function PixelHeart() {
  return (
    <svg
      aria-hidden="true"
      className="hp-heart"
      width="11"
      height="10"
      viewBox="0 0 7 6"
      shapeRendering="crispEdges"
    >
      <path
        fill="currentColor"
        d="M1 0h2v1h1V0h2v1h1v2H6v1H5v1H4v1H3V5H2V4H1V3H0V1h1z"
      />
    </svg>
  );
}

/** The heart's pixels, row by row: [first column, last column]. */
const HEART_ROWS: readonly (readonly [number, number])[][] = [
  [
    [1, 2],
    [4, 5],
  ],
  [[0, 6]],
  [[0, 6]],
  [[1, 5]],
  [[2, 4]],
  [[3, 3]],
];
/** Where the crack runs on each row: cells from here on are the right half. A zigzag. */
const CRACK = [3, 4, 3, 4, 3, 4] as const;

/** The same heart split in two along a zigzag crack, the right half pushed off by a pixel. */
export function BrokenHeart() {
  const cells: { x: number; y: number }[] = [];
  HEART_ROWS.forEach((runs, y) => {
    for (const [from, to] of runs) {
      for (let x = from; x <= to; x++) {
        cells.push({ x: x >= (CRACK[y] ?? 3) ? x + 1 : x, y });
      }
    }
  });
  return (
    <svg
      aria-hidden="true"
      className="hp-heart"
      data-broken=""
      width="12"
      height="10"
      viewBox="0 0 8 6"
      shapeRendering="crispEdges"
    >
      {cells.map((c) => (
        <rect
          key={`${c.x}-${c.y}`}
          x={c.x}
          y={c.y}
          width="1"
          height="1"
          fill="currentColor"
        />
      ))}
    </svg>
  );
}

/** A heart for what's left: broken once nothing is. */
function Heart({ left }: { left: number }) {
  return left <= 0 ? <BrokenHeart /> : <PixelHeart />;
}

/** How full each of the ten segments is, in percent, for `left` percent left. */
export function segmentFill(left: number): number[] {
  return Array.from({ length: 10 }, (_, i) =>
    Math.max(0, Math.min(100, (left - i * 10) * 10)),
  );
}

/** A health bar of ten equal segments, each filled or drained on its own. */
function HpBar({
  left,
  used,
  label,
}: {
  left: number;
  used: number;
  label: string;
}) {
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={left}
      aria-valuetext={`${left}% left, ${used}% used`}
      className={`hp-bar ${hpLevel(left)}`}
    >
      {segmentFill(left).map((fill, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the ten segments are fixed and ordered
        <span key={i} className="hp-seg">
          <span className="hp-fill" style={{ width: `${fill}%` }} />
        </span>
      ))}
    </div>
  );
}

/** Every limit's percentage left, lowest first. Empty for nothing to show. */
/** How long the closed button shows each limit before the next (Sarel 2026-11-08). */
export const USAGE_CYCLE_MS = 1500;

/**
 * Every limit as the closed button shows it, in the sidebar's order: "Codex · Weekly", and
 * the account too when a subscription has several.
 */
export function usageEntries(
  subscriptions: readonly SubscriptionUsage[],
): { name: string; left: number }[] {
  return subscriptions.flatMap((s) =>
    s.accounts.flatMap((a) =>
      a.windows.map((w) => ({
        name: `${SUBSCRIPTION_LABEL[s.id]}${
          s.accounts.length > 1 ? ` (${a.label})` : ""
        } · ${w.name}`,
        left: 100 - w.usedPercent,
      })),
    ),
  );
}

/**
 * A brain's name as its Brains card shows it (`HarnessBrains.tsx`): the harness, then the
 * account. A label that only repeats the subscription's name (an account with no email) adds
 * nothing.
 */
export function brainTitle(
  s: Pick<SubscriptionUsage, "id">,
  a: Pick<SubscriptionUsage["accounts"][number], "label">,
): string {
  const name = SUBSCRIPTION_LABEL[s.id];
  if (
    s.id === "vercel-token-pass" &&
    (a.label === "Vercel AI Gateway" || a.label === name)
  ) {
    return name;
  }
  return a.label && a.label !== name ? `${name} – ${a.label}` : name;
}

export function UsageBars({
  subscriptions,
  apiBrains = [],
  now,
  onRefresh,
  busy = false,
}: {
  subscriptions: readonly SubscriptionUsage[];
  apiBrains?: readonly ApiBrainUsage[];
  now: number;
  onRefresh?: () => void;
  busy?: boolean;
}) {
  if (!subscriptions.length && !apiBrains.length) return null;
  return (
    <section aria-label="Subscription usage" className="flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <h2 className="text-xs font-medium tracking-wide text-muted uppercase">
          Usage
        </h2>
        {onRefresh ? (
          <button
            type="button"
            onClick={onRefresh}
            disabled={busy}
            aria-label="Refresh usage"
            className="rounded px-1.5 py-0.5 text-base leading-none text-muted hover:text-fg disabled:opacity-50"
          >
            ↻
          </button>
        ) : null}
      </div>
      {/* Sarel 2026-11-15: "display them by brain, not by provider": one heading per
          account, titled as its Brains card is, with its limits underneath. Sarel
          2027-01-01: a hairline between every account, sub-accounts included. */}
      <div className="flex flex-col gap-2">
        {subscriptions.length ? (
          <div className="flex flex-col divide-y divide-border">
            {subscriptions.flatMap((s) => {
              const mark = subscriptionMark(s.id);
              return s.accounts.map((a, i) => {
                const title = brainTitle(s, a);
                return (
                  // Two slots may share a label (one login in two slots): the index tells them apart.
                  <div
                    // biome-ignore lint/suspicious/noArrayIndexKey: the Hub's order is stable per read
                    key={`${s.id}:${i}`}
                    className="flex flex-col gap-1 py-2 first:pt-0 last:pb-0"
                  >
                    <div
                      className="flex items-center gap-1.5 text-sm font-medium"
                      title={title}
                    >
                      {mark.icon ? (
                        <BrainMarkGlyph icon={mark.icon} size={14} />
                      ) : null}
                      <span className="truncate">{title}</span>
                    </div>
                    {a.unavailable ? (
                      <div className="text-xs text-muted">
                        Usage unavailable
                      </div>
                    ) : null}
                    {a.windows.map((w) => {
                      const left = 100 - w.usedPercent;
                      return (
                        <div key={w.name} className="flex flex-col gap-0.5">
                          <div className="flex justify-between gap-2 text-xs">
                            <span className="truncate text-muted">
                              {w.name}
                              {w.resetsAt !== undefined
                                ? ` · resets in ${resetsIn(w.resetsAt, now)}`
                                : ""}
                            </span>
                            <span
                              className={`flex shrink-0 items-center gap-1 tabular-nums ${hpLevel(left)}`}
                            >
                              <Heart left={left} />
                              {left}% left
                            </span>
                          </div>
                          {/* A health bar: what's left, draining as the plan is used. */}
                          <HpBar
                            left={left}
                            used={w.usedPercent}
                            label={`${title} ${w.name}`}
                          />
                        </div>
                      );
                    })}
                  </div>
                );
              });
            })}
          </div>
        ) : null}
        <ApiUsageGrid
          apiBrains={apiBrains}
          hasSubscriptions={subscriptions.length > 0}
        />
      </div>
    </section>
  );
}

/** Room kept between the panel and the window's edges. */
const EDGE = 8;

/**
 * The least room beside the button the panel needs: ten bar segments (238px), the panel's
 * padding and border, and a little for the heading.
 */
const SIDE_ROOM = 280;

/**
 * Whether the popout goes above the button rather than beside it: when the window has no
 * room to its right. A phone's bot list fills the screen's width, so a panel placed beside
 * its button opened off screen and the button seemed to do nothing (Sarel 2026-11-16: "It's
 * not popping out at all on mobile").
 */
export function opensAbove(r: { right: number }, width: number): boolean {
  return width - r.right - 2 * EDGE < SIDE_ROOM;
}

/**
 * Where the popout goes for a button at `r` in a window `height` tall and `width` wide:
 * beside the button, its bottom level with the button's (but never below the window), and no
 * taller than the room above that bottom, so its top (the heading and Refresh) is always on
 * screen and the rest scrolls inside it (Sol's review of #420). Without room beside it, the
 * panel sits above the button instead, as wide as the window less its edges.
 */
export function popoverPlace(
  r: { right: number; bottom: number; top?: number },
  height: number,
  width = Number.POSITIVE_INFINITY,
): CSSProperties {
  if (opensAbove(r, width)) {
    const top = r.top ?? r.bottom;
    const bottom = Math.max(EDGE, height - top + EDGE);
    return {
      position: "fixed",
      left: EDGE,
      width: Math.max(0, width - 2 * EDGE),
      bottom,
      maxHeight: Math.max(0, height - bottom - EDGE),
    };
  }
  const bottom = Math.max(EDGE, height - r.bottom);
  return {
    position: "fixed",
    left: r.right + EDGE,
    bottom,
    maxHeight: Math.max(0, height - bottom - EDGE),
  };
}

/**
 * The sidebar's "Usage" button (OB-U5): the lowest limit's heart, and the bars in a panel
 * that opens beside it (`popover`, fixed to the viewport so the scrolling sidebar doesn't
 * clip it) or below it (`inline`, on a phone). Asks the Hub now and every `USAGE_POLL_MS`;
 * shows nothing on an error or with no subscription on.
 */
/**
 * The closed usage control (Sarel 2026-11-08: "It still needs to look like a button"): a
 * framed, filled box that lifts on hover and presses in, with a chevron saying it opens, down
 * where the panel opens below it (a phone's Settings) and right where it opens beside it (the
 * sidebar). The limit on show changes every `USAGE_CYCLE_MS`.
 */
export type UsageButtonItem =
  | { kind?: "subscription"; name: string; left: number }
  | { kind: "api"; name: string; value: string; mark: BrainMark };

export function UsageButton({
  ref,
  current,
  open,
  opensTo,
  controls,
  onClick,
}: {
  ref?: Ref<HTMLButtonElement>;
  current: UsageButtonItem;
  open: boolean;
  opensTo: "below" | "side" | "above";
  controls: string;
  onClick: () => void;
}) {
  return (
    <button
      ref={ref}
      type="button"
      aria-expanded={open}
      aria-controls={controls}
      // A fixed name: the text below changes every few seconds, too often to announce.
      aria-label="Usage"
      onClick={onClick}
      className={`sidebar-usage-btn flex min-h-11 md:min-h-9 w-full items-center gap-2 rounded-card border px-3 py-2 md:px-2.5 md:py-1.5 text-sm md:text-xs shadow-sm transition-colors hover:border-accent hover:bg-surface-2 active:translate-y-px active:shadow-none ${open ? "border-accent bg-surface-2" : "border-border bg-surface"}`}
    >
      {current.kind === "api" ? (
        <ApiBrainMark mark={current.mark} />
      ) : (
        <span className={`flex shrink-0 items-center ${hpLevel(current.left)}`}>
          <Heart left={current.left} />
        </span>
      )}
      <span className="min-w-0 truncate" title={current.name}>
        {current.name}
      </span>
      <span className="ms-auto shrink-0 text-xs text-muted tabular-nums">
        {current.kind === "api" ? (
          <bdi dir="ltr">{current.value}</bdi>
        ) : (
          <>
            {/* The sidebar is narrow: the name gets the room, "left" goes. */}
            {current.left}%{opensTo === "side" ? "" : " left"}
          </>
        )}
      </span>
      <svg
        aria-hidden="true"
        viewBox="0 0 12 12"
        width="12"
        height="12"
        className={`shrink-0 text-muted transition-transform ${
          opensTo === "side"
            ? open
              ? "rotate-90"
              : "-rotate-90"
            : (opensTo === "above") !== open
              ? "rotate-180"
              : ""
        }`}
      >
        <path
          d="M2.5 4.5 6 8l3.5-3.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </button>
  );
}

export function SubscriptionUsagePanel({
  client,
  isOwner = true,
  clock = Date.now,
  variant = "popover",
  cycleMs = USAGE_CYCLE_MS,
}: {
  client: Pick<HubClient, "request">;
  isOwner?: boolean;
  clock?: () => number;
  variant?: "popover" | "inline";
  /** How long each limit shows on the closed button; tests shorten it. */
  cycleMs?: number;
}) {
  const [subs, setSubs] = useState<readonly SubscriptionUsage[]>([]);
  const [apiBrains, setApiBrains] = useState<readonly ApiBrainUsage[]>([]);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(clock);
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<CSSProperties>();
  /** No room beside the button (a phone): the panel opens above it, and the chevron says so. */
  const [above, setAbove] = useState(false);
  const [shown, setShown] = useState(0);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const loadSeq = useRef(0);
  const panelId = useId();
  const load = useCallback(
    async (refresh: boolean) => {
      const seq = ++loadSeq.current;
      setBusy(true);
      const params = refresh ? { refresh } : {};
      const subsTask = isOwner
        ? client
            .request("usage.subscriptions", params)
            .then((out) => {
              if (loadSeq.current !== seq) return;
              setSubs(
                Array.isArray(out?.subscriptions) ? out.subscriptions : [],
              );
              setNow(clock());
            })
            .catch(() => {
              if (loadSeq.current !== seq) return;
              setSubs([]);
            })
        : Promise.resolve().then(() => {
            if (loadSeq.current !== seq) return;
            setSubs([]);
          });
      const apiTask = client
        .request("usage.apiBrains", params)
        .then((out) => {
          if (loadSeq.current !== seq) return;
          setApiBrains(Array.isArray(out?.apiBrains) ? out.apiBrains : []);
        })
        .catch(() => {
          if (loadSeq.current !== seq) return;
          setApiBrains([]);
        });
      await Promise.all([subsTask, apiTask]);
      if (loadSeq.current === seq) {
        setBusy(false);
        setNow(clock());
      }
    },
    [client, clock, isOwner],
  );
  useEffect(() => {
    void load(false);
    const timer = setInterval(() => void load(false), USAGE_POLL_MS);
    const onUsageChanged = () => void load(true);
    window.addEventListener("usage-changed", onUsageChanged);
    return () => {
      clearInterval(timer);
      window.removeEventListener("usage-changed", onUsageChanged);
    };
  }, [load]);
  // The closed button steps through every subscription limit, or API brains when API-only.
  const subEntries = usageEntries(subs);
  const buttonEntries: UsageButtonItem[] = subEntries.length
    ? subEntries
    : apiBrains.map(apiButtonSummary);
  const count = buttonEntries.length;
  useEffect(() => {
    if (count < 2) return;
    const timer = setInterval(() => setShown((i) => (i + 1) % count), cycleMs);
    return () => clearInterval(timer);
  }, [count, cycleMs]);
  // A resized window moves the button: place the panel again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `count` re-measures once the button first renders
  useEffect(() => {
    if (variant !== "popover") return;
    const onResize = () => {
      if (!button.current) return;
      const rect = button.current.getBoundingClientRect();
      setAbove(opensAbove(rect, window.innerWidth));
      if (open)
        setPlace(popoverPlace(rect, window.innerHeight, window.innerWidth));
    };
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [open, variant, count]);
  // Escape or a click elsewhere closes it, and Escape gives focus back to the button.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node | null;
      if (t && !panel.current?.contains(t) && !button.current?.contains(t)) {
        setOpen(false);
      }
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, [open]);
  // Sarel 2026-11-08: "instead of just showing whatever usage is lowest (which might not
  // always matter) cycle through the different usages. About 1.5 seconds per usage."
  const current = buttonEntries.length
    ? buttonEntries[shown % buttonEntries.length]
    : undefined;
  if (!current) return null;
  const toggle = () => {
    if (!open && variant === "popover" && button.current) {
      setPlace(
        popoverPlace(
          button.current.getBoundingClientRect(),
          window.innerHeight,
          window.innerWidth,
        ),
      );
    }
    setOpen(!open);
  };
  return (
    <div>
      <UsageButton
        ref={button}
        current={current}
        open={open}
        opensTo={variant !== "popover" ? "below" : above ? "above" : "side"}
        controls={panelId}
        onClick={toggle}
      />
      {open ? (
        <div
          ref={panel}
          id={panelId}
          style={variant === "popover" ? place : undefined}
          className={
            variant === "popover"
              ? "z-50 w-max min-w-[278px] max-w-[calc(100vw-1rem)] overflow-y-auto rounded-card border border-border bg-surface p-3 shadow-lg"
              : "mt-2 rounded-card border border-border bg-surface p-3"
          }
        >
          <UsageBars
            subscriptions={subs}
            apiBrains={apiBrains}
            now={now}
            busy={busy}
            onRefresh={() => void load(true)}
          />
        </div>
      ) : null}
    </div>
  );
}
