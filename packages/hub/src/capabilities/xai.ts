import { setTimeout as delay } from "node:timers/promises";
import {
  AttachmentMediaType,
  CapabilityInput,
  CapabilitySlot,
  LIMITS,
  type Provider,
  STT_AUDIO_MAX_BYTES,
} from "@bokybot/protocol";
import { z } from "zod";
import { audioFilenameForMime } from "../attachments/store.ts";
import { egressPolicy, type PinnedFetch, pinnedFetch } from "../net/egress.ts";
import { defaultLookup, type Lookup, resolveHost } from "../providers/hosts.ts";
import type { FetchLike } from "../providers/types.ts";
import { clipOutput, stripInvisible, toolError } from "../tools/types.ts";
import { readUpTo, withAbort } from "../tools/web/fetch.ts";
import type { CapabilityAdapter, CapabilityResult } from "./registry.ts";

export const XAI_API_KEY_REQUIRED = "this endpoint needs an xAI API key";
export const XAI_BASE_URL = "https://api.x.ai/v1";
export const MODELS = {
  stt: ["grok-voice-transcribe-2.0"],
  // /tts has no model parameter; this label identifies its fixed synthesis engine.
  tts: ["grok-tts"],
  image: ["grok-imagine-image-2.0"],
  video: ["grok-imagine-video-1.5", "grok-imagine-video-1.5-lite"],
  x_search: ["grok-4.7"],
  web_search: ["grok-4.7"],
} as const;
const generation = z.object({
  request_id: z.string().min(1).max(256).optional(),
  status: z.enum(["pending", "done", "failed", "expired"]).optional(),
  error: z.unknown().optional(),
  data: z
    .array(z.object({ url: z.string().max(4000) }))
    .max(1)
    .optional(),
  video: z.object({ url: z.string().max(4000) }).optional(),
});
const search = z.object({
  output: z.array(
    z.object({
      type: z.string(),
      content: z
        .array(
          z.object({
            type: z.string(),
            text: z.string().optional(),
            annotations: z
              .array(
                z.object({
                  type: z.string(),
                  url: z.string().max(4000).optional(),
                }),
              )
              .optional(),
          }),
        )
        .optional(),
    }),
  ),
  citations: z.array(z.string().max(4000)).optional(),
});

export function isXaiProvider(p: Provider): boolean {
  if (p.auth === "oauth") return p.subscription === "xai";
  if (p.kind !== "openai-compatible" || !p.baseUrl) return false;
  try {
    const url = new URL(p.baseUrl);
    return (
      url.origin === "https://api.x.ai" &&
      /^\/v1\/?$/.test(url.pathname) &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

/** DF-26: credentials come only from the provider service, never tool input. */
export function xaiAdapters(options: {
  fetch?: (provider: Provider) => FetchLike;
  mediaFetch?: PinnedFetch;
  lookup?: Lookup;
  timeoutMs?: number;
  pollIntervalMs?: number;
}): CapabilityAdapter[] {
  return CapabilitySlot.options.map((slot) => ({
    slot,
    providerMatch: isXaiProvider,
    models: () => MODELS[slot],
    async run(input, ctx): Promise<CapabilityResult> {
      const signal = AbortSignal.any([
        ctx.signal,
        AbortSignal.timeout(options.timeoutMs ?? 180_000),
      ]);
      const fetch = ctx.fetch ?? options.fetch?.(ctx.provider);
      if (!fetch)
        return toolError(
          "capability_unavailable",
          "the selected capability has no transport",
        );
      const transport = fetch;
      async function request(
        path: string,
        body?: Record<string, unknown> | FormData,
      ) {
        const response = await withAbort(
          transport(`${XAI_BASE_URL}${path}`, {
            method: body ? "POST" : "GET",
            ...(body
              ? {
                  body: body instanceof FormData ? body : JSON.stringify(body),
                  headers:
                    body instanceof FormData
                      ? {}
                      : { "content-type": "application/json" },
                }
              : {}),
            signal,
            redirect: "error",
          }),
          signal,
        );
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          if (
            ctx.provider.auth === "oauth" &&
            [401, 403].includes(response.status)
          )
            return toolError("xai_api_key_required", XAI_API_KEY_REQUIRED);
          return toolError(
            response.status === 429 ? "rate_limited" : "xai_http_error",
            `xAI request failed (HTTP ${response.status}).`,
          );
        }
        return response;
      }
      async function bytes(response: Response, max: number) {
        const body = await withAbort(readUpTo(response, max, signal), signal);
        if (body.cut) throw new Error("oversized or incomplete response");
        return body.bytes;
      }
      async function json(response: Response): Promise<unknown> {
        return JSON.parse(
          new TextDecoder().decode(await bytes(response, 1024 * 1024)),
        );
      }
      const textResult = (text: string): CapabilityResult => ({
        status: "ok",
        ...clipOutput(stripInvisible(text), LIMITS.toolOutput),
      });
      async function media(urlString: string): Promise<CapabilityResult> {
        const url = publicUrl(urlString);
        if (!url) throw new Error("invalid media URL");
        // Result URLs are untrusted: pin public DNS, refuse redirects, send no key (INV-19).
        const addresses = await withAbort(
          resolveHost(url.hostname, options.lookup ?? defaultLookup),
          signal,
        );
        if (!addresses || egressPolicy().check(addresses) !== "ok")
          throw new Error("blocked media address");
        const response = await withAbort(
          (options.mediaFetch ?? pinnedFetch)(
            url.href,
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
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          throw new Error("media download failed");
        }
        const body = await withAbort(
          readUpTo(response, LIMITS.attachmentBytes, signal),
          signal,
        );
        if (signal.aborted) signal.throwIfAborted();
        if (body.cut)
          return {
            ...textResult("Generated media exceeds the attachment limit."),
            url: url.href,
          };
        const type = AttachmentMediaType.parse(
          response.headers.get("content-type")?.split(";")[0],
        );
        if (
          !(slot === "image"
            ? type.startsWith("image/")
            : type.startsWith("video/"))
        )
          throw new Error("unexpected media type");
        return {
          ...textResult(`Generated ${slot}.`),
          media: { bytes: body.bytes, mediaType: type },
        };
      }
      try {
        signal.throwIfAborted();
        CapabilityInput.parse(input);
        if (
          !isXaiProvider(ctx.provider) ||
          !(MODELS[slot] as readonly string[]).includes(ctx.selection.model)
        )
          return toolError(
            "capability_unavailable",
            "the selected xAI model is unavailable",
          );
        const text = typeof input.text === "string" ? input.text : undefined;
        if (slot !== "stt" && !text)
          return toolError("invalid_input", "text is required");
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
          form.set("model", ctx.selection.model);
          // Voice dictation: the person's hint wins over the selection's fixed language.
          const hints = CapabilityInput.parse(input);
          const language =
            hints.language ?? ctx.selection.options?.language?.trim();
          if (language && language !== "auto") form.set("language", language);
          if (hints.prompt) form.set("prompt", hints.prompt);
          form.set(
            "file",
            ctx.attachment,
            audioFilenameForMime(ctx.attachment.type),
          );
          const response = await request("/stt", form);
          if (!(response instanceof Response)) return response;
          const data = z
            .object({ text: z.string() })
            .parse(await json(response));
          if (data.text.trim() === "")
            return toolError(
              "no_speech",
              "no speech was detected in the recording",
            );
          return textResult(data.text);
        }
        if (slot === "tts") {
          const response = await request("/tts", {
            text,
            voice_id: ctx.selection.options?.voice ?? "eve",
            language: ctx.selection.options?.language ?? "auto",
          });
          if (!(response instanceof Response)) return response;
          const type = AttachmentMediaType.parse(
            response.headers.get("content-type")?.split(";")[0],
          );
          if (!type.startsWith("audio/"))
            throw new Error("unexpected audio type");
          return {
            ...textResult("Generated speech."),
            media: {
              bytes: await bytes(response, LIMITS.attachmentBytes),
              mediaType: type,
            },
          };
        }
        if (slot === "image" || slot === "video") {
          const resource = slot === "image" ? "images" : "videos";
          let response = await request(`/${resource}/generations`, {
            model: ctx.selection.model,
            prompt: text,
            ...(slot === "image" ? { n: 1, response_format: "url" } : {}),
          });
          if (!(response instanceof Response)) return response;
          let data = generation.parse(await json(response));
          if (data.request_id) {
            const path = `/${resource}/${encodeURIComponent(data.request_id)}`;
            ctx.progress?.(
              `xAI is generating your ${slot}; waiting for the result.`,
            );
            for (;;) {
              await delay(options.pollIntervalMs ?? 2000, undefined, {
                signal,
              });
              response = await request(path);
              if (!(response instanceof Response)) return response;
              data = generation.parse(await json(response));
              if (data.status !== "pending") break;
            }
          }
          if (
            data.error ||
            data.status === "failed" ||
            data.status === "expired"
          )
            return toolError(
              "xai_generation_failed",
              "xAI could not generate this media.",
            );
          const url = slot === "image" ? data.data?.[0]?.url : data.video?.url;
          if (!url) throw new Error("missing generated media");
          return await media(url);
        }
        const response = await request("/responses", {
          model: ctx.selection.model,
          input: [{ role: "user", content: text }],
          tools: [{ type: slot }],
          stream: false,
        });
        if (!(response instanceof Response)) return response;
        const data = search.parse(await json(response));
        const texts: string[] = [];
        const links = new Set(data.citations ?? []);
        for (const item of data.output) {
          if (item.type !== "message") continue;
          for (const content of item.content ?? []) {
            if (content.type !== "output_text") continue;
            if (content.text) texts.push(content.text);
            for (const a of content.annotations ?? [])
              if (a.type === "url_citation" && a.url) links.add(a.url);
          }
        }
        if (!texts.length) throw new Error("missing search answer");
        return textResult(
          [...texts, ...[...links].filter((url) => publicUrl(url))].join(
            "\n\n",
          ),
        );
      } catch {
        return toolError(
          ctx.signal.aborted
            ? "cancelled"
            : signal.aborted
              ? "timeout"
              : "xai_failed",
          ctx.signal.aborted
            ? "The xAI request was cancelled."
            : signal.aborted
              ? "The xAI request timed out."
              : "The xAI request failed; check its provider and input.",
        );
      }
    },
  }));
}

function publicUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      value.length <= 4000
      ? url
      : null;
  } catch {
    return null;
  }
}
