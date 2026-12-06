import { describe, expect, test } from "bun:test";
import {
  type AdmissionEvent,
  createWorkerAdmission,
  type HostSample,
  WorkerAdmission,
} from "./admission.ts";
import { ProjectScheduler } from "./scheduler.ts";

const PER_WORKER = 1024;

function sample(overrides: Partial<HostSample> = {}): HostSample {
  return {
    memAvailableMb: PER_WORKER * 4,
    load: 0.5,
    cores: 8,
    swapUsedMb: 0,
    oom: false,
    ...overrides,
  };
}

function host() {
  let sampleNow = sample();
  let clock = 0;
  const events: AdmissionEvent[] = [];
  const admission = createWorkerAdmission({
    probe: () => sampleNow,
    maxWorkers: 4,
    perWorkerMemMb: PER_WORKER,
    now: () => clock,
    onEvent: (event) => events.push(event),
  });
  return {
    admission,
    events,
    setSample(next: HostSample) {
      sampleNow = next;
    },
    advance(ms: number) {
      clock += ms;
    },
  };
}

describe("H-88: host-capacity admission for card workers", () => {
  test("a low-memory host refuses a worker and logs the admission event", () => {
    const { admission, events, setSample } = host();

    expect(admission.admit(0)).toBe(true);
    expect(admission.workers).toBe(2);

    setSample(sample({ memAvailableMb: PER_WORKER }));
    expect(admission.admit(0)).toBe(false);
    expect(events.at(-1)).toMatchObject({
      type: "admission",
      allowed: false,
      reason: "memory",
      workers: 2,
    });
  });

  test("a high load refuses a worker", () => {
    const low = host();
    low.setSample(sample({ load: 8 }));
    expect(low.admission.admit(0)).toBe(false);
    expect(low.events.at(-1)?.reason).toBe("load");
  });

  test("starts at two and grows one per stable hour, never past the maximum", () => {
    const { admission, advance } = host();
    expect(admission.workers).toBe(2);

    advance(60 * 60 * 1000);
    expect(admission.admit(0)).toBe(true);
    expect(admission.workers).toBe(3);

    advance(60 * 60 * 1000);
    expect(admission.admit(0)).toBe(true);
    expect(admission.workers).toBe(4);

    // Another stable hour adds nothing: four is the configured maximum.
    advance(60 * 60 * 1000);
    expect(admission.admit(0)).toBe(true);
    expect(admission.workers).toBe(4);

    // Four already running means the fifth card is held.
    expect(admission.admit(4)).toBe(false);
    expect(admission.workers).toBeLessThanOrEqual(admission.maxWorkers);
  });

  test("swap and an OOM kill each take a worker away", () => {
    const { admission, advance, setSample, events } = host();
    advance(60 * 60 * 1000);
    admission.admit(0);
    advance(60 * 60 * 1000);
    admission.admit(0);
    expect(admission.workers).toBe(4);

    setSample(sample({ swapUsedMb: 512 }));
    expect(admission.admit(0)).toBe(false);
    expect(admission.workers).toBe(3);
    expect(events.at(-1)?.reason).toBe("swap");

    setSample(sample({ oom: true }));
    expect(admission.admit(0)).toBe(false);
    expect(admission.workers).toBe(2);
    expect(events.at(-1)?.reason).toBe("oom");
  });

  test("a scheduler asks admission before it starts a card, and a refusal starts nothing", () => {
    let sampleNow = sample();
    const clock = 0;
    const events: AdmissionEvent[] = [];
    const admission = new WorkerAdmission({
      probe: () => sampleNow,
      maxWorkers: 4,
      perWorkerMemMb: PER_WORKER,
      now: () => clock,
      onEvent: (event) => events.push(event),
    });
    const started: string[] = [];
    const scheduler = new ProjectScheduler({
      dispatch: (card) => {
        started.push(card.id);
        return {
          cancel() {},
          done: new Promise(() => {}),
        };
      },
      admit: (active) => admission.admit(active),
    });

    scheduler.addCard({ id: "a", column: "ready", tier: "medium" });
    expect(started).toEqual(["a"]);

    sampleNow = sample({ memAvailableMb: PER_WORKER });
    scheduler.addCard({ id: "b", column: "ready", tier: "medium" });
    expect(started).toEqual(["a"]);
    expect(events.at(-1)).toMatchObject({
      type: "admission",
      allowed: false,
      reason: "memory",
    });
  });

  test("static cold swap admits workers when memory is available, while active swap growth backs off and recovers", () => {
    const { admission, setSample, events } = host();
    setSample(sample({ swapUsedMb: 3715, memAvailableMb: 12_400 }));
    expect(admission.admit(0)).toBe(true);
    expect(admission.admit(0)).toBe(true);
    expect(admission.workers).toBe(2);

    // Sudden paging growth backs off and denies once.
    setSample(sample({ swapUsedMb: 3850, memAvailableMb: 12_400 }));
    expect(admission.admit(0)).toBe(false);
    expect(admission.workers).toBe(1);
    expect(events.at(-1)?.reason).toBe("swap");

    // Once swap stabilizes again, workers can be admitted.
    expect(admission.admit(0)).toBe(true);
    expect(events.at(-1)?.allowed).toBe(true);
  });
});
