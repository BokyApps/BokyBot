/** H-85: Hub heartbeat liveness tracker persisted in `hub_heartbeats`. */
import { randomUUID } from "node:crypto";
import type { ConnectionHandler } from "./handler.ts";
import type { StoredHeartbeat } from "./storage/heartbeats.ts";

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
  bootId?: string;
}

export interface HubStatus {
  beat(at?: number): void;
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
      client: { methods: { "hub.status": () => status() } },
    } satisfies ConnectionHandler,
  };
}
