/**
 * Live-testing fix 1 (+ Sol round 1 for the failure path): what the account panel's
 * "Sign out" does to the page.
 *
 * The old boot handler re-decided the phase, leaving the authenticated app mounted and
 * clickable while `logout` was in flight. These tests pin the contract: the live client
 * closes and the phase leaves `"app"` in the same click, the reload waits for a *finished*
 * sign-out — and a call that fails or is refused never reloads (the HttpOnly session would
 * still be valid, and the reload would boot straight back into the authenticated app);
 * instead the page is told, offered the same call again, and a retry that succeeds
 * reloads.
 */
import { describe, expect, test } from "bun:test";
import { type LivePhase, signOutNow } from "./sign-out.ts";

type Phase =
  | { kind: "loading" }
  | { kind: "signin" }
  | { kind: "app"; client?: { close(): unknown } };

/** Flushes the handler's promise chain without a timer. */
const flush = async () => {
  await null;
  await null;
  await null;
};

/**
 * The pieces the handler drives, recorded: what phases it left behind, when it reloaded,
 * and every retry it offered after a sign-out that didn't finish.
 */
function page() {
  const closed: string[] = [];
  const left: Phase[] = [];
  const reloads: number[] = [];
  const offered: (((() => void) | undefined)[] | undefined)[] = [];
  const handler = (phase: Phase) =>
    signOutNow<Phase>({
      now: () => phase,
      leave: (next) => void left.push(next),
      exit: { kind: "signin" },
      failed: (retry) => void offered.push([retry]),
      cleared: () => void offered.push(undefined),
      reload: () => void reloads.push(reloads.length + 1),
    });
  const app = () =>
    ({
      kind: "app",
      client: { close: () => void closed.push("close") },
    }) as Phase;
  return { closed, left, reloads, offered, handler, app };
}

describe("the boot sign-out handler (live-testing fix 1, Sol round 1)", () => {
  test("an app phase closes its client, leaves at once, and reloads only after the Hub finishes", async () => {
    const p = page();
    const handler = p.handler(p.app());

    let answer: () => void = () => {};
    const pending = new Promise<void>((resolve) => {
      answer = resolve;
    });
    handler(pending, () => Promise.resolve({ ok: true }));

    // The kick is synchronous: closed, off the app phase, no click can follow, and no
    // reload has happened while the Hub is still answering.
    expect(p.closed).toEqual(["close"]);
    expect(p.left).toEqual([{ kind: "signin" }]);
    expect(p.reloads).toEqual([]);

    // The Hub finishes the sign-out: the reload lands exactly once.
    answer();
    await flush();
    expect(p.reloads).toEqual([1]);
    expect(p.offered).toEqual([undefined]);
  });

  test("with no pending call (the session is already gone) the reload lands at once", async () => {
    const p = page();
    const handler = p.handler(p.app());

    handler();
    expect(p.closed).toEqual(["close"]);
    await flush();
    expect(p.reloads).toEqual([1]);
    expect(p.offered).toEqual([undefined]);
  });

  test("a rejected sign-out never reloads: the page is warned and offered the same call again", async () => {
    const p = page();
    const handler = p.handler(p.app());

    let refused = true;
    const attempt = () =>
      refused
        ? Promise.reject(new Error("hub unreachable"))
        : Promise.resolve({ ok: true });
    handler(attempt(), attempt);

    await flush();
    // No reload: the HttpOnly session may still be valid.
    expect(p.reloads).toEqual([]);
    expect(p.offered).toHaveLength(1);
    const retry = p.offered[0]?.[0];
    expect(typeof retry).toBe("function");

    // Try again, and this time the Hub finishes: the reload lands.
    refused = false;
    retry?.();
    await flush();
    expect(p.reloads).toEqual([1]);
  });

  test("a sign-out the Hub refuses ({ ok: false }) never reloads; a refused retry keeps the warning", async () => {
    const p = page();
    const handler = p.handler(p.app());

    const attempt = () => Promise.resolve({ ok: false, code: "http_500" });
    handler(attempt(), attempt);

    await flush();
    expect(p.reloads).toEqual([]);
    expect(p.offered).toHaveLength(1);
    const retry = p.offered[0]?.[0];
    expect(typeof retry).toBe("function");

    // The retry is refused the same way: still no reload, and a fresh Try again.
    retry?.();
    await flush();
    expect(p.reloads).toEqual([]);
    expect(p.offered).toHaveLength(2);
    expect(typeof p.offered[1]?.[0]).toBe("function");
  });

  test("a refused retry that then succeeds reloads", async () => {
    const p = page();
    const handler = p.handler(p.app());

    let answers = 0;
    const attempt = () => {
      answers++;
      return answers === 1
        ? Promise.resolve({ ok: false, code: "http_503" })
        : Promise.resolve({ ok: true });
    };
    handler(attempt(), attempt);
    await flush();
    expect(p.reloads).toEqual([]);

    p.offered[0]?.[0]?.();
    await flush();
    expect(p.reloads).toEqual([1]);
  });

  test("a `signed_out` refusal means the session is gone, so it reloads", async () => {
    const p = page();
    const handler = p.handler(p.app());

    handler(Promise.resolve({ ok: false, code: "signed_out" }), () =>
      Promise.resolve({ ok: true }),
    );
    await flush();
    expect(p.reloads).toEqual([1]);
  });

  test("an answer that says nothing shaped counts as finished and reloads", async () => {
    const p = page();
    const handler = p.handler(p.app());

    handler(Promise.resolve(undefined), () => Promise.resolve(undefined));
    await flush();
    expect(p.reloads).toEqual([1]);
  });

  test("a phase with no live client is not closed, and the page still leaves", async () => {
    const p = page();
    const handler = p.handler({ kind: "app" });

    handler();
    await flush();
    expect(p.reloads).toEqual([1]);
  });

  test("a failure with no retry to offer says so, and never invents one", async () => {
    const p = page();
    const handler = p.handler(p.app());

    handler(Promise.reject(new Error("hub unreachable")));
    await flush();
    expect(p.reloads).toEqual([]);
    expect(p.offered).toEqual([[undefined]]);
  });

  test("a client.close() throw still leaves the app and finishes sign-out", async () => {
    const p = page();
    const handler = p.handler({
      kind: "app",
      client: {
        close: () => {
          throw new Error("socket already broken");
        },
      },
    });

    handler(Promise.resolve({ ok: true }));
    expect(p.left).toEqual([{ kind: "signin" }]);
    await flush();
    expect(p.reloads).toEqual([1]);
  });

  test("a double-invoked retry runs only one request and reloads at most once", async () => {
    const p = page();
    const handler = p.handler(p.app());

    let calls = 0;
    const attempt = () => {
      calls++;
      return calls === 1
        ? Promise.resolve({ ok: false, code: "http_503" })
        : Promise.resolve({ ok: true });
    };
    handler(attempt(), attempt);
    await flush();
    expect(calls).toBe(1);

    const retry = p.offered[0]?.[0];
    retry?.();
    retry?.();
    await flush();
    expect(calls).toBe(2);
    expect(p.reloads).toEqual([1]);
  });

  test("a bare onSignedOut() while logout-everywhere is in flight does not reload early and abort it", async () => {
    const p = page();
    const handler = p.handler(p.app());

    let resolveLogout: (value: { ok: boolean }) => void = () => {};
    const inFlight = new Promise<{ ok: boolean }>((resolve) => {
      resolveLogout = resolve;
    });
    handler(inFlight, () => Promise.resolve({ ok: true }));

    // A concurrent refresh seeing signed_out calls handler() with no pending promise.
    handler();
    await flush();
    expect(p.reloads).toEqual([]);

    // Once the in-flight logout-everywhere settles, the reload fires once.
    resolveLogout({ ok: true });
    await flush();
    expect(p.reloads).toEqual([1]);
  });
});

describe("LivePhase's structural contract", () => {
  test("boot's phase shape fits without casts: a HubClient is a closable client", () => {
    const phase: LivePhase = {
      kind: "app",
      client: {
        close: () => {
          // A HubClient's `close()` is everything the handler calls.
        },
      },
    };
    expect(phase.kind).toBe("app");
  });
});
