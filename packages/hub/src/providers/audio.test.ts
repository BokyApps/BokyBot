import { describe, expect, test } from "bun:test";
import { newId, type Provider } from "@bokybot/protocol";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import { captureLogs } from "../../testing/testing.ts";
import { AnthropicProvider } from "./anthropic.ts";
import {
  ALL_AUDIO_MEDIA_TYPES,
  audioDataUrl,
  audioInputFormat,
  base64Audio,
  checkAudio,
  checkRequestAudio,
  codexInputModalities,
  DEFAULT_MAX_NATIVE_AUDIO_BYTES,
  FULL_AUDIO_INPUT,
  NO_AUDIO_INPUT,
  OPENAI_CHAT_AUDIO_INPUT,
  openRouterInputModalities,
  resolveProviderAudioCapability,
  supportsAudioClip,
} from "./audio.ts";
import { createProviderService } from "./manage.ts";
import { OpenAiCompatibleProvider } from "./openai-compatible.ts";
import { ResponsesProvider } from "./responses.ts";
import type { FetchLike, LlmEvent } from "./types.ts";

const OGG_BYTES = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x01]);
const WAV_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
]);

async function collect(stream: AsyncIterable<LlmEvent>): Promise<LlmEvent[]> {
  const out: LlmEvent[] = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

function makeProvider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: newId("provider"),
    userId: newId("user"),
    scope: "user",
    kind: "openai-compatible",
    name: "Test",
    baseUrl: "https://openrouter.ai/api/v1",
    auth: "api_key",
    models: [],
    enabled: true,
    createdAt: 1,
    ...overrides,
  };
}

describe("audio validation and format helpers", () => {
  test("maps all supported audio MIME types to OpenAI/OpenRouter format tokens", () => {
    expect(audioInputFormat("audio/mpeg")).toBe("mp3");
    expect(audioInputFormat("audio/wav")).toBe("wav");
    expect(audioInputFormat("audio/ogg")).toBe("ogg");
    expect(audioInputFormat("audio/webm")).toBe("webm");
    expect(audioInputFormat("audio/mp4")).toBe("m4a");
    expect(audioInputFormat("audio/aac")).toBe("aac");
    expect(audioInputFormat("audio/midi")).toBeUndefined();
    expect(audioInputFormat("image/png")).toBeUndefined();
  });

  test("base64Audio and audioDataUrl encode bytes accurately", () => {
    const clip = { mediaType: "audio/ogg", data: OGG_BYTES };
    const b64 = Buffer.from(OGG_BYTES).toString("base64");
    expect(base64Audio(clip)).toBe(b64);
    expect(audioDataUrl(clip)).toBe(`data:audio/ogg;base64,${b64}`);
  });

  test("checkAudio and checkRequestAudio enforce MIME, emptiness, size, and count caps", () => {
    expect(checkAudio(undefined)).toBeUndefined();
    expect(
      checkAudio([{ mediaType: "audio/ogg", data: OGG_BYTES }]),
    ).toBeUndefined();
    expect(
      checkAudio([{ mediaType: "audio/midi", data: OGG_BYTES }]),
    ).toContain("unsupported media type");
    expect(
      checkAudio([{ mediaType: "audio/wav", data: new Uint8Array() }]),
    ).toContain("empty");
    expect(
      checkAudio([{ mediaType: "audio/wav", data: WAV_BYTES }], {
        maxAudioBytes: 4,
        maxAudio: 4,
      }),
    ).toContain("size limit");
    expect(
      checkRequestAudio(
        [
          {
            role: "user",
            content: "a",
            audio: [
              { mediaType: "audio/ogg", data: OGG_BYTES },
              { mediaType: "audio/wav", data: WAV_BYTES },
            ],
          },
          {
            role: "user",
            content: "b",
            audio: [{ mediaType: "audio/ogg", data: OGG_BYTES }],
          },
        ],
        { maxAudioBytes: DEFAULT_MAX_NATIVE_AUDIO_BYTES, maxAudio: 2 },
      ),
    ).toContain("more audio clips");
  });

  test("supportsAudioClip checks capability, MIME subset, and byte bounds", () => {
    expect(supportsAudioClip(NO_AUDIO_INPUT, "audio/wav", 100)).toBe(false);
    expect(supportsAudioClip(FULL_AUDIO_INPUT, "audio/ogg", 100)).toBe(true);
    expect(supportsAudioClip(FULL_AUDIO_INPUT, "audio/ogg", 0)).toBe(false);
    expect(
      supportsAudioClip(
        FULL_AUDIO_INPUT,
        "audio/ogg",
        DEFAULT_MAX_NATIVE_AUDIO_BYTES + 1,
      ),
    ).toBe(false);
    expect(supportsAudioClip(OPENAI_CHAT_AUDIO_INPUT, "audio/wav", 100)).toBe(
      true,
    );
    expect(supportsAudioClip(OPENAI_CHAT_AUDIO_INPUT, "audio/mpeg", 100)).toBe(
      true,
    );
    expect(supportsAudioClip(OPENAI_CHAT_AUDIO_INPUT, "audio/ogg", 100)).toBe(
      false,
    );
    expect(supportsAudioClip(OPENAI_CHAT_AUDIO_INPUT, "audio/webm", 100)).toBe(
      false,
    );
  });
});

describe("dynamic live audio capability detection (no hardcoded model lists)", () => {
  test("extracts OpenRouter architecture.input_modalities dynamically", () => {
    const map = openRouterInputModalities([
      {
        id: "google/gemini-4-neon",
        architecture: { input_modalities: ["text", "image", "audio", "video"] },
      },
      {
        id: "anthropic/claude-sonnet-5",
        architecture: { input_modalities: ["text", "image"] },
      },
      {
        id: "custom/audio-top-level",
        input_modalities: ["TEXT", "AUDIO"],
      },
    ]);
    expect(map.get("google/gemini-4-neon")).toEqual([
      "text",
      "image",
      "audio",
      "video",
    ]);
    expect(map.get("anthropic/claude-sonnet-5")).toEqual(["text", "image"]);
    expect(map.get("custom/audio-top-level")).toEqual(["text", "audio"]);
  });

  test("extracts ChatGPT/Codex input_modalities dynamically", () => {
    const map = codexInputModalities([
      { slug: "gpt-6.3-astra", input_modalities: ["text", "image", "audio"] },
      { slug: "gpt-5.4-codex", input_modalities: ["text", "image"] },
    ]);
    expect(map.get("gpt-6.3-astra")).toEqual(["text", "image", "audio"]);
    expect(map.get("gpt-5.4-codex")).toEqual(["text", "image"]);
  });

  test("resolveProviderAudioCapability enforces empirically verified provider capabilities", () => {
    // Anthropic API: never supports native audio
    const anthropic = makeProvider({
      kind: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
    });
    expect(
      resolveProviderAudioCapability(anthropic, "claude-opus-4-7").supported,
    ).toBe(false);

    // OpenRouter: strictly driven by live input_modalities (fails closed when missing)
    const openRouter = makeProvider({
      baseUrl: "https://openrouter.ai/api/v1",
    });
    const orMods = new Map<string, readonly string[]>([
      ["google/gemini-4-neon", ["text", "image", "audio"]],
      ["anthropic/claude-opus-4-7", ["text", "image"]],
    ]);
    expect(
      resolveProviderAudioCapability(openRouter, "google/gemini-4-neon", orMods)
        .supported,
    ).toBe(true);
    expect(
      resolveProviderAudioCapability(
        openRouter,
        "anthropic/claude-opus-4-7",
        orMods,
      ).supported,
    ).toBe(false);
    expect(
      resolveProviderAudioCapability(openRouter, "google/gemini-4-neon")
        .supported,
    ).toBe(false);

    // Google Gemini OpenAI-compat host: Gemini family native audio, Gemma text/vision only
    const gemini = makeProvider({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    });
    expect(resolveProviderAudioCapability(gemini, "gemini-2.5-flash")).toEqual(
      FULL_AUDIO_INPUT,
    );
    expect(
      resolveProviderAudioCapability(gemini, "models/gemini-4-neon"),
    ).toEqual(FULL_AUDIO_INPUT);
    expect(
      resolveProviderAudioCapability(gemini, "gemma-3-27b-it").supported,
    ).toBe(false);

    // OpenAI direct `/chat/completions`: only audio models and only wav/mp3
    const openai = makeProvider({ baseUrl: "https://api.openai.com/v1" });
    expect(resolveProviderAudioCapability(openai, "gpt-audio-1.5")).toEqual(
      OPENAI_CHAT_AUDIO_INPUT,
    );
    expect(
      resolveProviderAudioCapability(openai, "gpt-4o-audio-preview"),
    ).toEqual(OPENAI_CHAT_AUDIO_INPUT);
    expect(resolveProviderAudioCapability(openai, "gpt-5.4").supported).toBe(
      false,
    );

    // ChatGPT OAuth (Responses API): uses live input_modalities
    const chatgpt = makeProvider({
      auth: "oauth",
      baseUrl: "https://chatgpt.com/backend-api/codex",
    });
    const cxMods = new Map<string, readonly string[]>([
      ["gpt-6.3-astra", ["text", "image", "audio"]],
      ["gpt-5.4-codex", ["text", "image"]],
    ]);
    expect(
      resolveProviderAudioCapability(chatgpt, "gpt-6.3-astra", cxMods),
    ).toEqual(FULL_AUDIO_INPUT);
    expect(
      resolveProviderAudioCapability(chatgpt, "gpt-5.4-codex", cxMods)
        .supported,
    ).toBe(false);

    // Unknown custom OpenAI-compatible server: fails closed without live metadata
    const custom = makeProvider({ baseUrl: "https://llm.example.com/v1" });
    expect(resolveProviderAudioCapability(custom, "my-model").supported).toBe(
      false,
    );
  });
});

describe("provider wire audio serialization", () => {
  test("OpenAiCompatibleProvider sends input_audio blocks for all supported audio formats", async () => {
    let sentBody: Record<string, unknown> | undefined;
    const provider = new OpenAiCompatibleProvider({
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "sk-or-test-0123456789abcdef",
      fetch: async (_url, init) => {
        sentBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            choices: [
              { message: { content: "heard it" }, finish_reason: "stop" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const events = await collect(
      provider.stream({
        model: "google/gemini-4-neon",
        messages: [
          {
            role: "user",
            content: "Listen to this voice note:",
            audio: [{ mediaType: "audio/ogg", data: OGG_BYTES }],
          },
        ],
      }),
    );
    expect(events.some((e) => e.type === "text" && e.text === "heard it")).toBe(
      true,
    );
    const messages = sentBody?.messages as {
      role: string;
      content: unknown[];
    }[];
    expect(messages[0]?.content).toEqual([
      { type: "text", text: "Listen to this voice note:" },
      {
        type: "input_audio",
        input_audio: {
          data: Buffer.from(OGG_BYTES).toString("base64"),
          format: "ogg",
        },
      },
    ]);
  });

  test("ResponsesProvider sends input_audio blocks with audio_url data URIs", async () => {
    let sentBody: Record<string, unknown> | undefined;
    const provider = new ResponsesProvider({
      baseUrl: "https://chatgpt.com/backend-api/codex",
      token: async () => ({ access: "tok_test" }),
      fetch: async (_url, init) => {
        sentBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            object: "response",
            status: "completed",
            output: [
              {
                type: "message",
                content: [{ type: "output_text", text: "understood" }],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const events = await collect(
      provider.stream({
        model: "gpt-6.3-astra",
        messages: [
          {
            role: "user",
            content: "Voice clip",
            audio: [{ mediaType: "audio/wav", data: WAV_BYTES }],
          },
        ],
      }),
    );
    expect(
      events.some((e) => e.type === "text" && e.text === "understood"),
    ).toBe(true);
    const input = sentBody?.input as {
      type: string;
      role: string;
      content: unknown[];
    }[];
    expect(input[0]?.content).toEqual([
      { type: "input_text", text: "Voice clip" },
      {
        type: "input_audio",
        audio_url: `data:audio/wav;base64,${Buffer.from(WAV_BYTES).toString("base64")}`,
      },
    ]);
  });

  test("AnthropicProvider defensively rejects raw audio without sending HTTP", async () => {
    let fetchCalls = 0;
    const provider = new AnthropicProvider({
      apiKey: "sk-ant-test-0123456789abcdef",
      fetch: async () => {
        fetchCalls++;
        return new Response("", { status: 200 });
      },
    });
    const events = await collect(
      provider.stream({
        model: "claude-sonnet-4-6",
        messages: [
          {
            role: "user",
            content: "Audio",
            audio: [{ mediaType: "audio/ogg", data: OGG_BYTES }],
          },
        ],
      }),
    );
    expect(fetchCalls).toBe(0);
    expect(events[0]).toEqual({
      type: "error",
      message: "this provider does not support native audio input",
    });
  });

  test("ProviderService.resolveAudioInput fetches live OpenRouter input_modalities on cold cache", async () => {
    const storage = memoryStorage();
    const ownerId = seedTenant(storage, "owner", "owner").user.id;
    const vaultMap = new Map<string, string>();
    let n = 0;
    const vault = {
      put(u: typeof ownerId, _k: string, v: string) {
        const ref = `v:${++n}`;
        vaultMap.set(`${u}:${ref}`, v);
        return ref;
      },
      get: (u: typeof ownerId, ref: string) =>
        vaultMap.get(`${u}:${ref}`) ?? null,
      delete: (u: typeof ownerId, ref: string) =>
        vaultMap.delete(`${u}:${ref}`),
    };
    const { logger } = captureLogs();
    let modelsFetches = 0;
    const fetch: FetchLike = async (url) => {
      if (String(url).includes("/models")) {
        modelsFetches++;
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "google/gemini-4-neon",
                architecture: { input_modalities: ["text", "image", "audio"] },
              },
              {
                id: "anthropic/claude-sonnet-5",
                architecture: { input_modalities: ["text", "image"] },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    };
    const service = createProviderService({
      storage,
      vault,
      logger,
      fetch,
      lookup: async () => ["93.184.216.34"],
    });
    const ref = vault.put(
      ownerId,
      "provider_api_key",
      "sk-or-v1-0123456789abcdefghijklmnop",
    );
    const providerId = newId("provider");
    storage.providers.create(ownerId, {
      id: providerId,
      scope: "user",
      kind: "openai-compatible",
      name: "OpenRouter",
      baseUrl: "https://openrouter.ai/api/v1",
      auth: "api_key",
      secretRef: ref,
      models: ["google/gemini-4-neon", "anthropic/claude-sonnet-5"],
      enabled: true,
      createdAt: 1,
    });
    const geminiBot = storage.bots.create(ownerId, {
      id: newId("bot"),
      name: "AudioBot",
      avatar: "🤖",
      instructions: "Help",
      brain: { kind: "api", providerId, model: "google/gemini-4-neon" },
      model: { providerId, model: "google/gemini-4-neon" },
      tools: [],
      allowedDevices: "all",
      sandbox: { mode: "host" },
      visibility: "personal",
      createdAt: 1,
      updatedAt: 1,
    });
    const claudeBot = storage.bots.create(ownerId, {
      id: newId("bot"),
      name: "TextBot",
      avatar: "🤖",
      instructions: "Help",
      brain: { kind: "api", providerId, model: "anthropic/claude-sonnet-5" },
      model: { providerId, model: "anthropic/claude-sonnet-5" },
      tools: [],
      allowedDevices: "all",
      sandbox: { mode: "host" },
      visibility: "personal",
      createdAt: 1,
      updatedAt: 1,
    });

    const geminiCap = await service.resolveAudioInput(ownerId, geminiBot);
    expect(geminiCap.supported).toBe(true);
    expect(geminiCap.mediaTypes).toEqual(ALL_AUDIO_MEDIA_TYPES);
    expect(modelsFetches).toBe(1);

    // Second lookup uses cached live modalities (no second network call)
    const claudeCap = await service.resolveAudioInput(ownerId, claudeBot);
    expect(claudeCap.supported).toBe(false);
    expect(modelsFetches).toBe(1);
  });
});
