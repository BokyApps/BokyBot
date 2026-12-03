/**
 * OB-95: in-memory, run-scoped sudo credential store.
 *
 * - Keyed by `(userId, runId, deviceId)` and bound to `botId`.
 * - Never written to SQLite, logs, audit rows, run events, or model messages.
 * - Stored in a `Buffer` that is zeroed (`.fill(0)`) and dropped as soon as the run
 *   reaches any terminal state (`succeeded`, `failed`, `cancelled`, or missing/expired),
 *   or on Hub close/restart.
 * - A subagent run inherits its parent run's credential when both belong to the same
 *   `userId` and `botId` and neither is terminal (INV-03/INV-10). A delegated run of a
 *   different bot never inherits it.
 * - Bounded (OB-95 review): typed automatically at most `MAX_SUDO_AUTO_ENTRIES_PER_RUN`
 *   times, then **retired**; retired at once when the node reports that sudo rejected it
 *   or that something around a prompt looked like tampering. A retired password is never
 *   sent to a node again (a fresh card is needed) but is still masked in the run's
 *   results until the run ends: whoever may have read it can't print it back unmasked.
 */
import {
  type BotId,
  type DeviceId,
  maskSecrets,
  type RunId,
  TERMINAL_RUN_STATUSES,
  type UserId,
} from "@bokybot/protocol";
import type { Storage } from "../storage/index.ts";

const MAX_PARENT_DEPTH = 8;

/**
 * OB-95: automatic sudo password entries one run's credential may make on one device
 * (subagents sharing it included) before it is retired and a fresh card is needed. A busy
 * admin run types it a handful of times; twenty bounds what a run that has gone wrong can
 * do with it unattended.
 */
export const MAX_SUDO_AUTO_ENTRIES_PER_RUN = 20;

/** Why a run's sudo password was retired. */
export type SudoDropReason = "rejected" | "anomaly" | "cap";

interface SudoEntry {
  readonly botId: BotId;
  readonly buf: Buffer;
  readonly releaseLog?: (() => void) | undefined;
  /** Automatic entries so far (the nodes' reports, plus one for a call that didn't report). */
  entries: number;
  /** Set once the password may no longer be sent anywhere. */
  retired?: SudoDropReason | undefined;
}

/** What `use` answers: the password to send, why there is none any more, or nothing held. */
export type SudoUse = { secret: string } | { dropped: SudoDropReason } | null;

export interface RunSudoStoreOptions {
  runs: Pick<Storage["runs"], "get">;
  /** Optional logger secret registration; its returned release is called when cleared. */
  registerLoggerSecret?: (value: string) => () => void;
}

export interface RunSudoStore {
  /** Stores `secret` for `(userId, runId, deviceId)` bound to `botId`. False if the run is not live. */
  set(
    userId: UserId,
    runId: RunId,
    botId: BotId,
    deviceId: DeviceId,
    secret: string,
  ): boolean;
  /** Returns the active secret for `(userId, runId, botId, deviceId)` (walking same-bot parents), or null. */
  get(
    userId: UserId,
    runId: RunId,
    botId: BotId,
    deviceId: DeviceId,
  ): string | null;
  /** Whether a live credential is held for `(userId, runId, botId, deviceId)` (or same-bot parent). */
  has(userId: UserId, runId: RunId, botId: BotId, deviceId: DeviceId): boolean;
  /**
   * The password to attach to one call, or why it was retired. A credential at its cap is
   * retired here, so no call is ever sent the password past `MAX_SUDO_AUTO_ENTRIES_PER_RUN`.
   */
  use(userId: UserId, runId: RunId, botId: BotId, deviceId: DeviceId): SudoUse;
  /**
   * What a call sent the password did with it: counts the entries and retires the
   * credential on a drop or at the cap. Returns the reason it was retired now, or null.
   */
  report(
    userId: UserId,
    runId: RunId,
    botId: BotId,
    deviceId: DeviceId,
    outcome: { entered: number; drop?: "rejected" | "anomaly" | undefined },
  ): SudoDropReason | null;
  /** Whether `targetRunId` is `currentRunId` or a live same-user same-bot ancestor of it. */
  ownsRun(
    userId: UserId,
    currentRunId: RunId,
    botId: BotId,
    targetRunId: RunId,
  ): boolean;
  /** Masks every active sudo secret held by `runId` (or its same-bot parent) at any length. */
  redactRun(userId: UserId, runId: RunId, botId: BotId, text: string): string;
  /** Zeros and drops all sudo credentials belonging to `(userId, runId)`. */
  clearRun(userId: UserId, runId: RunId): void;
  /** Zeros and drops all sudo credentials in the Hub (shutdown). */
  clearAll(): void;
  /** Number of live credential entries currently in memory (tests). */
  readonly size: number;
}

function isTerminal(status: string): boolean {
  return (TERMINAL_RUN_STATUSES as readonly string[]).includes(status);
}

export function createRunSudoStore(options: RunSudoStoreOptions): RunSudoStore {
  const entries = new Map<string, SudoEntry>();
  const byRun = new Map<string, Set<string>>();

  const entryKey = (userId: UserId, runId: RunId, deviceId: DeviceId) =>
    `${userId}\u0000${runId}\u0000${deviceId}`;
  const runKey = (userId: UserId, runId: RunId) => `${userId}\u0000${runId}`;

  /** Retired passwords a newer card replaced: masked, never sent, zeroed at run end. */
  const replaced = new Map<string, SudoEntry[]>();

  const zero = (entry: SudoEntry) => {
    entry.buf.fill(0);
    try {
      entry.releaseLog?.();
    } catch {
      // Best effort.
    }
  };

  const zeroEntry = (key: string) => {
    const entry = entries.get(key);
    if (!entry) return;
    zero(entry);
    entries.delete(key);
  };

  const clearRun = (userId: UserId, runId: RunId): void => {
    const rk = runKey(userId, runId);
    for (const entry of replaced.get(rk) ?? []) zero(entry);
    replaced.delete(rk);
    const keys = byRun.get(rk);
    if (!keys) return;
    for (const key of keys) zeroEntry(key);
    byRun.delete(rk);
  };

  /**
   * Walks `runId` up its `parentRunId` chain (same user, same bot, non-terminal).
   * Lazily zeroes and drops any run that has reached a terminal state or vanished.
   */
  const lineage = (userId: UserId, runId: RunId, botId: BotId): RunId[] => {
    const chain: RunId[] = [];
    const seen = new Set<string>();
    let cur: RunId | undefined = runId;
    for (let depth = 0; cur && depth < MAX_PARENT_DEPTH; depth++) {
      if (seen.has(cur)) break;
      seen.add(cur);
      const run = options.runs.get(userId, cur);
      if (!run || isTerminal(run.status)) {
        clearRun(userId, cur);
        break;
      }
      if (run.botId !== botId) break;
      chain.push(cur);
      cur = run.parentRunId;
    }
    return chain;
  };

  /** The nearest credential for the device up the run's lineage, retired or not. */
  const findEntry = (
    userId: UserId,
    runId: RunId,
    botId: BotId,
    deviceId: DeviceId,
  ): SudoEntry | null => {
    for (const id of lineage(userId, runId, botId)) {
      const entry = entries.get(entryKey(userId, id, deviceId));
      if (entry && entry.botId === botId) return entry;
    }
    return null;
  };

  const active = (
    userId: UserId,
    runId: RunId,
    botId: BotId,
    deviceId: DeviceId,
  ): SudoEntry | null => {
    const entry = findEntry(userId, runId, botId, deviceId);
    return entry && entry.retired === undefined ? entry : null;
  };

  return {
    set(userId, runId, botId, deviceId, secret) {
      if (secret === "") return false;
      const run = options.runs.get(userId, runId);
      if (!run || isTerminal(run.status) || run.botId !== botId) {
        clearRun(userId, runId);
        return false;
      }
      const key = entryKey(userId, runId, deviceId);
      const rk = runKey(userId, runId);
      const previous = entries.get(key);
      if (previous?.retired !== undefined) {
        // Kept for masking until the run ends: it may have been read (OB-95).
        const list = replaced.get(rk) ?? [];
        list.push(previous);
        replaced.set(rk, list);
        entries.delete(key);
      } else {
        zeroEntry(key);
      }
      const buf = Buffer.from(secret, "utf8");
      const releaseLog = options.registerLoggerSecret?.(secret);
      entries.set(key, { botId, buf, releaseLog, entries: 0 });
      let set = byRun.get(rk);
      if (!set) {
        set = new Set();
        byRun.set(rk, set);
      }
      set.add(key);
      return true;
    },

    get(userId, runId, botId, deviceId) {
      const entry = active(userId, runId, botId, deviceId);
      return entry ? entry.buf.toString("utf8") : null;
    },

    has(userId, runId, botId, deviceId) {
      return active(userId, runId, botId, deviceId) !== null;
    },

    use(userId, runId, botId, deviceId) {
      const entry = findEntry(userId, runId, botId, deviceId);
      if (!entry) return null;
      if (
        entry.retired === undefined &&
        entry.entries >= MAX_SUDO_AUTO_ENTRIES_PER_RUN
      ) {
        entry.retired = "cap";
      }
      if (entry.retired !== undefined) return { dropped: entry.retired };
      return { secret: entry.buf.toString("utf8") };
    },

    report(userId, runId, botId, deviceId, outcome) {
      const entry = findEntry(userId, runId, botId, deviceId);
      if (!entry || entry.retired !== undefined) return null;
      entry.entries += Math.max(0, Math.floor(outcome.entered));
      if (outcome.drop !== undefined) {
        entry.retired = outcome.drop;
      } else if (entry.entries >= MAX_SUDO_AUTO_ENTRIES_PER_RUN) {
        entry.retired = "cap";
      }
      return entry.retired ?? null;
    },

    ownsRun(userId, currentRunId, botId, targetRunId) {
      return lineage(userId, currentRunId, botId).includes(targetRunId);
    },

    redactRun(userId, runId, botId, text) {
      if (text === "" || (entries.size === 0 && replaced.size === 0)) {
        return text;
      }
      const secrets: string[] = [];
      const add = (entry: SudoEntry | undefined) => {
        if (!entry || entry.botId !== botId) return;
        const val = entry.buf.toString("utf8");
        if (val !== "" && !secrets.includes(val)) secrets.push(val);
      };
      for (const id of lineage(userId, runId, botId)) {
        const rk = runKey(userId, id);
        for (const key of byRun.get(rk) ?? []) add(entries.get(key));
        for (const entry of replaced.get(rk) ?? []) add(entry);
      }
      // Case-insensitive, and across line wraps and cursor moves (OB-95 review).
      return secrets.length === 0 ? text : maskSecrets(text, secrets);
    },

    clearRun,

    clearAll() {
      for (const key of [...entries.keys()]) zeroEntry(key);
      for (const list of replaced.values())
        for (const entry of list) zero(entry);
      replaced.clear();
      byRun.clear();
    },

    get size() {
      return entries.size;
    },
  };
}
