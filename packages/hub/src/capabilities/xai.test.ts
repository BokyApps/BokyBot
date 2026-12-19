import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CapabilitySlot, newId, type Provider } from "@bokybot/protocol";
import { fixtures, mockLlm } from "@bokybot/protocol/testing";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import { createAgentLoop } from "../agent/loop.ts";
import { structuralJpegNormalizer } from "../attachments/jpeg.ts";
import { createAttachmentStore } from "../attachments/store.ts";
import type { ClientConnection } from "../connection.ts";
import { silentLogger } from "../log.ts";
import { createEventStream } from "../stream/index.ts";
import type { CapabilityContext } from "./registry.ts";
import { createCapabilities } from "./service.ts";
import { isXaiProvider, xaiAdapters } from "./xai.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});
const jpeg = new Uint8Array([255, 216, 255, 0, 255, 217]);
const provider: Provider = {
  ...fixtures.provider,
  baseUrl: "https://api.x.ai/v1",
  auth: "api_key",
};

function fake(
  reply: (req: Request) => Response | Promise<Response>,
  timeoutMs = 1000,
) {
  const requests: Request[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      requests.push(req.clone());
      return reply(req);
    },
  });
  cleanup.push(() => server.stop(true));
  const adapters = xaiAdapters({
    fetch: () => (url, init) =>
      fetch(new URL(new URL(url).pathname, server.url), init),
    mediaFetch: (url, init) =>
      fetch(new URL(new URL(url).pathname, server.url), init),
    lookup: async () => ["93.184.216.34"],
    pollIntervalMs: 1,
    timeoutMs,
  });
  function context(
    slot: CapabilitySlot,
    extra: Partial<CapabilityContext> = {},
  ): CapabilityContext {
    const adapter = adapters.find((a) => a.slot === slot);
    if (!adapter) throw new Error("missing adapter");
    const models = adapter.models(provider) as readonly string[];
    return {
      userId: provider.userId,
      provider,
      selection: { providerId: provider.id, model: models[0] ?? "" },
      tainted: false,
      signal: new AbortController().signal,
      ...extra,
    };
  }
  const run = (
    slot: CapabilitySlot,
    extra: Partial<CapabilityContext> = {},
  ) => {
    const adapter = adapters.find((a) => a.slot === slot);
    if (!adapter) throw new Error("missing adapter");
    return adapter.run({ text: "hello" }, context(slot, extra));
  };
  return { adapters, context, run, requests };
}

test("xAI offers every slot only for its API-key endpoint or its own subscription", () => {
  const h = fake(() => Response.json({}));
  expect(h.adapters.map((a) => a.slot)).toEqual([
    "stt",
    "tts",
    "image",
    "video",
    "x_search",
    "web_search",
  ]);
  expect(isXaiProvider(provider)).toBe(true);
  expect(
    isXaiProvider({
      ...provider,
      auth: "oauth",
      subscription: "xai",
      baseUrl: "https://ignored.example",
    }),
  ).toBe(true);
  for (const baseUrl of [
    "https://api.x.ai.evil.test/v1",
    "http://api.x.ai/v1",
    "https://user@api.x.ai/v1",
    "https://api.x.ai/other",
  ]) {
    expect(isXaiProvider({ ...provider, baseUrl })).toBe(false);
  }
  expect(
    isXaiProvider({ ...provider, auth: "oauth", subscription: "openai" }),
  ).toBe(false);
});

for (const slot of ["image", "video"] as const) {
  test(`${slot} generation polls pending results, reports progress and downloads typed media`, async () => {
    let polls = 0;
    let shape: unknown;
    const h = fake(async (req) => {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/generations")) {
        shape = await req.json();
        return Response.json({ request_id: "job-1" });
      }
      if (path.endsWith("/job-1")) {
        if (++polls === 1)
          return Response.json({ status: "pending" }, { status: 202 });
        return Response.json({
          status: "done",
          ...(slot === "image"
            ? { data: [{ url: "https://media.x.ai/result" }] }
            : { video: { url: "https://media.x.ai/result" } }),
        });
      }
      return new Response(
        slot === "image" ? jpeg : Buffer.from("0000ftypvideo"),
        {
          headers: {
            "content-type": slot === "image" ? "image/jpeg" : "video/mp4",
          },
        },
      );
    });
    const progress: string[] = [];
    const result = await h.run(slot, {
      progress: (text) => progress.push(text),
    });
    expect(result.status).toBe("ok");
    expect(result.media?.mediaType).toBe(
      slot === "image" ? "image/jpeg" : "video/mp4",
    );
    expect(shape).toEqual({
      model: h.context(slot).selection.model,
      prompt: "hello",
      ...(slot === "image" ? { n: 1, response_format: "url" } : {}),
    });
    expect(polls).toBe(2);
    expect(progress).toEqual([
      `xAI is generating your ${slot}; waiting for the result.`,
    ]);
    expect(h.requests.map((r) => r.method)).toEqual([
      "POST",
      "GET",
      "GET",
      "GET",
    ]);
    expect(h.requests.at(-1)?.headers.has("authorization")).toBe(false);
  });
}

test("a synchronous image result is downloaded without unnecessary polling", async () => {
  const h = fake((req) =>
    new URL(req.url).pathname.endsWith("/generations")
      ? Response.json({ data: [{ url: "https://media.x.ai/result" }] })
      : new Response(jpeg, { headers: { "content-type": "image/jpeg" } }),
  );
  expect((await h.run("image")).media?.bytes).toEqual(jpeg);
  expect(h.requests).toHaveLength(2);
});

test("speech uses the configured voice and language, defaults to eve and auto, and returns audio bytes", async () => {
  const shapes: unknown[] = [];
  const h = fake(async (req) => {
    shapes.push(await req.json());
    return new Response("ID3audio", {
      headers: { "content-type": "audio/mpeg" },
    });
  });
  expect((await h.run("tts")).media?.mediaType).toBe("audio/mpeg");
  const ctx = h.context("tts");
  await h.run("tts", {
    selection: { ...ctx.selection, options: { voice: "ara", language: "de" } },
  });
  expect(shapes).toEqual([
    { text: "hello", voice_id: "eve", language: "auto" },
    { text: "hello", voice_id: "ara", language: "de" },
  ]);
  expect(h.requests.every((r) => new URL(r.url).pathname === "/v1/tts")).toBe(
    true,
  );
});

test("transcription sends bounded audio as the last multipart field and returns its text", async () => {
  let fields: string[] = [];
  let audio = "";
  let model: unknown;
  const h = fake(async (req) => {
    const form = await req.formData();
    fields = [...form.keys()];
    model = form.get("model");
    const file = form.get("file");
    audio = file instanceof Blob ? await file.text() : "";
    return Response.json({ text: "spoken words" });
  });
  expect(
    (
      await h.run("stt", {
        attachment: new Blob(["ID3audio"], { type: "audio/mpeg" }),
      })
    ).output,
  ).toBe("spoken words");
  expect(fields).toEqual(["model", "file"]);
  expect(model).toBe("grok-voice-transcribe-2.0");
  expect(audio).toBe("ID3audio");
  expect(new URL(h.requests[0]?.url ?? "").pathname).toBe("/v1/stt");
  expect((await h.run("stt")).error?.code).toBe("invalid_input");
  expect(h.requests).toHaveLength(1);
});

for (const slot of ["x_search", "web_search"] as const) {
  test(`${slot} uses Responses server-side tools and preserves citation links`, async () => {
    let shape: unknown;
    const h = fake(async (req) => {
      shape = await req.json();
      return Response.json({
        output: [
          {
            type: "message",
            content: [
              {
                type: "output_text",
                text: "A post",
                annotations: [
                  {
                    type: "url_citation",
                    url: "https://x.com/user/status/123",
                  },
                  { type: "url_citation", url: "javascript:bad" },
                ],
              },
            ],
          },
        ],
        citations: ["https://example.com/source"],
      });
    });
    const result = await h.run(slot);
    expect(result.output).toContain("https://x.com/user/status/123");
    expect(result.output).toContain("https://example.com/source");
    expect(result.output).not.toContain("javascript:");
    expect(shape).toEqual({
      model: h.context(slot).selection.model,
      input: [{ role: "user", content: "hello" }],
      tools: [{ type: slot }],
      stream: false,
    });
    expect(new URL(h.requests[0]?.url ?? "").pathname).toBe("/v1/responses");
  });
}

for (const slot of [
  "stt",
  "tts",
  "image",
  "video",
  "x_search",
  "web_search",
] as const) {
  test(`${slot} maps subscription refusals to the API-key message and never echoes a provider error`, async () => {
    for (const status of [401, 403, 429, 500, 410]) {
      const h = fake(() => new Response("secret-canary", { status }));
      const result = await h.run(slot, {
        provider: { ...provider, auth: "oauth", subscription: "xai" },
        attachment: new Blob(["ID3audio"], { type: "audio/mpeg" }),
      });
      expect(result.status).toBe("error");
      expect(result.error?.code).toBe(
        [401, 403].includes(status)
          ? "xai_api_key_required"
          : status === 429
            ? "rate_limited"
            : "xai_http_error",
      );
      if ([401, 403].includes(status))
        expect(result.output).toBe("this endpoint needs an xAI API key");
      expect(JSON.stringify(result)).not.toContain("secret-canary");
    }
  });
}

test("failed generation, malformed output, timeouts and cancellation terminate without provider details", async () => {
  for (const data of [
    { status: "failed", error: { message: "secret-canary" } },
    { status: "expired" },
    { nonsense: true },
  ]) {
    const h = fake(() => Response.json(data));
    expect((await h.run("image")).status).toBe("error");
  }
  const h = fake(
    () => Response.json({ request_id: "job", status: "pending" }),
    20,
  );
  expect((await h.run("video")).error?.code).toBe("timeout");
  const before = h.requests.length;
  expect(
    (await h.run("video", { signal: AbortSignal.abort() })).error?.code,
  ).toBe("cancelled");
  expect(h.requests).toHaveLength(before);
  const controller = new AbortController();
  const cancelled = fake(() => Response.json({ request_id: "job" }));
  expect(
    (
      await cancelled.run("video", {
        signal: controller.signal,
        progress: () => controller.abort(),
      })
    ).error?.code,
  ).toBe("cancelled");
  expect(cancelled.requests).toHaveLength(1);
});

test("the Settings test exposes the fixed API-key-required message", async () => {
  const storage = memoryStorage();
  cleanup.push(() => storage.close());
  const owner = seedTenant(storage, "owner", "owner");
  storage.providers.delete(owner.user.id, owner.provider.id);
  storage.providers.create(owner.user.id, {
    ...owner.provider,
    baseUrl: "https://api.x.ai/v1",
    auth: "oauth",
    subscription: "xai",
  });
  const h = fake(() => new Response("secret-canary", { status: 403 }));
  const dir = mkdtempSync(join(tmpdir(), "xai-test-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const service = createCapabilities({
    storage,
    ownerId: owner.user.id,
    adapters: h.adapters,
    attachments: createAttachmentStore({
      dir,
      attachments: storage.attachments,
      jpeg: structuralJpegNormalizer,
    }),
  });
  const result = await service.handler.client.methods?.["capability.test"]?.(
    { identity: { userId: owner.user.id } } as unknown as ClientConnection,
    {
      slot: "image",
      selection: {
        providerId: owner.provider.id,
        model: "grok-imagine-image-2.0",
      },
      input: { text: "hello" },
    },
  );
  expect(result).toEqual({
    ok: false,
    output: "this endpoint needs an xAI API key",
  });
});

test("an xAI image reaches the final chat attachment, progress reaches the trace and search links reach the model", async () => {
  const h = fake((req) => {
    const path = new URL(req.url).pathname;
    if (path.endsWith("/generations"))
      return Response.json({ request_id: "job" });
    if (path.endsWith("/job"))
      return Response.json({
        status: "done",
        data: [{ url: "https://media.x.ai/image" }],
      });
    if (path.endsWith("/responses"))
      return Response.json({
        output: [
          {
            type: "message",
            content: [
              {
                type: "output_text",
                text: "Found it",
                annotations: [
                  {
                    type: "url_citation",
                    url: "https://x.com/user/status/123",
                  },
                ],
              },
            ],
          },
        ],
      });
    return new Response(jpeg, { headers: { "content-type": "image/jpeg" } });
  });
  const storage = memoryStorage();
  cleanup.push(() => storage.close());
  const owner = seedTenant(storage, "owner", "owner");
  storage.providers.update(owner.user.id, owner.provider.id, {
    baseUrl: "https://api.x.ai/v1",
  });
  storage.db
    .query(
      "INSERT INTO capability_settings (user_id, selections) VALUES (?, ?)",
    )
    .run(
      owner.user.id,
      JSON.stringify({
        image: {
          providerId: owner.provider.id,
          model: "grok-imagine-image-2.0",
        },
        x_search: { providerId: owner.provider.id, model: "grok-4.7" },
      }),
    );
  const dir = mkdtempSync(join(tmpdir(), "xai-chat-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const service = createCapabilities({
    storage,
    ownerId: owner.user.id,
    adapters: h.adapters,
    attachments: createAttachmentStore({
      dir,
      attachments: storage.attachments,
      jpeg: structuralJpegNormalizer,
    }),
  });
  const llm = new mockLlm.MockLlm([
    mockLlm.reply({
      toolCalls: [
        { name: "generate_image", args: { text: "cat" } },
        { name: "x_search", args: { text: "cats" } },
      ],
    }),
    mockLlm.reply({
      text: "Here is your image and post: https://x.com/user/status/123",
    }),
  ]);
  const agent = createAgentLoop({
    storage,
    logger: silentLogger,
    stream: createEventStream({ storage, logger: silentLogger }),
    router: {
      call: async () => {
        throw new Error("no node call expected");
      },
    },
    devices: () => ({
      handles: [],
      online: [],
      prompt: () => "",
      resolve: () => null,
    }),
    provider: () => ({ llm, model: "test" }),
    tools: [],
    hubTools: service.tools,
    capabilityTools: (userId, bot) =>
      service.tools
        .filter((t) => t.offeredTo?.(userId, bot))
        .map((t) => t.def.spec.name),
    authorize: () => ({ decision: "allow" }),
  });
  const run = await agent.send(owner.user.id, {
    conversationId: owner.conversation.id,
    text: "draw and search",
  });
  await run.done;
  const answer = storage.messages
    .listByConversation(owner.user.id, owner.conversation.id)
    .find((m) => m.role === "assistant");
  expect(answer?.attachments?.[0]?.mediaType).toBe("image/jpeg");
  expect(
    llm.requests
      .flatMap((r) => r.messages)
      .some(
        (m) =>
          m.role === "tool" &&
          m.content.includes("https://x.com/user/status/123"),
      ),
  ).toBe(true);
  expect(answer?.runId).toBeDefined();
  const notes = storage.traceSteps
    .listForRun(owner.user.id, answer?.runId ?? newId("run"))
    .filter((s) => s.kind === "note");
  expect(
    notes.some(
      (n) => n.kind === "note" && n.text.includes("waiting for the result"),
    ),
  ).toBe(true);
});
