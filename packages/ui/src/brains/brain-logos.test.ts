import { describe, expect, test } from "bun:test";
import { HarnessId, PROVIDER_PRESETS, SubscriptionId } from "@bokybot/protocol";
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

  test("every built-in non-custom PROVIDER_PRESETS entry resolves to a real SVG logo", () => {
    const builtIns = PROVIDER_PRESETS.filter((p) => p.id !== "custom");
    expect(builtIns.length).toBeGreaterThan(0);
    for (const preset of builtIns) {
      const mark = providerMark({
        name: preset.label,
        baseUrl: preset.baseUrl,
        subscription: preset.subscription,
      });
      expect(
        mark.icon,
        `preset "${preset.id}" must have an icon`,
      ).toBeDefined();
      const html = renderToStaticMarkup(createElement(BrainLogo, { mark }));
      expect(html).toContain("<svg");
      expect(html).toContain("<path");
      expect(html).not.toContain("http://");
      expect(html).not.toContain("https://");
    }
  });

  test("NanoGPT resolves to its official mark across name and URL variants", () => {
    const variants = [
      { name: "NanoGPT", baseUrl: "https://nano-gpt.com/api/v1" },
      { name: "My Key", baseUrl: "https://nano-gpt.com/api/v1" },
      { name: "My Key", baseUrl: "https://api.nano-gpt.com/v1" },
      { name: "nano-gpt" },
      { name: "Nano GPT" },
      { name: "nanogpt" },
    ];
    for (const input of variants) {
      expect(providerMark(input)).toEqual({
        icon: "nanogpt",
        name: "NanoGPT",
      });
    }
    const html = renderToStaticMarkup(
      createElement(BrainLogo, {
        mark: providerMark({
          name: "NanoGPT",
          baseUrl: "https://nano-gpt.com/api/v1",
        }),
      }),
    );
    expect(html).toContain("<linearGradient");
    expect(html).toContain("#015a9e");
    expect(html).toContain("#11e9bb");
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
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

  test("Command Code, Pi, Kimi, DeepSeek, NanoGPT, and all major providers/gateways resolve accurately", () => {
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
      [{ name: "NanoGPT", baseUrl: "https://nano-gpt.com/api/v1" }, "nanogpt"],
      // Added major LLM API providers, gateways, and local inference servers
      [
        {
          name: "DeepInfra",
          baseUrl: "https://api.deepinfra.com/v1/openai",
        },
        "deepinfra",
      ],
      [
        { name: "SambaNova", baseUrl: "https://api.sambanova.ai/v1" },
        "sambanova",
      ],
      [
        { name: "Novita AI", baseUrl: "https://api.novita.ai/v3/openai" },
        "novita",
      ],
      [
        { name: "Hyperbolic", baseUrl: "https://api.hyperbolic.xyz/v1" },
        "hyperbolic",
      ],
      [
        { name: "Nebius", baseUrl: "https://api.studio.nebius.com/v1" },
        "nebius",
      ],
      [
        { name: "Replicate", baseUrl: "https://api.replicate.com/v1" },
        "replicate",
      ],
      [
        {
          name: "Cloudflare Workers AI",
          baseUrl: "https://gateway.ai.cloudflare.com/v1/acct/gw/openai",
        },
        "cloudflare",
      ],
      [
        { name: "AI21 Labs", baseUrl: "https://api.ai21.com/studio/v1" },
        "ai21",
      ],
      [{ name: "Chutes", baseUrl: "https://llm.chutes.ai/v1" }, "chutes"],
      [
        { name: "SiliconFlow", baseUrl: "https://api.siliconflow.cn/v1" },
        "siliconflow",
      ],
      [{ name: "StepFun", baseUrl: "https://api.stepfun.com/v1" }, "stepfun"],
      [{ name: "01.AI", baseUrl: "https://api.lingyiwanwu.com/v1" }, "yi"],
      [{ name: "Yi API", baseUrl: "https://api.01.ai/v1" }, "yi"],
      [{ name: "Doubao" }, "doubao"],
      [
        {
          name: "Volcengine Ark",
          baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
        },
        "volcengine",
      ],
      [{ name: "ByteDance" }, "volcengine"],
      [
        { name: "Baseten", baseUrl: "https://inference.baseten.co/v1" },
        "baseten",
      ],
      [
        { name: "LiteLLM Proxy", baseUrl: "http://localhost:4000/v1" },
        "litellm",
      ],
      [{ name: "Portkey", baseUrl: "https://api.portkey.ai/v1" }, "portkey"],
      [
        { name: "Helicone", baseUrl: "https://anthropic.helicone.ai/v1" },
        "helicone",
      ],
      [
        { name: "Requesty", baseUrl: "https://router.requesty.ai/v1" },
        "requesty",
      ],
      [{ name: "llama.cpp", baseUrl: "http://127.0.0.1:8080/v1" }, "llamacpp"],
      [{ name: "llama-server" }, "llamacpp"],
      [
        {
          name: "Vercel AI Gateway",
          baseUrl: "https://ai-gateway.vercel.sh/v1",
        },
        "vercel",
      ],
      [{ name: "Meta Llama API", baseUrl: "https://api.llama.com/v1" }, "meta"],
      [{ name: "Lambda Labs", baseUrl: "https://api.lambda.ai/v1" }, "lambda"],
      [{ name: "Modal", baseUrl: "https://my-app.modal.run/v1" }, "modal"],
      [{ name: "fal.ai", baseUrl: "https://fal.run/v1" }, "fal"],
      [
        { name: "Featherless", baseUrl: "https://api.featherless.ai/v1" },
        "featherless",
      ],
      [
        {
          name: "FriendliAI",
          baseUrl: "https://api.friendli.ai/serverless/v1",
        },
        "friendli",
      ],
      [
        { name: "Glama", baseUrl: "https://glama.ai/api/gateway/openai/v1" },
        "glama",
      ],
      [
        { name: "Lepton AI", baseUrl: "https://llama.lepton.run/api/v1" },
        "lepton",
      ],
      [{ name: "Poe", baseUrl: "https://api.poe.com/v1" }, "poe"],
      [{ name: "Upstage", baseUrl: "https://api.upstage.ai/v1" }, "upstage"],
      [{ name: "Tencent Hunyuan" }, "hunyuan"],
      [
        { name: "Baidu Qianfan", baseUrl: "https://qianfan.baidubce.com/v2" },
        "baidu",
      ],
      [{ name: "Databricks" }, "databricks"],
      [{ name: "Snowflake Cortex" }, "snowflake"],
      [{ name: "IBM watsonx" }, "ibm"],
      [
        { name: "Inception", baseUrl: "https://api.inceptionlabs.ai/v1" },
        "inception",
      ],
      [{ name: "Parasail", baseUrl: "https://api.parasail.io/v1" }, "parasail"],
      [{ name: "Targon", baseUrl: "https://api.targon.com/v1" }, "targon"],
      [{ name: "Reka", baseUrl: "https://api.reka.ai/v1" }, "reka"],
      [{ name: "Inflection" }, "inflection"],
      [{ name: "Jina AI", baseUrl: "https://api.jina.ai/v1" }, "jina"],
      [{ name: "Voyage AI", baseUrl: "https://api.voyageai.com/v1" }, "voyage"],
      [
        {
          name: "ModelScope",
          baseUrl: "https://api-inference.modelscope.cn/v1",
        },
        "modelscope",
      ],
      [{ name: "Open WebUI" }, "openwebui"],
      [{ name: "Xinference" }, "xinference"],
      [{ name: "New API" }, "newapi"],
      [
        {
          name: "iFlytek Spark",
          baseUrl: "https://spark-api-open.xf-yun.com/v1",
        },
        "spark",
      ],
      [
        { name: "ElevenLabs", baseUrl: "https://api.elevenlabs.io/v1" },
        "elevenlabs",
      ],
      // Negative guards: do not falsely match substrings
      [
        { name: "My Custom API", baseUrl: "https://example.com/api/v1" },
        undefined,
      ],
      [{ name: "Flex AI", baseUrl: "https://flex.ai/v1" }, undefined],
      [
        { name: "Multimodal Gateway", baseUrl: "https://example.com/v1" },
        undefined,
      ],
      [
        { name: "Fallback Server", baseUrl: "https://example.com/v1" },
        undefined,
      ],
      [{ name: "Poetry Bot", baseUrl: "https://example.com/v1" }, undefined],
      [{ name: "Eureka LLM", baseUrl: "https://example.com/v1" }, undefined],
      [{ name: "My API", baseUrl: "https://my-api.example.com/v1" }, undefined],
    ];
    for (const [input, expected] of cases) {
      expect(providerMark(input).icon, `input ${JSON.stringify(input)}`).toBe(
        expected as never,
      );
      if (expected) {
        const html = renderToStaticMarkup(
          createElement(BrainLogo, { mark: providerMark(input) }),
        );
        expect(html).toContain("<svg");
        expect(html).toContain("<path");
        expect(html).not.toContain("http://");
        expect(html).not.toContain("https://");
      }
    }
  });

  test("multi-path, gradient, and coloured logos render cleanly without external URLs", () => {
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

    const portkeyHtml = renderToStaticMarkup(
      createElement(BrainLogo, { mark: providerMark({ name: "Portkey" }) }),
    );
    expect(portkeyHtml).toContain("<linearGradient");
    expect(portkeyHtml).toContain("#0084C2");
    expect(portkeyHtml).toContain("#E11D48");

    const heliconeHtml = renderToStaticMarkup(
      createElement(BrainLogo, { mark: providerMark({ name: "Helicone" }) }),
    );
    expect(heliconeHtml).toContain("#0CA5E9");

    const yiHtml = renderToStaticMarkup(
      createElement(BrainLogo, { mark: providerMark({ name: "01.AI" }) }),
    );
    expect(yiHtml).toContain("#00C820");

    const fallbackHtml = renderToStaticMarkup(
      createElement(BrainLogo, { mark: { name: "Custom Brain" } }),
    );
    expect(fallbackHtml).toContain(">CB<");
  });
});
