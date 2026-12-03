/**
 * RD-01: the handover flow on the node — the page is handed to the person, frames only flow
 * while they watch, their events reach the page, and Done returns the page (never what they
 * typed). The CDP mapping itself is tested in `takeover.test.ts`; this file drives the flow
 * with a fake page and a fake Hub link.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BrowserHelpId,
  TakeoverInput,
  TakeoverViewport,
  ToolCallId,
} from "@bokybot/protocol";
import {
  createPersonSession,
  INPUT_BURST,
  type PersonLink,
  PersonSessionError,
} from "../person.ts";
import {
  type AskPersonPage,
  askPerson,
  MAX_QUEUED_INPUT,
} from "./ask-person.ts";
import type { TakeoverDriver } from "./takeover.ts";

const CALL = "call_takeover01" as ToolCallId;
const HELP = "bhp_takeover01" as BrowserHelpId;
const SECRET = "hunter2-SECRET";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "boky-rd01-"));
  roots.push(root);
  return root;
}

class FakeDriver implements TakeoverDriver {
  started: TakeoverViewport | undefined;
  stops = 0;
  closes = 0;
  readonly dispatched: TakeoverInput[] = [];
  private sink:
    | ((frame: { data: string; width: number; height: number }) => void)
    | undefined;

  async start(
    viewport: TakeoverViewport,
    onFrame: (frame: { data: string; width: number; height: number }) => void,
  ): Promise<void> {
    this.started = viewport;
    this.sink = onFrame;
  }
  async stop(): Promise<void> {
    this.stops++;
    this.sink = undefined;
  }
  async dispatch(event: TakeoverInput): Promise<void> {
    this.dispatched.push(event);
  }
  async close(): Promise<void> {
    this.closes++;
    this.sink = undefined;
  }
  /** Pushes a frame as Chrome would. */
  frame(data = "aGVsbG8="): void {
    this.sink?.({ data, width: 390, height: 844 });
  }
}

class FakePage implements AskPersonPage {
  text = "Signed in as alice";
  constructor(readonly driver: FakeDriver) {}
  url(): string {
    return "https://example.test/login";
  }
  async title(): Promise<string> {
    return "Sign in";
  }
  async innerText(): Promise<string> {
    return this.text;
  }
  async screenshot(options: { path: string }): Promise<void> {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(options.path, PNG);
  }
  async takeover(): Promise<TakeoverDriver> {
    return this.driver;
  }
}

interface Recorder {
  opened: { callId: string; reason: string; host: string }[];
  frames: {
    callId: string;
    helpId: string;
    seq: number;
    data: string;
    width: number;
    height: number;
  }[];
  closed: { callId: string; helpId: string; outcome: string }[];
  link: PersonLink;
}

function recorder(expiresAt: number): Recorder {
  const out: Recorder = {
    opened: [],
    frames: [],
    closed: [],
    link: {
      open: async (params) => {
        out.opened.push(params);
        return { helpId: HELP, expiresAt };
      },
      frame: (params) => {
        out.frames.push(params);
        return true;
      },
      closed: async (params) => {
        out.closed.push(params);
      },
    },
  };
  return out;
}

async function until(check: () => boolean, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(5);
  }
}

function start(
  page: FakePage,
  person: ReturnType<typeof createPersonSession>,
  expiresAt: number,
  screenshotPath = join(scratch(), "page.png"),
): Promise<Awaited<ReturnType<typeof askPerson>>> {
  return askPerson({
    page,
    person,
    signal: new AbortController().signal,
    screenshotPath,
    expiresAt,
    timeoutMs: 1_000,
  });
}

describe("RD-01 asking a person to drive the page", () => {
  test("a person watches, clicks and types, and Done returns the page as an ordinary read", async () => {
    const expiresAt = Date.now() + 60_000;
    const rec = recorder(expiresAt);
    const person = createPersonSession({ callId: CALL, link: () => rec.link });
    await person.open("a CAPTCHA is in the way", "example.test");
    expect(rec.opened).toEqual([
      {
        callId: CALL,
        reason: "a CAPTCHA is in the way",
        host: "example.test",
      },
    ]);

    const driver = new FakeDriver();
    const page = new FakePage(driver);
    const shot = join(scratch(), "page.png");
    const result = start(page, person, expiresAt, shot);
    // Nothing starts before a person watches: frames only flow while someone looks.
    expect(driver.started).toBeUndefined();
    person.watch(HELP, { width: 390, height: 844 });
    await until(() => driver.started !== undefined);
    expect(driver.started).toEqual({ width: 390, height: 844 });

    driver.frame();
    expect(rec.frames).toHaveLength(1);
    expect(rec.frames[0]?.seq).toBe(0);
    expect(rec.frames[0]?.width).toBe(390);

    person.input(HELP, {
      kind: "pointer",
      action: "click",
      x: 2_500,
      y: 5_000,
      button: "left",
    });
    person.input(HELP, { kind: "key", key: "Enter", modifiers: [] });
    person.input(HELP, { kind: "text", text: SECRET });
    await until(() => driver.dispatched.length === 3);
    expect(driver.dispatched.map((e) => e.kind)).toEqual([
      "pointer",
      "key",
      "text",
    ]);

    person.finish(HELP, "done");
    const done = await result;
    expect(done.ok).toBe(true);
    if (!done.ok) throw new Error("expected the page");
    expect(done.page.url).toBe("https://example.test/login");
    expect(done.page.title).toBe("Sign in");
    expect(done.page.text).toBe("Signed in as alice");
    expect(JSON.stringify(done)).not.toContain(SECRET);

    expect(rec.closed).toEqual([
      { callId: CALL, helpId: HELP, outcome: "done" },
    ]);
    // The end closes the driver, which stops the screencast (`takeover.ts`'s `close`).
    expect(driver.closes).toBe(1);
    // The screenshot was written for the tool result's image upload.
    expect(statSync(shot, { throwIfNoEntry: false })?.size).toBe(PNG.length);
  });

  test("Cancel is the person could not help, and never reads the page", async () => {
    const expiresAt = Date.now() + 60_000;
    const rec = recorder(expiresAt);
    const person = createPersonSession({ callId: CALL, link: () => rec.link });
    await person.open("a 2FA code", "example.test");
    const driver = new FakeDriver();
    const page = new FakePage(driver);
    const result = start(page, person, expiresAt);
    person.watch(HELP, { width: 390, height: 844 });
    await until(() => driver.started !== undefined);
    person.finish(HELP, "cancel");
    const done = await result;
    expect(done).toEqual({ ok: false, reason: "cancelled" });
    expect(rec.closed).toEqual([
      { callId: CALL, helpId: HELP, outcome: "cancel" },
    ]);
  });

  test("the node's own ten minutes end the wait when the Hub has not", async () => {
    const rec = recorder(Date.now() + 25);
    const person = createPersonSession({ callId: CALL, link: () => rec.link });
    await person.open("a login", "example.test");
    const driver = new FakeDriver();
    const done = await start(new FakePage(driver), person, Date.now() + 25);
    expect(done).toEqual({ ok: false, reason: "expired" });
    expect(rec.closed[0]?.outcome).toBe("expired");
  });

  test("watching stops when the viewer leaves, and frames stop with it", async () => {
    const expiresAt = Date.now() + 60_000;
    const rec = recorder(expiresAt);
    const person = createPersonSession({ callId: CALL, link: () => rec.link });
    await person.open("a CAPTCHA", "example.test");
    const driver = new FakeDriver();
    const result = start(new FakePage(driver), person, expiresAt);
    person.watch(HELP, { width: 390, height: 844 });
    await until(() => driver.started !== undefined);
    person.unwatch(HELP);
    await until(() => driver.stops > 0);
    const before = rec.frames.length;
    driver.frame();
    expect(rec.frames).toHaveLength(before);
    person.finish(HELP, "cancel");
    await result;
  });

  test("an event that is not the session's, or arrives while nobody watches, is refused", async () => {
    const rec = recorder(Date.now() + 60_000);
    const person = createPersonSession({ callId: CALL, link: () => rec.link });
    await person.open("a CAPTCHA", "example.test");
    expect(() => person.input(HELP, { kind: "text", text: "hello" })).toThrow(
      "nobody is watching",
    );
    person.watch(HELP, { width: 390, height: 844 });
    expect(() =>
      person.input("bhp_someoneelse" as BrowserHelpId, {
        kind: "text",
        text: "hello",
      }),
    ).toThrow("no person session");
  });

  test("coordinates outside the page, an unknown key and oversized text are refused before CDP", async () => {
    const rec = recorder(Date.now() + 60_000);
    const person = createPersonSession({ callId: CALL, link: () => rec.link });
    await person.open("a CAPTCHA", "example.test");
    person.watch(HELP, { width: 390, height: 844 });
    for (const event of [
      { kind: "pointer", action: "click", x: 20_000, y: 0, button: "left" },
      { kind: "pointer", action: "click", x: 0.5, y: 0, button: "left" },
      { kind: "key", key: "F12", modifiers: [] },
      { kind: "text", text: "x".repeat(5_000) },
      { kind: "wheel", x: 0, y: 0, deltaX: 0, deltaY: 9_999 },
      { kind: "press", key: "Enter" },
    ]) {
      expect(() => person.input(HELP, event)).toThrow();
    }
  });

  describe("Sol's review of #503: nothing outlives the session", () => {
    /** A page whose CDP driver opens only when the test says so. */
    class LatePage extends FakePage {
      release!: () => void;
      override takeover(): Promise<TakeoverDriver> {
        return new Promise((resolve) => {
          this.release = () => resolve(this.driver);
        });
      }
    }

    test("a driver that opens after the viewer left never starts a screencast", async () => {
      const expiresAt = Date.now() + 60_000;
      const rec = recorder(expiresAt);
      const person = createPersonSession({
        callId: CALL,
        link: () => rec.link,
      });
      await person.open("a CAPTCHA", "example.test");
      const driver = new FakeDriver();
      const page = new LatePage(driver);
      const result = start(page, person, expiresAt);
      person.watch(HELP, { width: 390, height: 844 });
      await until(() => page.release !== undefined);
      person.unwatch(HELP);
      page.release();
      await Bun.sleep(20);
      expect(driver.started).toBeUndefined();
      person.finish(HELP, "cancel");
      await result;
      expect(driver.started).toBeUndefined();
      expect(driver.closes).toBe(1);
    });

    test("a driver that opens after the end is closed, and the tool still returns", async () => {
      const expiresAt = Date.now() + 60_000;
      const rec = recorder(expiresAt);
      const person = createPersonSession({
        callId: CALL,
        link: () => rec.link,
      });
      await person.open("a CAPTCHA", "example.test");
      const driver = new FakeDriver();
      const page = new LatePage(driver);
      const result = start(page, person, expiresAt);
      person.watch(HELP, { width: 390, height: 844 });
      await until(() => page.release !== undefined);
      person.finish(HELP, "cancel");
      // The CDP session never opens in time: the tool returns after one action timeout.
      expect(await result).toEqual({ ok: false, reason: "cancelled" });
      page.release();
      await until(() => driver.closes === 1);
      expect(driver.started).toBeUndefined();
    });

    test("a burst against a slow page is bounded, and what is queued at Done is dropped", async () => {
      const expiresAt = Date.now() + 60_000;
      const rec = recorder(expiresAt);
      const person = createPersonSession({
        callId: CALL,
        link: () => rec.link,
      });
      await person.open("a CAPTCHA", "example.test");
      let open!: () => void;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      class SlowDriver extends FakeDriver {
        override async dispatch(event: TakeoverInput): Promise<void> {
          this.dispatched.push(event);
          await gate;
        }
      }
      const driver = new SlowDriver();
      const result = start(new FakePage(driver), person, expiresAt);
      person.watch(HELP, { width: 390, height: 844 });
      await until(() => driver.started !== undefined);
      for (let i = 0; i < MAX_QUEUED_INPUT * 3; i++) {
        person.input(HELP, { kind: "key", key: "Tab", modifiers: [] });
      }
      await until(() => driver.dispatched.length === 1);
      person.finish(HELP, "done");
      await result;
      open();
      await Bun.sleep(20);
      // Only the event already at CDP when Done came went through.
      expect(driver.dispatched).toHaveLength(1);
    });
  });

  test("the node refuses input faster than a person types, whatever the Hub sends", async () => {
    const rec = recorder(Date.now() + 60_000);
    let clock = 1_000_000;
    const person = createPersonSession({
      callId: CALL,
      link: () => rec.link,
      now: () => clock,
    });
    await person.open("a CAPTCHA", "example.test");
    person.watch(HELP, { width: 390, height: 844 });
    for (let i = 0; i < INPUT_BURST; i++) {
      person.input(HELP, { kind: "key", key: "Tab", modifiers: [] });
    }
    let refused: unknown;
    try {
      person.input(HELP, { kind: "key", key: "Tab", modifiers: [] });
    } catch (e) {
      refused = e;
    }
    expect(refused).toBeInstanceOf(PersonSessionError);
    expect((refused as PersonSessionError).code).toBe("too_fast");
    // A second later a person's pace is accepted again.
    clock += 1_000;
    expect(() =>
      person.input(HELP, { kind: "key", key: "Tab", modifiers: [] }),
    ).not.toThrow();
  });
});
