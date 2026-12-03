import { describe, expect, test } from "bun:test";
import { HarnessId } from "@bokybot/protocol";
import { harnessMark, providerMark } from "./brain-logos.tsx";

describe("brain logos", () => {
  test("Codex and Grok show their own marks rather than initials (OB-82)", () => {
    expect(harnessMark("codex")).toEqual({ icon: "codex", name: "Codex" });
    expect(harnessMark("grok")).toEqual({ icon: "grok", name: "Grok" });
  });

  test("every harness has a name, so a missing mark still reads as initials", () => {
    for (const id of HarnessId.options)
      expect(harnessMark(id).name).not.toBe("");
  });

  test("OpenAI, xAI, Groq and Ollama API brains are recognised from the address", () => {
    expect(
      providerMark({ name: "Mine", baseUrl: "https://api.openai.com/v1" }).icon,
    ).toBe("openai");
    expect(
      providerMark({ name: "Mine", baseUrl: "https://api.x.ai/v1" }).icon,
    ).toBe("xai");
    expect(
      providerMark({ name: "Fast", baseUrl: "https://api.groq.com/openai/v1" })
        .icon,
    ).toBe("groq");
    expect(
      providerMark({ name: "Local", baseUrl: "http://localhost:11434/v1" })
        .icon,
    ).toBe(undefined);
    expect(providerMark({ name: "Ollama box" }).icon).toBe("ollama");
  });
});
