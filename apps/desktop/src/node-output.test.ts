import { describe, expect, test } from "bun:test";
import type { JoinPrompt } from "./join-output.ts";
import {
  NODE_OUTPUT_EVENT,
  NODE_OUTPUT_GLOBAL,
  watchLocalJoinPrompt,
} from "./node-output.ts";

const FINGERPRINT = `sha256:${"ab".repeat(32)}`;
const OUTPUT = [
  "",
  "To add this device to Home, open this link in a browser where you're signed in:",
  "",
  "  https://hub.example/device#code=BDFG-HJKL",
  "",
  "When asked, type this check code (it proves you're looking at this device):",
  "",
  "  0123-4567",
  "",
  `This device's key:  ${FINGERPRINT}`,
  "",
  "Waiting for approval...",
  "",
].join("\n");

/** What `sidecar::node_output_script` does in the page, minus the eval. */
function deliver(target: EventTarget, text: unknown) {
  (target as unknown as Record<string, unknown>)[NODE_OUTPUT_GLOBAL] = text;
  target.dispatchEvent(new CustomEvent(NODE_OUTPUT_EVENT, { detail: text }));
}

function watch(target: EventTarget) {
  const seen: JoinPrompt[] = [];
  const stop = watchLocalJoinPrompt(target, (p) => seen.push(p));
  return { seen, stop };
}

describe("watchLocalJoinPrompt", () => {
  test("a prompt the shell delivered before the page subscribed is still found", () => {
    const page = new EventTarget();
    deliver(page, OUTPUT);
    const { seen } = watch(page);
    expect(seen.map((p) => p.userCode)).toEqual(["BDFG-HJKL"]);
  });

  test("a prompt delivered after subscribing arrives through the event", () => {
    const page = new EventTarget();
    const { seen } = watch(page);
    expect(seen).toEqual([]);
    deliver(page, "Joining...\n");
    expect(seen).toEqual([]);
    deliver(page, OUTPUT);
    expect(seen.map((p) => p.checkCode)).toEqual(["0123-4567"]);
  });

  test("a non-text or oversized delivery is ignored, not thrown on", () => {
    const page = new EventTarget();
    const { seen } = watch(page);
    deliver(page, { userCode: "BDFG-HJKL" });
    deliver(page, `${OUTPUT}${"x".repeat(64 * 1024)}`);
    expect(seen).toEqual([]);
  });

  test("a plain browser page, where the shell never delivers, sees nothing", () => {
    const { seen } = watch(new EventTarget());
    expect(seen).toEqual([]);
  });

  test("after unsubscribing, later deliveries are ignored", () => {
    const page = new EventTarget();
    const { seen, stop } = watch(page);
    stop();
    deliver(page, OUTPUT);
    expect(seen).toEqual([]);
  });
});
