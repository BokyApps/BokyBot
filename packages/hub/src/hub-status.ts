/**
 * H-85: the Hub's own liveness. The process writes one heartbeat row a minute; the first
 * row of a boot records how long the Hub was down, so the screen can say "down 02:10–02:40"
 * instead of drawing a flat line through the gap.
 *
 * The rows live in SQLite (`hub_heartbeats`), next to the board, so they survive the
 * restart they describe. `hub.status` reads them; nothing here decides project work.
 */
import { randomUUID } from "node:crypto";
import type { ConnectionHandler } from "./handler.ts";
import type { StoredHeartbeat } from "./storage/heartbeats.ts";

/** The gap between two heartbeats (Sarel 2026-10-14: the tick's 60 s). */
export const HEARTBEAT_INTERVAL_MS = 60_000;

export interface HeartbeatsStore {
  beat(at: number, bootId: string, downtimeMs: number | null): void;
  latest(): StoredHeartbeat | null;
  firstOfBoot(bootId: string): StoredHeartbeat | null;
  prune(keep?: number): void;
}

export interface HubStatusShape {
  startedAt: number;
  lastBeatAt: number;
  intervalMs: number;
  downtime: { from: number; to: number; ms: number } | null;
}

export interface HubStatusOptions {
  heartbeats: HeartbeatsStore;
  intervalMs?: number;
  now?: () => number;
  /** A test names the boot; a running Hub makes one up. */
  bootId?: string;
}

export interface HubStatus {
  /** Writes one row now. The first of a boot records the gap since the last one. */
  beat(at?: number): void;
  /** Beats once, then every interval. */
  start(): void;
  close(): void;
  status(): HubStatusShape;
  handler: ConnectionHandler;
}

export function createHubStatus(options: HubStatusOptions): HubStatus {
  const { heartbeats } = options;
  const intervalMs = options.intervalMs ?? HEARTBEAT_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const bootId = options.bootId ?? randomUUID();
  let timer: ReturnType<typeof setInterval> | undefined;

  const beat = (at = now()): void => {
    const previous = heartbeats.latest();
    // A row from another boot is the last time this Hub was up. Its distance from this
    // boot's first beat is the downtime; anything under two intervals is a normal
    // restart and not shown.
    const gap =
      previous && previous.bootId !== bootId ? at - previous.at : undefined;
    const downtimeMs = gap !== undefined && gap > intervalMs * 2 ? gap : null;
    heartbeats.beat(at, bootId, downtimeMs);
    heartbeats.prune();
  };

  const status = (): HubStatusShape => {
    const latest = heartbeats.latest();
    if (!latest) {
      const at = now();
      return { startedAt: at, lastBeatAt: at, intervalMs, downtime: null };
    }
    const first = heartbeats.firstOfBoot(latest.bootId) ?? latest;
    const ms = first.downtimeMs;
    return {
      startedAt: first.at,
      lastBeatAt: latest.at,
      intervalMs,
      downtime:
        ms !== null && ms > 0
          ? { from: first.at - ms, to: first.at, ms }
          : null,
    };
  };

  return {
    beat,
    start() {
      if (timer) return;
      beat();
      timer = setInterval(() => beat(), intervalMs);
      timer.unref?.();
    },
    close() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
    status,
    handler: {
      client: {
        methods: {
          "hub.status": () => status(),
        },
      },
    } satisfies ConnectionHandler,
  };
}
