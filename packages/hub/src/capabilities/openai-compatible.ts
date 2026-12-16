import {
  CapabilityInput,
  CapabilityOffer,
  LIMITS,
  type Provider,
  STT_AUDIO_MAX_BYTES,
} from "@bokybot/protocol";
import {
  attachmentMediaType,
  audioFilenameForMime,
} from "../attachments/store.ts";
import { egressPolicy, type PinnedFetch, pinnedFetch } from "../net/egress.ts";
import { type Lookup, resolveHost } from "../providers/hosts.ts";
import type { FetchLike } from "../providers/types.ts";
import { clipOutput, stripInvisible, toolError } from "../tools/types.ts";
import { readUpTo, withAbort } from "../tools/web/fetch.ts";
import type { CapabilityAdapter, CapabilityResult } from "./registry.ts";

const NANO_MODELS =
  "https://api.nano-gpt.com/api/v1/image-models?detailed=true";
const isNano = (p: Provider) =>
  p.baseUrl !== undefined && new URL(p.baseUrl).hostname === "api.nano-gpt.com";

/** DF-27: provider credentials stay in the service; result downloads never receive them. */
export function openAiCapabilityAdapters(options: {
  providerFetch?: (provider: Provider) => FetchLike;
  fetch?: PinnedFetch;
  lookup?: Lookup;
}): CapabilityAdapter[] {
  const fetchPublic = options.fetch ?? pinnedFetch;
  const policy = egressPolicy();
  async function publicGet(
    url: string,
    signal: AbortSignal,
  ): Promise<Response> {
    signal.throwIfAborted();
    let target = new URL(url);
    for (let hop = 0; hop <= 3; hop++) {
      if (
        !["https:", "http:"].includes(target.protocol) ||
        target.username ||
        target.password ||
        target.href.length > 4000
      )
        throw new Error("invalid media URL");
      const addresses = await withAbort(
        resolveHost(target.hostname, options.lookup),
        signal,
      );
      if (!addresses || policy.check(addresses) !== "ok")
        throw new Error("media address refused");
      const response = await withAbort(
        fetchPublic(
          target.href,
          {
            method: "GET",
            headers: {},
            redirect: "manual",
            signal,
          },
          addresses,
        ),
        signal,
      );
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (!location) throw new Error("invalid media redirect");
      target = new URL(location, target);
    }
    throw new Error("too many media redirects");
  }
  async function bytes(response: Response, max: number, signal: AbortSignal) {
    const body = await withAbort(readUpTo(response, max, signal), signal);
    if (body.cut || body.bytes.length === 0)
      throw new Error("invalid or oversized response");
    return body.bytes;
  }
  const matches = (p: Provider) =>
    p.kind === "openai-compatible" &&
    p.baseUrl !== undefined &&
    (p.auth === "api_key" || p.auth === "none");
  const modelList = (models: unknown): string[] =>
    CapabilityOffer.shape.models.parse(models);
  const NANO_MODELS_TTL_MS = 5 * 60_000;
  let nanoModelsCache: { at: number; models: string[] } | undefined;
  let nanoModelsPending: Promise<string[]> | undefined;
  const models = async (p: Provider): Promise<string[]> => {
    if (!isNano(p)) return modelList(p.models);
    if (nanoModelsCache && Date.now() - nanoModelsCache.at < NANO_MODELS_TTL_MS)
      return nanoModelsCache.models;
    if (nanoModelsPending) return nanoModelsPending;
    const task = (async () => {
      const signal = AbortSignal.timeout(15_000);
      const response = await publicGet(NANO_MODELS, signal);
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("image model discovery failed");
      }
      const json: { data?: { id?: unknown }[] } = JSON.parse(
        new TextDecoder().decode(
          await bytes(response, 2 * 1024 * 1024, signal),
        ),
      );
      if (!Array.isArray(json.data))
        throw new Error("invalid image model list");
      const parsed = modelList(json.data.map((m) => m.id));
      nanoModelsCache = { at: Date.now(), models: parsed };
      return parsed;
    })().finally(() => {
      if (nanoModelsPending === task) nanoModelsPending = undefined;
    });
    nanoModelsPending = task;
    return task;
  };
  return (["image", "tts", "stt"] as const).map(
    (slot): CapabilityAdapter => ({
      slot,
      providerMatch: matches,
      models: slot === "image" ? models : (p) => modelList(p.models),
      async run(input, ctx): Promise<CapabilityResult> {
        const parsed = CapabilityInput.safeParse(input);
        if (!parsed.success)
          return toolError("invalid_input", "text is required");
        if (!matches(ctx.provider))
          return toolError(
            "capability_unavailable",
            "the selected provider is unavailable",
          );
        const fetch = ctx.fetch ?? options.providerFetch?.(ctx.provider);
        if (!fetch)
          return toolError(
            "capability_unavailable",
            "the selected capability has no transport",
          );
        const signal = AbortSignal.any([
          ctx.signal,
          AbortSignal.timeout(120_000),
        ]);
        try {
          signal.throwIfAborted();
          const { model, options: settings } = ctx.selection;
          const baseUrl = ctx.provider.baseUrl?.replace(/\/+$/, "");
          if (slot === "stt") {
            if (
              !ctx.attachment ||
              ctx.attachment.size > STT_AUDIO_MAX_BYTES ||
              !ctx.attachment.type.startsWith("audio/")
            )
              return toolError(
                "invalid_input",
                "an audio attachment is required",
              );
            const form = new FormData();
            form.set("model", model);
            form.set(
              "file",
              ctx.attachment,
              audioFilenameForMime(ctx.attachment.type),
            );
            // Voice dictation: optional hints for OpenAI, Groq and local OpenAI-compatible
            // servers (Speaches, whisper.cpp, Parakeet). An absent hint is left out entirely,
            // so a server never receives `language=""` or `prompt=""`.
            const language = parsed.data.language ?? settings?.language?.trim();
            if (language && language !== "auto") form.set("language", language);
            if (parsed.data.prompt) form.set("prompt", parsed.data.prompt);
            const response = await withAbort(
              fetch(`${baseUrl}/audio/transcriptions`, {
                method: "POST",
                body: form,
                redirect: "manual",
                signal,
              }),
              signal,
            );
            if (!response.ok) {
              await response.body?.cancel();
              return toolError(
                "capability_failed",
                response.status === 401 || response.status === 403
                  ? "the capability endpoint refused the provider credential"
                  : "the selected capability endpoint failed",
              );
            }
            const json: { text?: unknown } = JSON.parse(
              new TextDecoder().decode(
                await bytes(response, LIMITS.toolOutput * 4, signal),
              ),
            );
            if (typeof json.text !== "string")
              throw new Error("missing transcript");
            if (stripInvisible(json.text).trim() === "")
              return toolError(
                "no_speech",
                "no speech was detected in the recording",
              );
            return {
              status: "ok",
              ...clipOutput(stripInvisible(json.text), LIMITS.toolOutput),
            };
          }
          if (!parsed.data.text)
            return toolError("invalid_input", "text is required");
          const format = settings?.response_format ?? "b64_json";
          if (slot === "image" && !["b64_json", "url"].includes(format)) {
            return toolError(
              "invalid_input",
              "the image response format is unsupported",
            );
          }
          const response = await withAbort(
            fetch(
              `${baseUrl}/${slot === "image" ? "images/generations" : "audio/speech"}`,
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                redirect: "manual",
                signal,
                body: JSON.stringify(
                  slot === "image"
                    ? {
                        model,
                        prompt: parsed.data.text,
                        n: 1,
                        ...(settings?.size ? { size: settings.size } : {}),
                        ...(isNano(ctx.provider) || settings?.response_format
                          ? { response_format: format }
                          : {}),
                      }
                    : {
                        model,
                        input: parsed.data.text,
                        voice: settings?.voice ?? "alloy",
                        response_format: "mp3",
                      },
                ),
              },
            ),
            signal,
          );
          if (!response.ok) {
            await response.body?.cancel();
            return toolError(
              "capability_failed",
              response.status === 401 || response.status === 403
                ? "the capability endpoint refused the provider credential"
                : "the selected capability endpoint failed",
            );
          }
          if (slot === "tts") {
            const audio = await bytes(response, LIMITS.attachmentBytes, signal);
            if (attachmentMediaType(audio) !== "audio/mpeg")
              throw new Error("invalid speech bytes");
            return {
              status: "ok",
              output: "Speech generated.",
              truncated: false,
              media: {
                bytes: audio,
                mediaType: "audio/mpeg",
              },
            };
          }
          const json: { data?: { b64_json?: unknown; url?: unknown }[] } =
            JSON.parse(
              new TextDecoder().decode(
                await bytes(
                  response,
                  Math.ceil((LIMITS.attachmentBytes * 4) / 3) + 65536,
                  signal,
                ),
              ),
            );
          const image = json.data?.[0];
          let data: Uint8Array;
          if (typeof image?.b64_json === "string") {
            data = Buffer.from(image.b64_json, "base64");
            if (Buffer.from(data).toString("base64") !== image.b64_json)
              throw new Error("invalid image encoding");
          } else if (typeof image?.url === "string") {
            const download = await publicGet(image.url, signal);
            if (!download.ok) {
              await download.body?.cancel();
              return toolError(
                "image_download_failed",
                [401, 403, 404, 410].includes(download.status)
                  ? "the generated image URL expired or is unavailable; generate it again"
                  : "the generated image could not be downloaded",
              );
            }
            data = await bytes(download, LIMITS.attachmentBytes, signal);
          } else throw new Error("missing image");
          const mediaType = attachmentMediaType(data);
          if (
            !data.length ||
            data.length > LIMITS.attachmentBytes ||
            !mediaType?.startsWith("image/")
          )
            throw new Error("invalid image bytes");
          return {
            status: "ok",
            output: "Image generated.",
            truncated: false,
            media: { bytes: data, mediaType },
          };
        } catch {
          return toolError(
            "capability_failed",
            "the selected capability failed; check its provider, model and output size",
          );
        }
      },
    }),
  );
}
