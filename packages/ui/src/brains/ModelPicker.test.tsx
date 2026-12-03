/**
 * The model picker (BUG-01). A provider can list hundreds of models (Nous lists 422), so a long
 * list makes the model control itself searchable (D-04, after BUG-06's separate filter box did
 * nothing visible), and every control gets an explicit accessible name (BUG-08). These tests drive the real controls, not a helper.
 */
import { afterEach, describe, expect, jest, test } from "bun:test";
import type { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type {
  ModelReasoning,
  ProviderView,
  ReasoningEffort,
} from "@bokybot/protocol";
import { ModelPicker, type ModelPickerClient } from "./ModelPicker.tsx";

withDom();

const never = () => new Promise<never>(() => {});

const provider = (models: readonly string[]): ProviderView => ({
  id: "prv_0123456789ab" as ProviderView["id"],
  scope: "user",
  kind: "openai-compatible",
  name: "Nous",
  baseUrl: "https://inference.example/v1",
  auth: "api_key",
  models: [...models],
  enabled: true,
  createdAt: 1_791_000_000_000,
  mine: true,
  hasKey: true,
});

/** A picker opened on one provider whose models are already listed. */
function render(models: readonly string[], model?: string) {
  const list = provider(models);
  const view = rtl.render(
    <ModelPicker
      // The list is already here (as `provider.list` leaves it), so no call resolves behind
      // the test and there is no state update to wrap in act.
      client={{ providerList: never, providerTest: never }}
      initialProviders={[list]}
      defaultProviderId={list.id}
      {...(model === undefined
        ? {}
        : { value: { providerId: list.id, model } })}
      onChange={() => {}}
    />,
  );
  return rtl.within(view.container);
}

describe("the model picker", () => {
  afterEach(() => rtl.cleanup());

  test("OB-96 a picked model carries no trust label, free or unknown", () => {
    for (const id of [
      "poolside/laguna-s-2.1:free",
      "mystery-1",
      "openai/gpt-5",
    ]) {
      const q = render([id], id);
      expect((q.getByLabelText("Model") as HTMLSelectElement).value).toBe(id);
      expect(q.queryByText(/Trusted|Untrusted|does not know/)).toBeNull();
    }
  });

  test("a short list is a plain picker, with no separate filter box", () => {
    const q = render(["openai/gpt-5", "openai/gpt-5-mini"]);
    expect(q.getByLabelText("Provider").tagName).toBe("SELECT");
    expect(q.getByLabelText("Model").tagName).toBe("SELECT");
    expect(q.queryByLabelText("Filter models")).toBeNull();
  });

  /** A Nous-sized list (BUG-06) with one model worth finding. */
  const long = () => {
    const models = Array.from({ length: 422 }, (_, i) => `model-${i}`);
    models[300] = "poolside/laguna-s-2.1:free";
    return models;
  };
  const options = (q: ReturnType<typeof render>) => {
    const list = q.queryByRole("listbox");
    return list === null
      ? []
      : rtl
          .within(list)
          .queryAllByRole("option")
          .map((o) => o.textContent);
  };

  test("a long list is one searchable control that filters by typing", () => {
    const picked: unknown[] = [];
    const list = provider(long());
    const view = rtl.render(
      <ModelPicker
        client={{ providerList: never, providerTest: never }}
        initialProviders={[list]}
        defaultProviderId={list.id}
        onChange={(m) => picked.push(m)}
      />,
    );
    const q = rtl.within(view.container);
    const field = q.getByLabelText("Model") as HTMLInputElement;
    expect(field.getAttribute("role")).toBe("combobox");
    expect(q.queryByLabelText("Filter models")).toBeNull();
    // Opening it offers every model, not just the first 256 (BUG-06).
    rtl.fireEvent.click(field);
    expect(options(q)).toHaveLength(422);
    rtl.fireEvent.change(field, { target: { value: "LAGUNA" } });
    expect(options(q)).toEqual(["poolside/laguna-s-2.1:free"]);
    rtl.fireEvent.click(rtl.within(q.getByRole("listbox")).getByRole("option"));
    expect(picked).toEqual([
      { providerId: list.id, model: "poolside/laguna-s-2.1:free" },
    ]);
    expect(field.value).toBe("poolside/laguna-s-2.1:free");
    expect(q.queryByRole("listbox")).toBeNull();
  });

  test("the searchable list is driven by the keyboard, and Enter never submits the form", () => {
    const picked: unknown[] = [];
    const list = provider(long());
    let submitted = 0;
    const view = rtl.render(
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submitted += 1;
        }}
      >
        <ModelPicker
          client={{ providerList: never, providerTest: never }}
          initialProviders={[list]}
          defaultProviderId={list.id}
          onChange={(m) => picked.push(m)}
        />
      </form>,
    );
    const q = rtl.within(view.container);
    const field = q.getByLabelText("Model") as HTMLInputElement;
    rtl.fireEvent.change(field, { target: { value: "model-1" } });
    // model-1, model-10…model-19, model-100…: the second match is model-10.
    rtl.fireEvent.keyDown(field, { key: "ArrowDown" });
    expect(field.getAttribute("aria-activedescendant")).toBe(
      rtl.within(q.getByRole("listbox")).getAllByRole("option")[1]?.id ?? "",
    );
    expect(rtl.fireEvent.keyDown(field, { key: "Enter" })).toBe(false);
    expect(picked).toEqual([{ providerId: list.id, model: "model-10" }]);
    expect(submitted).toBe(0);
    // Escape drops a half-typed search and keeps the choice.
    rtl.fireEvent.change(field, { target: { value: "zzz" } });
    expect(q.getByText("No models match.")).toBeTruthy();
    rtl.fireEvent.keyDown(field, { key: "Escape" });
    expect(field.value).toBe("model-10");
    expect(q.queryByRole("listbox")).toBeNull();
  });

  test("text that names no model is never chosen", () => {
    const picked: unknown[] = [];
    const list = provider(long());
    const view = rtl.render(
      <ModelPicker
        client={{ providerList: never, providerTest: never }}
        initialProviders={[list]}
        defaultProviderId={list.id}
        value={{ providerId: list.id, model: "model-5" }}
        onChange={(m) => picked.push(m)}
      />,
    );
    const field = rtl
      .within(view.container)
      .getByLabelText("Model") as HTMLInputElement;
    rtl.fireEvent.change(field, { target: { value: "not-a-model" } });
    expect(rtl.fireEvent.keyDown(field, { key: "Enter" })).toBe(false);
    rtl.fireEvent.blur(field);
    expect(field.value).toBe("model-5");
    expect(picked).toEqual([]);
  });

  test("the models a listing fetched are kept when the provider list arrives first", async () => {
    // The Hub runs one provider test per user at a time (H-16): a second call while the
    // first is running is refused. The picker must not make one, and must not drop the
    // first call's answer, or the model select stays empty and disabled (U-10).
    const list = provider([]);
    let tests = 0;
    const client: Pick<HubClient, "providerList" | "providerTest"> = {
      // A fresh copy each time, as the Hub's answer comes over the wire: the picker's
      // provider changes identity, and the listing must survive that.
      providerList: async () => ({ providers: [{ ...list }] }),
      providerTest: async () => {
        tests += 1;
        if (tests > 1) throw new Error("a provider test is already running");
        // The Hub's test reaches the provider, so it answers after the list does.
        await new Promise((r) => setTimeout(r, 20));
        return { ok: true, models: ["openai/gpt-5"] };
      },
    };
    const view = rtl.render(
      <ModelPicker
        client={client}
        initialProviders={[list]}
        defaultProviderId={list.id}
        onChange={() => {}}
      />,
    );
    const q = rtl.within(view.container);
    await rtl.waitFor(() => {
      const select = q.getByLabelText("Model") as HTMLSelectElement;
      expect(Array.from(select.options).map((o) => o.value)).toContain(
        "openai/gpt-5",
      );
    });
    expect(tests).toBe(1);
  });

  test("the models a listing fetched are kept when the provider list arrives after it", async () => {
    // The Hub's provider list is a database read and its test is a call to the provider,
    // so the list can come back last. A list that overwrites the fetched models leaves
    // the model select empty, and the picker must not ask again (the Hub runs one
    // provider test per user at a time), so the models would be lost for good (U-10).
    const list = provider([]);
    let listed = 0;
    const client: Pick<HubClient, "providerList" | "providerTest"> = {
      providerList: async () => {
        await new Promise((r) => setTimeout(r, 40));
        listed += 1;
        return { providers: [{ ...list }] };
      },
      providerTest: async () => {
        await new Promise((r) => setTimeout(r, 5));
        return { ok: true, models: ["openai/gpt-5"] };
      },
    };
    const view = rtl.render(
      <ModelPicker
        client={client}
        initialProviders={[list]}
        defaultProviderId={list.id}
        onChange={() => {}}
      />,
    );
    const q = rtl.within(view.container);
    const models = () =>
      Array.from((q.getByLabelText("Model") as HTMLSelectElement).options).map(
        (o) => o.value,
      );
    // The listing's answer comes first.
    await rtl.waitFor(() => expect(models()).toContain("openai/gpt-5"));
    // Then the provider list arrives, with the models it had before the listing.
    await rtl.waitFor(() => expect(listed).toBe(1));
    await rtl.act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(models()).toContain("openai/gpt-5");
  });

  test("a refused listing is tried again, and the models it gets are kept", async () => {
    const list = provider([]);
    let tests = 0;
    const client: Pick<HubClient, "providerList" | "providerTest"> = {
      providerList: async () => ({ providers: [list] }),
      providerTest: async () => {
        tests += 1;
        // The Hub refuses a test while another one is running (H-16).
        if (tests === 1) throw new Error("a provider test is already running");
        return { ok: true, models: ["openai/gpt-5"] };
      },
    };
    const view = rtl.render(
      <ModelPicker
        client={client}
        initialProviders={[list]}
        defaultProviderId={list.id}
        onChange={() => {}}
      />,
    );
    const q = rtl.within(view.container);
    await rtl.waitFor(
      () => {
        const select = q.getByLabelText("Model") as HTMLSelectElement;
        expect(Array.from(select.options).map((o) => o.value)).toContain(
          "openai/gpt-5",
        );
      },
      // The picker waits a moment before it tries again.
      { timeout: 5000 },
    );
    expect(tests).toBeGreaterThan(1);
  });
});

describe("D-09 reasoning effort picker", () => {
  afterEach(() => rtl.cleanup());
  // DF-21: the levels are the Hub's, per model, on the provider it lists.
  const LUNA = {
    levels: ["none", "minimal", "low", "medium", "high", "xhigh"],
    default: "medium",
  } satisfies ModelReasoning;
  const pick = (
    model: string,
    reasoning?: ModelReasoning,
    saved?: ReasoningEffort,
  ) => {
    const p = {
      ...provider([model]),
      ...(reasoning ? { reasoning: { [model]: reasoning } } : {}),
    };
    const changes: unknown[] = [];
    const view = rtl.render(
      <ModelPicker
        client={{ providerList: never, providerTest: never }}
        initialProviders={[p]}
        value={{ providerId: p.id, model }}
        onChange={() => {}}
        reasoningEffort={saved}
        onReasoningChange={(effort) => changes.push(effort)}
      />,
    );
    const q = rtl.within(view.container);
    const select = q.getByLabelText("Reasoning effort") as HTMLSelectElement;
    return {
      q,
      select,
      changes,
      values: Array.from(select.options, (o) => o.value),
      labels: Array.from(select.options, (o) => o.textContent),
    };
  };
  test("DF-21 the control offers exactly the model's levels plus Hub default, named as the provider names them, its default marked", () => {
    const { select, values, labels, changes } = pick("gpt-6-luna", LUNA);
    expect(select.disabled).toBe(false);
    expect(select.value).toBe("");
    expect(values).toEqual(["", ...LUNA.levels]);
    expect(labels).toEqual([
      "Hub default",
      "none",
      "minimal",
      "low",
      "medium (model default)",
      "high",
      "xhigh",
    ]);
    rtl.fireEvent.change(select, { target: { value: "xhigh" } });
    rtl.fireEvent.change(select, { target: { value: "" } });
    expect(changes).toEqual(["xhigh", null]);
  });
  test("DF-21 a saved level the model doesn't take is kept and said to be unavailable here", () => {
    const { q, select, changes } = pick(
      "grok-3-mini",
      { levels: ["low", "high"] },
      "max",
    );
    expect(select.value).toBe("");
    expect(
      q.getByText(/The saved effort \(max\) is not available on this model/),
    ).toBeTruthy();
    expect(changes).toEqual([]);
  });
  test("DF-21 the levels a listing fetched come with its models, so a just-connected provider shows them", async () => {
    const list = provider([]);
    const client: Pick<HubClient, "providerList" | "providerTest"> = {
      providerList: async () => ({ providers: [{ ...list }] }),
      providerTest: async () => ({
        ok: true,
        models: ["gpt-6-luna"],
        reasoning: { "gpt-6-luna": LUNA },
      }),
    };
    const view = rtl.render(
      <ModelPicker
        client={client}
        initialProviders={[list]}
        value={{ providerId: list.id, model: "gpt-6-luna" }}
        onChange={() => {}}
        onReasoningChange={() => {}}
      />,
    );
    const q = rtl.within(view.container);
    await rtl.waitFor(() => {
      const select = q.getByLabelText("Reasoning effort") as HTMLSelectElement;
      expect(Array.from(select.options, (o) => o.value)).toEqual([
        "",
        ...LUNA.levels,
      ]);
    });
  });
  test("DF-21 a fresh listing with no capabilities removes stale levels from the picker", async () => {
    const p = { ...provider([]), reasoning: { "gpt-6-luna": LUNA } };
    const view = rtl.render(
      <ModelPicker
        client={{
          providerList: never,
          providerTest: async () => ({ ok: true, models: ["gpt-6-luna"] }),
        }}
        initialProviders={[p]}
        value={{ providerId: p.id, model: "gpt-6-luna" }}
        reasoningEffort="max"
        onReasoningChange={() => {}}
        onChange={() => {}}
      />,
    );
    const q = rtl.within(view.container);
    await rtl.waitFor(() => {
      const select = q.getByLabelText("Reasoning effort") as HTMLSelectElement;
      expect(select.disabled).toBe(true);
      expect(Array.from(select.options, (o) => o.value)).toEqual([""]);
      expect(
        q.getByText(/The saved effort \(max\) is not available on this model/),
      ).toBeTruthy();
    });
  });

  test("a model the Hub gives no levels disables the picker and explains why", () => {
    const { q, select, values } = pick("gpt-4o");
    expect(select.disabled).toBe(true);
    expect(values).toEqual([""]);
    expect(
      q.getByText("This provider/model has no supported effort setting."),
    ).toBeTruthy();
  });
});

describe("DF-56 provider reads recover", () => {
  afterEach(() => rtl.cleanup());

  for (const recovery of ["reconnect", "Retry", "provider-models-changed"]) {
    test(`a failed provider read recovers on ${recovery} and clears its error`, async () => {
      let reads = 0;
      let notify = () => {};
      let connection: HubClient["connection"] = {
        state: "reconnecting",
        attempt: 0,
        retryAt: undefined,
        error: undefined,
        user: undefined,
        headSeq: undefined,
        hubKeyMismatch: undefined,
      };
      const client: ModelPickerClient = {
        providerList: async () => {
          if (++reads === 1) throw new Error("not connected in time");
          return { providers: [provider(["gpt-5"])] };
        },
        providerTest: never,
        get connection() {
          return connection;
        },
        subscribeConnection: (listener) => {
          notify = listener;
          return () => {
            notify = () => {};
          };
        },
      };
      const view = rtl.render(
        <ModelPicker client={client} onChange={() => {}} />,
      );
      const q = rtl.within(view.container);
      await q.findByText("Couldn't read the providers.");
      await rtl.act(async () => {
        if (recovery === "reconnect") {
          connection = { ...connection, state: "authenticating" };
          notify();
          expect(reads).toBe(1);
          connection = { ...connection, state: "syncing" };
          notify();
          connection = { ...connection, state: "live" };
          notify();
        } else if (recovery === "Retry") {
          rtl.fireEvent.click(q.getByRole("button", { name: "Retry" }));
        } else {
          window.dispatchEvent(new window.Event("provider-models-changed"));
        }
      });
      expect(q.queryByRole("alert")).toBeNull();
      expect(q.getByRole("option", { name: "Nous" })).toBeTruthy();
      expect((q.getByLabelText("Provider") as HTMLSelectElement).disabled).toBe(
        false,
      );
      expect(reads).toBe(2);
      view.unmount();
      notify();
      expect(reads).toBe(2);
    });
  }

  test("a transient provider read recovers automatically after backoff", async () => {
    jest.useFakeTimers();
    try {
      let reads = 0;
      const client = {
        providerList: async () => {
          if (++reads === 1) throw new Error("provider.list timed out");
          return { providers: [provider(["gpt-5"])] };
        },
        providerTest: never,
      };
      const view = rtl.render(
        <ModelPicker client={client} onChange={() => {}} />,
      );
      const q = rtl.within(view.container);
      await rtl.act(async () => {});
      expect(q.getByRole("alert").textContent).toContain(
        "Couldn't read the providers.",
      );
      await rtl.act(async () => jest.advanceTimersByTime(999));
      expect(reads).toBe(1);
      await rtl.act(async () => jest.advanceTimersByTime(1));
      expect(reads).toBe(2);
      expect(q.queryByRole("alert")).toBeNull();
      expect(q.getByRole("option", { name: "Nous" })).toBeTruthy();
      view.unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  test("provider refresh failures retry with bounded backoff even without a connection API", async () => {
    jest.useFakeTimers();
    try {
      let reads = 0;
      let failing = false;
      const client = {
        providerList: async () => {
          reads++;
          if (failing) throw new Error("provider.list timed out");
          return { providers: [provider(["gpt-5"])] };
        },
        providerTest: never,
      };
      const view = rtl.render(
        <ModelPicker client={client} onChange={() => {}} />,
      );
      const q = rtl.within(view.container);
      await rtl.act(async () => {});
      failing = true;
      await rtl.act(async () => {
        window.dispatchEvent(new window.Event("provider-models-changed"));
      });
      expect(q.getByRole("alert").textContent).toContain(
        "Couldn't read the providers.",
      );
      await rtl.act(async () => jest.advanceTimersByTime(1000));
      expect(reads).toBe(3);
      await rtl.act(async () => jest.advanceTimersByTime(2000));
      expect(reads).toBe(4);
      await rtl.act(async () => jest.advanceTimersByTime(10000));
      expect(reads).toBe(4);
      failing = false;
      await rtl.act(async () =>
        rtl.fireEvent.click(q.getByRole("button", { name: "Retry" })),
      );
      expect(q.queryByRole("alert")).toBeNull();
      expect(q.getByRole("option", { name: "Nous" })).toBeTruthy();
      failing = true;
      await rtl.act(async () => {
        window.dispatchEvent(new window.Event("provider-models-changed"));
      });
      expect(reads).toBe(6);
      view.unmount();
      await rtl.act(async () => jest.advanceTimersByTime(10000));
      expect(reads).toBe(6);
    } finally {
      jest.useRealTimers();
    }
  });
});
