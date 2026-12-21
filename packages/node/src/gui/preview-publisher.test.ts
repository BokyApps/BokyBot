import { afterEach, describe, expect, test } from "bun:test";
import { encodePngRgba } from "../a11y/index.ts";
import type { GuiRequest, HelperTransport } from "./helper.ts";
import { ScreenPreviewPublisher } from "./preview-publisher.ts";
import {
  NODE_FEATURE_SCREEN_PREVIEW,
  SCREEN_PREVIEW_MAX_BUFFERED_BYTES,
  type ScreenPreviewFrameParams,
  ScreenPreviewFrameParamsSchema,
  ScreenPreviewStartParamsSchema,
} from "./preview-wire.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function samplePng(val: number): string {
  const png = encodePngRgba(8, 8, new Uint8Array(8 * 8 * 4).fill(val), {
    level: 1,
    rgb: true,
  });
  return Buffer.from(png).toString("base64");
}

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe("preview-wire contracts", () => {
  test("matches Section 5 exact feature name, defaults, and pixel-free invariant", () => {
    expect(NODE_FEATURE_SCREEN_PREVIEW).toBe("screen.preview");
    expect(SCREEN_PREVIEW_MAX_BUFFERED_BYTES).toBe(512 * 1024);

    const start = ScreenPreviewStartParamsSchema.parse({ sessionId: "s1" });
    expect(start).toEqual({
      sessionId: "s1",
      maxFps: 2,
      maxWidth: 960,
      maxBytes: 262_144,
    });

    // Non-frame status carrying data must be rejected by schema.
    const invalid = ScreenPreviewFrameParamsSchema.safeParse({
      sessionId: "s1",
      seq: 1,
      ts: 1000,
      status: "paused_protected",
      data: "AAAA",
    });
    expect(invalid.success).toBe(false);

    // Frame status missing required image fields must also be rejected (protocol checkFrameFields).
    const missingFrameFields = ScreenPreviewFrameParamsSchema.safeParse({
      sessionId: "s1",
      seq: 1,
      ts: 1000,
      status: "frame",
    });
    expect(missingFrameFields.success).toBe(false);
  });
});

describe("ScreenPreviewPublisher", () => {
  test("is strictly demand-driven, suppresses unchanged frames, respects backpressure drop, and stops cleanly", async () => {
    const emitted: ScreenPreviewFrameParams[] = [];
    let backpressured = false;
    let pollCount = 0;
    const responses: Array<Record<string, unknown>> = [
      {
        ok: true,
        status: "frame",
        seq: 1,
        width: 8,
        height: 8,
        png: samplePng(100),
      },
      { ok: true, status: "unchanged", seq: 2 },
      {
        ok: true,
        status: "frame",
        seq: 3,
        width: 8,
        height: 8,
        png: samplePng(200),
      },
      { ok: true, status: "paused_protected", seq: 4 },
      { ok: true, status: "paused_protected", seq: 5 },
      { ok: true, status: "stopped_override", seq: 6 },
    ];

    const transport: HelperTransport = {
      async request(req: GuiRequest) {
        pollCount += 1;
        const next = responses[
          Math.min(pollCount - 1, responses.length - 1)
        ] ?? { ok: true, status: "unchanged", seq: 0 };
        return { id: req.id, ...next };
      },
    };

    const pub = new ScreenPreviewPublisher(
      {
        enabled: true,
        endpoint: "/fake/gui.sock",
        present: true,
        check: () => true,
        transport,
        now: Date.now,
        tickTimeoutMs: 2_000,
        maxBufferedBytes: SCREEN_PREVIEW_MAX_BUFFERED_BYTES,
      },
      {
        notifyFrame(params) {
          if (backpressured) return false;
          emitted.push(params);
          return true;
        },
      },
    );
    cleanups.push(() => pub.close());

    // Zero polls before start()
    await wait(25);
    expect(pollCount).toBe(0);

    // Start at maxFps=5 (200ms interval)
    const started = pub.start({
      sessionId: "sess-1",
      maxFps: 5,
      maxWidth: 960,
      maxBytes: 262_144,
    });
    expect(started).toEqual({ ok: true });
    expect(pub.activeSessionId()).toBe("sess-1");

    // Wait for all 6 scripted ticks (~1.2s at 200ms) -> stops automatically on stopped_override!
    const deadline = Date.now() + 3_000;
    while (pub.activeSessionId() !== undefined && Date.now() < deadline) {
      await wait(25);
    }

    expect(pub.activeSessionId()).toBeUndefined();
    // Tick 1: frame, Tick 2: unchanged (0 emitted), Tick 3: frame,
    // Tick 4: paused_protected (emitted once), Tick 5: paused_protected (deduped),
    // Tick 6: stopped_override (emitted and halts loop).
    expect(emitted.map((e) => e.status)).toEqual([
      "frame",
      "frame",
      "paused_protected",
      "stopped_override",
    ]);
    expect(emitted[0]?.mediaType).toBe("image/png");
    expect(emitted[0]?.data).toBeDefined();
    expect(emitted[2]?.data).toBeUndefined();
    expect(emitted[3]?.data).toBeUndefined();

    // Verify backpressure drops frames without throwing or queuing
    backpressured = true;
    pollCount = 0;
    const started2 = pub.start({
      sessionId: "sess-2",
      maxFps: 5,
      maxWidth: 960,
      maxBytes: 262_144,
    });
    expect(started2).toEqual({ ok: true });
    await wait(60);
    pub.stop({ sessionId: "sess-2", reason: "unwatched" });
    expect(pub.activeSessionId()).toBeUndefined();
    expect(emitted).toHaveLength(4); // Backpressured frame dropped cleanly
  });

  test("refuses start when GUI is disabled and stops immediately on link abort", async () => {
    const transport: HelperTransport = {
      async request(req: GuiRequest) {
        return {
          id: req.id,
          ok: true,
          status: "unchanged",
          seq: 1,
        };
      },
    };
    const disabledPub = new ScreenPreviewPublisher(
      {
        enabled: false,
        endpoint: "/fake/gui.sock",
        present: true,
        check: () => true,
        transport,
        now: Date.now,
        tickTimeoutMs: 1_000,
        maxBufferedBytes: SCREEN_PREVIEW_MAX_BUFFERED_BYTES,
      },
      { notifyFrame: () => true },
    );
    expect(
      disabledPub.start({
        sessionId: "s-off",
        maxFps: 2,
        maxWidth: 960,
        maxBytes: 262_144,
      }),
    ).toEqual({ ok: false });

    const abort = new AbortController();
    const enabledPub = new ScreenPreviewPublisher(
      {
        enabled: true,
        endpoint: "/fake/gui.sock",
        present: true,
        check: () => true,
        transport,
        now: Date.now,
        tickTimeoutMs: 1_000,
        maxBufferedBytes: SCREEN_PREVIEW_MAX_BUFFERED_BYTES,
      },
      { notifyFrame: () => true },
    );
    cleanups.push(() => enabledPub.close());
    expect(
      enabledPub.start(
        { sessionId: "s-live", maxFps: 2, maxWidth: 960, maxBytes: 262_144 },
        abort.signal,
      ),
    ).toEqual({ ok: true });
    expect(enabledPub.activeSessionId()).toBe("s-live");
    abort.abort();
    expect(enabledPub.activeSessionId()).toBeUndefined();
  });

  test("enforces bounded node-side preview lease, supports renewal, and sends preview_stop purge on stop", async () => {
    const ops: string[] = [];
    const transport: HelperTransport = {
      async request(req: GuiRequest) {
        ops.push(req.op);
        if (req.op === "preview_stop") {
          return { id: req.id, ok: true };
        }
        return {
          id: req.id,
          ok: true,
          status: "unchanged",
          seq: 1,
        };
      },
    };
    const pub = new ScreenPreviewPublisher(
      {
        enabled: true,
        endpoint: "/fake/gui.sock",
        present: true,
        check: () => true,
        transport,
        now: Date.now,
        tickTimeoutMs: 1_000,
        maxBufferedBytes: SCREEN_PREVIEW_MAX_BUFFERED_BYTES,
        leaseMs: 60,
      },
      { notifyFrame: () => true },
    );
    cleanups.push(() => pub.close());

    expect(
      pub.start({
        sessionId: "s-lease",
        maxFps: 5,
        maxWidth: 960,
        maxBytes: 262_144,
      }),
    ).toEqual({ ok: true });
    await wait(30);
    // Renew lease for the same session before expiry.
    expect(
      pub.start({
        sessionId: "s-lease",
        maxFps: 5,
        maxWidth: 960,
        maxBytes: 262_144,
      }),
    ).toEqual({ ok: true });
    await wait(35);
    expect(pub.activeSessionId()).toBe("s-lease");

    // Let lease expire without renewal -> auto-stops and emits preview_stop purge.
    await wait(60);
    expect(pub.activeSessionId()).toBeUndefined();
    expect(ops).toContain("preview_frame");
    expect(ops).toContain("preview_stop");
  });
});
