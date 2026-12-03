import { afterEach, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { ProviderView } from "@bokybot/protocol";
import { useState } from "react";
import { CapabilityFields } from "../connectors/CapabilitiesPanel.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import { ProviderModels } from "./ProviderModels.tsx";

withDom();
afterEach(() => rtl.cleanup());
const provider: ProviderView = {
  id: "prv_0123456789ab" as ProviderView["id"],
  name: "Gateway",
  kind: "openai-compatible",
  scope: "user",
  auth: "none",
  models: ["alpha", "beta", "other"],
  enabled: true,
  createdAt: 1,
  mine: true,
  hasKey: false,
  modelFilter: { mode: "only", ids: ["other"] },
};

test("search bulk actions preserve models outside the view and disabling a used model needs confirmation", () => {
  function Fixture() {
    const [p, setProvider] = useState(provider);
    return (
      <ProviderModels
        provider={p}
        busy={false}
        inUse={{ other: ["Boss"] }}
        onFilter={(filter) => setProvider({ ...p, modelFilter: filter })}
        open
      />
    );
  }
  const q = rtl.within(rtl.render(<Fixture />).container);
  rtl.fireEvent.change(q.getByLabelText("Search models"), {
    target: { value: "alpha" },
  });
  rtl.fireEvent.click(q.getByRole("button", { name: "All" }));
  expect((q.getByLabelText("Enable alpha") as HTMLInputElement).checked).toBe(
    true,
  );
  rtl.fireEvent.click(q.getByRole("button", { name: "None" }));
  expect((q.getByLabelText("Enable alpha") as HTMLInputElement).checked).toBe(
    false,
  );
  rtl.fireEvent.change(q.getByLabelText("Search models"), {
    target: { value: "other" },
  });
  expect((q.getByLabelText("Enable other") as HTMLInputElement).checked).toBe(
    true,
  );
  rtl.fireEvent.click(q.getByLabelText("Enable other"));
  expect(q.getByRole("alert").textContent).toContain("Boss");
  expect((q.getByLabelText("Enable other") as HTMLInputElement).checked).toBe(
    true,
  );
  rtl.fireEvent.click(q.getByRole("button", { name: "Disable models" }));
  expect((q.getByLabelText("Enable other") as HTMLInputElement).checked).toBe(
    false,
  );
});

test("bot and default pickers offer enabled models and preserve a disabled current model as a disabled option", () => {
  const q = rtl.within(
    rtl.render(
      <ModelPicker
        client={{
          providerList: () => new Promise<never>(() => {}),
          providerTest: async () => ({ ok: true, models: provider.models }),
        }}
        initialProviders={[provider]}
        value={{ providerId: provider.id, model: "alpha" }}
        onChange={() => {}}
      />,
    ).container,
  );
  expect(q.getAllByRole("option").map((o) => o.textContent)).not.toContain(
    "beta",
  );
  expect(
    (q.getByRole("option", { name: "alpha (disabled)" }) as HTMLOptionElement)
      .disabled,
  ).toBe(true);
  expect(
    q.getByRole("link", { name: "Re-enable in Brains" }).getAttribute("href"),
  ).toBe("#settings/brains");
});

test("capability pickers filter the same provider ids while retaining disabled saved slots", () => {
  const q = rtl.within(
    rtl.render(
      <CapabilityFields
        offers={[
          {
            slot: "image",
            providerId: provider.id,
            providerName: provider.name,
            models: provider.models,
            modelFilter: provider.modelFilter,
          },
        ]}
        value={{ image: { providerId: provider.id, model: "alpha" } }}
        onChange={() => {}}
      />,
    ).container,
  );
  const model = q.getByLabelText("Image generation model");
  expect(rtl.within(model).queryByRole("option", { name: "beta" })).toBeNull();
  expect(
    (
      rtl
        .within(model)
        .getByRole("option", { name: "alpha (disabled)" }) as HTMLOptionElement
    ).disabled,
  ).toBe(true);
});

test("a bot that starts using a model while the selector is open is named before it can be disabled", async () => {
  const { ProvidersPanel } = await import("./ProvidersPanel.tsx");
  const { authApi } = await import("../settings/auth-api.ts");
  const { fixtures } = await import("@bokybot/protocol/testing");
  let used = false;
  let current = provider;
  let writes = 0;
  const never = () => new Promise<never>(() => {});
  const client = {
    providerList: async () => ({ providers: [current] }),
    providerAdd: never,
    providerRemove: never,
    providerTest: never,
    providerSignIn: never,
    providerSignInPoll: never,
    providerSubscriptions: async () => ({ subscriptions: [] }),
    botList: async () => ({
      bots: used
        ? [
            {
              ...fixtures.boss,
              name: "Newly assigned Boss",
              model: { providerId: provider.id, model: "other" },
            },
          ]
        : [],
    }),
    providerUpdate: async (params: {
      modelFilter?: ProviderView["modelFilter"];
    }) => {
      writes++;
      current = {
        ...current,
        ...(params.modelFilter ? { modelFilter: params.modelFilter } : {}),
      };
      return { provider: current };
    },
  };
  const confirmations: string[] = [];
  const original = window.confirm;
  let approve = false;
  window.confirm = (message) => {
    confirmations.push(String(message));
    return approve;
  };
  try {
    const view = rtl.render(
      <ProvidersPanel
        client={client}
        api={authApi({ fetch: never })}
        totp={false}
        owner
      />,
    );
    const q = rtl.within(view.container);
    await rtl.act(async () => {});
    used = true;
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByLabelText("Enable other"));
    });
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0]).toContain("Newly assigned Boss");
    expect(writes).toBe(0);
    approve = true;
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByLabelText("Enable other"));
    });
    expect(writes).toBe(1);
  } finally {
    window.confirm = original;
  }
});
