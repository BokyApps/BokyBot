/**
 * U-34: the Settings section. The held secrets come from the store (the `secret.quarantined`
 * events), the places from `secret.sources`; Keep needs a recent sign-in, and "Allow again"
 * forgets a place without touching any value. The client's calls are stubbed: what is
 * checked is what each click sends and what the user sees after.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createStore, type HubClient } from "@bokybot/client";
import { HubProvider } from "@bokybot/client/react";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  ErrorCode,
  RpcError,
  SecretSourceId,
  type SecretSourceRecord,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import type { AuthApi } from "../settings/auth-api.ts";
import {
  KEEP_REAUTH_REASON,
  type QuarantineClient,
  QuarantinePanel,
  QuarantineSection,
  useQuarantineActions,
} from "./QuarantinePanel.tsx";
import { QUARANTINE_NOT_TAKEN } from "./quarantine.ts";

withDom();
afterEach(() => rtl.cleanup());

const NOW = f.quarantine.createdAt + 60_000;

const place: SecretSourceRecord = {
  id: SecretSourceId.parse("src_place0001"),
  source: { kind: "url", url: "https://example.com/setup" },
  foundAt: NOW - 3 * 60 * 60_000,
};

/** A store holding `f.quarantine` as its event delivered it, and a client stub around it. */
function setup(calls: Partial<QuarantineClient> = {}, withApi = true) {
  const store = createStore();
  store.applyEvents([
    {
      seq: 1,
      ts: NOW,
      type: "secret.quarantined",
      data: { quarantine: f.quarantine },
    },
  ]);
  const sent: [string, unknown][] = [];
  const client = {
    store,
    connection: { state: "live" },
    subscribeConnection: () => () => {},
    connect: async () => {},
    close: async () => {},
    botList: async () => ({ bots: [f.boss] }),
    secretSources: async () => ({ sources: [place] }),
    secretForgetSource: async (sourceId: string) => {
      sent.push(["forget", sourceId]);
      return { forgotten: true };
    },
    secretKeep: async (input: unknown) => {
      sent.push(["keep", input]);
      return { status: "kept" as const };
    },
    secretDiscard: async (id: string) => {
      sent.push(["discard", id]);
      return { status: "discarded" as const };
    },
    ...calls,
  } as unknown as HubClient;
  let reauths = 0;
  const api = {
    passkeysAvailable: false,
    reauth: async () => {
      reauths++;
      return { ok: true };
    },
  } as unknown as AuthApi;
  const view = rtl.render(
    <HubProvider client={client}>
      <QuarantineSection
        client={client}
        {...(withApi ? { api } : {})}
        now={NOW}
      />
    </HubProvider>,
  );
  const q = rtl.within(view.container);
  const act = (fn: () => void) => rtl.act(async () => fn());
  return {
    view,
    q,
    sent,
    reauths: () => reauths,
    click: (name: string | RegExp) =>
      act(() => rtl.fireEvent.click(q.getByRole("button", { name }))),
    fillKeep: async () => {
      await act(() =>
        rtl.fireEvent.click(q.getByRole("button", { name: "Keep…" })),
      );
      await act(() =>
        rtl.fireEvent.change(q.getByLabelText("Where it may be sent"), {
          target: { value: "http" },
        }),
      );
      await act(() =>
        rtl.fireEvent.input(q.getByLabelText(/^Host/), {
          target: { value: "api.example.com" },
        }),
      );
    },
  };
}

async function until<T>(check: () => T | null | undefined, what: string) {
  const deadline = Date.now() + 1000;
  for (;;) {
    const v = check();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await rtl.act(() => new Promise((r) => setTimeout(r, 5)));
  }
}

describe("U-34: the Settings list of held secrets and places", () => {
  test("lists the held secret from the event stream and the places from secret.sources", async () => {
    const s = setup();
    await until(() => s.q.queryByText(/example\.com\/setup/), "the place");
    const text = s.view.container.textContent ?? "";
    expect(text).toContain("API key: OpenAI-style key");
    expect(text).toContain("Found 3 h ago at https://example.com/setup");
    // Heuristic detection: the list never claims to be complete.
    expect(text).toContain("not a promise that nothing got through");
  });

  test("a waiting card names the bot whose run found the hold (review #4)", async () => {
    const s = setup();
    await until(
      () => s.q.queryByText(/Boss's run held back a secret/),
      "the bot name",
    );
    expect(s.view.container.textContent).toContain(
      "Boss's run held back a secret",
    );
  });

  test("Allow again forgets the place, and only the place", async () => {
    const s = setup();
    await until(() => s.q.queryByText(/example\.com\/setup/), "the place");
    await s.click("Allow again");
    await until(() => s.q.queryByText(/Allowed again/), "the confirmation");
    expect(s.sent).toEqual([["forget", place.id]]);
    expect(s.q.queryByText(/example\.com\/setup/)).toBeNull();
    // The held secret is still there to decide on.
    expect(s.q.getByRole("button", { name: "Discard" })).toBeTruthy();
  });

  test("Keep needs a step-up: confirm it's you, then the same Keep is sent once more", async () => {
    let tries = 0;
    const s = setup({
      secretKeep: async (input) => {
        s.sent.push(["keep", input]);
        tries++;
        if (tries === 1)
          throw new RpcError(ErrorCode.ReauthRequired, "reauth required");
        return { status: "kept" };
      },
    });
    await s.fillKeep();
    await s.click("Keep it");
    await until(() => s.q.queryByText(KEEP_REAUTH_REASON), "the step-up");
    await rtl.act(async () => {
      rtl.fireEvent.input(s.q.getByLabelText("Password"), {
        target: { value: "hunter2" },
      });
    });
    await s.click("Confirm");
    await until(() => s.q.queryByText("Held secrets"), "the list again");
    expect(s.reauths()).toBe(1);
    const keep = {
      quarantineId: f.quarantine.id,
      use: { kind: "http", host: "api.example.com" },
      label: f.quarantine.label,
    };
    expect(s.sent).toEqual([
      ["keep", keep],
      ["keep", keep],
    ]);
  });

  test("without a signed-in session there is no step-up: the card says so", async () => {
    const s = setup(
      {
        secretKeep: async () => {
          throw new RpcError(ErrorCode.ReauthRequired, "reauth required");
        },
      },
      false,
    );
    await s.fillKeep();
    await s.click("Keep it");
    const alert = await until(() => s.q.queryByRole("alert"), "the error");
    expect(alert.textContent).toContain("Sign in with your account");
  });

  test("a Discard the Hub didn't take says nothing was applied", async () => {
    const s = setup({
      secretDiscard: async () => ({ status: "expired" }),
    });
    await s.click("Discard");
    const alert = await until(() => s.q.queryByRole("alert"), "the error");
    expect(alert.textContent).toBe(QUARANTINE_NOT_TAKEN);
  });

  test("a Keep pressed after the hold expired is refused without a Hub call or a step-up (review #1)", async () => {
    let clock = NOW;
    const calls: unknown[] = [];
    const client = {
      secretKeep: async (input: unknown) => {
        calls.push(input);
        return { status: "kept" as const };
      },
    } as unknown as QuarantineClient;
    const { result } = rtl.renderHook(() =>
      useQuarantineActions(client, true, () => clock),
    );
    // Live when it was drawn (NOW < expiresAt); by the press the clock has passed it,
    // as an idle tab's would. The Hub must not be asked, so no step-up is spent.
    const hold = { ...f.quarantine, expiresAt: NOW + 1_000 };
    clock = hold.expiresAt;
    await rtl.act(async () =>
      result.current.keep(hold, hold.label, {
        kind: "http",
        host: "api.example.com",
      }),
    );
    expect(calls).toEqual([]);
    expect(result.current.stepUp).toBeUndefined();
    expect(result.current.error).toEqual({
      id: hold.id,
      message: QUARANTINE_NOT_TAKEN,
    });
  });
});

describe("U-34: the panel, presentational", () => {
  test("empty states read as such, and loading places say so", () => {
    const view = rtl.render(<QuarantinePanel quarantines={[]} now={NOW} />);
    const text = view.container.textContent ?? "";
    expect(text).toContain("Nothing is held right now.");
    expect(text).toContain("Loading…");
  });

  test("a resolved hold is history and is not listed; a waiting one is (review #3)", () => {
    const kept = { ...f.quarantine, status: "kept" as const, resolvedAt: NOW };
    const view = rtl.render(
      <QuarantinePanel quarantines={[kept, f.quarantine]} now={NOW} />,
    );
    const text = view.container.textContent ?? "";
    expect(text).toContain("API key: OpenAI-style key");
    expect(text).not.toContain("Kept.");
  });

  test("renders one-tap Save to Vault and Dismiss all when multiple holds are pending", () => {
    const q2 = {
      ...f.quarantine,
      id: "q_second0002" as typeof f.quarantine.id,
      label: "token",
      placeholder: "[secret held: token, q_second0002]",
    };
    const saved: string[] = [];
    let dismissedAll = 0;
    const view = rtl.render(
      <QuarantinePanel
        quarantines={[f.quarantine, q2]}
        now={NOW}
        onSaveToVault={(q) => saved.push(q.id)}
        onDiscard={() => {}}
        onDiscardAll={() => {
          dismissedAll++;
        }}
      />,
    );
    const q = rtl.within(view.container);
    rtl.fireEvent.click(
      q.getAllByRole("button", { name: "Save to Vault" })[0] as HTMLElement,
    );
    rtl.fireEvent.click(q.getByRole("button", { name: "Dismiss all (2)" }));
    expect(saved).toEqual([f.quarantine.id]);
    expect(dismissedAll).toBe(1);
  });
});
