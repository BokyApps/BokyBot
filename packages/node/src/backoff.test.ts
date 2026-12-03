import { describe, expect, test } from "bun:test";
import { Backoff, DEFAULT_RECONNECT } from "./backoff.ts";

const opts = { ...DEFAULT_RECONNECT, initialDelayMs: 100, maxDelayMs: 1000 };

describe("Backoff", () => {
  test("grows exponentially up to the cap (no jitter)", () => {
    const b = new Backoff({ ...opts, jitter: 0 });
    expect([1, 2, 3, 4, 5, 6].map(() => b.next())).toEqual([
      100, 200, 400, 800, 1000, 1000,
    ]);
  });

  test("jitter only shortens the delay, by at most the jitter fraction", () => {
    const high = new Backoff({ ...opts, jitter: 0.5 }, () => 1);
    expect(high.next()).toBe(50);
    const low = new Backoff({ ...opts, jitter: 0.5 }, () => 0);
    expect(low.next()).toBe(100);
    const b = new Backoff({ ...opts, jitter: 0.5 });
    for (let i = 0; i < 50; i++) {
      const d = b.next();
      expect(d).toBeGreaterThanOrEqual(0);
      expect(d).toBeLessThanOrEqual(1000);
      b.reset();
      const first = b.next();
      expect(first).toBeGreaterThanOrEqual(50);
      expect(first).toBeLessThanOrEqual(100);
      b.reset();
    }
  });

  test("reset starts over", () => {
    const b = new Backoff({ ...opts, jitter: 0 });
    b.next();
    b.next();
    expect(b.consecutiveFailures).toBe(2);
    b.reset();
    expect(b.consecutiveFailures).toBe(0);
    expect(b.next()).toBe(100);
  });

  test("a huge number of failures doesn't overflow", () => {
    const b = new Backoff({ ...opts, jitter: 0 });
    for (let i = 0; i < 5000; i++) b.next();
    expect(b.next()).toBe(1000);
  });
});
