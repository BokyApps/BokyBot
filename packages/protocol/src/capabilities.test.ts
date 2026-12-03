import { expect, test } from "bun:test";
import {
  CapabilityOffer,
  CapabilitySelection,
  capabilitySelectionSource,
  capabilitySourceKey,
} from "./capabilities.ts";
import { newId } from "./ids.ts";
import { ClientToHub } from "./methods.ts";

const providerId = newId("provider");
const vaultId = "vlt_0123456789abcdefghjkmnpqrs";

test("a pre-OB-69 provider-only selection still parses and reads as a provider source", () => {
  const old = CapabilitySelection.parse({ providerId, model: "gpt-image-1.5" });
  const source = capabilitySelectionSource(old);
  expect(source).toEqual({ kind: "provider", providerId });
  if (!source) throw new Error("no source");
  expect(capabilitySourceKey(source)).toBe(`provider:${providerId}`);
});

test("a selection names a brain or a vault item without a provider, and one with neither is refused", () => {
  const brain = CapabilitySelection.parse({
    source: { kind: "brain", brainId: "harness:codex:default" },
    model: "gpt-image-2.5",
  });
  expect(capabilitySelectionSource(brain)).toEqual({
    kind: "brain",
    brainId: "harness:codex:default",
  });
  const vault = CapabilitySelection.parse({
    source: { kind: "vault", itemId: vaultId },
    model: "default",
  });
  const source = capabilitySelectionSource(vault);
  if (!source) throw new Error("no source");
  expect(capabilitySourceKey(source)).toBe(`vault:${vaultId}`);
  expect(
    CapabilitySelection.safeParse({ model: "gpt-image-1.5" }).success,
  ).toBe(false);
  expect(
    CapabilitySelection.safeParse({
      source: { kind: "provider", providerId },
      providerId: newId("provider"),
      model: "x",
    }).success,
  ).toBe(false);
});

test("an offer carries a source, a human label and a note, and a list answer carries hints", () => {
  const offer = CapabilityOffer.parse({
    slot: "image",
    source: { kind: "vault", itemId: vaultId },
    label: 'OpenAI key "Work"',
    providerName: 'OpenAI key "Work"',
    models: ["gpt-image-1.5"],
    note: "Only the bots allowed on this key can use it.",
  });
  expect(offer.providerId).toBeUndefined();
  const parsed = ClientToHub["capability.list"].result.parse({
    selections: {},
    allSelections: {
      image: {
        source: { kind: "brain", brainId: "harness:codex:default" },
        model: "gpt-image-2.5",
      },
    },
    offers: [],
    sourceOffers: [offer],
    hints: [{ slot: "x_search", hint: "Sign in to Grok." }],
  });
  expect(parsed.sourceOffers?.[0]?.label).toBe('OpenAI key "Work"');
  expect(parsed.allSelections?.image?.source?.kind).toBe("brain");
  expect(parsed.hints?.[0]?.slot).toBe("x_search");
});
