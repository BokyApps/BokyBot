/** DF-28: real UI + Hub, fake capability adapters, real Chromium recording/playback. */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  type CapabilityAdapter,
  createAttachmentStore,
  silentLogger,
  startHub,
} from "@bokybot/hub";
import { testConfig } from "@bokybot/hub/testing";
import { newId } from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";

interface Locator {
  click(): Promise<void>;
  fill(text: string): Promise<void>;
  inputValue(): Promise<string>;
  waitFor(): Promise<void>;
}
interface Page {
  setDefaultTimeout(ms: number): void;
  goto(url: string): Promise<unknown>;
  reload(): Promise<unknown>;
  getByRole(
    role: string,
    options?: { name: string | RegExp; exact?: boolean },
  ): Locator;
  getByLabel(label: string): Locator;
  evaluate<T>(expression: string): Promise<T>;
  waitForFunction(expression: () => unknown): Promise<void>;
  screenshot(options: { path: string }): Promise<unknown>;
  on(event: "pageerror", callback: (error: Error) => void): void;
}
interface Context {
  addCookies(
    cookies: { name: string; value: string; url: string }[],
  ): Promise<void>;
  grantPermissions(
    permissions: string[],
    options: { origin: string },
  ): Promise<void>;
  newPage(): Promise<Page>;
  close(): Promise<void>;
}
interface Browser {
  newContext(options: {
    viewport: { width: number; height: number };
    colorScheme: "light" | "dark";
  }): Promise<Context>;
  close(): Promise<void>;
}
interface Playwright {
  chromium: {
    launch(options: {
      args: string[];
      executablePath?: string;
    }): Promise<Browser>;
  };
}
const modulePath = process.env.PLAYWRIGHT_MODULE ?? "playwright-core";
const { chromium } = (await import(modulePath)) as Playwright;
const dir = await mkdtemp(join(tmpdir(), "df28-browser-"));
const proof = join(import.meta.dir, "..", ".proof", "df-28");
await mkdir(proof, { recursive: true });
// A deterministic, playable one-second WAV without an external encoder.
const wav = Buffer.alloc(44 + 16000);
wav.write("RIFF");
wav.writeUInt32LE(wav.length - 8, 4);
wav.write("WAVEfmt ", 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(8000, 24);
wav.writeUInt32LE(16000, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write("data", 36);
wav.writeUInt32LE(16000, 40);
// Fill with a 440 Hz tone so the browser's silence guard sees real audio energy.
for (let i = 0; i < 8000; i++) {
  wav.writeInt16LE(
    Math.round(Math.sin((2 * Math.PI * 440 * i) / 8000) * 12000),
    44 + i * 2,
  );
}
let transcriptions = 0;
let speeches = 0;
const adapters: CapabilityAdapter[] = (["stt", "tts"] as const).map((slot) => ({
  slot,
  providerMatch: () => true,
  models: () => [slot],
  async run(_input, ctx) {
    if (slot === "stt") {
      if (!ctx.attachment || ctx.attachment.size === 0)
        throw new Error("no recording received");
      const bytes = new Uint8Array(await ctx.attachment.arrayBuffer());
      if (bytes[0] !== 0x1a || bytes[1] !== 0x45)
        throw new Error("not a browser WebM recording");
      transcriptions++;
      return {
        status: "ok",
        output: "A voice draft to edit.",
        truncated: false,
      };
    }
    speeches++;
    return {
      status: "ok",
      output: "Speech",
      truncated: false,
      media: { bytes: wav, mediaType: "audio/wav" },
    };
  },
}));
const config = testConfig({
  dataDir: dir,
  uiDir: join(import.meta.dir, "..", "dist"),
});
const assembled = await assembleHub(config, {
  logger: silentLogger,
  capabilityAdapters: adapters,
  model: {
    llm: new mockLlm.MockLlm(
      Array.from({ length: 12 }, () => mockLlm.reply({ text: "Voice reply." })),
    ),
    model: "fake-chat",
  },
});
const server = await startHub(config, { ...assembled, logger: silentLogger });
await Bun.write(join(dir, "capture.wav"), wav);
const browser = await chromium.launch({
  args: [
    "--no-sandbox",
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    `--use-file-for-fake-audio-capture=${join(dir, "capture.wav")}`,
  ],
  ...(process.env.CHROMIUM_PATH
    ? { executablePath: process.env.CHROMIUM_PATH }
    : {}),
});
function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
const errors: string[] = [];
try {
  const claim = await fetch(`${server.url}/api/setup/admin`, {
    method: "POST",
    headers: { origin: server.url, "content-type": "application/json" },
    body: JSON.stringify({
      username: "voice-owner",
      password: "correct horse battery staple",
    }),
  });
  assert(claim.ok, "could not claim fixture Hub");
  const cookie = (claim.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const session = cookie.slice(cookie.indexOf("=") + 1);
  assembled.accounts.skipPasskeySetup(BOOTSTRAP_USER_ID);
  const s = assembled.storage;
  const provider = s.providers.create(BOOTSTRAP_USER_ID, {
    id: newId("provider"),
    name: "Fake voice provider",
    kind: "openai-compatible",
    scope: "user",
    auth: "api_key",
    baseUrl: "https://voice.example.test/v1",
    models: ["fake-chat"],
    enabled: true,
    createdAt: 1000,
  });
  const model = { providerId: provider.id, model: "fake-chat" };
  const bot = s.bots.create(BOOTSTRAP_USER_ID, {
    id: newId("bot"),
    name: "Voice Boss",
    avatar: "preset:boss",
    primary: true,
    instructions: "Be concise.",
    allowedDevices: "all",
    model,
    createdAt: 1000,
    updatedAt: 1000,
  });
  const chat = s.conversations.create(BOOTSTRAP_USER_ID, {
    id: newId("conversation"),
    botId: bot.id,
    title: "Voice and media",
    createdAt: 1001,
    updatedAt: 1001,
  });
  const store = createAttachmentStore({ dir, attachments: s.attachments });
  const audio = await store.save(BOOTSTRAP_USER_ID, newId("toolCall"), {
    mediaType: "audio/wav",
    bytes: wav,
    name: "Generated audio",
  });
  const slots = (enabled: boolean) =>
    s.db
      .query(
        "INSERT INTO capability_settings(user_id, selections) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET selections = excluded.selections",
      )
      .run(
        BOOTSTRAP_USER_ID,
        JSON.stringify(
          enabled
            ? {
                stt: { providerId: provider.id, model: "stt" },
                tts: { providerId: provider.id, model: "tts" },
              }
            : {},
        ),
      );
  slots(false);
  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 412, height: 915 },
  ]) {
    for (const colorScheme of ["light", "dark"] as const) {
      const context = await browser.newContext({ viewport, colorScheme });
      await context.addCookies([
        { name: "boky_session", value: session, url: server.url },
      ]);
      await context.grantPermissions(["microphone"], { origin: server.url });
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      page.on("pageerror", (error) => errors.push(error.message));
      // Chromium encodes a tiny video fixture itself, without a host encoder dependency.
      await page.goto(`${server.url}/healthz`);
      const encoded = await page.evaluate<{
        video: string;
        image: string;
      }>(`(async () => {
        const canvas = document.createElement('canvas'); canvas.width = 160; canvas.height = 90;
        const ctx = canvas.getContext('2d'); ctx.fillStyle = '#5058a6'; ctx.fillRect(0, 0, 160, 90);
        const stream = canvas.captureStream(10); const recorder = new MediaRecorder(stream, {mimeType:'video/webm'});
        const chunks = []; recorder.ondataavailable = e => chunks.push(e.data);
        const done = new Promise(resolve => recorder.onstop = resolve);
        recorder.start(); ctx.fillStyle = '#5058a6'; ctx.fillRect(0, 0, 160, 90); ctx.fillStyle = 'white'; ctx.font = '16px sans-serif'; ctx.fillText('Generated media', 12, 48); await new Promise(resolve => setTimeout(resolve, 200)); recorder.stop(); await done;
        stream.getTracks().forEach(track => track.stop());
        return { video: btoa(String.fromCharCode(...new Uint8Array(await new Blob(chunks).arrayBuffer()))), image: canvas.toDataURL("image/png").split(",")[1] };
      })()`);
      const video = await store.save(BOOTSTRAP_USER_ID, newId("toolCall"), {
        mediaType: "video/webm",
        bytes: Buffer.from(encoded.video, "base64"),
        name: "Generated video",
      });
      const image = await store.save(BOOTSTRAP_USER_ID, newId("toolCall"), {
        mediaType: "image/png",
        bytes: Buffer.from(encoded.image, "base64"),
        name: "Generated image",
      });
      const answer = s.messages.create(BOOTSTRAP_USER_ID, {
        id: newId("message"),
        conversationId: chat.id,
        role: "assistant",
        final: true,
        text: "Here are your generated media.\nhttps://media.example.test/result.mp4",
        attachments: [image, audio, video],
        createdAt: 1002,
      });
      s.events.append(BOOTSTRAP_USER_ID, {
        ts: 1001,
        type: "conversation.created",
        data: { conversation: chat },
      });
      s.events.append(BOOTSTRAP_USER_ID, {
        ts: 1002,
        type: "message.created",
        data: { message: answer },
      });
      const open = async (reload = false) => {
        if (reload) await page.reload();
        else await page.goto(`${server.url}/#chats`);
        await page.getByRole("button", { name: /Voice Boss/ }).click();
        await page
          .getByRole("textbox", { name: "Message", exact: true })
          .waitFor();
      };
      await open();
      await page.screenshot({
        path: join(proof, `before-${viewport.width}-${colorScheme}.png`),
      });
      assert(
        await page.evaluate(
          `!document.querySelector('button[aria-label="Record voice message"]') && !document.querySelector('button[aria-label="Read reply aloud"]')`,
        ),
        "unconfigured voice controls were shown",
      );
      slots(true);
      await open(true);
      await page.evaluate(`(() => {
        const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        window.voiceTracks = [];
        navigator.mediaDevices.getUserMedia = async options => {
          const stream = await original(options); window.voiceTracks.push(...stream.getTracks()); return stream;
        };
        window.voiceGetUserMedia = navigator.mediaDevices.getUserMedia;
      })()`);
      await page.getByRole("button", { name: "Record voice message" }).click();
      await page.getByRole("button", { name: "Stop recording" }).waitFor();

      // Wait past the dictation's short-clip guard (400 ms) for real MediaRecorder chunks,
      // then end recording through the UI.
      await page.evaluate(`new Promise(resolve => setTimeout(resolve, 800))`);
      await page.getByRole("button", { name: "Stop recording" }).click();
      await page.waitForFunction(
        () =>
          document.querySelector<HTMLTextAreaElement>(
            'textarea[aria-label="Message"]',
          )?.value === "A voice draft to edit.",
      );
      assert(
        s.messages
          .listByConversation(BOOTSTRAP_USER_ID, chat.id)
          .every((m) => m.text !== "A voice draft to edit."),
        "transcript was sent automatically",
      );
      await page
        .getByRole("textbox", { name: "Message", exact: true })
        .fill("Edited voice draft.");
      const beforeSpeech = speeches;
      await page.getByRole("button", { name: "Read reply aloud" }).click();
      await page.waitForFunction(
        () =>
          (document.querySelector<HTMLAudioElement>(
            'audio[aria-label="Spoken reply"]',
          )?.currentTime ?? 0) > 0,
      );
      await page.getByRole("button", { name: "Read reply aloud" }).click();
      assert(speeches === beforeSpeech + 1, "replay regenerated speech");
      await page.waitForFunction(
        () =>
          (document.querySelector<HTMLVideoElement>(
            'video[aria-label="Generated video"]',
          )?.readyState ?? 0) >= 1,
      );
      const geometry = await page.evaluate<{
        overflow: boolean;
        image: boolean;
        audio: boolean;
        video: boolean;
        link: boolean;
      }>(`(() => {
        const image = document.querySelector('img[alt="Generated image"]');
        return { overflow: document.documentElement.scrollWidth > innerWidth,
          image: !!image?.closest('a[target="_blank"]'),
          audio: !!document.querySelector('audio[aria-label="Generated audio"][controls]'),
          video: !!document.querySelector('video[aria-label="Generated video"][controls][playsinline]'),
          link: !!document.querySelector('a[href="https://media.example.test/result.mp4"]') };
      })()`);
      assert(
        !geometry.overflow &&
          geometry.image &&
          geometry.audio &&
          geometry.video &&
          geometry.link,
        `bad media layout: ${JSON.stringify(geometry)}`,
      );
      await page.screenshot({
        path: join(proof, `after-${viewport.width}-${colorScheme}.png`),
      });
      assert(
        await page.evaluate(
          `window.voiceTracks.every(track => track.readyState === 'ended')`,
        ),
        "recording left the microphone running",
      );
      const beforeCancel = transcriptions;
      await page.getByRole("button", { name: "Record voice message" }).click();
      await page.getByRole("button", { name: "Stop recording" }).waitFor();
      await page
        .getByRole("button", { name: "Cancel recording", exact: true })
        .click();
      assert(
        await page.evaluate(
          `window.voiceTracks.every(track => track.readyState === 'ended')`,
        ),
        "cancel left the microphone running",
      );
      assert(
        transcriptions === beforeCancel &&
          (await page
            .getByRole("textbox", { name: "Message", exact: true })
            .inputValue()) === "Edited voice draft.",
        "cancel transcribed or lost the draft",
      );
      // Permission refusal must leave the editable draft and normal send path intact.
      await page.evaluate(
        `navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('denied', 'NotAllowedError'); }`,
      );
      await page.getByRole("button", { name: "Record voice message" }).click();
      await page.getByRole("alert").waitFor();
      assert(
        (await page
          .getByRole("textbox", { name: "Message", exact: true })
          .inputValue()) === "Edited voice draft.",
        "permission failure lost the draft",
      );
      await page.screenshot({
        path: join(proof, `permission-${viewport.width}-${colorScheme}.png`),
      });
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await page.waitForFunction(
        () =>
          document.querySelector<HTMLTextAreaElement>(
            'textarea[aria-label="Message"]',
          )?.value === "",
      );
      assert(
        s.messages
          .listByConversation(BOOTSTRAP_USER_ID, chat.id)
          .some((m) => m.text === "Edited voice draft."),
        "edited transcript was not sent",
      );
      await page.waitForFunction(() =>
        document.body.textContent?.includes("Voice reply."),
      );
      await page.evaluate(
        `navigator.mediaDevices.getUserMedia = window.voiceGetUserMedia`,
      );
      await page.getByRole("button", { name: "Record voice message" }).click();
      await page.getByRole("button", { name: "Stop recording" }).waitFor();
      await page.evaluate(`new Promise(resolve => setTimeout(resolve, 350))`);
      if (viewport.width < 768) {
        await page.getByRole("button", { name: "Chats", exact: true }).click();
      }
      await page.getByRole("button", { name: "Tasks", exact: true }).click();
      assert(
        await page.evaluate(
          `window.voiceTracks.every(track => track.readyState === 'ended')`,
        ),
        "leaving chat left the microphone running",
      );
      await page.evaluate(`new Promise(resolve => setTimeout(resolve, 350))`);
      assert(
        transcriptions === beforeCancel,
        "leaving chat submitted a cancelled recording",
      );
      await context.close();
      slots(false);
      // Keep one visible fixture reply in each independent browser scenario.
      s.conversations.delete(BOOTSTRAP_USER_ID, chat.id);
      s.conversations.create(BOOTSTRAP_USER_ID, { ...chat });
      s.events.purgeConversation(BOOTSTRAP_USER_ID, chat.id);
      console.log(`DF-28 passed at ${viewport.width} ${colorScheme}`);
    }
  }
  assert(transcriptions === 4, "not every layout transcribed a real recording");
  assert(errors.length === 0, `browser errors: ${errors.join(", ")}`);
} finally {
  await browser.close();
  await server.stop();
  await assembled.close();
  await rm(dir, { recursive: true, force: true });
}
console.log(`Screenshots: ${proof}`);
