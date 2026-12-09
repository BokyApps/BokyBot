import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CapabilityAdapter,
  type CapabilityContext,
  type ClientConnection,
  chatVoiceRoutes,
  createAttachmentStore,
  createCapabilities,
  createLogger,
  startHub,
} from "@bokybot/hub";
import { memoryStorage, seedTenant, testConfig } from "@bokybot/hub/testing";
import { type Attachment, newId } from "@bokybot/protocol";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const AUDIO = Buffer.from("RIFF0000WAVEdata");

/** The adapter for one slot: `setup` builds both, so a gap is a bug. */
function adapterOf(
  h: Awaited<ReturnType<typeof setup>>,
  slot: CapabilityAdapter["slot"],
): CapabilityAdapter {
  const found = h.adapters.find((adapter) => adapter.slot === slot);
  if (!found) throw new Error(`no ${slot} adapter`);
  return found;
}

async function setup(configured = true) {
  const dir = mkdtempSync(join(tmpdir(), "df28-voice-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const storage = memoryStorage();
  cleanups.push(() => storage.close());
  const owner = seedTenant(storage, "owner", "owner");
  const member = seedTenant(storage, "member");
  const logger = createLogger({ level: "error", sink: () => {} });
  logger.addSecret("provider-canary-DF28");
  const seen: { input: Record<string, unknown>; ctx: CapabilityContext }[] = [];
  const adapters: CapabilityAdapter[] = (["stt", "tts"] as const).map(
    (slot) => ({
      slot,
      providerMatch: () => true,
      models: () => [slot, `${slot}-alternate`],
      run: async (input, ctx) => {
        seen.push({ input, ctx });
        return slot === "stt"
          ? {
              status: "ok",
              output: "hello\u001b world provider-canary-DF28",
              truncated: false,
            }
          : {
              status: "ok",
              output: "speech",
              truncated: false,
              media: { bytes: AUDIO, mediaType: "audio/wav" },
            };
      },
    }),
  );
  const attachments = createAttachmentStore({
    dir,
    attachments: storage.attachments,
  });
  const capabilities = createCapabilities({
    storage,
    ownerId: owner.user.id,
    adapters,
    attachments,
  });
  const set = (slot: "stt" | "tts", model: string | null) =>
    capabilities.handler.client.methods?.["capability.set"]?.(
      { identity: { userId: owner.user.id } } as ClientConnection,
      {
        slot,
        selection: model ? { providerId: owner.provider.id, model } : null,
      },
    );
  if (configured) {
    await set("stt", "stt");
    await set("tts", "tts");
  }
  const answer = storage.messages.create(owner.user.id, {
    id: newId("message"),
    conversationId: owner.conversation.id,
    role: "assistant",
    final: true,
    text: "A reply to read.",
    createdAt: 1000,
  });
  const routes = chatVoiceRoutes({
    storage,
    capabilities,
    attachments,
    logger,
    sessionUser: (token) =>
      token === "owner"
        ? owner.user.id
        : token === "member"
          ? member.user.id
          : null,
  });
  const server = await startHub(testConfig(), { routes, logger });
  cleanups.push(() => server.stop());
  const request = (
    path: string,
    method = "GET",
    token = "owner",
    body?: BodyInit,
    extra: Record<string, string> = {},
  ) =>
    fetch(`${server.url}/api/chat/voice/${path}`, {
      method,
      headers: {
        cookie: `boky_session=${token}`,
        origin: server.url,
        ...extra,
      },
      ...(body ? { body } : {}),
    });
  const transcribe = (
    body: BodyInit = AUDIO,
    extra: Record<string, string> = {},
  ) =>
    request(`${owner.bot.id}/transcribe`, "POST", "owner", body, {
      "content-type": "audio/wav",
      ...extra,
    });
  const speak = () => request(`messages/${answer.id}/speak`, "POST");
  return {
    origin: server.url,
    storage,
    owner,
    member,
    answer,
    adapters,
    seen,
    attachments,
    set,
    request,
    transcribe,
    speak,
  };
}

test("chat voice exposes only usable slots, honors bot overrides, and never silently falls back", async () => {
  const h = await setup(false);
  expect(await (await h.request(h.owner.bot.id)).json()).toEqual({
    stt: false,
    tts: false,
  });
  expect((await h.transcribe()).status).toBe(503);
  expect((await h.speak()).status).toBe(503);
  expect(h.seen).toHaveLength(0);
  await h.set("stt", "stt");
  h.storage.bots.update(h.owner.user.id, h.owner.bot.id, {
    capabilities: {
      stt: { providerId: h.owner.provider.id, model: "stt-alternate" },
    },
  });
  expect((await h.transcribe()).status).toBe(200);
  expect(h.seen[0]?.ctx.selection.model).toBe("stt-alternate");
  h.storage.providers.delete(h.owner.user.id, h.owner.provider.id);
  expect(await (await h.request(h.owner.bot.id)).json()).toEqual({
    stt: false,
    tts: false,
  });
  expect((await h.transcribe()).status).toBe(503);
  expect(h.seen).toHaveLength(1);
});

test("a recording goes to the configured adapter without being stored or sent as a message", async () => {
  const h = await setup();
  const before = h.storage.messages.listByConversation(
    h.owner.user.id,
    h.owner.conversation.id,
  );
  const res = await h.transcribe();
  expect(res.status).toBe(200);
  const result = (await res.json()) as { text: string };
  expect(result.text).toContain("hello");
  expect(result.text).not.toContain("\u001b");
  expect(result.text).not.toContain("provider-canary-DF28");
  const heard = h.seen[0];
  if (!heard) throw new Error("the adapter saw no recording");
  const audio = heard.ctx.attachment;
  if (!audio) throw new Error("the adapter saw no attachment");
  expect(Buffer.from(await audio.arrayBuffer())).toEqual(AUDIO);
  expect(h.storage.attachments.count(h.owner.user.id)).toBe(0);
  expect(
    h.storage.messages.listByConversation(
      h.owner.user.id,
      h.owner.conversation.id,
    ),
  ).toEqual(before);
});

test("only the session's visible bot and own final bot message can spend a voice slot", async () => {
  const h = await setup();
  for (const path of [
    h.owner.bot.id,
    `${h.owner.bot.id}/transcribe`,
    `messages/${h.answer.id}/speak`,
  ]) {
    const method = path === h.owner.bot.id ? "GET" : "POST";
    expect((await h.request(path, method, "expired")).status).toBe(401);
    expect((await h.request(path, method, "member")).status).toBe(404);
  }
  expect(
    (await h.request(`messages/${h.owner.message.id}/speak`, "POST")).status,
  ).toBe(404);
  h.storage.messages.update(h.owner.user.id, h.answer.id, { final: false });
  expect((await h.speak()).status).toBe(404);
  expect(h.seen).toHaveLength(0);
  h.storage.bots.update(h.owner.user.id, h.owner.bot.id, {
    visibility: "shared",
    sharedWith: [h.member.user.id],
  });
  expect((await h.request(h.owner.bot.id, "GET", "member")).status).toBe(200);
  expect(
    (await h.request(`messages/${h.answer.id}/speak`, "POST", "member")).status,
  ).toBe(404);
});

test("cross-origin voice calls, false audio types, empty clips and oversized streamed audio never reach an adapter", async () => {
  const h = await setup();
  for (const extra of [
    { origin: "https://evil.test" },
    { "sec-fetch-site": "cross-site" },
  ]) {
    expect((await h.transcribe(AUDIO, extra)).status).toBe(403);
    expect(
      (
        await h.request(
          `messages/${h.answer.id}/speak`,
          "POST",
          "owner",
          undefined,
          extra,
        )
      ).status,
    ).toBe(403);
  }
  for (const [bytes, type] of [
    [Buffer.from("<svg onload=alert(1)>"), "audio/wav"],
    [AUDIO, "text/plain"],
    [Buffer.alloc(0), "audio/wav"],
  ] as const)
    expect((await h.transcribe(bytes, { "content-type": type })).status).toBe(
      400,
    );
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(512 * 1024 + 1));
      controller.close();
    },
  });
  expect((await h.transcribe(stream)).status).toBe(413);
  expect(h.seen).toHaveLength(0);
});

test("speech is cached per message and selection, rechecked for access, and regenerated after eviction", async () => {
  const h = await setup();
  const first = (await (await h.speak()).json()) as { attachment: Attachment };
  expect(first.attachment.mediaType).toBe("audio/wav");
  expect(await (await h.speak()).json()).toEqual(first);
  expect(h.seen).toHaveLength(1);
  expect(h.seen[0]?.input).toEqual({ text: h.answer.text });
  expect(h.attachments.get(h.member.user.id, first.attachment.id)).toBeNull();
  await h.set("tts", "tts-alternate");
  const next = (await (await h.speak()).json()) as { attachment: Attachment };
  expect(next.attachment.id).not.toBe(first.attachment.id);
  expect(h.seen).toHaveLength(2);
  await h.attachments.remove(h.owner.user.id, next.attachment.id);
  expect((await h.speak()).status).toBe(200);
  expect(h.seen).toHaveLength(3);
  await h.set("tts", null);
  expect((await h.speak()).status).toBe(503);
  expect(h.seen).toHaveLength(3);
});

test("provider failures and empty or oversized transcripts never expose provider details", async () => {
  const h = await setup();
  const stt = adapterOf(h, "stt");
  for (const output of ["", "x".repeat(65537)]) {
    stt.run = async () => ({ status: "ok", output, truncated: false });
    expect((await h.transcribe()).status).toBe(502);
  }
  stt.run = async () => {
    throw new Error("provider-canary-DF28");
  };
  const res = await h.transcribe();
  expect(res.status).toBe(502);
  expect(await res.text()).not.toContain("provider-canary-DF28");
  h.storage.messages.update(h.owner.user.id, h.answer.id, {
    text: "x".repeat(16001),
  });
  expect((await h.speak()).status).toBe(400);
});

test("a second concurrent voice request is refused before spending provider credentials", async () => {
  const h = await setup();
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  adapterOf(h, "stt").run = async () => {
    entered();
    await pending;
    return { status: "ok", output: "hello", truncated: false };
  };
  const first = h.transcribe();
  await started;
  try {
    expect((await h.speak()).status).toBe(429);
  } finally {
    release();
  }
  expect((await first).status).toBe(200);
  expect((await h.speak()).status).toBe(200);
});

test("chat recordings and replies work through the shipped xAI adapters and their real input schemas", async () => {
  const h = await setup();
  h.storage.providers.update(h.owner.user.id, h.owner.provider.id, {
    baseUrl: "https://api.x.ai/v1",
  });
  const requests: string[] = [];
  const fake = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push(path);
      if (path === "/v1/stt") {
        const form = await request.formData();
        expect(form.get("model")).toBe("grok-voice-transcribe-2.0");
        const file = form.get("file");
        expect(file).toBeInstanceOf(Blob);
        if (!(file instanceof Blob)) throw new Error("missing recording");
        expect(Buffer.from(await file.arrayBuffer())).toEqual(AUDIO);
        return Response.json({ text: "transcribed by xAI" });
      }
      expect(await request.json()).toMatchObject({
        text: h.answer.text,
        voice_id: "eve",
      });
      return new Response(AUDIO, { headers: { "content-type": "audio/wav" } });
    },
  });
  cleanups.push(() => {
    fake.stop(true);
  });
  const { xaiAdapters } = await import("@bokybot/hub");
  for (const real of xaiAdapters({
    fetch: () => (url, init) =>
      fetch(`${fake.url.origin}${new URL(url).pathname}`, init),
  })) {
    const adapter = h.adapters.find((a) => a.slot === real.slot);
    if (adapter) Object.assign(adapter, real);
  }
  for (const [slot, model] of [
    ["stt", "grok-voice-transcribe-2.0"],
    ["tts", "grok-tts"],
  ] as const)
    await h.set(slot, model);
  expect(await (await h.transcribe()).json()).toEqual({
    text: "transcribed by xAI",
  });
  expect((await h.speak()).status).toBe(200);
  expect(requests).toEqual(["/v1/stt", "/v1/tts"]);
});

test("voice accepts the same public HTTPS host behind TLS termination and refuses malformed origins", async () => {
  const h = await setup();
  expect(
    (await h.transcribe(AUDIO, { origin: h.origin.replace("http:", "https:") }))
      .status,
  ).toBe(200);
  expect((await h.transcribe(AUDIO, { origin: "null" })).status).toBe(403);
});

test("Bearer auth succeeds on GET/transcribe/speak without Origin or cookie, enforces isolation, and never falls back to cookie", async () => {
  const h = await setup();
  const bearerFetch = (
    path: string,
    method: string,
    auth: string,
    body?: BodyInit,
    extra: Record<string, string> = {},
  ) =>
    fetch(`${h.origin}/api/chat/voice/${path}`, {
      method,
      headers: {
        authorization: auth,
        ...extra,
      },
      ...(body ? { body } : {}),
    });

  // Valid Bearer works without Origin or Cookie on all three endpoints.
  const statusRes = await bearerFetch(h.owner.bot.id, "GET", "Bearer owner");
  expect(statusRes.status).toBe(200);
  expect(await statusRes.json()).toEqual({ stt: true, tts: true });

  const transcribeRes = await bearerFetch(
    `${h.owner.bot.id}/transcribe`,
    "POST",
    "Bearer owner",
    AUDIO,
    { "content-type": "audio/wav" },
  );
  expect(transcribeRes.status).toBe(200);
  expect(await transcribeRes.json()).toEqual({
    text: "hello world [redacted]",
  });

  const speakRes = await bearerFetch(
    `messages/${h.answer.id}/speak`,
    "POST",
    "Bearer owner",
  );
  expect(speakRes.status).toBe(200);
  expect(h.seen).toHaveLength(2);

  // Cross-user isolation via Bearer auth.
  expect(
    (await bearerFetch(h.owner.bot.id, "GET", "Bearer member")).status,
  ).toBe(404);
  expect(
    (
      await bearerFetch(
        `${h.owner.bot.id}/transcribe`,
        "POST",
        "Bearer member",
        AUDIO,
        { "content-type": "audio/wav" },
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await bearerFetch(
        `messages/${h.answer.id}/speak`,
        "POST",
        "Bearer member",
      )
    ).status,
  ).toBe(404);

  // Invalid or empty Bearer with valid cookie + valid Origin MUST fail closed with 401.
  for (const badAuth of ["Bearer invalid", "Bearer", "Bearer   "]) {
    expect(
      (
        await bearerFetch(h.owner.bot.id, "GET", badAuth, undefined, {
          cookie: "boky_session=owner",
          origin: h.origin,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await bearerFetch(
          `${h.owner.bot.id}/transcribe`,
          "POST",
          badAuth,
          AUDIO,
          {
            "content-type": "audio/wav",
            cookie: "boky_session=owner",
            origin: h.origin,
          },
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await bearerFetch(
          `messages/${h.answer.id}/speak`,
          "POST",
          badAuth,
          undefined,
          {
            cookie: "boky_session=owner",
            origin: h.origin,
          },
        )
      ).status,
    ).toBe(401);
  }
  expect(h.seen).toHaveLength(2);

  // Cookie-authenticated POST without Origin is strictly rejected (403), while GET without Origin works.
  expect(
    (
      await fetch(`${h.origin}/api/chat/voice/${h.owner.bot.id}`, {
        headers: { cookie: "boky_session=owner" },
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await fetch(`${h.origin}/api/chat/voice/${h.owner.bot.id}/transcribe`, {
        method: "POST",
        headers: {
          cookie: "boky_session=owner",
          "content-type": "audio/wav",
        },
        body: AUDIO,
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await fetch(`${h.origin}/api/chat/voice/messages/${h.answer.id}/speak`, {
        method: "POST",
        headers: { cookie: "boky_session=owner" },
      })
    ).status,
  ).toBe(403);
  expect(h.seen).toHaveLength(2);
});
