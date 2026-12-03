import { describe, expect, test } from "bun:test";
import { fixtures as f } from "@bokybot/protocol/testing";
import { brainLabel, providerSource } from "./brain-label.ts";

/**
 * RF-16: the brain line's unit edges that the rendered tests in
 * `chat-header-source.test.tsx` and `chat-view.test.tsx` do not pin directly.
 */
describe("OB-67 what the header calls a provider", () => {
  test("a sign-in provider is named by its subscription, whatever its own label says", () => {
    expect(
      providerSource({
        id: f.provider.id,
        name: "OpenAI",
        subscription: "openai",
      }),
    ).toBe("ChatGPT sub");
    expect(
      providerSource({ id: f.provider.id, name: "xAI", subscription: "xai" }),
    ).toBe("SuperGrok sub");
  });

  test("a label that already says API (in any case) keeps it once", () => {
    expect(providerSource({ id: f.provider.id, name: "xAI API" })).toBe(
      "xAI API",
    );
    expect(providerSource({ id: f.provider.id, name: "My Api Hub" })).toBe(
      "My Api Hub",
    );
  });

  test("a plain label is said to be the API it is", () => {
    expect(providerSource({ id: f.provider.id, name: "DeepSeek" })).toBe(
      "DeepSeek API",
    );
  });
});

describe("OB-57 the brain line says nothing rather than guessing", () => {
  test("no bot means no line, whatever a run says", () => {
    expect(brainLabel(f.run, undefined, {})).toBeUndefined();
  });

  test("a named-model bot shows nothing before any run: only a run says which model it became", () => {
    const preset = {
      ...f.boss,
      model: undefined,
      modelPresetId: "mp_mock000001" as typeof f.boss.modelPresetId,
      brain: undefined,
    };
    expect(brainLabel(undefined, preset, {})).toBeUndefined();
  });

  test("a bot with no brain of its own shows nothing (OB-89: no Hub default)", () => {
    const bare = {
      ...f.boss,
      model: undefined,
      modelPresetId: undefined,
      brain: undefined,
    };
    expect(brainLabel(undefined, bare, {})).toBeUndefined();
  });
});
