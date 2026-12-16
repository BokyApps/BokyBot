import { STT_AUDIO_MAX_BYTES } from "@bokybot/protocol";

/**
 * Voice dictation limits shared by the transport (`server.ts`) and the transcribe route
 * (`chat-routes.ts`). A leaf module so the server imports no route code.
 */

/**
 * The largest clip `POST /api/chat/voice/:botId/transcribe` accepts. Five minutes of
 * speech-optimized Opus (28 kbit/s) is about 1 MiB; Safari's AAC is larger, so the cap
 * leaves room. Only this route gets it: every other non-upload route keeps the 1 MiB JSON
 * cap. The clip is held in memory for one request and never written to disk.
 */
export const MAX_TRANSCRIBE_BYTES = STT_AUDIO_MAX_BYTES;

/** The one path the raised body cap applies to. */
export const TRANSCRIBE_PATH = /^\/api\/chat\/voice\/[^/]{1,64}\/transcribe$/;
