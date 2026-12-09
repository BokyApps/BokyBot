import { describe, expect, test } from "bun:test";
import { HarnessId, SubscriptionId } from "@bokybot/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  BrainLogo,
  BrainMarkGlyph,
  harnessMark,
  providerMark,
  subscriptionMark,
} from "./brain-logos.tsx";

describe("brain logos", () => {
  test("Codex and Grok show their own marks rather than initials (OB-82)", () => {
    expect(harnessMark("codex")).toEqual({ icon: "codex", name: "Codex" });
    expect(harnessMark("grok")).toEqual({ icon: "grok", name: "Grok" });
  });

  test("Command Code, Pi, Antigravity, and Gemini each resolve to their own official marks", () => {
    expect(harnessMark("commandcode")).toEqual({
      icon: "commandcode",
      name: "Command Code",
    });
    expect(harnessMark("pi")).toEqual({ icon: "pi", name: "Pi" });
    expect(harnessMark("antigravity")).toEqual({
      icon: "antigravity",
      name: "Antigravity",
    });
    expect(harnessMark("gemini")).toEqual({
      icon: "gemini",
      name: "Gemini CLI",
    });
  });

  test("every registered harness and subscription has both a name and an SVG logo", () => {
    for (const id of HarnessId.options) {
      const mark = harnessMark(id);
      expect(mark.name).not.toBe("");
      expect(mark.icon).toBeDefined();
      const html = renderToStaticMarkup(createElement(BrainLogo, { mark }));
      expect(html).toContain("<svg");
      expect(html).toContain("<path");
    }
    for (const id of SubscriptionId.options) {
      const mark = subscriptionMark(id);
      expect(mark.name).not.toBe("");
      expect(mark.icon).toBeDefined();
    }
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

  test("Command Code, Pi, Kimi, DeepSeek, and other major harnesses/providers resolve accurately", () => {
    const cases: Array<
      [{ name: string; baseUrl?: string }, string | undefined]
    > = [
      [
        {
          name: "Command Code",
          baseUrl: "https://api.commandcode.ai/provider/v1",
        },
        "commandcode",
      ],
      [{ name: "Pi Coding Agent", baseUrl: "https://pi.dev" }, "pi"],
      [{ name: "Pi" }, "pi"],
      [{ name: "Kimi", baseUrl: "https://api.moonshot.ai/v1" }, "kimi"],
      [{ name: "Moonshot", baseUrl: "https://api.moonshot.cn/v1" }, "kimi"],
      [
        { name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1" },
        "deepseek",
      ],
      [
        {
          name: "Qwen",
          baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        },
        "qwen",
      ],
      [{ name: "Devstral", baseUrl: "https://api.mistral.ai/v1" }, "mistral"],
      [
        {
          name: "Google Gemini API",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        },
        "gemini",
      ],
      [{ name: "GitHub Copilot" }, "copilot"],
      [{ name: "Cursor" }, "cursor"],
      [{ name: "Amp", baseUrl: "https://ampcode.com" }, "amp"],
      [{ name: "Goose" }, "goose"],
      [{ name: "Windsurf" }, "windsurf"],
      [{ name: "Cline" }, "cline"],
      [{ name: "Roo Code" }, "roocode"],
      [{ name: "Kilo Code" }, "kilocode"],
      [{ name: "Kiro" }, "kiro"],
      [{ name: "GLM-4.5", baseUrl: "https://api.z.ai/v1" }, "zai"],
      [{ name: "MiniMax", baseUrl: "https://api.minimax.chat/v1" }, "minimax"],
      [{ name: "Perplexity" }, "perplexity"],
      [{ name: "Cohere" }, "cohere"],
      [{ name: "Together AI" }, "together"],
      [{ name: "Fireworks AI" }, "fireworks"],
      [{ name: "Cerebras" }, "cerebras"],
      [{ name: "NVIDIA NIM" }, "nvidia"],
      [
        { name: "Hugging Face", baseUrl: "https://router.huggingface.co/v1" },
        "huggingface",
      ],
      [{ name: "LM Studio" }, "lmstudio"],
      [{ name: "vLLM server" }, "vllm"],
      [{ name: "Amazon Bedrock" }, "bedrock"],
      [{ name: "Vertex AI" }, "vertexai"],
      [
        {
          name: "Azure OpenAI",
          baseUrl: "https://demo.openai.azure.com/openai/v1",
        },
        "azureai",
      ],
      [{ name: "Venice AI" }, "venice"],
      [{ name: "NanoGPT", baseUrl: "https://nano-gpt.com/api/v1" }, undefined],
      // Negative guards: do not falsely match substrings like "api" -> pi or "vertex.ai" -> x.ai
      [
        { name: "My Custom API", baseUrl: "https://example.com/api/v1" },
        undefined,
      ],
      [{ name: "Flex AI", baseUrl: "https://flex.ai/v1" }, undefined],
    ];
    for (const [input, expected] of cases) {
      expect(providerMark(input).icon).toBe(expected as never);
    }
  });

  test("multi-path and coloured logos render cleanly without external URLs", () => {
    const ccHtml = renderToStaticMarkup(
      createElement(BrainMarkGlyph, { icon: "commandcode", size: 24 }),
    );
    expect(ccHtml).toContain('fill-rule="evenodd"');
    expect(ccHtml).not.toContain("http://");
    expect(ccHtml).not.toContain("https://");

    const piHtml = renderToStaticMarkup(
      createElement(BrainLogo, { mark: harnessMark("pi") }),
    );
    expect(piHtml).toContain("#F09082");
    expect(piHtml).toContain("#4D9ABF");
    expect(piHtml).toContain("#F1BE58");

    const kimiHtml = renderToStaticMarkup(
      createElement(BrainLogo, { mark: providerMark({ name: "Kimi" }) }),
    );
    expect(kimiHtml).toContain("#1783FF");

    const fallbackHtml = renderToStaticMarkup(
      createElement(BrainLogo, { mark: { name: "Custom Brain" } }),
    );
    expect(fallbackHtml).toContain(">CB<");
  });
});
