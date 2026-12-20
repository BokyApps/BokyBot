import { describe, expect, test } from "bun:test";
import { memoryStorage } from "../testing/storage/testing.ts";
import { createHubStatus } from "./hub-status.ts";

const T0 = 1_791_000_000_000;

function hub(bootId: string, storage = memoryStorage(), clock = { t: T0 }) {
  const status = createHubStatus({
    heartbeats: storage.heartbeats,
    bootId,
    intervalMs: 60_000,
    now: () => clock.t,
  });
  return { status, storage, clock };
}

describe("H-85: the Hub heartbeat", () => {
  test("beats every minute and reports when this boot started", () => {
    const { status, clock } = hub("boot-a");
    status.beat();
    clock.t += 60_000;
    status.beat();

    expect(status.status()).toEqual({
      startedAt: T0,
      lastBeatAt: T0 + 60_000,
      intervalMs: 60_000,
      downtime: null,
    });
  });

  test("a restart longer than two intervals records the gap the screen shows", () => {
    const first = hub("boot-a");
    first.status.beat();
    first.clock.t += 90_000;
    first.status.beat();

    // A new process, nine minutes later: the gap is stored against the first new beat.
    const second = hub("boot-b", first.storage, first.clock);
    second.clock.t += 540_000;
    second.status.beat();
    second.clock.t += 60_000;
    second.status.beat();

    const view = second.status.status();
    expect(view.startedAt).toBe(T0 + 630_000);
    expect(view.lastBeatAt).toBe(T0 + 690_000);
    expect(view.downtime).toEqual({
      from: T0 + 90_000,
      to: T0 + 630_000,
      ms: 540_000,
    });
  });

  test("a quick restart is not shown as downtime", () => {
    const first = hub("boot-a");
    first.status.beat();
    first.clock.t += 30_000;

    const second = hub("boot-b", first.storage, first.clock);
    second.status.beat();

    expect(second.status.status().downtime).toBeNull();
  });

  test("old rows are pruned, and the latest row is kept", () => {
    const { status, storage, clock } = hub("boot-a");
    for (let i = 0; i < 10; i++) {
      status.beat();
      clock.t += 60_000;
    }
    storage.heartbeats.prune(3);
    expect(storage.heartbeats.latest()?.at).toBe(T0 + 540_000);
    expect(storage.heartbeats.firstOfBoot("boot-a")?.at).toBe(T0 + 420_000);
  });
});
