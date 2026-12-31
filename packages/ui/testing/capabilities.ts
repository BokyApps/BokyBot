import { type CapabilityAdapter, createCapabilityRegistry } from "@bokybot/hub";
import {
  type CapabilityOffer,
  type CapabilitySelections,
  CapabilitySlot,
  type CapabilityVaultKey,
  RecipeId,
  type RecipeView,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";

/** DF-25/OB-69: real registry discovery, with no provider, brain or vault traffic. */
const adapters: CapabilityAdapter[] = CapabilitySlot.options.map((slot) => ({
  slot,
  providerMatch: () => true,
  models: () => [`fake-${slot}`, `alternate-${slot}`],
  run: async () => ({ status: "ok", output: `fake ${slot}`, truncated: false }),
}));
const registry = createCapabilityRegistry(adapters);
const providers = await registry.list([
  { ...fixtures.provider, name: "Fake media provider" },
]);
const brains: CapabilityOffer[] = [
  {
    slot: "image",
    source: { kind: "brain", brainId: "harness:antigravity:default" },
    label: "Antigravity · Google sub",
    providerName: "Antigravity · Google sub",
    models: ["default"],
  },
  {
    slot: "image",
    source: { kind: "brain", brainId: "harness:codex:default" },
    label: "Codex · ChatGPT sub",
    providerName: "Codex · ChatGPT sub",
    models: ["gpt-image-2.5", "gpt-image-2"],
  },
  {
    slot: "x_search",
    source: { kind: "brain", brainId: "harness:grok:default" },
    label: "Grok · SuperGrok sub",
    providerName: "Grok · SuperGrok sub",
    models: ["default"],
  },
  {
    slot: "web_search",
    source: { kind: "brain", brainId: "harness:grok:default" },
    label: "Grok · SuperGrok sub",
    providerName: "Grok · SuperGrok sub",
    models: ["default"],
  },
];
const vaults: CapabilityOffer[] = [
  {
    slot: "web_search",
    source: {
      kind: "vault",
      itemId: "vlt_0123456789abcdefghjkmnpqrs",
    },
    label: 'Tavily key "Research"',
    providerName: 'Tavily key "Research"',
    models: ["default"],
  },
];
/**
 * OB-78d: a NanoGPT recipe (no hand-written vault adapter), a broken one, and a custom
 * key with no recipes at all so every slot shows "Set up Replicate for …".
 */
const recipeOffers: CapabilityOffer[] = [
  {
    slot: "image",
    source: {
      kind: "recipe",
      recipeId: "nanogpt-images",
      vaultItemId: "vlt_00000000000000000000000007",
    },
    label: "NanoGPT images",
    providerName: "NanoGPT images",
    models: ["gpt-image-1.5", "flux-dev"],
  },
  {
    slot: "tts",
    source: {
      kind: "recipe",
      recipeId: "nanogpt-speech",
      vaultItemId: "vlt_00000000000000000000000007",
    },
    label: "NanoGPT speech",
    providerName: "NanoGPT speech",
    models: ["default"],
    available: false,
    note: "Stopped working — ask Boss to fix it.",
  },
];
export const capabilitySourceOffers: CapabilityOffer[] = [
  ...brains,
  ...vaults,
  ...recipeOffers,
];
export const capabilityOffers: CapabilityOffer[] = providers;
export const capabilityVaultKeys: CapabilityVaultKey[] = [
  {
    itemId: "vlt_0123456789abcdefghjkmnpqrs",
    label: 'Tavily key "Research"',
    serviceName: "Tavily",
    service: "tavily",
  },
  {
    itemId: "vlt_00000000000000000000000007",
    label: 'NanoGPT key "Work"',
    serviceName: "NanoGPT",
    service: "nanogpt",
  },
  {
    itemId: "vlt_00000000000000000000000008",
    label: 'Other key "Replicate"',
    serviceName: "Replicate",
    service: "custom",
  },
];

/** OB-78d: one saved recipe per status the list draws. */
export const capabilityRecipes: RecipeView[] = [
  {
    id: RecipeId.parse("rcp_active0001"),
    userId: fixtures.owner.id,
    name: "NanoGPT images",
    service: "nanogpt",
    slot: "image",
    hosts: ["nano-gpt.com"],
    version: 3,
    status: "active",
    draft: false,
    lastTest: { at: 1_792_000_000_000, ok: true },
    createdAt: 1_791_000_000_000,
    updatedAt: 1_792_000_000_000,
  },
  {
    id: RecipeId.parse("rcp_draft00001"),
    userId: fixtures.owner.id,
    name: "Replicate video",
    service: "custom",
    slot: "video",
    hosts: ["api.replicate.test"],
    version: 0,
    status: "draft",
    draft: true,
    createdAt: 1_792_000_000_000,
    updatedAt: 1_792_000_000_000,
  },
  {
    id: RecipeId.parse("rcp_pending001"),
    userId: fixtures.owner.id,
    name: "ElevenLabs voices",
    service: "elevenlabs",
    slot: "tts",
    hosts: ["api.elevenlabs.io"],
    version: 1,
    status: "draft",
    draft: true,
    pending: true,
    lastTest: { at: 1_792_000_000_000, ok: true },
    createdAt: 1_792_000_000_000,
    updatedAt: 1_792_000_000_000,
  },
  {
    id: RecipeId.parse("rcp_broken0001"),
    userId: fixtures.owner.id,
    name: "Tavily search",
    service: "tavily",
    slot: "web_search",
    hosts: ["api.tavily.com"],
    version: 2,
    status: "broken",
    draft: false,
    lastTest: { at: 1_792_000_000_000, ok: false, error: "auth" },
    createdAt: 1_791_000_000_000,
    updatedAt: 1_792_000_000_000,
  },
];
export const capabilitySelections: CapabilitySelections = {
  stt: { providerId: fixtures.provider.id, model: "fake-stt" },
  tts: {
    providerId: fixtures.provider.id,
    model: "fake-tts",
    options: { voice: "eve" },
  },
  image: {
    source: { kind: "brain", brainId: "harness:codex:default" },
    model: "gpt-image-2.5",
  },
  video: { providerId: fixtures.provider.id, model: "fake-video" },
  x_search: {
    source: { kind: "brain", brainId: "harness:grok:default" },
    model: "default",
  },
  web_search: {
    source: {
      kind: "vault",
      itemId: "vlt_0123456789abcdefghjkmnpqrs",
    },
    model: "default",
  },
};
