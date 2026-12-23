import { describe, expect, test } from "bun:test";
import {
  clampMonotonicPercent,
  clampMonotonicPhase,
  createBuildProgressTracker,
  createPullProgressTracker,
  DEFAULT_STALL_THRESHOLD_MS,
  inferLegacyProgress,
  parseByteSize,
  resolveUpdateProgress,
  sanitizeProgressLine,
} from "./progress.ts";

describe("update progress helpers", () => {
  test("sanitizeProgressLine strips ANSI escapes, nested spoof chars, and redacts all credential forms", () => {
    const raw =
      '\u001b[32mPulling\u001b[0m https://alice:supersecret@ghcr.io/boky/hub?token=abc123def&sig=xyz999 BOKY_TOKEN=my_boky_tok DB_PASSWORD="quoted-pass" https://pat_only_tok@github.com/a/b.git Basic dXNlcjpwYXNzMTIz X-API-Key: key_99999 AKIAIOSFODNN7EXAMPLE glpat-abcdefghijklm \uFE0E\u200B\uFE0E';
    const cleaned = sanitizeProgressLine(raw, 400);
    expect(cleaned).not.toBeNull();
    for (const secret of [
      "supersecret",
      "abc123def",
      "xyz999",
      "my_boky_tok",
      "quoted-pass",
      "pat_only_tok",
      "dXNlcjpwYXNzMTIz",
      "key_99999",
      "AKIAIOSFODNN7EXAMPLE",
      "glpat-abcdefghijklm",
      "\u001b",
      "\uFE0E\uFE0E",
    ]) {
      expect(cleaned).not.toContain(secret);
    }
    expect(cleaned).toContain("https://[redacted]@ghcr.io/boky/hub");
    expect(cleaned).toContain("BOKY_TOKEN=[redacted]");
    expect(cleaned).toContain("DB_PASSWORD=[redacted]");
    expect(cleaned).toContain("Basic [redacted]");
  });

  test("clampMonotonicPhase never regresses backwards and resolveUpdateProgress caps non-updated at 99%", () => {
    expect(clampMonotonicPhase("check", "transfer")).toBe("transfer");
    expect(clampMonotonicPhase("restart", "transfer")).toBe("restart");
    expect(clampMonotonicPhase("snapshot", "verify")).toBe("verify");

    const start = 1_791_000_000_000;
    const capped = resolveUpdateProgress({
      state: "applying",
      now: start + 5_000,
      hostPercent: 100,
      hostPhase: "snapshot",
      prevPercent: 80,
      prevPhase: "restart",
      startedAt: start,
      updatedAt: start + 4_000,
    });
    expect(capped?.percent).toBe(99);
    expect(capped?.phase).toBe("restart");
  });

  test("clampMonotonicPercent never moves backwards and clamps to 0..100", () => {
    expect(clampMonotonicPercent(-10, 0)).toBe(0);
    expect(clampMonotonicPercent(24.6, 0)).toBe(25);
    expect(clampMonotonicPercent(18, 25)).toBe(25);
    expect(clampMonotonicPercent(Number.NaN, 42)).toBe(42);
    expect(clampMonotonicPercent(140, 42)).toBe(100);
    expect(clampMonotonicPercent(80, 100)).toBe(100);
  });

  test("parseByteSize parses binary and decimal units accurately", () => {
    expect(parseByteSize("512B")).toBe(512);
    expect(parseByteSize("10kB")).toBe(10_000);
    expect(parseByteSize("10KiB")).toBe(10_240);
    expect(parseByteSize("12.5MiB")).toBeCloseTo(12.5 * 1_048_576, 2);
    expect(parseByteSize("2GB")).toBe(2_000_000_000);
    expect(parseByteSize("invalid")).toBeNull();
  });

  test("Docker pull parser emits monotonic 14..80% ticks across layers, bytes, and extraction", () => {
    const tracker = createPullProgressTracker();
    const lines = [
      "sha-abc1234: Pulling from bokyapps/bokybot",
      "a1b2c3d4e5f6: Pulling fs layer",
      "b2c3d4e5f6a1: Pulling fs layer",
      "c3d4e5f6a1b2: Pulling fs layer",
      "a1b2c3d4e5f6: Downloading [===>      ]  10.0MB/40.0MB",
      "a1b2c3d4e5f6: Downloading [========> ]  30.0MB/40.0MB",
      "a1b2c3d4e5f6: Verifying Checksum",
      "a1b2c3d4e5f6: Download complete",
      "b2c3d4e5f6a1: Already exists",
      "a1b2c3d4e5f6: Extracting  [=====>    ]  20.0MB/40.0MB",
      "a1b2c3d4e5f6: Pull complete",
      "c3d4e5f6a1b2: Downloading [========> ]  50.0MB/60.0MB",
      "c3d4e5f6a1b2: Pull complete",
      "Digest: sha256:0123456789abcdef0123456789abcdef",
      "Status: Downloaded newer image for ghcr.io/bokyapps/bokybot:sha-abc1234",
    ];

    const percents: number[] = [];
    const details: string[] = [];
    for (const line of lines) {
      const sample = tracker.feed(line);
      if (sample) {
        percents.push(sample.percent);
        details.push(sample.detail);
        expect(sample.phase).toBe("transfer");
        expect(sample.percent).toBeGreaterThanOrEqual(14);
        expect(sample.percent).toBeLessThanOrEqual(80);
      }
    }

    expect(percents.length).toBeGreaterThan(8);
    // Monotonic non-decreasing check
    for (let i = 1; i < percents.length; i += 1) {
      expect(percents[i] ?? -1).toBeGreaterThanOrEqual(percents[i - 1] ?? 0);
    }
    expect(percents[0] ?? 100).toBeLessThan(25);
    expect(percents.at(-1) ?? 0).toBeGreaterThanOrEqual(75);
    expect(
      details.some((d) => /Pulling image · layer \d+\/3 \(\d+%\)/.test(d)),
    ).toBe(true);
    expect(details.some((d) => d.startsWith("Extracting image · layer"))).toBe(
      true,
    );
  });

  test("Podman pull parser tracks Copying blob, byte ratios, config, and manifest monotonically", () => {
    const tracker = createPullProgressTracker();
    const lines = [
      "Trying to pull ghcr.io/bokyapps/bokybot:sha-abc1234...",
      "Getting image source signatures",
      "Copying blob sha256:111111111111 [==>       ] 10.0MiB / 50.0MiB",
      "Copying blob sha256:111111111111 [========> ] 45.0MiB / 50.0MiB",
      "Copying blob sha256:111111111111 done | ",
      "Copying blob sha256:222222222222 done | ",
      "Copying blob sha256:333333333333 done | ",
      "Copying blob sha256:444444444444 done | ",
      "Copying config sha256:555555555555 done | ",
      "Writing manifest to image destination",
    ];

    const samples = lines
      .map((l) => tracker.feed(l))
      .filter((s): s is NonNullable<typeof s> => s !== null);

    expect(samples.length).toBe(lines.length);
    for (let i = 1; i < samples.length; i += 1) {
      expect(samples[i]?.percent ?? -1).toBeGreaterThanOrEqual(
        samples[i - 1]?.percent ?? 0,
      );
    }
    expect(samples[0]?.percent).toBe(15);
    // First blob done shouldn't jump immediately to 75%+ because minExpected floor = 6
    expect(samples[4]?.percent ?? 100).toBeLessThan(40);
    expect(samples.at(-2)?.detail).toContain("copying config");
    expect(samples.at(-1)?.percent).toBe(78);
    expect(samples.at(-1)?.detail).toContain("writing manifest");
  });

  test("Local build parser handles git clone, BuildKit stages, Podman STEP m/n, and BokyBot phases monotonically", () => {
    const tracker = createBuildProgressTracker();
    const lines = [
      "Receiving objects:  20% (50/250)",
      "Receiving objects:  80% (200/250)",
      "Resolving deltas:   50% (25/50)",
      "#4 [build 1/10] FROM docker.io/oven/bun:1.4.2-slim",
      "[boky-build] phase: deps",
      "STEP 3/14: RUN bun install --frozen-lockfile",
      "Installed 442 packages",
      "[boky-build] phase: nodes",
      "Built bokybot-node-linux-x64",
      "Built bokybot-node-linux-arm64",
      "Built bokybot-node-windows-x64.exe",
      "Built bokybot-node-darwin-arm64",
      "[boky-build] phase: bundle",
      "vite v6.0.0 building for production...",
      "✓ built in 2.41s",
      "#18 [runtime 2/6] RUN apk upgrade",
      "[boky-build] phase: runtime",
      "#21 [runtime 5/6] COPY --from=build /out/ /",
      "STEP 1/14: noisy out-of-order lower step must not go backwards",
      "COMMIT localhost/bokybot-hub:abc1234",
    ];

    const samples = lines
      .map((l) => tracker.feed(l))
      .filter((s): s is NonNullable<typeof s> => s !== null);

    expect(samples.length).toBeGreaterThan(12);
    for (let i = 1; i < samples.length; i += 1) {
      const pct = samples[i]?.percent ?? -1;
      expect(pct).toBeGreaterThanOrEqual(samples[i - 1]?.percent ?? 0);
      expect(pct).toBeGreaterThanOrEqual(14);
      expect(pct).toBeLessThanOrEqual(80);
    }
    expect(samples[0]?.detail).toBe("Downloading source · 20%");
    expect(
      samples.some((s) => s.detail.includes("compiling node binaries (4/6)")),
    ).toBe(true);
    expect(
      samples.some((s) => s.detail.includes("bundling web UI & Hub")),
    ).toBe(true);
    expect(samples.at(-1)?.percent).toBe(78);
  });

  test("inferLegacyProgress maps coarse older host-updater messages cleanly", () => {
    let pct = 0;
    const steps: Array<
      ["applying" | "restarting" | "updated", string, string]
    > = [
      ["applying", "Checking latest commit on main...", "check"],
      ["applying", "Checking for prebuilt image (abc1234)...", "transfer"],
      [
        "applying",
        "Building (1/4): installing dependencies (abc1234)",
        "transfer",
      ],
      [
        "applying",
        "Building (2/4): compiling device node binaries (abc1234)",
        "transfer",
      ],
      [
        "applying",
        "Building (3/4): bundling web UI & Hub (abc1234)",
        "transfer",
      ],
      [
        "applying",
        "Building (4/4): assembling runtime image (abc1234)",
        "transfer",
      ],
      [
        "applying",
        "Running pre-flight migration check (abc1234)...",
        "restart",
      ],
      ["restarting", "Restarting BokyBot (abc1234)...", "restart"],
      ["updated", "Updated to main@abc1234 in 2m 10s.", "verify"],
    ];

    for (const [state, msg, expectedPhase] of steps) {
      const sample = inferLegacyProgress(state, msg, pct);
      expect(sample.phase).toBe(expectedPhase as typeof sample.phase);
      expect(sample.percent).toBeGreaterThanOrEqual(pct);
      pct = sample.percent;
    }
    expect(pct).toBe(100);
  });

  test("resolveUpdateProgress detects stalled heartbeats, computes ETA, and suppresses ETA when stalled", () => {
    const start = 1_791_000_000_000;
    const active = resolveUpdateProgress({
      state: "applying",
      now: start + 25_000,
      hostPercent: 50,
      hostPhase: "transfer",
      hostDetail: "Pulling image · layer 3/6 (52%)",
      startedAt: start,
      updatedAt: start + 20_000,
      prevPercent: 40,
      stallThresholdMs: DEFAULT_STALL_THRESHOLD_MS,
    });
    expect(active).not.toBeNull();
    expect(active?.percent).toBe(50);
    expect(active?.stalled).toBeUndefined();
    expect(active?.etaSeconds).toBe(20);

    // Monotonic clamp when a stale/lower percent arrives
    const clamped = resolveUpdateProgress({
      state: "applying",
      now: start + 30_000,
      hostPercent: 32,
      hostPhase: "transfer",
      hostDetail: "Pulling image · layer 2/6",
      startedAt: start,
      updatedAt: start + 28_000,
      prevPercent: 50,
    });
    expect(clamped?.percent).toBe(50);

    // Stalled when heartbeat is older than stallThresholdMs
    const stalled = resolveUpdateProgress({
      state: "applying",
      now: start + 20_000 + DEFAULT_STALL_THRESHOLD_MS,
      hostPercent: 50,
      hostPhase: "transfer",
      hostDetail: "Pulling image · layer 3/6 (52%)",
      startedAt: start,
      updatedAt: start + 20_000,
      prevPercent: 50,
      stallThresholdMs: DEFAULT_STALL_THRESHOLD_MS,
    });
    expect(stalled?.stalled).toBe(true);
    expect(stalled?.etaSeconds).toBeUndefined();

    // Updated state is always 100%, never stalled
    const done = resolveUpdateProgress({
      state: "updated",
      now: start + 500_000,
      hostPercent: 95,
      hostPhase: "restart",
      hostDetail: "Updated!",
      startedAt: start,
      updatedAt: start + 20_000,
      prevPercent: 95,
    });
    expect(done?.percent).toBe(100);
    expect(done?.phase).toBe("verify");
    expect(done?.stalled).toBeUndefined();

    // Non-active states return null progress
    expect(resolveUpdateProgress({ state: "idle", now: start })).toBeNull();
    expect(resolveUpdateProgress({ state: "failed", now: start })).toBeNull();
  });
});
