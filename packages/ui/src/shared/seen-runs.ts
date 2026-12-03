/**
 * OB-U3 (Sol review): which finished runs the owner has seen, kept in this browser so a
 * reload doesn't turn an unopened chat's "done" badge into "seen". `since` is when this
 * browser started keeping the record: runs that ended before it count as seen, so a first
 * visit doesn't light up every old chat.
 */
const KEY = "bokybot.seenRuns.v1";
/** Enough for every chat a family-scale Hub has; the oldest entries drop first. */
const MAX_ENTRIES = 500;

export interface SeenRuns {
  since: number;
  /** The last seen run per conversation. */
  left: Readonly<Record<string, string>>;
}

type Store = Pick<Storage, "getItem" | "setItem">;

const store = (): Store | undefined => {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
};

export function readSeenRuns(now: number, storage = store()): SeenRuns {
  try {
    const raw = storage?.getItem(KEY);
    const parsed = raw ? (JSON.parse(raw) as Partial<SeenRuns>) : undefined;
    if (
      parsed &&
      typeof parsed.since === "number" &&
      parsed.left &&
      typeof parsed.left === "object"
    ) {
      const left: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed.left))
        if (typeof v === "string") left[k] = v;
      return { since: parsed.since, left };
    }
  } catch {
    /* A broken record starts again. */
  }
  const fresh = { since: now, left: {} };
  writeSeenRuns(fresh, storage);
  return fresh;
}

export function writeSeenRuns(seen: SeenRuns, storage = store()) {
  try {
    const entries = Object.entries(seen.left).slice(-MAX_ENTRIES);
    storage?.setItem(
      KEY,
      JSON.stringify({ since: seen.since, left: Object.fromEntries(entries) }),
    );
  } catch {
    /* Private mode or a full store: the badges just don't survive a reload. */
  }
}
