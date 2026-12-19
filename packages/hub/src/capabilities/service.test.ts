import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AttachmentId,
  type CapabilitySelection,
  CapabilitySlot,
  ClientToHub,
  LIMITS,
  newId,
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import { type AgentLoopOptions, createAgentLoop } from "../agent/loop.ts";
import { createAttachmentStore } from "../attachments/store.ts";
import type { ClientConnection } from "../connection.ts";
import { silentLogger } from "../log.ts";
import { createEventStream } from "../stream/index.ts";
import { openAiCapabilityAdapters } from "./openai-compatible.ts";
import {
  type CapabilityAdapter,
  type CapabilityContext,
  createCapabilityRegistry,
  effectiveCapability,
} from "./registry.ts";
import { CAPABILITY_TOOLS, createCapabilities } from "./service.ts";
import { xaiAdapters } from "./xai.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});
const audio = Buffer.from("RIFF0000WAVEdata");
const fakeAdapters = (): CapabilityAdapter[] =>
  CapabilitySlot.options.map((slot) => ({
    slot,
    providerMatch: (p) => p.kind === "openai-compatible",
    models: () => [`fake-${slot}`, `alternate-${slot}`],
    run: async () => ({
      status: "ok",
      output: `fake ${slot} result`,
      truncated: false,
    }),
  }));

function setup(adapters = fakeAdapters()) {
  const dir = mkdtempSync(join(tmpdir(), "boky-capabilities-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const storage = memoryStorage();
  cleanups.push(() => storage.close());
  const owner = seedTenant(storage, "owner", "owner");
  const member = seedTenant(storage, "member");
  const attachments = createAttachmentStore({
    dir,
    attachments: storage.attachments,
    now: () => 1000,
  });
  const service = createCapabilities({
    storage,
    ownerId: owner.user.id,
    adapters,
    attachments,
  });
  const conn = (userId = owner.user.id) =>
    ({ identity: { userId } }) as unknown as ClientConnection;
  const methods = service.handler.client.methods;
  const set = (slot: CapabilitySlot, selection: CapabilitySelection | null) =>
    methods?.["capability.set"]?.(conn(), { slot, selection });
  const pick = (slot: CapabilitySlot): CapabilitySelection => ({
    providerId: owner.provider.id,
    model: `fake-${slot}`,
  });
  const ctx = (): CapabilityContext & { bot: typeof owner.bot } => ({
    userId: owner.user.id,
    bot: owner.bot,
    callId: newId("toolCall"),
    tainted: false,
    signal: new AbortController().signal,
    provider: owner.provider,
    selection: pick("tts"),
  });
  return {
    dir,
    storage,
    owner,
    member,
    attachments,
    adapters,
    service,
    conn,
    methods,
    set,
    pick,
    ctx,
  };
}

/** The fake adapter for one slot: `fakeAdapters` builds every slot, so a gap is a bug. */
function adapterOf(
  h: ReturnType<typeof setup>,
  slot: CapabilitySlot,
): CapabilityAdapter {
  const found = h.adapters.find((adapter) => adapter.slot === slot);
  if (!found) throw new Error(`no ${slot} adapter`);
  return found;
}

test("the registry lists matching connected providers and their slot-specific live models", async () => {
  const h = setup();
  let discoveries = 0;
  adapterOf(h, "stt").models = async () => {
    discoveries++;
    return ["live-stt"];
  };
  const list = await h.methods?.["capability.list"]?.(h.conn(), {});
  expect(list?.selections).toEqual({});
  expect(list?.offers).toHaveLength(6);
  expect(list?.offers.find((o) => o.slot === "stt")?.models).toEqual([
    "live-stt",
  ]);
  expect(discoveries).toBe(1);
  expect(JSON.stringify(list)).not.toContain("vault:");
  const wrongKind = { ...h.owner.provider, kind: "anthropic" as const };
  expect(await createCapabilityRegistry(h.adapters).list([wrongKind])).toEqual(
    [],
  );
  h.storage.providers.update(h.owner.user.id, h.owner.provider.id, {
    enabled: false,
  });
  expect(
    (await h.methods?.["capability.list"]?.(h.conn(), {}))?.offers,
  ).toEqual([]);
});

test("Hub selections persist, bot overrides win and removing an override restores the Hub default", async () => {
  const h = setup();
  const hub = h.pick("tts");
  await h.set("tts", hub);
  expect(h.service.selections()).toEqual({ tts: hub });
  const bot = h.storage.bots.update(h.owner.user.id, h.owner.bot.id, {
    capabilities: {
      tts: { ...hub, model: "alternate-tts", options: { voice: "eve" } },
    },
  });
  expect(bot).not.toBeNull();
  expect(
    effectiveCapability("tts", h.service.selections(), bot ?? undefined)?.model,
  ).toBe("alternate-tts");
  const restarted = createCapabilities({
    storage: h.storage,
    ownerId: h.owner.user.id,
    adapters: h.adapters,
    attachments: h.attachments,
  });
  expect(restarted.selections()).toEqual({ tts: hub });
  const cleared = h.storage.bots.update(h.owner.user.id, h.owner.bot.id, {
    capabilities: {},
  });
  expect(
    effectiveCapability("tts", restarted.selections(), cleared ?? undefined),
  ).toEqual(hub);
  await h.set("tts", null);
  expect(h.service.selections()).toEqual({});
});

test("a removed provider remains selected and never reroutes to another connected provider", async () => {
  const h = setup();
  const pick = h.pick("image");
  await h.set("image", pick);
  h.storage.providers.delete(h.owner.user.id, h.owner.provider.id);
  expect(h.service.selections().image).toEqual(pick);
  expect(h.service.resolve("image", h.owner.bot)).toEqual({
    error: "the selected provider was removed or disabled",
  });
  expect(h.service.context(h.owner.bot)).toContain("removed or disabled");
  const result = await h.service.tools
    .find((t) => t.def.spec.name === "generate_image")
    ?.run({ text: "cat" }, h.ctx());
  expect(result?.error?.code).toBe("capability_unavailable");
});

test("slot saving rejects an unknown model and the Test button runs exactly the selected adapter without exposing provider errors", async () => {
  const h = setup();
  await expect(
    h.set("image", { ...h.pick("image"), model: "not-a-model" }),
  ).rejects.toThrow("selected model is unavailable");
  let seen: CapabilityContext | undefined;
  adapterOf(h, "image").run = async (_input, ctx) => {
    seen = ctx;
    return { status: "ok", output: "provider-secret", truncated: false };
  };
  const result = await h.methods?.["capability.test"]?.(h.conn(), {
    slot: "image",
    selection: h.pick("image"),
    input: { text: "cat" },
  });
  expect(result).toEqual({ ok: true, output: "Capability test completed." });
  expect(seen?.selection).toEqual(h.pick("image"));
  expect(seen?.bot).toBeUndefined();
  adapterOf(h, "image").run = async () => {
    throw new Error("provider-secret");
  };
  const failure = await h.methods?.["capability.test"]?.(h.conn(), {
    slot: "image",
    selection: h.pick("image"),
    input: { text: "cat" },
  });
  expect(failure?.ok).toBe(false);
  expect(JSON.stringify(failure)).not.toContain("provider-secret");
});

test("OB-75: a media Test returns its image as an attachment the owner can fetch, and a search Test returns its hits as plain text", async () => {
  const h = setup();
  const png = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01,
  ]);
  adapterOf(h, "image").run = async () => ({
    status: "ok",
    output: "provider-file-name.png",
    truncated: false,
    media: { bytes: png, mediaType: "image/png" },
  });
  const image = await h.methods?.["capability.test"]?.(h.conn(), {
    slot: "image",
    selection: h.pick("image"),
    input: { text: "a red apple" },
  });
  expect(image?.ok).toBe(true);
  expect(image?.output).toBe("Image generated.");
  const attachment = image?.attachments?.[0];
  expect(attachment?.mediaType).toBe("image/png");
  if (!attachment) throw new Error("the test image was not stored");
  const id = AttachmentId.parse(attachment.id);
  expect(readFileSync(h.attachments.fileFor(id))).toEqual(png);
  expect(h.attachments.get(h.owner.user.id, id)).not.toBeNull();
  expect(h.attachments.get(h.member.user.id, id)).toBeNull();
  expect(JSON.stringify(image)).not.toContain("provider-file-name");

  adapterOf(h, "web_search").run = async () => ({
    status: "ok",
    output: "Top news: \u001b[2Jhttps://example.com/a",
    truncated: false,
  });
  const search = await h.methods?.["capability.test"]?.(h.conn(), {
    slot: "web_search",
    selection: h.pick("web_search"),
    input: { text: "tech news" },
  });
  expect(search?.output).toContain("https://example.com/a");
  expect(search?.output).not.toContain("\u001b");
  expect(search?.attachments).toBeUndefined();
});

test("generated audio is stored for the run user and transcription receives only that user's audio blob", async () => {
  const h = setup();
  await h.set("tts", h.pick("tts"));
  await h.set("stt", h.pick("stt"));
  adapterOf(h, "tts").run = async () => ({
    status: "ok",
    output: "speech.wav",
    truncated: false,
    media: { bytes: audio, mediaType: "audio/wav" },
  });
  const result = await h.service.tools
    .find((t) => t.def.spec.name === "speak")
    ?.run({ text: "hello" }, h.ctx());
  const attachment = result?.attachments?.[0];
  expect(attachment?.mediaType).toBe("audio/wav");
  if (!attachment) throw new Error("audio was not saved");
  expect(readFileSync(h.attachments.fileFor(attachment.id))).toEqual(audio);
  expect(h.attachments.get(h.member.user.id, attachment.id)).toBeNull();
  let heard: Blob | undefined;
  adapterOf(h, "stt").run = async (_input, ctx) => {
    heard = ctx.attachment;
    return { status: "ok", output: "hello", truncated: false };
  };
  const transcribe = h.service.tools.find(
    (t) => t.def.spec.name === "transcribe",
  );
  expect(
    (await transcribe?.run({ attachmentId: attachment.id }, h.ctx()))?.status,
  ).toBe("ok");
  if (!heard) throw new Error("transcription received no audio");
  expect(Buffer.from(await heard.arrayBuffer())).toEqual(audio);
  heard = undefined;
  expect(
    (
      await transcribe?.run(
        { attachmentId: attachment.id },
        { ...h.ctx(), userId: h.member.user.id },
      )
    )?.status,
  ).toBe("error");
  expect(heard).toBeUndefined();
});

for (const media of [
  { mediaType: "audio/mpeg", bytes: Buffer.from("ID3audio") },
  { mediaType: "audio/wav", bytes: audio },
  { mediaType: "audio/ogg", bytes: Buffer.from("OggSaudio") },
  { mediaType: "audio/webm", bytes: Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0]) },
  { mediaType: "video/mp4", bytes: Buffer.from("0000ftypvideo") },
  { mediaType: "video/webm", bytes: Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0]) },
] as const) {
  test(`${media.mediaType} attachments retain signature validation and the existing size cap`, async () => {
    const h = setup();
    const saved = await h.attachments.save(
      h.owner.user.id,
      newId("toolCall"),
      media,
    );
    expect(h.attachments.get(h.owner.user.id, saved.id)?.mediaType).toBe(
      media.mediaType,
    );
    await expect(
      h.attachments.save(h.owner.user.id, newId("toolCall"), {
        ...media,
        bytes: Buffer.from("<script>bad</script>"),
      }),
    ).rejects.toThrow("bytes do not match");
    await expect(
      h.attachments.save(h.owner.user.id, newId("toolCall"), {
        ...media,
        bytes: Buffer.alloc(LIMITS.attachmentBytes + 1),
      }),
    ).rejects.toThrow("oversized");
    expect(
      ClientToHub["capability.test"].params.safeParse({
        slot: "image",
        selection: h.pick("image"),
        input: { text: "x".repeat(16001) },
      }).success,
    ).toBe(false);
  });
}

async function runModel(
  h: ReturnType<typeof setup>,
  extra: Partial<AgentLoopOptions> = {},
) {
  const seen: mockLlm.LlmRequest[] = [];
  const llm = new mockLlm.MockLlm([
    (request) => {
      seen.push(request);
      return mockLlm.reply({ text: "done" });
    },
  ]);
  const agent = createAgentLoop({
    storage: h.storage,
    logger: silentLogger,
    stream: createEventStream({ storage: h.storage, logger: silentLogger }),
    router: {
      call: async () => {
        throw new Error("no device call expected");
      },
    },
    devices: () => ({
      handles: [],
      online: [],
      prompt: () => "",
      resolve: () => null,
    }),
    provider: () => ({ llm, model: "m1" }),
    tools: [],
    hubTools: h.service.tools,
    capabilityTools: (userId, bot) =>
      h.service.tools
        .filter((t) => t.offeredTo?.(userId, bot))
        .map((t) => t.def.spec.name),
    capabilityContext: h.service.context,
    authorize: () => ({ decision: "allow" }),
    ...extra,
  });
  const sent = await agent.send(h.owner.user.id, {
    conversationId: h.owner.conversation.id,
    text: "what capabilities do you have?",
  });
  await sent.done;
  return seen;
}

test("model requests register only effective configured slots and self-knowledge names their provider and model", async () => {
  const h = setup();
  const none = await runModel(h);
  expect(none[0]?.tools ?? []).toEqual([]);
  await h.set("image", h.pick("image"));
  await h.set("tts", h.pick("tts"));
  const seen = await runModel(h);
  expect(seen[0]?.tools?.map((t) => t.name).sort()).toEqual([
    "generate_image",
    "speak",
  ]);
  const system = seen[0]?.messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n");
  expect(system).toContain('image: owner provider; model "fake-image"');
  expect(system).toContain('tts: owner provider; model "fake-tts"');
  expect(system).not.toContain("vault:");
  h.storage.bots.update(h.owner.user.id, h.owner.bot.id, {
    capabilities: { video: h.pick("video") },
  });
  const override = await runModel(h);
  expect(override[0]?.tools?.map((t) => t.name)).toContain(
    CAPABILITY_TOOLS.video,
  );
});

test("a generated result URL remains linkable when its media cannot fit the attachment store", async () => {
  const h = setup();
  await h.set("video", h.pick("video"));
  adapterOf(h, "video").run = async () => ({
    status: "ok",
    output: "Your video",
    truncated: true,
    url: "https://media.example.test/video.mp4",
    media: {
      mediaType: "video/mp4",
      bytes: Buffer.alloc(LIMITS.attachmentBytes + 1),
    },
  });
  const result = await h.service.tools
    .find((t) => t.def.spec.name === "generate_video")
    ?.run({ text: "sunrise" }, h.ctx());
  expect(result?.status).toBe("ok");
  expect(result?.truncated).toBe(true);
  expect(result?.output).toContain("https://media.example.test/video.mp4");
  expect(result?.attachments).toBeUndefined();
  expect(h.storage.attachments.count(h.owner.user.id)).toBe(0);
});

test("Hub-generated attachments reach the final answer and tool trace through the agent loop", async () => {
  const h = setup();
  await h.set("tts", h.pick("tts"));
  adapterOf(h, "tts").run = async () => ({
    status: "ok",
    output: "speech.wav",
    truncated: false,
    media: { bytes: audio, mediaType: "audio/wav" },
  });
  const llm = new mockLlm.MockLlm([
    mockLlm.reply({ toolCalls: [{ name: "speak", args: { text: "hello" } }] }),
    mockLlm.reply({ text: "Here is the audio." }),
  ]);
  await runModel(h, { provider: () => ({ llm, model: "m1" }) });
  const answer = h.storage.messages
    .listByConversation(h.owner.user.id, h.owner.conversation.id)
    .find((m) => m.text === "Here is the audio.");
  expect(answer?.attachments?.[0]?.mediaType).toBe("audio/wav");
  if (!answer?.runId) throw new Error("the run did not answer");
  const trace = h.storage.traceSteps
    .listForRun(h.owner.user.id, answer.runId)
    .find((s) => s.kind === "tool_result" && s.attachments?.length);
  expect(trace?.kind === "tool_result" ? trace.attachments : []).toEqual(
    answer.attachments,
  );
});

test("the image slot switches from xAI to a discovered NanoGPT model and stores the downloaded image for the run user", async () => {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKfQAAAAASUVORK5CYII=",
    "base64",
  );
  const calls: string[] = [];
  const providerFetch = (p: CapabilityContext["provider"]) => async () => {
    calls.push(p.name);
    return Response.json({
      data: [{ url: "https://media.example.test/cat.png" }],
    });
  };
  const h = setup([
    ...xaiAdapters({
      fetch: providerFetch,
      lookup: async () => ["93.184.216.34"],
      mediaFetch: async () =>
        new Response(png, { headers: { "content-type": "image/png" } }),
    }),
    ...openAiCapabilityAdapters({
      providerFetch,
      lookup: async () => ["93.184.216.34"],
      fetch: async (url) =>
        url.includes("image-models")
          ? Response.json({ data: [{ id: "nano-image" }] })
          : new Response(png),
    }),
  ]);
  const xai = h.storage.providers.update(h.owner.user.id, h.owner.provider.id, {
    name: "xAI",
    baseUrl: "https://api.x.ai/v1",
    models: ["grok-imagine-image-2.0"],
  });
  if (!xai) throw new Error("missing provider");
  const nano = h.storage.providers.create(h.owner.user.id, {
    id: newId("provider"),
    scope: "user",
    createdAt: 1000,
    name: "NanoGPT",
    kind: "openai-compatible",
    auth: "api_key",
    baseUrl: "https://api.nano-gpt.com/v1",
    enabled: true,
  });
  const tool = h.service.tools.find(
    (t) => t.def.spec.name === "generate_image",
  );
  if (!tool) throw new Error("no generate_image tool");
  await h.set("image", { providerId: xai.id, model: "grok-imagine-image-2.0" });
  expect((await tool.run({ text: "a cat" }, h.ctx())).status).toBe("ok");
  await h.set("image", { providerId: nano.id, model: "nano-image" });
  const result = await tool.run({ text: "a cat" }, h.ctx());
  expect(result.status).toBe("ok");
  expect(calls).toEqual(["xAI", "NanoGPT"]);
  expect(h.service.selections().image).toEqual({
    providerId: nano.id,
    model: "nano-image",
  });
  const attachment = result.attachments?.[0];
  expect(attachment?.mediaType).toBe("image/png");
  if (!attachment) throw new Error("missing downloaded attachment");
  expect(readFileSync(h.attachments.fileFor(attachment.id))).toEqual(png);
  expect(h.attachments.get(h.member.user.id, attachment.id)).toBeNull();
});
