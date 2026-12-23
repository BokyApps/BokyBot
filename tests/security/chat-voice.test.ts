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
  dictationHints,
  isLikelySilenceHallucination,
  MAX_TRANSCRIBE_BYTES,
  openAiCapabilityAdapters,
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
    nativeAudio: false,
    nativeAudioMediaTypes: [],
    nativeAudioMaxBytes: 0,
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
    nativeAudio: false,
    nativeAudioMediaTypes: [],
    nativeAudioMaxBytes: 0,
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
      controller.enqueue(new Uint8Array(MAX_TRANSCRIBE_BYTES + 1));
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
  stt.run = async () => ({ status: "ok", output: "", truncated: false });
  const empty = await h.transcribe();
  expect(empty.status).toBe(422);
  expect(await empty.json()).toEqual({ error: "no_speech" });
  stt.run = async () => ({
    status: "ok",
    output: "x".repeat(65537),
    truncated: false,
  });
  expect((await h.transcribe()).status).toBe(502);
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
  expect(await statusRes.json()).toEqual({
    stt: true,
    tts: true,
    nativeAudio: false,
    nativeAudioMediaTypes: [],
    nativeAudioMaxBytes: 0,
  });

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

test("voice dictation: a clip up to 6 MiB is accepted on the transcribe route only; JSON routes keep 1 MiB", async () => {
  const h = await setup();
  expect(MAX_TRANSCRIBE_BYTES).toBe(6 * 1024 * 1024);
  // A 5 MiB WAV (well past the 1 MiB JSON cap) reaches the adapter, held in memory only.
  const big = Buffer.concat([AUDIO, Buffer.alloc(5 * 1024 * 1024)]);
  const ok = await h.transcribe(big);
  expect(ok.status).toBe(200);
  expect(h.seen[0]?.ctx.attachment?.size).toBe(big.byteLength);
  expect(h.storage.attachments.count(h.owner.user.id)).toBe(0);
  // Declared length over the cap: refused before the body is read.
  const over = Buffer.concat([AUDIO, Buffer.alloc(MAX_TRANSCRIBE_BYTES)]);
  expect((await h.transcribe(over)).status).toBe(413);
  // Any other route under the voice prefix still has the ordinary JSON cap.
  const speakBig = await h.request(
    `messages/${h.answer.id}/speak`,
    "POST",
    "owner",
    Buffer.alloc(2 * 1024 * 1024),
    { "content-type": "application/json" },
  );
  expect(speakBig.status).toBe(413);
  expect(h.seen).toHaveLength(1);
});

test("voice dictation: language and prompt query params are validated, forwarded, and fall back to synced preferences", async () => {
  const h = await setup();
  const input = () => h.seen.at(-1)?.input ?? {};
  // Nothing set anywhere: no hints are sent at all.
  expect((await h.transcribe()).status).toBe(200);
  expect(input()).toEqual({ text: "Transcribe the recording." });

  // Explicit query params win and are sanitized.
  const res = await h.request(
    `${h.owner.bot.id}/transcribe?language=af&prompt=${encodeURIComponent("BokyBot,\u0007 Hilda\n")}`,
    "POST",
    "owner",
    AUDIO,
    { "content-type": "audio/wav" },
  );
  expect(res.status).toBe(200);
  expect(input()).toEqual({
    text: "Transcribe the recording.",
    language: "af",
    prompt: "BokyBot, Hilda",
  });

  // Synced preferences fill in when the params are absent.
  h.storage.uiPreferences.set(h.owner.user.id, {
    dictationLanguage: "nl",
    dictationVocabulary: "Speaches, , Parakeet, speaches",
  });
  expect((await h.transcribe()).status).toBe(200);
  expect(input()).toEqual({
    text: "Transcribe the recording.",
    language: "nl",
    prompt: "Speaches, Parakeet",
  });

  // `auto` or an empty param means "no hint" and does not fall back.
  expect(
    (
      await h.request(
        `${h.owner.bot.id}/transcribe?language=auto&prompt=`,
        "POST",
        "owner",
        AUDIO,
        { "content-type": "audio/wav" },
      )
    ).status,
  ).toBe(200);
  expect(input()).toEqual({ text: "Transcribe the recording." });

  // A malformed language is refused before any provider spend.
  const before = h.seen.length;
  for (const bad of ["english", "en%26x%3D1", "e"]) {
    const refused = await h.request(
      `${h.owner.bot.id}/transcribe?language=${bad}`,
      "POST",
      "owner",
      AUDIO,
      { "content-type": "audio/wav" },
    );
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "invalid_language" });
  }
  expect(h.seen).toHaveLength(before);

  // Other users' preferences never leak into this user's request.
  h.storage.uiPreferences.set(h.member.user.id, { dictationLanguage: "fr" });
  expect((await h.transcribe()).status).toBe(200);
  expect(input().language).toBe("nl");
});

test("voice dictation: silence hallucinations from tiny clips become no_speech, real speech passes", async () => {
  const h = await setup();
  const stt = adapterOf(h, "stt");
  for (const output of [
    "Thanks for watching!",
    "you",
    "[Music]",
    "(silence)",
    "[BLANK_AUDIO]",
    "♪ ♪",
    "Subtitles by the Amara.org community",
  ]) {
    stt.run = async () => ({ status: "ok", output, truncated: false });
    const res = await h.transcribe();
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "no_speech" });
  }
  for (const output of [
    "Thank you.",
    "You did it!",
    "Please send the report",
  ]) {
    stt.run = async () => ({ status: "ok", output, truncated: false });
    const res = await h.transcribe();
    expect(res.status).toBe(200);
    expect(((await res.json()) as { text: string }).text).toBe(output);
  }
  // An adapter's own "no speech" is passed through, a rate limit is named.
  stt.run = async () => ({
    status: "error",
    output: "no speech",
    truncated: false,
    error: { code: "no_speech", message: "no speech" },
  });
  expect((await h.transcribe()).status).toBe(422);
  stt.run = async () => ({
    status: "error",
    output: "slow down",
    truncated: false,
    error: { code: "rate_limited", message: "slow down" },
  });
  const limited = await h.transcribe();
  expect(limited.status).toBe(502);
  expect(await limited.json()).toEqual({ error: "rate_limited" });

  expect(isLikelySilenceHallucination("Thanks for watching!", 1024)).toBe(true);
  expect(isLikelySilenceHallucination("Thanks for watching!", 200_000)).toBe(
    false,
  );
  expect(isLikelySilenceHallucination("[Music]", 200_000)).toBe(true);
  expect(isLikelySilenceHallucination("Thank you.", 1024)).toBe(false);
});

test("voice dictation: dictationHints treats auto, blanks and invalid codes safely", () => {
  const prefs = { dictationLanguage: "en", dictationVocabulary: "A, B" };
  expect(dictationHints({}, prefs)).toEqual({ language: "en", prompt: "A, B" });
  expect(dictationHints({ language: "AUTO" }, prefs)).toEqual({
    prompt: "A, B",
  });
  expect(dictationHints({ language: "pt-BR", prompt: "" }, prefs)).toEqual({
    language: "pt-BR",
  });
  expect(dictationHints({ language: "../x" }, prefs)).toEqual({
    error: "invalid_language",
  });
  const long = dictationHints({ prompt: "x".repeat(5000) }, prefs);
  expect("prompt" in long ? long.prompt?.length : undefined).toBe(1000);
});

test("voice dictation: a keyless local OpenAI-compatible STT server gets the forwarded hints end to end", async () => {
  const forms: FormData[] = [];
  const local = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      forms.push(await req.formData());
      return Response.json({ text: "Lokale spraak werk" });
    },
  });
  cleanups.push(() => local.stop(true));
  const dir = mkdtempSync(join(tmpdir(), "dictation-local-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const storage = memoryStorage();
  cleanups.push(() => storage.close());
  const owner = seedTenant(storage, "owner", "owner");
  storage.providers.update(owner.user.id, owner.provider.id, {
    kind: "openai-compatible",
    baseUrl: `${local.url.origin}/v1`,
    auth: "none",
    models: ["Systran/faster-whisper-small.en"],
  });
  const attachments = createAttachmentStore({
    dir,
    attachments: storage.attachments,
  });
  const capabilities = createCapabilities({
    storage,
    ownerId: owner.user.id,
    adapters: openAiCapabilityAdapters({
      providerFetch: () => (url, init) => fetch(url, init),
    }),
    attachments,
  });
  await capabilities.handler.client.methods?.["capability.set"]?.(
    { identity: { userId: owner.user.id } } as ClientConnection,
    {
      slot: "stt",
      selection: {
        providerId: owner.provider.id,
        model: "Systran/faster-whisper-small.en",
      },
    },
  );
  storage.uiPreferences.set(owner.user.id, {
    dictationLanguage: "af",
    dictationVocabulary: "BokyBot",
  });
  const server = await startHub(testConfig(), {
    routes: chatVoiceRoutes({
      storage,
      capabilities,
      attachments,
      logger: createLogger({ level: "error", sink: () => {} }),
      sessionUser: (token) => (token === "owner" ? owner.user.id : null),
    }),
  });
  cleanups.push(() => server.stop());
  const res = await fetch(
    `${server.url}/api/chat/voice/${owner.bot.id}/transcribe`,
    {
      method: "POST",
      headers: { authorization: "Bearer owner", "content-type": "audio/wav" },
      body: AUDIO,
    },
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ text: "Lokale spraak werk" });
  expect(forms[0]?.get("model")).toBe("Systran/faster-whisper-small.en");
  expect(forms[0]?.get("language")).toBe("af");
  expect(forms[0]?.get("prompt")).toBe("BokyBot");
});

test("GET /api/chat/voice/:botId exposes live native-audio capability and honors per-task brain overrides", async () => {
  const dir = mkdtempSync(join(tmpdir(), "native-audio-cap-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const storage = memoryStorage();
  cleanups.push(() => storage.close());
  const owner = seedTenant(storage, "owner", "owner");
  const other = seedTenant(storage, "other");
  const logger = createLogger({ level: "error", sink: () => {} });
  const attachments = createAttachmentStore({
    dir,
    attachments: storage.attachments,
  });
  const capabilities = createCapabilities({
    storage,
    ownerId: owner.user.id,
    adapters: [],
    attachments,
  });

  const seenOverrides: unknown[] = [];
  let capMode: "full" | "openai-chat" | "none" | "throw" = "full";
  const server = await startHub(testConfig(), {
    routes: chatVoiceRoutes({
      storage,
      capabilities,
      attachments,
      logger,
      sessionUser: (token) =>
        token === "owner"
          ? owner.user.id
          : token === "other"
            ? other.user.id
            : null,
      taskForConversation: (_userId, convId) =>
        convId === owner.conversation.id
          ? {
              brainOverride: {
                kind: "harness",
                runtimeId: "claude-code",
                accountId: "default",
                model: "claude-sonnet-4-6",
              },
            }
          : null,
      resolveAudioCapability: async (_userId, _bot, brainOverride) => {
        seenOverrides.push(brainOverride);
        if (brainOverride) {
          return { supported: false, mediaTypes: new Set(), maxBytes: 0 };
        }
        if (capMode === "throw") throw new Error("probe failed");
        if (capMode === "none") {
          return { supported: false, mediaTypes: new Set(), maxBytes: 0 };
        }
        if (capMode === "openai-chat") {
          return {
            supported: true,
            mediaTypes: new Set(["audio/wav", "audio/mpeg"]),
            maxBytes: 10 * 1024 * 1024,
          };
        }
        return {
          supported: true,
          // Includes audio/aac to verify only uploadable AttachmentMediaTypes are exposed.
          mediaTypes: new Set([
            "audio/mpeg",
            "audio/wav",
            "audio/ogg",
            "audio/webm",
            "audio/mp4",
            "audio/aac",
          ]),
          maxBytes: 5 * 1024 * 1024,
        };
      },
    }),
  });
  cleanups.push(() => server.stop());

  const getCap = (query = "", token = "owner") =>
    fetch(`${server.url}/api/chat/voice/${owner.bot.id}${query}`, {
      headers: { authorization: `Bearer ${token}` },
    });

  // Full native audio (without STT configured) exposes uploadable types and maxBytes.
  const fullRes = await getCap();
  expect(fullRes.status).toBe(200);
  const fullBody = (await fullRes.json()) as {
    stt: boolean;
    tts: boolean;
    nativeAudio: boolean;
    nativeAudioMediaTypes: string[];
    nativeAudioMaxBytes: number;
  };
  expect(fullBody.stt).toBe(false);
  expect(fullBody.nativeAudio).toBe(true);
  expect(fullBody.nativeAudioMaxBytes).toBe(5 * 1024 * 1024);
  expect(fullBody.nativeAudioMediaTypes).toContain("audio/webm");
  expect(fullBody.nativeAudioMediaTypes).toContain("audio/mp4");
  expect(fullBody.nativeAudioMediaTypes).not.toContain("audio/aac");

  // Passing the task's conversationId applies the task's non-audio brainOverride.
  const taskRes = await getCap(`?conversationId=${owner.conversation.id}`);
  expect(taskRes.status).toBe(200);
  expect(await taskRes.json()).toEqual({
    stt: false,
    tts: false,
    nativeAudio: false,
    nativeAudioMediaTypes: [],
    nativeAudioMaxBytes: 0,
  });
  expect(seenOverrides.at(-1)).toMatchObject({ runtimeId: "claude-code" });

  // A foreign conversationId is ignored (never leaks another tenant's override).
  const foreignRes = await getCap(`?conversationId=${other.conversation.id}`);
  expect(foreignRes.status).toBe(200);
  expect(seenOverrides.at(-1)).toBeUndefined();

  // OpenAI chat-completions audio models expose only wav/mp3 so WebM/M4A browsers fall back to Whisper.
  capMode = "openai-chat";
  const openaiRes = await getCap();
  expect(await openaiRes.json()).toEqual({
    stt: false,
    tts: false,
    nativeAudio: true,
    nativeAudioMediaTypes: ["audio/wav", "audio/mpeg"],
    nativeAudioMaxBytes: 10 * 1024 * 1024,
  });

  // Resolver failures fail closed to nativeAudio: false.
  capMode = "throw";
  const errRes = await getCap();
  expect(errRes.status).toBe(200);
  expect(await errRes.json()).toEqual({
    stt: false,
    tts: false,
    nativeAudio: false,
    nativeAudioMediaTypes: [],
    nativeAudioMaxBytes: 0,
  });
});
