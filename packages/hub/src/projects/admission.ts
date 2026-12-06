/**
 * H-88: host-capacity admission for card workers.
 *
 * Lesson PM-ADMISSION (2026-10-16): twelve parallel lanes thrashed homelab's memory and had
 * to be cut to four. A new card worker is admitted only when the host has room for it:
 *
 *   mem_available >= per_worker_mem * 1.5  and  load < cores
 *
 * The worker count starts at two, grows by one after each stable hour and shrinks by one
 * on swap or an OOM kill. `maxWorkers` is the one config value the owner turns (H-88).
 */
import { readFileSync } from "node:fs";
import os from "node:os";

/** What the host looks like at one moment. All memory figures are MiB. */
export interface HostSample {
  readonly memAvailableMb: number;
  readonly load: number;
  readonly cores: number;
  readonly swapUsedMb: number;
  /** True when an OOM kill happened since the previous sample. */
  readonly oom: boolean;
}

/** One admission decision, logged so a held worker leaves a trace (H-88). */
export interface AdmissionEvent {
  readonly type: "admission";
  readonly allowed: boolean;
  readonly reason?: string;
  readonly workers: number;
  readonly active: number;
  readonly memAvailableMb: number;
  readonly load: number;
  readonly cores: number;
}

export interface WorkerAdmissionOptions {
  readonly probe: () => HostSample;
  /** The most workers the host may ever run (the one config value). Default 4. */
  readonly maxWorkers?: number;
  /** Memory one worker needs. Default {@link DEFAULT_PER_WORKER_MEM_MB}. */
  readonly perWorkerMemMb?: number;
  /** Minimum swap increase (MiB) between samples treated as active paging. Default 64. */
  readonly swapGrowthMb?: number;
  /** Workers at boot. Default 2, capped at `maxWorkers`. */
  readonly initialWorkers?: number;
  /** A healthy host adds one worker per this interval. Default one hour. */
  readonly stableGrowMs?: number;
  readonly now?: () => number;
  readonly onEvent?: (event: AdmissionEvent) => void;
}

export const DEFAULT_MAX_WORKERS = 4;
export const DEFAULT_PER_WORKER_MEM_MB = 1024;
export const DEFAULT_SWAP_GROWTH_MB = 64;
export const DEFAULT_INITIAL_WORKERS = 2;
export const DEFAULT_STABLE_GROW_MS = 60 * 60 * 1000;

const MiB = 1024 * 1024;

/** Values arrive from the host, so a bad one must deny, never admit. */
function validSample(sample: HostSample): boolean {
  return (
    Number.isFinite(sample.memAvailableMb) &&
    sample.memAvailableMb >= 0 &&
    Number.isFinite(sample.load) &&
    sample.load >= 0 &&
    Number.isSafeInteger(sample.cores) &&
    sample.cores >= 1 &&
    Number.isFinite(sample.swapUsedMb) &&
    sample.swapUsedMb >= 0 &&
    typeof sample.oom === "boolean"
  );
}

/**
 * A real host probe: `/proc/meminfo` and `/proc/vmstat` on Linux, `os` elsewhere. An OOM
 * kill is read as an increase in the kernel's `oom_kill` counter between samples.
 */
export function createHostProbe(): () => HostSample {
  let lastOomKill = readProcNumber("vmstat", "oom_kill");
  return () => {
    const mem = procMeminfo();
    const oomKill = readProcNumber("vmstat", "oom_kill");
    const oom =
      oomKill !== null && lastOomKill !== null && oomKill > lastOomKill;
    if (oomKill !== null) lastOomKill = oomKill;
    const load = os.loadavg()[0] ?? 0;
    const cores = os.cpus().length || 1;
    return {
      memAvailableMb: mem.available ?? os.freemem() / MiB,
      load,
      cores,
      swapUsedMb: mem.swapUsed ?? 0,
      oom,
    };
  };
}

interface MemInfo {
  available?: number;
  swapUsed?: number;
}

function procMeminfo(): MemInfo {
  let text: string;
  try {
    text = readFileSync("/proc/meminfo", "utf8");
  } catch {
    return {};
  }
  const values = new Map<string, number>();
  for (const line of text.split("\n")) {
    const match = /^(\w+):\s+(\d+)\s+kB$/.exec(line);
    if (match?.[1] && match[2]) values.set(match[1], Number(match[2]));
  }
  const available = values.get("MemAvailable");
  const total = values.get("SwapTotal");
  const free = values.get("SwapFree");
  const ids = {
    ...(available !== undefined ? { available: available / 1024 } : {}),
    ...(total !== undefined && free !== undefined
      ? { swapUsed: Math.max(0, total - free) / 1024 }
      : {}),
  };
  return ids;
}

function readProcNumber(file: string, field: string): number | null {
  try {
    const text = readFileSync(`/proc/${file}`, "utf8");
    const match = new RegExp(`^${field}\\s+(\\d+)$`, "m").exec(text);
    return match?.[1] ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

/**
 * The host's worker admission (H-88). One instance is shared by every project's
 * scheduler, so the worker count and the host sample are host-wide.
 */
export class WorkerAdmission {
  readonly #probe: () => HostSample;
  readonly #maxWorkers: number;
  readonly #perWorkerMemMb: number;
  readonly #swapGrowthMb: number;
  readonly #stableGrowMs: number;
  readonly #now: () => number;
  readonly #onEvent: (event: AdmissionEvent) => void;
  #workers: number;
  #lastGrowAt: number;
  #lastSwapUsedMb: number | undefined;

  constructor(options: WorkerAdmissionOptions) {
    this.#probe = options.probe;
    const max = Math.floor(options.maxWorkers ?? DEFAULT_MAX_WORKERS);
    // A zero or bad maximum would let nothing ever run, so fall back to the default.
    this.#maxWorkers =
      Number.isSafeInteger(max) && max >= 1 ? max : DEFAULT_MAX_WORKERS;
    const initial = Math.floor(
      options.initialWorkers ?? DEFAULT_INITIAL_WORKERS,
    );
    this.#workers = Math.min(
      this.#maxWorkers,
      Number.isSafeInteger(initial) && initial >= 1
        ? initial
        : DEFAULT_INITIAL_WORKERS,
    );
    const perWorker = options.perWorkerMemMb ?? DEFAULT_PER_WORKER_MEM_MB;
    this.#perWorkerMemMb =
      Number.isFinite(perWorker) && perWorker > 0
        ? perWorker
        : DEFAULT_PER_WORKER_MEM_MB;
    const swapGrowth = options.swapGrowthMb ?? DEFAULT_SWAP_GROWTH_MB;
    this.#swapGrowthMb =
      Number.isFinite(swapGrowth) && swapGrowth > 0
        ? swapGrowth
        : DEFAULT_SWAP_GROWTH_MB;
    const grow = options.stableGrowMs ?? DEFAULT_STABLE_GROW_MS;
    this.#stableGrowMs =
      Number.isFinite(grow) && grow > 0 ? grow : DEFAULT_STABLE_GROW_MS;
    this.#now = options.now ?? Date.now;
    this.#onEvent = options.onEvent ?? (() => {});
    this.#lastGrowAt = this.#now();
  }

  /** How many card workers the host may run right now. Never above `maxWorkers`. */
  get workers(): number {
    return this.#workers;
  }

  get maxWorkers(): number {
    return this.#maxWorkers;
  }

  /**
   * May one more worker start, given `active` already running? A refusal is an event, so
   * a worker held back is visible in the log (H-88).
   */
  admit(active: number): boolean {
    const sample = this.#probe();
    if (!validSample(sample) || !Number.isSafeInteger(active) || active < 0) {
      return this.#deny(sample, active, "invalid host sample");
    }
    // Active swap growth or a recent OOM is the host telling us to back off (H-88).
    // Static historical swap pages with healthy available RAM must not starve workers.
    const swapGrowing =
      this.#lastSwapUsedMb !== undefined &&
      sample.swapUsedMb - this.#lastSwapUsedMb >= this.#swapGrowthMb;
    this.#lastSwapUsedMb = sample.swapUsedMb;
    if (sample.oom || swapGrowing) {
      this.#shrink();
      return this.#deny(sample, active, sample.oom ? "oom" : "swap");
    }
    if (sample.memAvailableMb < this.#perWorkerMemMb * 1.5) {
      return this.#deny(sample, active, "memory");
    }
    if (sample.load >= sample.cores) {
      return this.#deny(sample, active, "load");
    }
    this.#grow();
    if (active >= this.#workers) {
      return this.#deny(sample, active, "worker limit");
    }
    this.#onEvent({
      type: "admission",
      allowed: true,
      workers: this.#workers,
      active,
      memAvailableMb: sample.memAvailableMb,
      load: sample.load,
      cores: sample.cores,
    });
    return true;
  }

  /** A stable hour on a healthy host adds one worker, never past the maximum. */
  #grow(): void {
    if (this.#workers >= this.#maxWorkers) return;
    const now = this.#now();
    if (now - this.#lastGrowAt < this.#stableGrowMs) return;
    this.#workers = Math.min(this.#maxWorkers, this.#workers + 1);
    this.#lastGrowAt = now;
  }

  /** Swap or an OOM kill takes one worker away, down to one, and resets the hour. */
  #shrink(): void {
    this.#workers = Math.max(1, this.#workers - 1);
    this.#lastGrowAt = this.#now();
  }

  #deny(sample: HostSample, active: number, reason: string): false {
    this.#onEvent({
      type: "admission",
      allowed: false,
      reason,
      workers: this.#workers,
      active: Number.isSafeInteger(active) && active >= 0 ? active : 0,
      memAvailableMb: Number.isFinite(sample.memAvailableMb)
        ? sample.memAvailableMb
        : 0,
      load: Number.isFinite(sample.load) ? sample.load : 0,
      cores: sample.cores,
    });
    return false;
  }
}

export function createWorkerAdmission(
  options: WorkerAdmissionOptions,
): WorkerAdmission {
  return new WorkerAdmission(options);
}
