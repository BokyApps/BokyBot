/**
 * `POST /api/voice/transcribe` (U-21): the Hub turns a recorded voice note into text.
 *
 * The app records a clip and posts the bytes here; the Hub transcribes them with the
 * user's own provider (the same key and the same address rule as every other provider
 * call) and answers with the text. The app then sends that text as an ordinary chat
 * message, so a voice note needs no new wire message and no new attachment type.
 *
 * The app authenticates with its **session token** in an `Authorization: Bearer` header,
 * because it has no cookie jar; the web UI's session cookie works here too.
 *
 * The audio is capped at {@link MAX_TRANSCRIBE_BYTES}. The Hub's own request limit is
 * `BOKY_MAX_BODY_BYTES` (1 MiB by default), which is what the server enforces before the
 * route runs; the cap here is lower, so an oversized clip gets an answer instead of a
 * bare 413.
 */
import type { UserId } from "@bokybot/protocol";
import type { Context } from "hono";
import { readSessionCookie } from "../accounts/cookie.ts";
import type { Accounts } from "../accounts/service.ts";
import type { HubApp, HubEnv } from "../http.ts";
import type { Logger } from "../log.ts";
import { OpenAiTranscriber } from "./voice.ts";

const NO_STORE = { "cache-control": "no-store" };

/** The longest clip the Hub transcribes. */
export const MAX_TRANSCRIBE_BYTES = 512 * 1024;

export interface VoiceRoutesOptions {
  accounts: Accounts;
  /** The user's provider for a voice call: the base URL, the key and a guarded fetch. */
  providers: {
    resolveVoice(userId: UserId): {
      baseUrl: string;
      apiKey: string;
      fetch: (url: string, init: RequestInit) => Promise<Response>;
    } | null;
  };
  logger: Logger;
}

/** `/api/voice/*`. Mount with `startHub(config, { routes })`. */
export function voiceRoutes(options: VoiceRoutesOptions) {
  const { accounts, logger } = options;

  /** The signed-in user of a request: the app's bearer token, or the session cookie. */
  const userOf = (c: Context<HubEnv>): UserId | null => {
    const header = c.req.header("authorization") ?? "";
    const bearer = header.toLowerCase().startsWith("bearer ")
      ? header.slice(7).trim()
      : "";
    const cookie = readSessionCookie(c.req.header("cookie")).sessionCookie;
    const token = bearer !== "" ? bearer : (cookie ?? "");
    if (token === "") return null;
    return accounts.sessionUser(token);
  };

  return (app: HubApp) => {
    app.post("/api/voice/transcribe", async (c) => {
      const userId = userOf(c);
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
        filename: "voice-note.webm",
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
