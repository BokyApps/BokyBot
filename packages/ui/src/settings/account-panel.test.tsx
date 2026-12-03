/**
 * Live-testing fix 1: the account panel's sign-out buttons.
 *
 * The owner's report: clicking "Sign out" left the authenticated app interactive for
 * another click or two while `logout` finished. These tests pin the new contract — the
 * buttons disable on the first click, the sign-out call goes out exactly once, and the
 * page is told at once, handed the call still in flight.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { useState } from "react";
import { AccountPanel } from "./AccountPanel.tsx";
import type { AuthResult } from "./auth-api";
import { authApi } from "./auth-api";
import { useSignOutCoordinator } from "./use-sign-out.ts";

withDom();

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

/** The routes a signed-in panel asks for, with the sign-out routes replaced per test. */
function apiWith(routes: Record<string, () => Response | Promise<Response>>) {
  const calls: string[] = [];
  const api = authApi({
    fetch: async (input: string) => {
      const path = String(input);
      calls.push(path);
      const route = routes[path];
      return route ? route() : json({});
    },
  });
  return { api, calls };
}

const signedIn = {
  "/api/auth/state": () =>
    json({
      claimed: true,
      signedIn: true,
      loginName: "sarel",
      role: "owner",
    }),
  "/api/auth/passkeys": () => json({ passkeys: [] }),
};

const settle = () => rtl.act(async () => {});

/** What the panel told the page: the pending call and the retry it was handed, in order. */
function recorder() {
  const events: {
    pending: PromiseLike<unknown> | undefined;
    retry: (() => PromiseLike<unknown>) | undefined;
  }[] = [];
  return {
    events,
    onSignedOut: (
      pending?: PromiseLike<unknown>,
      retry?: () => PromiseLike<unknown>,
    ) => void events.push({ pending, retry }),
  };
}

afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

describe("the account panel's sign-out (live-testing fix 1)", () => {
  test("clicking Sign out disables both buttons at once, before the Hub answers anything", async () => {
    let answer: (() => void) | undefined;
    const { api, calls } = apiWith({
      ...signedIn,
      "/api/auth/logout": () =>
        new Promise<Response>((resolve) => {
          answer = () => resolve(json({}));
        }),
    });
    const seen = recorder();
    const view = rtl.render(
      <AccountPanel api={api} onSignedOut={seen.onSignedOut} />,
    );
    const q = rtl.within(view.container);
    await settle();

    const out = q.getByRole("button", {
      name: "Sign out",
    }) as HTMLButtonElement;
    const everywhere = q.getByRole("button", {
      name: "Sign out everywhere",
    }) as HTMLButtonElement;
    rtl.fireEvent.click(out);

    // Synchronous: no Hub answer has come, and neither button can be clicked again.
    expect(out.disabled).toBe(true);
    expect(everywhere.disabled).toBe(true);
    expect(calls.filter((c) => c === "/api/auth/logout")).toHaveLength(1);
    // The page was told at once, handed the logout call still in flight — and the same
    // call again, as the retry a sign-out that never finishes will need.
    expect(seen.events).toHaveLength(1);
    expect(seen.events[0]?.pending).toBeInstanceOf(Promise);
    expect(typeof seen.events[0]?.retry).toBe("function");

    // A second click on the disabled button starts nothing.
    rtl.fireEvent.click(out);
    expect(calls.filter((c) => c === "/api/auth/logout")).toHaveLength(1);

    // The Hub answering changes nothing: the page was already kicked out.
    await rtl.act(async () => {
      answer?.();
      await Bun.sleep(1);
    });
    expect(calls.filter((c) => c === "/api/auth/logout")).toHaveLength(1);
    expect(seen.events).toHaveLength(1);
  });

  test("Sign out everywhere is one call, and disables Sign out with it", async () => {
    let answer: (() => void) | undefined;
    const { api, calls } = apiWith({
      ...signedIn,
      "/api/auth/logout-everywhere": () =>
        new Promise<Response>((resolve) => {
          answer = () => resolve(json({}));
        }),
    });
    const seen = recorder();
    const view = rtl.render(
      <AccountPanel api={api} onSignedOut={seen.onSignedOut} />,
    );
    const q = rtl.within(view.container);
    await settle();

    const out = q.getByRole("button", {
      name: "Sign out",
    }) as HTMLButtonElement;
    const everywhere = q.getByRole("button", {
      name: "Sign out everywhere",
    }) as HTMLButtonElement;
    rtl.fireEvent.click(everywhere);

    expect(everywhere.disabled).toBe(true);
    expect(out.disabled).toBe(true);
    expect(
      calls.filter((c) => c === "/api/auth/logout-everywhere"),
    ).toHaveLength(1);
    expect(seen.events).toHaveLength(1);
    expect(seen.events[0]?.pending).toBeInstanceOf(Promise);

    await rtl.act(async () => {
      answer?.();
      await Bun.sleep(1);
    });
    expect(seen.events).toHaveLength(1);
  });

  test("a rejected sign-out still told the page at once, and handed back the same call to retry", async () => {
    let unreachable = true;
    const { api, calls } = apiWith({
      ...signedIn,
      "/api/auth/logout": () => {
        if (unreachable) throw new Error("hub unreachable");
        return json({});
      },
    });
    const seen = recorder();
    const view = rtl.render(
      <AccountPanel api={api} onSignedOut={seen.onSignedOut} />,
    );
    const q = rtl.within(view.container);
    await settle();

    rtl.fireEvent.click(q.getByRole("button", { name: "Sign out" }));
    expect(seen.events).toHaveLength(1);
    // The failed call is observed, not an unhandled crash, and a retry came with it.
    await expect(
      seen.events[0]?.pending as Promise<AuthResult>,
    ).rejects.toThrow("hub unreachable");
    expect(calls.filter((c) => c === "/api/auth/logout")).toHaveLength(1);
    expect(
      (q.getByRole("button", { name: "Sign out" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(typeof seen.events[0]?.retry).toBe("function");

    // Try again (Sol round 1): the same call goes out, and this time the Hub answers.
    unreachable = false;
    await seen.events[0]?.retry?.();
    expect(calls.filter((c) => c === "/api/auth/logout")).toHaveLength(2);
    await expect(
      seen.events[0]?.pending as Promise<AuthResult>,
    ).rejects.toThrow("hub unreachable");
  });

  test("a sign-out the Hub refuses ({ ok: false }) is handed back to retry the same way", async () => {
    let down = true;
    const { api, calls } = apiWith({
      ...signedIn,
      "/api/auth/logout": () =>
        down ? json({ error: "http_503" }, 503) : json({}),
    });
    const seen = recorder();
    const view = rtl.render(
      <AccountPanel api={api} onSignedOut={seen.onSignedOut} />,
    );
    const q = rtl.within(view.container);
    await settle();

    rtl.fireEvent.click(q.getByRole("button", { name: "Sign out" }));
    expect(seen.events).toHaveLength(1);
    const answer = (await seen.events[0]?.pending) as {
      ok: false;
      code: string;
    };
    expect(answer.ok).toBe(false);
    expect(answer.code).toBe("http_503");
    expect(typeof seen.events[0]?.retry).toBe("function");

    down = false;
    const retried = (await seen.events[0]?.retry?.()) as AuthResult;
    expect(calls.filter((c) => c === "/api/auth/logout")).toHaveLength(2);
    expect(retried.ok).toBe(true);
    expect(
      (q.getByRole("button", { name: "Sign out" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  test("a password change, which already signed out every session, tells the page with no pending call", async () => {
    const { api, calls } = apiWith({
      ...signedIn,
      "/api/auth/password": () => json({}),
    });
    const seen = recorder();
    const view = rtl.render(
      <AccountPanel api={api} onSignedOut={seen.onSignedOut} />,
    );
    const q = rtl.within(view.container);
    await settle();

    rtl.fireEvent.change(q.getByLabelText("Current password"), {
      target: { value: "correct horse battery staple" },
    });
    rtl.fireEvent.change(q.getByLabelText("New password"), {
      target: { value: "another correct horse" },
    });
    await rtl.act(async () => {
      rtl.fireEvent.submit(
        q.getByLabelText("Current password").closest("form") as HTMLFormElement,
      );
    });

    expect(calls).toContain("/api/auth/password");
    expect(seen.events).toHaveLength(1);
    expect(seen.events[0]?.pending).toBeUndefined();
  });

  test("useSignOutCoordinator preserves sign-out guards across React renders and blocks a stale render's bare onSignedOut() while logoutEverywhere is in flight", async () => {
    let answer: (() => void) | undefined;
    const { api } = apiWith({
      ...signedIn,
      "/api/auth/logout-everywhere": () =>
        new Promise<Response>((resolve) => {
          answer = () => resolve(json({}));
        }),
    });

    type Phase =
      | { kind: "signin" }
      | { kind: "app"; client: { close(): void } };

    const closed: string[] = [];
    const reloads: number[] = [];
    const captured: ReturnType<typeof useSignOutCoordinator<Phase>>[] = [];

    function Host({
      generation,
      clientName,
    }: {
      generation: number;
      clientName: string;
    }) {
      const [phase, setPhase] = useState<Phase>(() => ({
        kind: "app",
        client: { close: () => void closed.push(clientName) },
      }));
      const currentPhase: Phase =
        phase.kind === "app"
          ? {
              kind: "app",
              client: { close: () => void closed.push(clientName) },
            }
          : phase;

      const onSignedOut = useSignOutCoordinator<Phase>({
        phase: currentPhase,
        leave: setPhase,
        exit: { kind: "signin" },
        failed: () => {},
        cleared: () => {},
        reload: () => void reloads.push(reloads.length + 1),
      });
      captured.push(onSignedOut);

      return currentPhase.kind === "app" ? (
        <div data-gen={generation}>
          <AccountPanel api={api} onSignedOut={onSignedOut} />
        </div>
      ) : (
        <div data-testid="signed-out">signin</div>
      );
    }

    const view = rtl.render(<Host generation={1} clientName="render-1" />);
    await settle();
    const staleRenderCallback = captured[0];
    expect(typeof staleRenderCallback).toBe("function");

    // Re-render into generation 2 with a fresh client phase: the same coordinator survives.
    view.rerender(<Host generation={2} clientName="render-2" />);
    await settle();
    const latestRenderCallback = captured[captured.length - 1];
    expect(latestRenderCallback).toBe(staleRenderCallback);

    // Click "Sign out everywhere" on generation 2: closes render-2's client and awaits Hub.
    const q = rtl.within(view.container);
    rtl.fireEvent.click(q.getByRole("button", { name: "Sign out everywhere" }));
    expect(closed).toEqual(["render-2"]);
    expect(reloads).toEqual([]);
    expect(q.getByTestId("signed-out").textContent).toBe("signin");

    // While logout-everywhere is in flight, a stale render's bare onSignedOut() must be blocked.
    await rtl.act(async () => {
      staleRenderCallback?.();
      await Bun.sleep(1);
    });
    expect(reloads).toEqual([]);

    // Once logout-everywhere resolves, the reload fires exactly once.
    await rtl.act(async () => {
      answer?.();
      await Bun.sleep(1);
    });
    expect(reloads).toEqual([1]);

    // Any subsequent stale bare callback after completion cannot double-reload.
    await rtl.act(async () => {
      staleRenderCallback?.();
      await Bun.sleep(1);
    });
    expect(reloads).toEqual([1]);
  });
});
