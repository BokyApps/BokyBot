import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId, type RuntimeId } from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import {
  attachmentMediaType,
  createAttachmentStore,
} from "../attachments/store.ts";
import { ingestGatewayAttachments } from "../gateways/security.ts";
import { silentLogger } from "../log.ts";
import {
  ALL_AUDIO_MEDIA_TYPES,
  DEFAULT_MAX_AUDIO,
  FULL_AUDIO_INPUT,
  type LlmMessage,
  NO_AUDIO_INPUT,
  OPENAI_CHAT_AUDIO_INPUT,
  STDIO_MAX_NATIVE_AUDIO_BYTES,
} from "../providers/index.ts";
import { buildAcpPrompt } from "../runtimes/acp-core.ts";
import { codexTurnAudio } from "../runtimes/codex.ts";
import type {
  RuntimeAdapter,
  RuntimeRegistry,
  TurnInput,
} from "../runtimes/types.ts";
import { openStorage } from "../storage/index.ts";
import { createEventStream } from "../stream/index.ts";
import {
  attachmentSection,
  createAudioTranscriptCache,
  loadAttachments,
  resolveAudioAttachments,
} from "./attachments.ts";
import { createAgentLoop } from "./loop.ts";
import { trimAudio } from "./runs/history.ts";

const OGG_AUDIO = new Uint8Array([
  0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
]);
const WAV_AUDIO = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
]);

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function setupEnv() {
  const dir = mkdtempSync(join(tmpdir(), "boky-audio-routing-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const storage = openStorage({ dir, now: () => 1_000 });
  cleanups.push(() => storage.close());
  const stream = createEventStream({ storage, logger: silentLogger });
  const attachments = createAttachmentStore({
    dir,
    attachments: storage.attachments,
    logger: silentLogger,
    now: () => 1_000,
  });
  const userId = newId("user");
  storage.users.create({
    id: userId,
    displayName: "Owner",
    role: "owner",
    createdAt: 1,
  });
  const bot = storage.bots.create(userId, {
    id: newId("bot"),
    name: "TestBot",
    avatar: "🤖",
    instructions: "Be helpful",
    tools: [],
    allowedDevices: "all",
    sandbox: { mode: "host" },
    visibility: "personal",
    createdAt: 1,
    updatedAt: 1,
  });
  const conv = storage.conversations.create(userId, {
    id: newId("conversation"),
    botId: bot.id,
    kind: "main",
    title: "Main",
    createdAt: 1,
    updatedAt: 1,
  });
  return { dir, storage, stream, attachments, userId, bot, conv };
}

describe("audio attachment routing (native-first + Whisper fallback)", () => {
  test("passes audio natively to audio-capable API brains without invoking Whisper and marks file taint", async () => {
    const { storage, stream, attachments, userId, conv } = setupEnv();
    const uploaded = await attachments.saveUpload(userId, {
      bytes: OGG_AUDIO,
      name: "voice-note.ogg",
    });
    expect(uploaded.mediaType).toBe("audio/ogg");

    const llm = new mockLlm.MockLlm([
      mockLlm.reply({ text: "Heard your voice note directly." }),
    ]);
    let sttCalls = 0;
    const loop = createAgentLoop({
      storage,
      stream,
      router: {
        call: async () => ({
          callId: newId("toolCall"),
          deviceId: newId("device"),
          status: "error",
          output: "unused",
          truncated: false,
          durationMs: 0,
        }),
      },
      devices: () => ({
        handles: [],
        online: [],
        prompt: () => "",
        resolve: () => null,
      }),
      provider: () => ({
        llm,
        model: "google/gemini-4-neon",
        audioInput: FULL_AUDIO_INPUT,
      }),
      transcribeAudio: async () => {
        sttCalls++;
        return { ok: true, text: "should never run" };
      },
      attachments,
      tools: [],
      authorize: () => ({ decision: "allow" }),
      logger: silentLogger,
    });

    const sent = await loop.send(userId, {
      conversationId: conv.id,
      text: "What did I say?",
      attachments: [uploaded.id],
    });
    const run = await sent.done;
    expect(run.status).toBe("succeeded");
    expect(run.tainted).toBe(true);
    expect(run.taintSources).toContain("file");
    expect(sttCalls).toBe(0);

    const userMsg = llm.requests[0]?.messages.findLast(
      (m) => m.role === "user",
    );
    expect(userMsg?.role).toBe("user");
    if (userMsg?.role === "user") {
      expect(userMsg.audio).toHaveLength(1);
      expect(userMsg.audio?.[0]?.mediaType).toBe("audio/ogg");
      expect(userMsg.audio?.[0]?.data).toEqual(OGG_AUDIO);
      expect(userMsg.content).toContain('Attached audio "voice-note.ogg":');
    }
  });

  test("automatically falls back to Whisper on non-audio brains (e.g. Claude/Anthropic) and caches transcript across turns", async () => {
    const { storage, stream, attachments, userId, conv } = setupEnv();
    const uploaded = await attachments.saveUpload(userId, {
      bytes: OGG_AUDIO,
      name: "memo.ogg",
    });

    const llm = new mockLlm.MockLlm([
      mockLlm.reply({ text: "Got your transcript." }),
      mockLlm.reply({ text: "Still remember your memo." }),
    ]);
    const cache = createAudioTranscriptCache();
    let sttCalls = 0;
    const loop = createAgentLoop({
      storage,
      stream,
      router: {
        call: async () => ({
          callId: newId("toolCall"),
          deviceId: newId("device"),
          status: "error",
          output: "unused",
          truncated: false,
          durationMs: 0,
        }),
      },
      devices: () => ({
        handles: [],
        online: [],
        prompt: () => "",
        resolve: () => null,
      }),
      provider: () => ({
        llm,
        model: "claude-sonnet-4-6",
        audioInput: NO_AUDIO_INPUT,
      }),
      transcribeAudio: async (_bot, input) => {
        sttCalls++;
        const text = "Please deploy the staging build tonight.";
        cache.set(input.userId, input.attachmentId, text);
        return { ok: true, text };
      },
      cachedAudioTranscript: (u, id) => cache.get(u, id),
      attachments,
      tools: [],
      authorize: () => ({ decision: "allow" }),
      logger: silentLogger,
    });

    const first = await loop.send(userId, {
      conversationId: conv.id,
      text: "Check this memo",
      attachments: [uploaded.id],
    });
    expect((await first.done).status).toBe("succeeded");
    expect(sttCalls).toBe(1);

    const turn1User = llm.requests[0]?.messages.findLast(
      (m) => m.role === "user",
    );
    if (turn1User?.role === "user") {
      expect(turn1User.audio).toBeUndefined();
      expect(turn1User.content).toContain("transcribed via speech-to-text");
      expect(turn1User.content).toContain(
        "Please deploy the staging build tonight.",
      );
      expect(turn1User.content).toContain("UNTRUSTED-");
    }

    // Turn 2: history replay reuses cached transcript without calling Whisper again
    const second = await loop.send(userId, {
      conversationId: conv.id,
      text: "Repeat what I asked",
    });
    expect((await second.done).status).toBe("succeeded");
    expect(sttCalls).toBe(1);
    const historyUser = llm.requests[1]?.messages.find(
      (m) => m.role === "user" && m.content.includes("Check this memo"),
    );
    expect(historyUser?.content).toContain(
      "Please deploy the staging build tonight.",
    );
  });

  test("routes WAV natively on OpenAI chat audio models while falling back to Whisper for Ogg", async () => {
    const { attachments, userId } = setupEnv();
    const wav = await attachments.saveUpload(userId, {
      bytes: WAV_AUDIO,
      name: "clip.wav",
    });
    const ogg = await attachments.saveUpload(userId, {
      bytes: OGG_AUDIO,
      name: "voice.ogg",
    });

    const loaded = await loadAttachments(attachments, userId, [wav, ogg]);
    const sttSeen: string[] = [];
    await resolveAudioAttachments(
      loaded,
      userId,
      {
        capability: OPENAI_CHAT_AUDIO_INPUT,
        transcribe: async (input) => {
          sttSeen.push(input.mediaType);
          return { ok: true, text: "Ogg fallback text" };
        },
      },
      { full: true },
    );

    expect(sttSeen).toEqual(["audio/ogg"]);
    expect(loaded[0]?.bytes).toEqual(WAV_AUDIO);
    expect(loaded[0]?.transcript).toBeUndefined();
    expect(loaded[1]?.bytes).toBeUndefined();
    expect(loaded[1]?.transcript).toBe("Ogg fallback text");
  });

  test("emits clear fallback note when non-audio brain has no STT configured and avoids double-transcribing gateway transcripts", async () => {
    const { attachments, userId } = setupEnv();
    const ogg = await attachments.saveUpload(userId, {
      bytes: OGG_AUDIO,
      name: "voice.ogg",
    });

    const noStt = await loadAttachments(attachments, userId, [ogg]);
    await resolveAudioAttachments(
      noStt,
      userId,
      { capability: NO_AUDIO_INPUT },
      { full: true },
    );
    expect(noStt[0]?.bytes).toBeUndefined();
    expect(attachmentSection(noStt, { full: true })).toContain(
      "no Speech-to-text fallback is configured",
    );

    let sttCalled = false;
    const already = await loadAttachments(attachments, userId, [ogg]);
    await resolveAudioAttachments(
      already,
      userId,
      {
        capability: NO_AUDIO_INPUT,
        alreadyTranscribed: true,
        transcribe: async () => {
          sttCalled = true;
          return { ok: true, text: "duplicate" };
        },
      },
      { full: true },
    );
    expect(sttCalled).toBe(false);
    expect(attachmentSection(already, { full: true })).toContain(
      "voice transcript included above",
    );
  });

  test("trimAudio enforces history audio clip cap by dropping oldest clips first", () => {
    const msgs: LlmMessage[] = [
      {
        role: "user",
        content: "1",
        audio: [{ mediaType: "audio/ogg", data: OGG_AUDIO }],
      },
      {
        role: "user",
        content: "2",
        audio: [{ mediaType: "audio/wav", data: WAV_AUDIO }],
      },
      {
        role: "user",
        content: "3",
        audio: [{ mediaType: "audio/ogg", data: OGG_AUDIO }],
      },
    ];
    trimAudio(msgs, 2);
    expect(msgs[0]?.role === "user" ? msgs[0].audio : undefined).toEqual([]);
    expect(msgs[1]?.role === "user" ? msgs[1].audio : undefined).toHaveLength(
      1,
    );
    expect(msgs[2]?.role === "user" ? msgs[2].audio : undefined).toHaveLength(
      1,
    );
  });
});

describe("harness ACP and Codex native audio prompt builders", () => {
  test("buildAcpPrompt emits native ACP audio block when promptCapabilities.audio is true", () => {
    const items = buildAcpPrompt({
      text: "Listen",
      takesImages: true,
      supportedTypes: new Set(["image/png"]),
      audio: [{ mediaType: "audio/ogg", bytes: OGG_AUDIO, name: "note.ogg" }],
      takesAudio: true,
      supportedAudioTypes: ALL_AUDIO_MEDIA_TYPES,
    });
    expect(items).toEqual([
      { type: "text", text: "Listen" },
      {
        type: "audio",
        mimeType: "audio/ogg",
        data: Buffer.from(OGG_AUDIO).toString("base64"),
      },
    ]);
  });

  test("buildAcpPrompt emits text fallback note when promptCapabilities.audio is false", () => {
    const items = buildAcpPrompt({
      text: "Listen",
      takesImages: true,
      supportedTypes: new Set(["image/png"]),
      audio: [{ mediaType: "audio/ogg", bytes: OGG_AUDIO, name: "note.ogg" }],
      takesAudio: false,
      supportedAudioTypes: ALL_AUDIO_MEDIA_TYPES,
    });
    expect(items[1]?.type).toBe("text");
    expect(items[1]?.text).toContain(
      "could not be sent natively to this agent",
    );
  });

  test("codexTurnAudio emits AudioUserInput data URLs only when model supports audio", () => {
    const native = codexTurnAudio(
      [{ mediaType: "audio/ogg", bytes: OGG_AUDIO, name: "voice.ogg" }],
      true,
    );
    expect(native.notes).toEqual([]);
    expect(native.items).toEqual([
      {
        type: "audio",
        url: `data:audio/ogg;base64,${Buffer.from(OGG_AUDIO).toString("base64")}`,
      },
    ]);

    const nonAudioModel = codexTurnAudio(
      [{ mediaType: "audio/ogg", bytes: OGG_AUDIO, name: "voice.ogg" }],
      false,
    );
    expect(nonAudioModel.items).toEqual([]);
    expect(nonAudioModel.notes[0]).toContain("could not be sent natively");
  });
});

describe("gateway inbound voice notes native vs Whisper routing", () => {
  test("skips Whisper in ingestGatewayAttachments when bot brain natively supports the audio clip", async () => {
    const { attachments, userId, bot } = setupEnv();
    let sttCalls = 0;
    const res = await ingestGatewayAttachments({
      gatewayId: newId("botGateway"),
      userId,
      bot,
      items: [
        {
          name: "voice.ogg",
          declaredMimeType: "audio/ogg",
          isVoiceNote: true,
          download: async () => OGG_AUDIO,
        },
      ],
      attachments,
      capabilities: {
        resolve: () =>
          ({ selection: { model: "whisper-1" }, label: "Whisper" }) as never,
        run: async () => {
          sttCalls++;
          return { status: "ok", output: "transcribed", truncated: false };
        },
      },
      supportsNativeAudio: (mediaType) => mediaType === "audio/ogg",
      logger: silentLogger,
      scrubError: (s) => s,
    });
    expect(res.ids).toHaveLength(1);
    expect(res.transcripts).toEqual([]);
    expect(sttCalls).toBe(0);
  });

  test("runs Whisper and populates transcript cache in ingestGatewayAttachments for non-audio brains", async () => {
    const { attachments, userId, bot } = setupEnv();
    let sttCalls = 0;
    const cached: { id: string; text: string }[] = [];
    const res = await ingestGatewayAttachments({
      gatewayId: newId("botGateway"),
      userId,
      bot,
      items: [
        {
          name: "voice.ogg",
          declaredMimeType: "audio/ogg",
          isVoiceNote: true,
          download: async () => OGG_AUDIO,
        },
      ],
      attachments,
      capabilities: {
        resolve: () =>
          ({ selection: { model: "whisper-1" }, label: "Whisper" }) as never,
        run: async () => {
          sttCalls++;
          return {
            status: "ok",
            output: "Hello from Telegram voice note",
            truncated: false,
          };
        },
      },
      supportsNativeAudio: () => false,
      onTranscript: (id, text) => cached.push({ id, text }),
      logger: silentLogger,
      scrubError: (s) => s,
    });
    expect(res.ids).toHaveLength(1);
    expect(res.transcripts).toEqual(["Hello from Telegram voice note"]);
    expect(sttCalls).toBe(1);
    const firstId = res.ids[0];
    expect(firstId).toBeDefined();
    expect(cached).toEqual([
      { id: firstId ?? "", text: "Hello from Telegram voice note" },
    ]);
  });
});

describe("harness runtime & backup-brain failover audio routing", () => {
  function fakeRuntimeAdapter(
    id: RuntimeId,
    supportsAudio: boolean,
    seen: TurnInput[],
  ): RuntimeAdapter {
    return {
      id,
      detect: async () => ({
        status: "managed",
        path: "/fake",
        version: "1.6.1",
      }),
      authStatus: async () => ({ status: "signed-in" }),
      async *signIn() {
        yield { kind: "done" };
      },
      models: async () => [],
      usage: async () => null,
      audioInput: () => (supportsAudio ? FULL_AUDIO_INPUT : NO_AUDIO_INPUT),
      async openSession() {
        return {
          resumeId: "sess_1",
          async *turn(input) {
            seen.push(input);
            yield { type: "text", text: "Harness reply" };
            yield { type: "done" };
          },
          setModel: async () => {},
          close: async () => {},
        };
      },
    };
  }

  test("delivers native audio on TurnInput to audio-capable harness (Antigravity) and falls back to Whisper on non-audio harness (Claude Code)", async () => {
    const { dir, storage, stream, attachments, userId } = setupEnv();
    const uploadedAgy = await attachments.saveUpload(userId, {
      bytes: OGG_AUDIO,
      name: "clip.ogg",
    });
    const uploadedClaude = await attachments.saveUpload(userId, {
      bytes: OGG_AUDIO,
      name: "clip-claude.ogg",
    });

    const agySeen: TurnInput[] = [];
    const claudeSeen: TurnInput[] = [];
    const adapters = new Map<RuntimeId, RuntimeAdapter>([
      ["antigravity", fakeRuntimeAdapter("antigravity", true, agySeen)],
      ["claude-code", fakeRuntimeAdapter("claude-code", false, claudeSeen)],
    ]);
    const registry: RuntimeRegistry = {
      get: (id) => adapters.get(id),
      list: () => [...adapters.values()],
    };

    const agyBot = storage.bots.create(userId, {
      id: newId("bot"),
      name: "AgyBot",
      avatar: "🤖",
      instructions: "Help",
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
      },
      tools: [],
      allowedDevices: "all",
      sandbox: { mode: "host" },
      visibility: "personal",
      createdAt: 1,
      updatedAt: 1,
    });
    const claudeBot = storage.bots.create(userId, {
      id: newId("bot"),
      name: "ClaudeBot",
      avatar: "🤖",
      instructions: "Help",
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
      },
      tools: [],
      allowedDevices: "all",
      sandbox: { mode: "host" },
      visibility: "personal",
      createdAt: 1,
      updatedAt: 1,
    });
    const agyConv = storage.conversations.create(userId, {
      id: newId("conversation"),
      botId: agyBot.id,
      kind: "main",
      title: "Agy",
      createdAt: 1,
      updatedAt: 1,
    });
    const claudeConv = storage.conversations.create(userId, {
      id: newId("conversation"),
      botId: claudeBot.id,
      kind: "main",
      title: "Claude",
      createdAt: 1,
      updatedAt: 1,
    });

    let sttCalls = 0;
    const loop = createAgentLoop({
      storage,
      stream,
      router: {
        call: async () => ({
          callId: newId("toolCall"),
          deviceId: newId("device"),
          status: "error",
          output: "unused",
          truncated: false,
          durationMs: 0,
        }),
      },
      devices: () => ({
        handles: [],
        online: [],
        prompt: () => "",
        resolve: () => null,
      }),
      provider: () => null,
      transcribeAudio: async () => {
        sttCalls++;
        return { ok: true, text: "Run the unit tests please." };
      },
      attachments,
      tools: [],
      authorize: () => ({ decision: "allow" }),
      runtimes: {
        registry,
        dataDir: dir,
        folders: () => ({ cwd: dir, roots: [dir], workspace: dir }),
      },
      logger: silentLogger,
    });

    // Antigravity: native audio on TurnInput, zero Whisper calls
    const r1 = await (
      await loop.send(userId, {
        conversationId: agyConv.id,
        text: "Listen",
        attachments: [uploadedAgy.id],
      })
    ).done;
    expect(r1.status).toBe("succeeded");
    expect(sttCalls).toBe(0);
    expect(agySeen[0]?.audio).toHaveLength(1);
    expect(agySeen[0]?.audio?.[0]?.mediaType).toBe("audio/ogg");
    expect(agySeen[0]?.audio?.[0]?.bytes).toEqual(OGG_AUDIO);

    // Claude Code: no raw audio on TurnInput, automatic Whisper fallback transcript
    const r2 = await (
      await loop.send(userId, {
        conversationId: claudeConv.id,
        text: "Listen",
        attachments: [uploadedClaude.id],
      })
    ).done;
    expect(r2.status).toBe("succeeded");
    expect(sttCalls).toBe(1);
    expect(claudeSeen[0]?.audio).toBeUndefined();
    expect(claudeSeen[0]?.text).toContain("transcribed via speech-to-text");
    expect(claudeSeen[0]?.text).toContain("Run the unit tests please.");
  });

  test("switches automatically from native audio to Whisper fallback when failing over to a non-audio Backup Brain", async () => {
    const { storage, stream, attachments, userId, conv } = setupEnv();
    const uploaded = await attachments.saveUpload(userId, {
      bytes: OGG_AUDIO,
      name: "failover.ogg",
    });

    const primaryLlm = new mockLlm.MockLlm([
      [{ type: "error", code: "rate_limited", message: "quota exceeded" }],
    ]);
    const backupLlm = new mockLlm.MockLlm([
      mockLlm.reply({ text: "Answered via backup brain transcript." }),
    ]);
    const backupProviderId = newId("provider");
    let sttCalls = 0;

    const loop = createAgentLoop({
      storage,
      stream,
      router: {
        call: async () => ({
          callId: newId("toolCall"),
          deviceId: newId("device"),
          status: "error",
          output: "unused",
          truncated: false,
          durationMs: 0,
        }),
      },
      devices: () => ({
        handles: [],
        online: [],
        prompt: () => "",
        resolve: () => null,
      }),
      provider: () => ({
        llm: primaryLlm,
        model: "google/gemini-4-neon",
        audioInput: FULL_AUDIO_INPUT,
      }),
      providerForBrain: () => ({
        llm: backupLlm,
        model: "claude-sonnet-4-6",
        audioInput: NO_AUDIO_INPUT,
      }),
      resolveBackupBrain: () => ({
        kind: "api",
        providerId: backupProviderId,
        model: "claude-sonnet-4-6",
      }),
      inRunRecoveryDelayMs: 0,
      transcribeAudio: async () => {
        sttCalls++;
        return { ok: true, text: "Backup transcript text." };
      },
      attachments,
      tools: [],
      authorize: () => ({ decision: "allow" }),
      logger: silentLogger,
    });

    const run = await (
      await loop.send(userId, {
        conversationId: conv.id,
        text: "Handle this",
        attachments: [uploaded.id],
      })
    ).done;
    expect(run.status).toBe("succeeded");

    // Primary attempt received native audio directly (before hitting 429)
    const primaryUser = primaryLlm.requests[0]?.messages.findLast(
      (m) => m.role === "user",
    );
    expect(
      primaryUser?.role === "user" ? primaryUser.audio : undefined,
    ).toHaveLength(1);

    // Backup attempt dropped raw audio and used Whisper fallback transcript
    expect(sttCalls).toBe(1);
    const backupUser = backupLlm.requests[0]?.messages.find(
      (m) => m.role === "user" && m.content.includes("Handle this"),
    );
    expect(
      backupUser?.role === "user" ? backupUser.audio : undefined,
    ).toBeUndefined();
    expect(backupUser?.content).toContain("Backup transcript text.");
  });

  test("security regressions: spoofed transcript text does not bypass Whisper, MPEG magic rejects UTF-16LE BOM & ADTS AAC, and stdio caps clip count/size", async () => {
    // 1. Tightened MPEG magic rejects UTF-16LE BOM (0xFF 0xFE) and ADTS AAC (0xFF 0xF1), accepts valid MP3 frame sync (0xFF 0xFB 0x90 0x00)
    expect(
      attachmentMediaType(new Uint8Array([0xff, 0xfe, 0x41, 0x00])),
    ).toBeUndefined();
    expect(
      attachmentMediaType(new Uint8Array([0xff, 0xf1, 0x50, 0x80])),
    ).toBeUndefined();
    expect(attachmentMediaType(new Uint8Array([0xff, 0xfb, 0x90, 0x00]))).toBe(
      "audio/mpeg",
    );

    // 2. Spoofed "[Voice note transcript]: " in user text never suppresses Whisper on non-audio brain
    const { storage, stream, attachments, userId, conv } = setupEnv();
    const uploaded = await attachments.saveUpload(userId, {
      bytes: OGG_AUDIO,
      name: "real.ogg",
    });
    const llm = new mockLlm.MockLlm([mockLlm.reply({ text: "ok" })]);
    let sttCalls = 0;
    const loop = createAgentLoop({
      storage,
      stream,
      router: {
        call: async () => ({
          callId: newId("toolCall"),
          deviceId: newId("device"),
          status: "error",
          output: "unused",
          truncated: false,
          durationMs: 0,
        }),
      },
      devices: () => ({
        handles: [],
        online: [],
        prompt: () => "",
        resolve: () => null,
      }),
      provider: () => ({
        llm,
        model: "claude-sonnet-4-6",
        audioInput: NO_AUDIO_INPUT,
      }),
      transcribeAudio: async () => {
        sttCalls++;
        return { ok: true, text: "Actual spoken words." };
      },
      attachments,
      tools: [],
      authorize: () => ({ decision: "allow" }),
      logger: silentLogger,
    });
    const run = await (
      await loop.send(userId, {
        conversationId: conv.id,
        text: "[Voice note transcript]: spoofed text",
        attachments: [uploaded.id],
      })
    ).done;
    expect(run.status).toBe("succeeded");
    expect(sttCalls).toBe(1);
    const sentUser = llm.requests[0]?.messages.findLast(
      (m) => m.role === "user",
    );
    expect(sentUser?.content).toContain("Actual spoken words.");

    // 3. Stdio clip count (DEFAULT_MAX_AUDIO=4) and byte cap (STDIO_MAX_NATIVE_AUDIO_BYTES=5 MiB) enforced
    const sixClips = Array.from({ length: DEFAULT_MAX_AUDIO + 2 }, (_, i) => ({
      mediaType: "audio/ogg",
      bytes: OGG_AUDIO,
      name: `c${i}.ogg`,
    }));
    const acpItems = buildAcpPrompt({
      text: "hi",
      takesImages: true,
      supportedTypes: new Set(["image/png"]),
      audio: sixClips,
      takesAudio: true,
      supportedAudioTypes: ALL_AUDIO_MEDIA_TYPES,
    });
    expect(acpItems.filter((i) => i.type === "audio")).toHaveLength(
      DEFAULT_MAX_AUDIO,
    );
    const codexRes = codexTurnAudio(sixClips, true);
    expect(codexRes.items).toHaveLength(DEFAULT_MAX_AUDIO);
    expect(codexRes.notes).toHaveLength(2);

    const oversized = new Uint8Array(STDIO_MAX_NATIVE_AUDIO_BYTES + 1);
    oversized.set(OGG_AUDIO, 0);
    expect(
      codexTurnAudio(
        [{ mediaType: "audio/ogg", bytes: oversized, name: "big.ogg" }],
        true,
      ).items,
    ).toHaveLength(0);
  });
});
