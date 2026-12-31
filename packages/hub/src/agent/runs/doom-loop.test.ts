import { describe, expect, test } from "bun:test";
import {
  DOOM_MAX_CONSECUTIVE_MALFORMED,
  DOOM_STOP_THRESHOLD,
  DOOM_WARN_THRESHOLD,
  DoomLoopTracker,
} from "./doom-loop.ts";

describe("DoomLoopTracker", () => {
  test("warns at threshold and stops after repeated identical calls and results", () => {
    const tracker = new DoomLoopTracker();
    const args = { host: "search-api.torbox.app", path: "/search" };
    const result = '{"status":"error","error":{"code":"blocked_address"}}';

    for (let i = 1; i < DOOM_WARN_THRESHOLD; i++) {
      expect(tracker.recordCall("secret_http_request", args, result).kind).toBe(
        "ok",
      );
    }
    const warned = tracker.recordCall("secret_http_request", args, result);
    expect(warned.kind).toBe("warn");
    if (warned.kind === "warn") {
      expect(warned.tool).toBe("secret_http_request");
    }

    // Key-order independent argument canonicalization still counts toward stop threshold.
    for (let i = DOOM_WARN_THRESHOLD + 1; i < DOOM_STOP_THRESHOLD; i++) {
      expect(
        tracker.recordCall(
          "secret_http_request",
          { path: "/search", host: "search-api.torbox.app" },
          result,
        ).kind,
      ).toBe("ok");
    }
    const stopped = tracker.recordCall("secret_http_request", args, result);
    expect(stopped.kind).toBe("stop");
  });

  test("detects A-B-A-B-A-B alternating cycles", () => {
    const tracker = new DoomLoopTracker();
    const a = () =>
      tracker.recordCall("web_fetch", { url: "https://a.example" }, "404");
    const b = () =>
      tracker.recordCall("web_search", { query: "book" }, "empty");

    expect(a().kind).toBe("ok");
    expect(b().kind).toBe("ok");
    expect(a().kind).toBe("ok");
    expect(b().kind).toBe("ok");
    // 3rd A hits single-call warn, 3rd B triggers cycle warn.
    expect(a().kind).toBe("warn");
    const cycleWarn = b();
    expect(cycleWarn.kind).toBe("warn");
  });

  test("exempts polling tools and resets on user steering", () => {
    const tracker = new DoomLoopTracker();
    for (let i = 0; i < 10; i++) {
      expect(
        tracker.recordCall("task_inspect", { taskId: "tsk_1" }, "running").kind,
      ).toBe("ok");
    }

    expect(tracker.recordCall("web_fetch", { url: "x" }, "err").kind).toBe(
      "ok",
    );
    expect(tracker.recordCall("web_fetch", { url: "x" }, "err").kind).toBe(
      "ok",
    );
    tracker.reset();
    expect(tracker.recordCall("web_fetch", { url: "x" }, "err").kind).toBe(
      "ok",
    );
  });

  test("stops after consecutive all-malformed tool turns", () => {
    const tracker = new DoomLoopTracker();
    for (let i = 1; i < DOOM_MAX_CONSECUTIVE_MALFORMED; i++) {
      expect(tracker.recordTurnMalformed(true).kind).toBe("ok");
    }
    expect(tracker.recordTurnMalformed(true).kind).toBe("stop");
    expect(tracker.recordTurnMalformed(false).kind).toBe("ok");
  });
});
