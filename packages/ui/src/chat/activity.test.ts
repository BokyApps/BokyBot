import { describe, expect, test } from "bun:test";
import { fixtures as f } from "@bokybot/protocol/testing";
import { avatarState, dominantState, runErrorHint } from "./activity.ts";

/**
 * RF-16: the activity edges `chat-view.test.tsx` leaves unpinned — an ask that outranks
 * a run still going, and the provider error code that names the same fix as an HTTP 401.
 */
describe("what a conversation is doing (U-12, F1)", () => {
  test("a card waiting on the user outranks a run that is still going", () => {
    const asking = avatarState({
      run: { ...f.run, status: "running" },
      steps: [],
      streaming: true,
      asking: true,
      seen: false,
    });
    expect(asking).toBe("review");
  });

  test("dominantState ranks active asks and work above errors, done, and idle", () => {
    expect(dominantState([])).toBe("idle");
    expect(dominantState(["idle", "done"])).toBe("done");
    expect(dominantState(["done", "error"])).toBe("error");
    expect(dominantState(["error", "listening"])).toBe("listening");
    expect(dominantState(["listening", "thinking"])).toBe("thinking");
    expect(dominantState(["thinking", "talking"])).toBe("talking");
    expect(dominantState(["talking", "working"])).toBe("working");
    expect(dominantState(["working", "review"])).toBe("review");
  });

  test("a provider that reports a bad key by code gets the same fix as an HTTP 401", () => {
    expect(
      runErrorHint({ code: "bad_key", message: "the key was rejected" }),
    ).toBe("Check the provider key in Settings > Brains.");
    // The word "key" alone in a message is not that code (INV-21: the text is untrusted).
    expect(
      runErrorHint({ code: "provider_error", message: "the key was rejected" }),
    ).toBeUndefined();
    expect(
      runErrorHint({ code: "runtime_unavailable", message: "no folder" }),
    ).toContain("Settings → Brains");
    expect(
      runErrorHint({ code: "device_offline", message: "offline" }),
    ).toContain("Settings → Devices");
    expect(runErrorHint({ code: "empty_answer", message: "blank" })).toContain(
      "Retry",
    );
    expect(runErrorHint({ code: "timeout", message: "timed out" })).toContain(
      "Retry",
    );
  });
});
