// POST /api/voice/transcribe (U-21): transcribes a recorded voice clip via the user's provider.
import type { UserId } from "@bokybot/protocol";
import type { Accounts } from "../accounts/service.ts";
import { authenticateSession } from "../accounts/session-auth.ts";
import { audioFilenameForMime } from "../attachments/store.ts";
import type { HubApp } from "../http.ts";
import type { Logger } from "../log.ts";
import { OpenAiTranscriber } from "./voice.ts";

const NO_STORE = { "cache-control": "no-store" };

export const MAX_TRANSCRIBE_BYTES = 512 * 1024;

export interface VoiceRoutesOptions {
  accounts: Accounts;
  providers: {
    resolveVoice(userId: UserId): {
      baseUrl: string;
      apiKey: string;
      fetch: (url: string, init: RequestInit) => Promise<Response>;
    } | null;
  };
  logger: Logger;
}

export function voiceRoutes(options: VoiceRoutesOptions) {
  const { accounts, logger } = options;

  return (app: HubApp) => {
    app.post("/api/voice/transcribe", async (c) => {
      const { userId } = authenticateSession(
        c.req.header("authorization"),
        c.req.header("cookie"),
        (token) => (token ? accounts.sessionUser(token) : null),
      );
      if (!userId) return c.json({ error: "signed_out" }, 401, NO_STORE);
      const contentType = c.req.header("content-type") ?? "";
      if (!contentType.startsWith("audio/"))
        return c.json({ error: "invalid" }, 400, NO_STORE);
      let audio: Uint8Array;
      try {
        audio = new Uint8Array(await c.req.arrayBuffer());
      } catch {
        return c.json({ error: "invalid" }, 400, NO_STORE);
      }
      if (audio.byteLength === 0)
        return c.json({ error: "invalid" }, 400, NO_STORE);
      if (audio.byteLength > MAX_TRANSCRIBE_BYTES)
        return c.json({ error: "too_large" }, 413, NO_STORE);

      const voice = options.providers.resolveVoice(userId);
      if (!voice) {
        logger.info("a voice note arrived with no provider to transcribe it");
        return c.json({ error: "unavailable" }, 503, NO_STORE);
      }
      let transcriber: OpenAiTranscriber;
      try {
        transcriber = new OpenAiTranscriber({
          baseUrl: voice.baseUrl,
          apiKey: voice.apiKey,
          fetch: voice.fetch,
          maxAudioBytes: MAX_TRANSCRIBE_BYTES,
        });
      } catch (e) {
        logger.warn("the voice provider could not be used", { err: e });
        return c.json({ error: "unavailable" }, 503, NO_STORE);
      }
      const result = await transcriber.transcribe({
        audio,
        filename: audioFilenameForMime(contentType, "voice-note"),
      });
      if (!result.ok) {
        logger.info("a voice note could not be transcribed", {
          code: result.error.code,
        });
        return c.json({ error: result.error.code }, 502, NO_STORE);
      }
      return c.json({ text: result.text }, 200, NO_STORE);
    });
  };
}
