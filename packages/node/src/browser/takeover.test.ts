/**
 * RD-01: CDP input mapping. The person's normalised coordinates become the page's CSS
 * pixels, a click is a press and a release, the allowlisted keys are key events and text is
 * one `insertText`; a frame is acknowledged before it is handed on. Out-of-range values and
 * unknown keys never reach the session.
 */
import { describe, expect, test } from "bun:test";
import type { TakeoverInput } from "@bokybot/protocol";
import {
  type CdpSession,
  createCdpTakeover,
  pagePoint,
  TakeoverInputError,
} from "./takeover.ts";

type Listener = (params: unknown) => void;

class FakeCdp implements CdpSession {
  readonly sent: { method: string; params?: Record<string, unknown> }[] = [];
  readonly listeners = new Map<string, Set<Listener>>();
  async send(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    this.sent.push({ method, ...(params === undefined ? {} : { params }) });
    return {};
  }
  on(event: string, listener: Listener): void {
    const set = this.listeners.get(event) ?? new Set();
    set.add(listener);
    this.listeners.set(event, set);
  }
  off(event: string, listener: Listener): void {
    this.listeners.get(event)?.delete(listener);
  }
  emit(event: string, params: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) listener(params);
  }
  calls(method: string): Record<string, unknown>[] {
    return this.sent
      .filter((s) => s.method === method)
      .map((s) => s.params ?? {});
  }
}

function driver() {
  const cdp = new FakeCdp();
  const frames: { data: string; width: number; height: number }[] = [];
  const d = createCdpTakeover(cdp, async () => ({ width: 1_000, height: 500 }));
  const start = (): Promise<void> =>
    d.start({ width: 390, height: 844 }, (frame) => frames.push(frame));
  return { cdp, d, frames, start };
}

describe("RD-01 CDP input", () => {
  test("a screencast frame is acked, sized and handed on; stop ends it", async () => {
    const { cdp, d, frames, start } = driver();
    await start();
    const started = cdp.calls("Page.startScreencast")[0];
    expect(started).toMatchObject({
      format: "jpeg",
      quality: 60,
      maxWidth: 390,
      maxHeight: 844,
    });
    cdp.emit("Page.screencastFrame", {
      data: "aGVsbG8=",
      sessionId: 7,
      metadata: { deviceWidth: 390, deviceHeight: 844 },
    });
    expect(cdp.calls("Page.screencastFrameAck")).toEqual([{ sessionId: 7 }]);
    expect(frames).toEqual([{ data: "aGVsbG8=", width: 390, height: 844 }]);
    await d.stop();
    expect(cdp.calls("Page.stopScreencast")).toHaveLength(1);
    cdp.emit("Page.screencastFrame", {
      data: "bGF0ZQ==",
      sessionId: 8,
      metadata: { deviceWidth: 390, deviceHeight: 844 },
    });
    expect(frames).toHaveLength(1);
  });

  test("a click is a press and a release at the page's own pixels, and a wheel is a wheel", async () => {
    // The page measures 1000x500, so half of it is (500, 250), not the phone's own size.
    const cdp = new FakeCdp();
    const d = createCdpTakeover(cdp, async () => ({
      width: 1_000,
      height: 500,
    }));
    await d.start({ width: 390, height: 844 }, () => {});
    await d.dispatch({
      kind: "pointer",
      action: "click",
      x: 5_000,
      y: 5_000,
      button: "left",
    });
    expect(cdp.calls("Input.dispatchMouseEvent")).toEqual([
      {
        type: "mousePressed",
        x: 500,
        y: 250,
        button: "left",
        buttons: 1,
        clickCount: 1,
      },
      {
        type: "mouseReleased",
        x: 500,
        y: 250,
        button: "left",
        buttons: 0,
        clickCount: 1,
      },
    ]);
    await d.dispatch({
      kind: "wheel",
      x: 10_000,
      y: 0,
      deltaX: 0,
      deltaY: 120,
    });
    expect(cdp.calls("Input.dispatchMouseEvent").at(-1)).toMatchObject({
      type: "mouseWheel",
      x: 999,
      y: 0,
      deltaY: 120,
    });
    await d.close();
  });

  test("special keys are key events and text is one insertText", async () => {
    const { cdp, d } = driver();
    await d.start({ width: 390, height: 844 }, () => {});
    await d.dispatch({ kind: "key", key: "Enter", modifiers: ["Shift"] });
    expect(cdp.calls("Input.dispatchKeyEvent")).toEqual([
      {
        type: "keyDown",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
        modifiers: 8,
        text: "\r",
      },
      {
        type: "keyUp",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
        modifiers: 8,
      },
    ]);
    await d.dispatch({ kind: "text", text: "hunter2-SECRET" });
    expect(cdp.calls("Input.insertText")).toEqual([{ text: "hunter2-SECRET" }]);
    await d.close();
  });

  test("an out-of-range point, an unknown key and oversized text never reach CDP", async () => {
    const { cdp, d } = driver();
    await d.start({ width: 390, height: 844 }, () => {});
    const bad: unknown[] = [
      { kind: "pointer", action: "click", x: 20_000, y: 0, button: "left" },
      { kind: "pointer", action: "click", x: -1, y: 0, button: "left" },
      { kind: "pointer", action: "click", x: 1.5, y: 0, button: "left" },
      { kind: "key", key: "F12", modifiers: [] },
      { kind: "text", text: "x".repeat(5_000) },
    ];
    for (const event of bad) {
      await expect(d.dispatch(event as TakeoverInput)).rejects.toBeInstanceOf(
        TakeoverInputError,
      );
    }
    expect(cdp.calls("Input.dispatchMouseEvent")).toEqual([]);
    expect(cdp.calls("Input.dispatchKeyEvent")).toEqual([]);
    expect(cdp.calls("Input.insertText")).toEqual([]);
    await d.close();
  });

  test("normalised points stay inside the page at both edges", () => {
    expect(pagePoint(0, 100)).toBe(0);
    expect(pagePoint(10_000, 100)).toBe(99);
    expect(pagePoint(9_999, 100)).toBe(99);
    expect(pagePoint(-5, 100)).toBe(0);
    expect(pagePoint(5_000, 1)).toBe(0);
  });
});
