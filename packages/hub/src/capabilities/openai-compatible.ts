// DF-27: OpenAI-compatible capability adapters (image, tts, stt).
import {
  CapabilityInput,
  CapabilityOffer,
  LIMITS,
  type Provider,
} from "@bokybot/protocol";
import { attachmentMediaType } from "../attachments/store.ts";
import type { PinnedFetch } from "../net/egress.ts";
import type { Lookup } from "../providers/hosts.ts";
import type { FetchLike } from "../providers/types.ts";
import { toolError } from "../tools/types.ts";
import { withAbort } from "../tools/web/fetch.ts";
import {
  buildSttForm,
  checkMediaKind,
  decodeBase64Media,
  okMedia,
  PublicFetchError,
  parseSttResult,
  publicMediaGet,
  readBodyUpTo,
  readJsonBody,
  validAudioAttachment,
} from "./http.ts";
import type { CapabilityAdapter, CapabilityResult } from "./registry.ts";

const NANO_MODELS =
  "https://api.nano-gpt.com/api/v1/image-models?detailed=true";
const NANO_TTL_MS = 5 * 60_000;

function isNano(p: Provider): boolean {
  if (!p.baseUrl) return false;
  try {
    return new URL(p.baseUrl).hostname === "api.nano-gpt.com";
  } catch {
    return false;
  }
}

export function openAiCapabilityAdapters(options: {
  providerFetch?: (provider: Provider) => FetchLike;
  fetch?: PinnedFetch;
  lookup?: Lookup;
}): CapabilityAdapter[] {
  const getOpts = {
    fetch: options.fetch,
    lookup: options.lookup,
    allowHttp: true,
  };
  const matches = (p: Provider) =>
    p.kind === "openai-compatible" &&
    p.baseUrl !== undefined &&
    (p.auth === "api_key" || p.auth === "none");
  const modelList = (models: unknown) =>
    CapabilityOffer.shape.models.parse(models);

  let nanoCache: { at: number; models: string[] } | undefined;
  let nanoPending: Promise<string[]> | undefined;
  const models = async (p: Provider): Promise<string[]> => {
    if (!isNano(p)) return modelList(p.models);
    if (nanoCache && Date.now() - nanoCache.at < NANO_TTL_MS)
      return nanoCache.models;
    if (nanoPending) return nanoPending;
    const task = (async () => {
      const signal = AbortSignal.timeout(15_000);
      const json = (await readJsonBody(
        await publicMediaGet(NANO_MODELS, signal, getOpts),
        2 * 1024 * 1024,
        signal,
      )) as { data?: { id?: unknown }[] };
      if (!Array.isArray(json.data))
        throw new Error("invalid image model list");
      const parsed = modelList(json.data.map((m) => m.id));
      nanoCache = { at: Date.now(), models: parsed };
      return parsed;
    })().finally(() => {
      if (nanoPending === task) nanoPending = undefined;
    });
    nanoPending = task;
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
        const fetchFn = ctx.fetch ?? options.providerFetch?.(ctx.provider);
        if (!fetchFn)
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

          const failRes = async (res: Response) => {
            await res.body?.cancel();
            return toolError(
              "capability_failed",
              res.status === 401 || res.status === 403
                ? "the capability endpoint refused the provider credential"
                : "the selected capability endpoint failed",
            );
          };

          if (slot === "stt") {
            if (!validAudioAttachment(ctx.attachment))
              return toolError(
                "invalid_input",
                "an audio attachment is required",
              );
            const res = await withAbort(
              fetchFn(`${baseUrl}/audio/transcriptions`, {
                method: "POST",
                body: buildSttForm(
                  model,
                  ctx.attachment,
                  parsed.data.language ?? settings?.language,
                  parsed.data.prompt,
                ),
                redirect: "manual",
                signal,
              }),
              signal,
            );
            return res.ok
              ? await parseSttResult(res, LIMITS.toolOutput * 4, signal)
              : failRes(res);
          }

          if (!parsed.data.text)
            return toolError("invalid_input", "text is required");
          const format = settings?.response_format ?? "b64_json";
          if (slot === "image" && format !== "b64_json" && format !== "url")
            return toolError(
              "invalid_input",
              "the image response format is unsupported",
            );

          const res = await withAbort(
            fetchFn(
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
                        ...(settings?.size && { size: settings.size }),
                        ...((isNano(ctx.provider) ||
                          settings?.response_format) && {
                          response_format: format,
                        }),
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
          if (!res.ok) return failRes(res);

          if (slot === "tts") {
            const audio = await readBodyUpTo(
              res,
              LIMITS.attachmentBytes,
              signal,
            );
            if (attachmentMediaType(audio) !== "audio/mpeg")
              throw new Error("invalid speech bytes");
            return okMedia("Speech generated.", audio, "audio/mpeg");
          }

          const json = (await readJsonBody(
            res,
            Math.ceil((LIMITS.attachmentBytes * 4) / 3) + 65536,
            signal,
          )) as {
            data?: { b64_json?: unknown; url?: unknown }[];
          };
          const image = json.data?.[0];
          let data: Uint8Array | null = null;
          if (typeof image?.b64_json === "string") {
            data = decodeBase64Media(image.b64_json);
            if (!data) throw new Error("invalid image encoding");
          } else if (typeof image?.url === "string") {
            try {
              data = await readBodyUpTo(
                await publicMediaGet(image.url, signal, getOpts),
                LIMITS.attachmentBytes,
                signal,
              );
            } catch (e) {
              if (e instanceof PublicFetchError && e.kind === "http_error") {
                return toolError(
                  "image_download_failed",
                  [401, 403, 404, 410].includes(e.status ?? 0)
                    ? "the generated image URL expired or is unavailable; generate it again"
                    : "the generated image could not be downloaded",
                );
              }
              throw e;
            }
          } else {
            throw new Error("missing image");
          }
          const mediaType = checkMediaKind(data, "image");
          if (!mediaType) throw new Error("invalid image bytes");
          return okMedia("Image generated.", data, mediaType);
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
