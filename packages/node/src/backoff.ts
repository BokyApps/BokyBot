export interface ReconnectOptions {
  /** Delay before the first retry. Default 1 s. */
  initialDelayMs: number;
  /** The delay never grows past this. Default 30 s. */
  maxDelayMs: number;
  /** Growth per consecutive failure. Default 2. */
  factor: number;
  /** 0 to 1: each delay is shortened by up to this fraction, at random, so nodes don't retry in step. Default 0.5. */
  jitter: number;
  /**
   * A connection that stayed authenticated at least this long counts as a success and resets
   * the backoff. One that dropped sooner (a Hub that accepts and then closes, two nodes with
   * the same identity replacing each other) keeps backing off. Default 10 s.
   */
  stableMs: number;
}

export const DEFAULT_RECONNECT: ReconnectOptions = {
  initialDelayMs: 1000,
  maxDelayMs: 30_000,
  factor: 2,
  jitter: 0.5,
  stableMs: 10_000,
};

/** Exponential backoff with jitter. `random` is injectable for tests. */
export class Backoff {
  private failures = 0;

  constructor(
    private readonly options: ReconnectOptions,
    private readonly random: () => number = Math.random,
  ) {}

  /** The delay before the next attempt. Counts as one more failure. */
  next(): number {
    const { initialDelayMs, maxDelayMs, factor, jitter } = this.options;
    const base = Math.min(maxDelayMs, initialDelayMs * factor ** this.failures);
    this.failures++;
    return Math.max(0, Math.round(base * (1 - jitter * this.random())));
  }

  reset(): void {
    this.failures = 0;
  }

  get consecutiveFailures(): number {
    return this.failures;
  }
}
