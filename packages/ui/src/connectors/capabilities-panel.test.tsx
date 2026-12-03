import { afterEach, expect, test } from "bun:test";
import type { HubClient } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type Attachment,
  AttachmentId,
  type CapabilityOffer,
  type CapabilitySelections,
  CapabilitySlot,
  type CapabilityVaultKey,
  type Event,
  type RecipeView,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import { useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  capabilityOffers,
  capabilityRecipes,
} from "../../testing/capabilities.ts";
import { BotsPanel } from "../bots/BotsPanel.tsx";
import { authApi } from "../settings/auth-api.ts";
import {
  BotCapabilityFields,
  CAPABILITY_LABELS,
  type CapabilitiesClient,
  CapabilitiesPanel,
  CapabilityFields,
} from "./CapabilitiesPanel.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => {
    rtl.cleanup();
  });
});
const offers = capabilityOffers;
const initial = { offers, selections: {} };
const never = () => new Promise<never>(() => {});

function client(): CapabilitiesClient {
  return {
    capabilityList: async () => initial,
    capabilitySet: async () => ({ selections: {} }),
    capabilityTest: async () => ({
      ok: true,
      output: "Capability test completed.",
    }),
    recipeList: async () => ({ recipes: [] }),
    recipeDelete: async () => ({ deleted: true }),
    recipeApprove: async (id) => ({
      recipe: { ...fixtures.recipeView, id },
    }),
    subscribeEvents: () => () => {},
  };
}

test("Settings renders all six slot rows unconfigured, with grouped source and model selectors and Test buttons", () => {
  const html = renderToStaticMarkup(
    <CapabilitiesPanel client={client()} initial={initial} />,
  );
  for (const slot of CapabilitySlot.options) {
    expect(html).toContain(`aria-label="${CAPABILITY_LABELS[slot]} source"`);
    expect(html).toContain(`Test ${CAPABILITY_LABELS[slot]}`);
    expect(html).toContain("Fake media provider");
  }
  expect(html.match(/Not configured/g)).toHaveLength(6);
  expect(html).toContain('label="Providers"');
});

test("a configured slot saves its exact provider/model/options and Test uses that selection", async () => {
  const c = client();
  const saves: Parameters<CapabilitiesClient["capabilitySet"]>[0][] = [];
  const tests: Parameters<CapabilitiesClient["capabilityTest"]>[0][] = [];
  c.capabilitySet = async (p) => {
    saves.push(p);
    return { selections: {} };
  };
  c.capabilityTest = async (p) => {
    tests.push(p);
    return { ok: true, output: "Capability test completed." };
  };
  const q = rtl.render(<CapabilitiesPanel client={c} />);
  await q.findByLabelText("Text to speech source");
  rtl.fireEvent.change(q.getByLabelText("Text to speech source"), {
    target: { value: `provider:${fixtures.provider.id}` },
  });
  rtl.fireEvent.change(q.getByLabelText("Text to speech model"), {
    target: { value: "alternate-tts" },
  });
  rtl.fireEvent.change(q.getByLabelText("Text to speech voice"), {
    target: { value: "eve" },
  });
  const selection = {
    providerId: fixtures.provider.id,
    model: "alternate-tts",
    options: { voice: "eve" },
  };
  rtl.fireEvent.click(q.getByRole("button", { name: "Save capabilities" }));
  await q.findByText("Capabilities saved.");
  expect(saves.find((p) => p.slot === "tts")?.selection).toEqual(selection);
  rtl.fireEvent.click(q.getByRole("button", { name: "Test Text to speech" }));
  await q.findByText("Capability test completed.");
  expect(tests).toEqual([
    { slot: "tts", selection, input: { text: "Hello from BokyBot." } },
  ]);
});

test("a missing selected source is kept visibly unavailable until the person chooses another or clears it", () => {
  const value = {
    image: { providerId: fixtures.provider.id, model: "removed-model" },
  };
  const q = rtl.render(
    <CapabilityFields offers={[]} value={value} onChange={() => {}} />,
  );
  expect(
    q
      .getByRole("combobox", { name: "Image generation source" })
      .getAttribute("aria-label"),
  ).toBe("Image generation source");
  expect(q.getByText("Selected source unavailable")).toBeTruthy();
  expect(q.getByRole("status").textContent).toContain("unavailable");
});

test("bot overrides use Hub default and clearing a slot removes only that override", () => {
  let saved: CapabilitySelections = {};
  function Form() {
    const [value, setValue] = useState<CapabilitySelections>({
      tts: { providerId: fixtures.provider.id, model: "fake-tts" },
      image: { providerId: fixtures.provider.id, model: "fake-image" },
    });
    saved = value;
    return (
      <CapabilityFields
        offers={offers}
        value={value}
        onChange={setValue}
        inherit
      />
    );
  }
  const q = rtl.render(<Form />);
  expect(q.getAllByText("Hub default")).toHaveLength(6);
  rtl.fireEvent.change(q.getByLabelText("Text to speech source"), {
    target: { value: "" },
  });
  expect(saved.tts).toBeUndefined();
  expect(saved.image?.model).toBe("fake-image");
});

test("OB-40: the bot editor has no per-bot capability fields and saves `{}` so the Hub-wide selection applies", async () => {
  const bot = {
    ...fixtures.boss,
    model: { providerId: fixtures.provider.id, model: "fake-chat" },
  };
  const updates: Parameters<
    import("@bokybot/client").HubClient["botUpdate"]
  >[0][] = [];
  const q = rtl.render(
    <BotsPanel
      client={{
        botList: async () => ({ bots: [bot] }),
        botCreate: never,
        botUpdate: async (p) => {
          updates.push(p);
          return { bot };
        },
        botDelete: never,
        skillCuratorStatus: never,
        providerList: never,
        providerTest: never,
      }}
      api={authApi({ fetch: never })}
      owner
      initialBots={[bot]}
      initialEditing={bot.id}
      initialSkills={[]}
    />,
  );
  expect(q.queryByLabelText("Image generation source")).toBeNull();
  rtl.fireEvent.click(q.getByRole("button", { name: /^Save$/ }));
  await rtl.waitFor(() => expect(updates).toHaveLength(1));
  // The Hub resolves `bot?.capabilities?.[slot] ?? hub[slot]` (registry.ts), so `{}` is a
  // stored empty selection: the Brains screen's Hub-wide one decides.
  expect(updates[0]?.capabilities).toEqual({});
});

test("DF-40: a provider-models-changed refresh keeps unsaved selections, and a now-disabled pick shows one warning outside the select", async () => {
  let current = initial;
  const c = client();
  c.capabilityList = async () => current;
  const q = rtl.render(<CapabilitiesPanel client={c} />);
  await q.findByLabelText("Text to speech source");
  rtl.fireEvent.change(q.getByLabelText("Text to speech source"), {
    target: { value: `provider:${fixtures.provider.id}` },
  });
  rtl.fireEvent.change(q.getByLabelText("Text to speech model"), {
    target: { value: "alternate-tts" },
  });
  current = {
    ...initial,
    offers: offers.map((o) => ({
      ...o,
      modelFilter: { mode: "all_except" as const, ids: ["alternate-tts"] },
    })),
  };
  await rtl.act(async () => {
    window.dispatchEvent(new window.Event("provider-models-changed"));
  });
  await q.findByText("Re-enable in Brains");
  const model = q.getByLabelText("Text to speech model") as HTMLSelectElement;
  expect(model.value).toBe("alternate-tts");
  expect(
    (q.getByLabelText("Text to speech source") as HTMLSelectElement).value,
  ).toBe(`provider:${fixtures.provider.id}`);
  expect(q.getAllByText("Re-enable in Brains")).toHaveLength(1);
  expect(model.querySelector("p, a")).toBeNull();
});

for (const recovery of ["reconnect", "Retry", "provider-models-changed"]) {
  test(`DF-56 capability providers recover on ${recovery} without changing saved selections`, async () => {
    let reads = 0;
    let notify = () => {};
    const c = {
      connection: { state: "reconnecting" } as HubClient["connection"],
      subscribeConnection: (listener: () => void) => {
        notify = listener;
        return () => {
          notify = () => {};
        };
      },
      capabilityList: async () => {
        if (++reads === 1) throw new Error("not connected in time");
        return initial;
      },
    };
    const changes: CapabilitySelections[] = [];
    const q = rtl.render(
      <BotCapabilityFields
        client={c}
        value={{ tts: { providerId: fixtures.provider.id, model: "fake-tts" } }}
        onChange={(next) => changes.push(next)}
      />,
    );
    await q.findByText(/Capability sources could not be read/);
    await rtl.act(async () => {
      if (recovery === "reconnect") {
        c.connection = { ...c.connection, state: "live" };
        notify();
      } else if (recovery === "Retry") {
        rtl.fireEvent.click(q.getByRole("button", { name: "Retry" }));
      } else {
        window.dispatchEvent(new window.Event("provider-models-changed"));
      }
    });
    expect(q.queryByRole("alert")).toBeNull();
    expect(
      q.getAllByRole("option", { name: "Fake media provider" }).length,
    ).toBeGreaterThan(0);
    expect(
      (q.getByLabelText("Text to speech model") as HTMLSelectElement).value,
    ).toBe("fake-tts");
    expect(changes).toEqual([]);
    expect(reads).toBe(2);
  });
}

const brainOffer: CapabilityOffer = {
  slot: "image",
  source: { kind: "brain", brainId: "harness:codex:default" },
  label: "Codex · ChatGPT sub",
  providerName: "Codex · ChatGPT sub",
  models: ["gpt-image-2.5", "gpt-image-2"],
};
const vaultOffer: CapabilityOffer = {
  slot: "image",
  source: { kind: "vault", itemId: "vlt_0123456789abcdefghjkmnpqrs" },
  label: 'OpenAI key "Work"',
  providerName: 'OpenAI key "Work"',
  models: ["gpt-image-1.5"],
};
const providerImage = offers.find(
  (o) =>
    o.slot === "image" &&
    (o.source?.kind === "provider" || (o.providerId && !o.source)),
);
if (!providerImage) throw new Error("image provider offer missing");

const replicateKey: CapabilityVaultKey = {
  itemId: "vlt_00000000000000000000000008",
  label: 'Other key "Replicate"',
  serviceName: "Replicate",
  service: "custom",
};

const nanoKey: CapabilityVaultKey = {
  itemId: "vlt_00000000000000000000000007",
  label: 'NanoGPT key "Work"',
  serviceName: "NanoGPT",
  service: "nanogpt",
};

test("OB-78d: a vault key is its own group, and a broken recipe is disabled with its note as text underneath", () => {
  const recipe: CapabilityOffer = {
    slot: "tts",
    source: {
      kind: "recipe",
      recipeId: "nanogpt-speech",
      vaultItemId: nanoKey.itemId,
    },
    label: "NanoGPT speech",
    models: ["default"],
    available: false,
    note: "Stopped working — ask Boss to fix it.",
  };
  const html = renderToStaticMarkup(
    <CapabilityFields
      offers={[recipe]}
      vaultKeys={[nanoKey]}
      value={{}}
      onChange={() => {}}
    />,
  );
  expect(html).toContain('label="NanoGPT key &quot;Work&quot;"');
  expect(html).toContain(">NanoGPT speech<");
  // The note is the row's own text, not an option title or suffix.
  expect(html).toContain(
    "NanoGPT speech: Stopped working — ask Boss to fix it.",
  );
  expect(html).toContain('disabled=""');
});

test("OB-78d: choosing a Set up entry asks Boss with the right words and saves no selection", async () => {
  const asked: string[] = [];
  const saves: Parameters<CapabilitiesClient["capabilitySet"]>[0][] = [];
  const c = client();
  // A key BokyBot doesn't know is the one Boss has to build for.
  const catalogue = {
    offers: [],
    selections: {},
    vaultKeys: [nanoKey, replicateKey],
  };
  c.capabilityList = async () => catalogue;
  c.capabilitySet = async (p) => {
    saves.push(p);
    return { selections: {} };
  };
  const q = rtl.render(
    <CapabilitiesPanel
      client={c}
      askBoss={(text) => asked.push(text)}
      initial={catalogue}
    />,
  );
  await q.findByLabelText("Video generation source");
  const select = q.getByLabelText(
    "Video generation source",
  ) as HTMLSelectElement;
  // A known service's capabilities are built in, so it offers no setup (no "Set up Tavily
  // for speech to text…"); its group, with nothing to pick, is not drawn at all.
  expect(
    q.queryByRole("option", { name: "Set up NanoGPT for video generation…" }),
  ).toBeNull();
  const option = q.getByRole("option", {
    name: "Set up Replicate for video generation…",
  }) as HTMLOptionElement;
  rtl.fireEvent.change(select, { target: { value: option.value } });
  expect(asked).toEqual(["Set up my Replicate key for video generation."]);
  expect(select.value).toBe("");
  rtl.fireEvent.click(q.getByRole("button", { name: "Save capabilities" }));
  await q.findByText("Capabilities saved.");
  expect(saves).toEqual([]);
});

test("OB-78d: Ask Boss to add a service opens a chat draft with no endpoint or key", async () => {
  const asked: string[] = [];
  const q = rtl.render(
    <CapabilitiesPanel
      client={client()}
      askBoss={(text) => asked.push(text)}
      initial={initial}
    />,
  );
  await q.findByLabelText("Video generation source");
  rtl.fireEvent.click(
    q.getByRole("button", { name: "Ask Boss to add a service…" }),
  );
  expect(asked).toEqual(["Set up a new service for a capability: "]);
});

test("sources are grouped under Your brains, Vault keys and Providers, and a slot with no source shows its hint", () => {
  const html = renderToStaticMarkup(
    <CapabilitiesPanel
      client={client()}
      initial={{
        offers: [brainOffer, vaultOffer, providerImage],
        selections: {},
        hints: [
          { slot: "stt", hint: "Add an OpenAI key to transcribe speech." },
        ],
      }}
    />,
  );
  expect(html).toContain('label="Your brains"');
  expect(html).toContain('label="Vault keys"');
  expect(html).toContain('label="Providers"');
  expect(html).toContain("Codex · ChatGPT sub");
  expect(html).toContain("OpenAI key &quot;Work&quot;");
  expect(html).toContain("Add an OpenAI key to transcribe speech.");
});

test("choosing a brain saves its source and model, and Test sends that exact source", async () => {
  const c = client();
  const custom = {
    offers: [brainOffer, vaultOffer, providerImage],
    selections: {},
  };
  c.capabilityList = async () => custom;
  const saves: Parameters<CapabilitiesClient["capabilitySet"]>[0][] = [];
  const tests: Parameters<CapabilitiesClient["capabilityTest"]>[0][] = [];
  c.capabilitySet = async (p) => {
    saves.push(p);
    return { selections: {} };
  };
  c.capabilityTest = async (p) => {
    tests.push(p);
    return { ok: true, output: "Capability test completed." };
  };
  const q = rtl.render(<CapabilitiesPanel client={c} initial={custom} />);
  await q.findByLabelText("Image generation source");
  rtl.fireEvent.change(q.getByLabelText("Image generation source"), {
    target: { value: "brain:harness:codex:default" },
  });
  const selection = {
    source: { kind: "brain" as const, brainId: "harness:codex:default" },
    model: "gpt-image-2.5",
  };
  rtl.fireEvent.click(q.getByRole("button", { name: "Save capabilities" }));
  await q.findByText("Capabilities saved.");
  expect(saves.find((p) => p.slot === "image")?.selection).toEqual(selection);
  rtl.fireEvent.click(q.getByRole("button", { name: "Test Image generation" }));
  await q.findByText("Capability test completed.");
  expect(tests).toEqual([
    {
      slot: "image",
      selection,
      input: { text: "A red apple on a white table, studio light" },
    },
  ]);
});

test("a source with one model hides the model picker, a source with two shows it, and a disabled source says why", async () => {
  const c = client();
  const custom = {
    offers: [brainOffer, vaultOffer, providerImage],
    selections: {},
  };
  c.capabilityList = async () => custom;
  const q = rtl.render(<CapabilitiesPanel client={c} initial={custom} />);
  await q.findByLabelText("Image generation source");
  rtl.fireEvent.change(q.getByLabelText("Image generation source"), {
    target: { value: "vault:vlt_0123456789abcdefghjkmnpqrs" },
  });
  expect(q.queryByLabelText("Image generation model")).toBeNull();
  rtl.fireEvent.change(q.getByLabelText("Image generation source"), {
    target: { value: "brain:harness:codex:default" },
  });
  expect(q.getByLabelText("Image generation model")).toBeTruthy();
  const disabled = rtl.render(
    <CapabilitiesPanel
      client={client()}
      initial={{
        offers: [
          {
            ...brainOffer,
            available: false,
            note: "Turn on the subscription proxy.",
          },
        ],
        selections: {},
      }}
    />,
  );
  const scoped = rtl.within(disabled.container);
  const option = scoped.getByRole("option", {
    name: "Codex · ChatGPT sub",
  }) as HTMLOptionElement;
  expect(option.disabled).toBe(true);
  // OB-78d: the reason is text under the row, not only inside the option's name.
  expect(scoped.getByText(/Turn on the subscription proxy/)).toBeTruthy();
});

// ── OB-78d: Recipes Boss made ──────────────────────────────────────────────────

const pendingRecipe =
  capabilityRecipes.find((recipe) => recipe.pending) ?? capabilityRecipes[0];
if (!pendingRecipe) throw new Error("the recipe fixtures are empty");

function recipePanel(overrides: Partial<CapabilitiesClient> = {}) {
  const c = client();
  c.recipeList = async () => ({ recipes: capabilityRecipes });
  return { c: { ...c, ...overrides } };
}

test("OB-78d: the recipes list shows one row per status with its key, version, last test and actions", async () => {
  const { c } = recipePanel();
  const q = rtl.render(<CapabilitiesPanel client={c} />);
  await q.findByText("Recipes Boss made");
  for (const recipe of capabilityRecipes) {
    expect(q.getByText(recipe.name)).toBeTruthy();
    expect(q.getByText(`v${recipe.version}`)).toBeTruthy();
  }
  expect(q.getByText("Active")).toBeTruthy();
  expect(q.getByText("Draft")).toBeTruthy();
  expect(q.getByText("Waiting for you")).toBeTruthy();
  expect(q.getByText("Stopped working")).toBeTruthy();
  expect(q.getByText(/the key was refused/)).toBeTruthy();
  expect(
    q.getByRole("button", { name: `Approve ${pendingRecipe.name}` }),
  ).toBeTruthy();
  expect(
    q.getByRole("button", { name: "Ask Boss to fix Tavily search" }),
  ).toBeTruthy();
  expect(q.getByRole("button", { name: "Delete Tavily search" })).toBeTruthy();
  // Built-ins are never listed; the line says so instead.
  expect(
    q.getByText("Built-in services work out of the box; Boss can add more."),
  ).toBeTruthy();
});

test("OB-78d: Approve publishes the waiting recipe and shows the Hub's refusal on failure", async () => {
  const approved: string[] = [];
  const { c } = recipePanel({
    recipeApprove: async (id) => {
      approved.push(id);
      return {
        recipe: { ...pendingRecipe, id, pending: false, status: "active" },
      };
    },
  });
  const q = rtl.render(<CapabilitiesPanel client={c} />);
  await q.findByText("Recipes Boss made");
  await rtl.act(async () => {
    rtl.fireEvent.click(
      q.getByRole("button", { name: `Approve ${pendingRecipe.name}` }),
    );
  });
  expect(approved).toEqual([pendingRecipe.id]);
  await rtl.waitFor(() =>
    expect(
      q.queryByRole("button", { name: `Approve ${pendingRecipe.name}` }),
    ).toBeNull(),
  );

  const refused = recipePanel({
    recipeApprove: async () => {
      throw new Error("this recipe is not waiting for review");
    },
  });
  const second = rtl.within(
    rtl.render(<CapabilitiesPanel client={refused.c} />).container,
  );
  await second.findByText("Recipes Boss made");
  await rtl.act(async () => {
    rtl.fireEvent.click(
      second.getByRole("button", { name: `Approve ${pendingRecipe.name}` }),
    );
  });
  await second.findByText("this recipe is not waiting for review");
  expect(second.getByRole("alert").textContent).toContain(
    "not waiting for review",
  );
});

test("OB-78d: Delete asks in a named dialog, Cancel keeps the recipe, and Delete removes it", async () => {
  const deleted: string[] = [];
  const { c } = recipePanel({
    recipeDelete: async (id) => {
      deleted.push(id);
      return { deleted: true };
    },
  });
  const q = rtl.render(<CapabilitiesPanel client={c} />);
  await q.findByText("Recipes Boss made");
  rtl.fireEvent.click(q.getByRole("button", { name: "Delete Tavily search" }));
  const dialog = q.getByRole("dialog", { name: /Delete .*Tavily search/ });
  expect(dialog.getAttribute("aria-modal")).toBe("true");
  rtl.fireEvent.click(
    rtl.within(dialog).getByRole("button", { name: "Cancel" }),
  );
  expect(deleted).toEqual([]);
  expect(q.getByText("Tavily search")).toBeTruthy();

  rtl.fireEvent.click(q.getByRole("button", { name: "Delete Tavily search" }));
  const again = q.getByRole("dialog", { name: /Delete .*Tavily search/ });
  await rtl.act(async () => {
    rtl.fireEvent.click(
      rtl.within(again).getByRole("button", { name: "Delete recipe" }),
    );
  });
  expect(deleted).toHaveLength(1);
  await rtl.waitFor(() => expect(q.queryByText("Tavily search")).toBeNull());
});

test("OB-78d: a recipe.changed event refreshes the list without a reload", async () => {
  const listener: ((event: Event) => void)[] = [];
  let recipes: RecipeView[] = [capabilityRecipes.at(-1) as RecipeView];
  const c: CapabilitiesClient = {
    ...client(),
    recipeList: async () => ({ recipes: [...recipes] }),
    subscribeEvents: (fn: (event: Event) => void) => {
      listener.push(fn);
      return () => {};
    },
  };
  const q = rtl.render(<CapabilitiesPanel client={c} />);
  await q.findByText("Tavily search");
  recipes = [];
  const changed = fixtures.events.find((e) => e.type === "recipe.changed");
  if (!changed) throw new Error("the fixture event is missing");
  await rtl.act(async () => {
    for (const fn of listener) fn(changed);
  });
  await rtl.waitFor(() => expect(q.queryByText("Tavily search")).toBeNull());
});

// ── OB-75: each row's Test shows its own result ────────────────────────────────

const configuredSelections: CapabilitySelections = {
  stt: { providerId: fixtures.provider.id, model: "fake-stt" },
  tts: { providerId: fixtures.provider.id, model: "fake-tts" },
  image: { providerId: fixtures.provider.id, model: "fake-image" },
  video: { providerId: fixtures.provider.id, model: "fake-video" },
  x_search: { providerId: fixtures.provider.id, model: "fake-x_search" },
  web_search: { providerId: fixtures.provider.id, model: "fake-web_search" },
};
const allConfigured = { offers, selections: configuredSelections };
const imageAttachment: Attachment = {
  ...fixtures.attachment,
  id: AttachmentId.parse("att_image00001"),
  name: "image.png",
};
const audioAttachment: Attachment = {
  ...fixtures.attachment,
  id: AttachmentId.parse("att_audio00001"),
  mediaType: "audio/wav",
  name: "speech.wav",
};
const videoAttachment: Attachment = {
  ...fixtures.attachment,
  id: AttachmentId.parse("att_video00001"),
  mediaType: "video/mp4",
  name: "clip.mp4",
};

test("OB-75: an unconfigured row's Test is disabled and says to choose a source first, and there is no shared test box", async () => {
  const q = rtl.render(
    <CapabilitiesPanel client={client()} initial={initial} />,
  );
  await q.findByLabelText("Text to speech source");
  for (const slot of CapabilitySlot.options) {
    const button = q.getByRole("button", {
      name: `Test ${CAPABILITY_LABELS[slot]}`,
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  }
  expect(q.getAllByText("Choose a source first.")).toHaveLength(6);
  expect(q.queryByText("Test input")).toBeNull();
});

test("OB-75: image, speech, video and search results each show under their own row", async () => {
  const c = client();
  c.capabilityList = async () => allConfigured;
  c.capabilityTest = async (p) => {
    if (p.slot === "image")
      return {
        ok: true,
        output: "Image generated.",
        attachments: [imageAttachment],
      };
    if (p.slot === "tts")
      return {
        ok: true,
        output: "Speech generated.",
        attachments: [audioAttachment],
      };
    if (p.slot === "video")
      return {
        ok: true,
        output: "Video generated.",
        attachments: [videoAttachment],
      };
    if (p.slot === "x_search")
      return { ok: true, output: "1. A post https://x.com/a/status/1" };
    return { ok: true, output: "1. A result https://example.com/a" };
  };
  const q = rtl.render(
    <CapabilitiesPanel client={c} initial={allConfigured} />,
  );
  await q.findByLabelText("Image generation source");

  rtl.fireEvent.click(q.getByRole("button", { name: "Test Image generation" }));
  await q.findByText("Image generated.");
  const image = q.getByRole("status", { name: "Image generation test result" });
  expect(image.querySelector("img")?.getAttribute("src")).toBe(
    "/api/attachments/att_image00001",
  );

  rtl.fireEvent.click(q.getByRole("button", { name: "Test Text to speech" }));
  await q.findByText("Speech generated.");
  const speech = q.getByRole("status", { name: "Text to speech test result" });
  expect(speech.querySelector("audio")?.getAttribute("src")).toBe(
    "/api/attachments/att_audio00001",
  );

  rtl.fireEvent.click(q.getByRole("button", { name: "Test Video generation" }));
  await q.findByText("Video generated.");
  const video = q.getByRole("status", {
    name: "Video generation test result",
  });
  expect(video.querySelector("video")?.getAttribute("src")).toBe(
    "/api/attachments/att_video00001",
  );

  rtl.fireEvent.click(q.getByRole("button", { name: "Test X search" }));
  await q.findByText("1. A post https://x.com/a/status/1");
  expect(
    q.getByRole("status", { name: "X search test result" }).textContent,
  ).toContain("https://x.com/a/status/1");

  rtl.fireEvent.click(q.getByRole("button", { name: "Test Web search" }));
  await q.findByText("1. A result https://example.com/a");
  expect(
    q.getByRole("status", { name: "Web search test result" }).textContent,
  ).toContain("https://example.com/a");
});

test("OB-75: a row shows Testing… while it runs, and the other rows' Tests stay usable", async () => {
  const c = client();
  c.capabilityList = async () => allConfigured;
  let finish: (result: { ok: boolean; output: string }) => void = () => {};
  c.capabilityTest = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const q = rtl.render(
    <CapabilitiesPanel client={c} initial={allConfigured} />,
  );
  await q.findByLabelText("Text to speech source");
  rtl.fireEvent.click(q.getByRole("button", { name: "Test Image generation" }));
  const testing = q.getByRole("button", {
    name: "Testing…",
  }) as HTMLButtonElement;
  expect(testing.disabled).toBe(true);
  const other = q.getByRole("button", {
    name: "Test Text to speech",
  }) as HTMLButtonElement;
  expect(other.disabled).toBe(false);
  await rtl.act(async () => {
    finish({ ok: true, output: "Image generated." });
  });
  await q.findByText("Image generated.");
  expect(
    q.getByRole("status", { name: "Image generation test result" }),
  ).toBeTruthy();
});

test("OB-75: a failed Test shows the Hub's sentence under its row, and a thrown refusal is a plain sentence too", async () => {
  const c = client();
  c.capabilityList = async () => allConfigured;
  c.capabilityTest = async () => ({
    ok: false,
    output:
      "This xAI subscription has no credits left. Add an xAI API key to the vault.",
  });
  const q = rtl.render(
    <CapabilitiesPanel client={c} initial={allConfigured} />,
  );
  await q.findByLabelText("Web search source");
  rtl.fireEvent.click(q.getByRole("button", { name: "Test Web search" }));
  await q.findByText(
    "This xAI subscription has no credits left. Add an xAI API key to the vault.",
  );
  expect(q.getByRole("alert").textContent).toContain("no credits left");

  c.capabilityTest = async () => {
    throw new Error("the selected vault key is not available");
  };
  rtl.fireEvent.click(q.getByRole("button", { name: "Test X search" }));
  await q.findByText("the selected vault key is not available");
  expect(q.getAllByRole("alert").map((alert) => alert.textContent)).toContain(
    "the selected vault key is not available",
  );
});

test("OB-75: Speech to text transcribes a sample made by the configured TTS source", async () => {
  const c = client();
  c.capabilityList = async () => allConfigured;
  const calls: Parameters<CapabilitiesClient["capabilityTest"]>[0][] = [];
  c.capabilityTest = async (p) => {
    calls.push(p);
    if (p.slot === "tts")
      return {
        ok: true,
        output: "Speech generated.",
        attachments: [audioAttachment],
      };
    return { ok: true, output: "Hello from BokyBot." };
  };
  const q = rtl.render(
    <CapabilitiesPanel client={c} initial={allConfigured} />,
  );
  await q.findByLabelText("Speech to text source");
  expect(q.queryByLabelText("Speech to text test audio")).toBeNull();
  rtl.fireEvent.click(q.getByRole("button", { name: "Test Speech to text" }));
  await q.findByText("Hello from BokyBot.");
  expect(calls.map((call) => call.slot)).toEqual(["tts", "stt"]);
  expect(calls[0]?.input).toEqual({ text: "Hello from BokyBot." });
  expect(calls[1]?.input).toEqual({ attachmentId: audioAttachment.id });
});

test("OB-75: Speech to text without a TTS source asks for an audio file and uploads it", async () => {
  const c = client();
  const { tts: _tts, ...withoutTts } = configuredSelections;
  const custom = { offers, selections: withoutTts };
  c.capabilityList = async () => custom;
  const calls: Parameters<CapabilitiesClient["capabilityTest"]>[0][] = [];
  c.capabilityTest = async (p) => {
    calls.push(p);
    return { ok: true, output: "Hello there." };
  };
  const uploaded: File[] = [];
  const q = rtl.render(
    <CapabilitiesPanel
      client={c}
      initial={custom}
      upload={async (file) => {
        uploaded.push(file);
        return { id: AttachmentId.parse("att_upload00001") };
      }}
    />,
  );
  await q.findByLabelText("Speech to text source");
  expect(q.getByText("Choose an audio file first.")).toBeTruthy();
  const file = new File(["RIFF"], "hello.wav", { type: "audio/wav" });
  rtl.fireEvent.change(q.getByLabelText("Speech to text test audio"), {
    target: { files: [file] },
  });
  rtl.fireEvent.click(q.getByRole("button", { name: "Test Speech to text" }));
  await q.findByText("Hello there.");
  expect(uploaded).toEqual([file]);
  expect(calls[0]?.input).toEqual({
    attachmentId: AttachmentId.parse("att_upload00001"),
  });
});

test("OB-75: Change test text reveals one row's input and that row's Test sends it", async () => {
  const c = client();
  c.capabilityList = async () => allConfigured;
  const calls: Parameters<CapabilitiesClient["capabilityTest"]>[0][] = [];
  c.capabilityTest = async (p) => {
    calls.push(p);
    return { ok: true, output: "Image generated." };
  };
  const q = rtl.render(
    <CapabilitiesPanel client={c} initial={allConfigured} />,
  );
  await q.findByLabelText("Image generation source");
  rtl.fireEvent.click(
    q.getByRole("button", { name: "Change test text for Image generation" }),
  );
  const input = q.getByLabelText(
    "Image generation test text",
  ) as HTMLInputElement;
  expect(input.value).toBe("A red apple on a white table, studio light");
  rtl.fireEvent.change(input, { target: { value: "a blue bird" } });
  rtl.fireEvent.click(q.getByRole("button", { name: "Test Image generation" }));
  await q.findByText("Image generated.");
  expect(calls[0]?.input).toEqual({ text: "a blue bird" });
  expect(q.queryByLabelText("Text to speech test text")).toBeNull();
});

test("OB-75: a result that arrives after its source changed is dropped instead of showing under the new source", async () => {
  const c = client();
  const custom = {
    offers: [brainOffer, providerImage],
    selections: { image: configuredSelections.image },
  };
  c.capabilityList = async () => custom;
  let finish: (result: { ok: boolean; output: string }) => void = () => {};
  c.capabilityTest = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const q = rtl.render(<CapabilitiesPanel client={c} initial={custom} />);
  await q.findByLabelText("Image generation source");
  rtl.fireEvent.click(q.getByRole("button", { name: "Test Image generation" }));
  rtl.fireEvent.change(q.getByLabelText("Image generation source"), {
    target: { value: "brain:harness:codex:default" },
  });
  await rtl.act(async () => {
    finish({ ok: true, output: "Image generated." });
  });
  expect(q.queryByText("Image generated.")).toBeNull();
  expect(
    q.queryByRole("status", { name: "Image generation test result" }),
  ).toBeNull();
});

test("OB-69d: a pooled brain source gets an Account select naming Pool and each account, and no other source does", () => {
  const grok: CapabilityOffer = {
    slot: "x_search",
    source: { kind: "brain", brainId: "harness:grok:default" },
    label: "Grok · SuperGrok sub",
    models: ["default"],
    available: true,
  };
  const claude: CapabilityOffer = {
    slot: "web_search",
    source: { kind: "brain", brainId: "harness:claude-code:default" },
    label: "Claude – owner@example.com · Claude sub",
    models: ["default"],
  };
  const pooledAccounts = {
    grok: [
      {
        runtimeId: "grok" as const,
        accountId: "default",
        email: "owner@example.com",
        status: "active",
        disabled: false,
      },
      {
        runtimeId: "grok" as const,
        accountId: "a-second",
        email: "second@example.com",
        status: "active",
        disabled: false,
      },
    ],
  };
  const html = renderToStaticMarkup(
    <CapabilityFields
      offers={[grok, claude]}
      value={{
        x_search: {
          source: { kind: "brain", brainId: "harness:grok:default" },
          model: "default",
          accountId: "a-second",
        },
        web_search: {
          source: { kind: "brain", brainId: "harness:claude-code:default" },
          model: "default",
        },
      }}
      onChange={() => {}}
      pooledAccounts={pooledAccounts}
    />,
  );
  expect(html).toContain('aria-label="X search account"');
  expect(html).toContain(">Pool (any account)<");
  expect(html).toContain(">owner@example.com<");
  expect(html).toContain(">second@example.com<");
  expect(html).toContain('value="a-second" selected=""');
  // A Claude Code search has no model to carry a pin, so it shows no Account select.
  expect(html).not.toContain('aria-label="Web search account"');
});

test("OB-69d: choosing Pool clears the pin, and choosing an account names it", async () => {
  const grok: CapabilityOffer = {
    slot: "x_search",
    source: { kind: "brain", brainId: "harness:grok:default" },
    label: "Grok · SuperGrok sub",
    models: ["default"],
    available: true,
  };
  let current: CapabilitySelections = {
    x_search: {
      source: { kind: "brain", brainId: "harness:grok:default" },
      model: "default",
      accountId: "default",
    },
  };
  const seen: CapabilitySelections[] = [];
  function Harness() {
    const [value, setValue] = useState(current);
    return (
      <CapabilityFields
        offers={[grok]}
        value={value}
        onChange={(next) => {
          seen.push(next);
          current = next;
          setValue(next);
        }}
        pooledAccounts={{
          grok: [
            {
              runtimeId: "grok",
              accountId: "default",
              email: "owner@example.com",
              status: "active",
              disabled: false,
            },
            {
              runtimeId: "grok",
              accountId: "a-second",
              email: "second@example.com",
              status: "active",
              disabled: false,
            },
          ],
        }}
      />
    );
  }
  const q = rtl.render(<Harness />);
  await q.findByLabelText("X search account");
  rtl.fireEvent.change(q.getByLabelText("X search account"), {
    target: { value: "pool" },
  });
  expect(seen.at(-1)?.x_search?.accountId).toBe("pool");
  rtl.fireEvent.change(q.getByLabelText("X search account"), {
    target: { value: "a-second" },
  });
  expect(seen.at(-1)?.x_search?.accountId).toBe("a-second");
  expect(seen.at(-1)?.x_search?.source).toEqual({
    kind: "brain",
    brainId: "harness:grok:default",
  });
});
