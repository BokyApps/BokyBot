// DF-26: xAI capability adapters (credentials stay in ProviderService; media URLs use pinned egress).
import { setTimeout as delay } from "node:timers/promises";
import {
  AttachmentMediaType,
  CapabilityInput,
  CapabilitySlot,
  LIMITS,
  type Provider,
} from "@bokybot/protocol";
import { z } from "zod";
import type { PinnedFetch } from "../net/egress.ts";
import type { Lookup } from "../providers/hosts.ts";
import type { FetchLike } from "../providers/types.ts";
import { clipOutput, stripInvisible, toolError } from "../tools/types.ts";
import { readUpTo, withAbort } from "../tools/web/fetch.ts";
import {
  buildSttForm,
  isPublicHttpUrl,
  okMedia,
  parseSttResult,
  publicMediaGet,
  readBodyUpTo,
  readJsonBody,
  validAudioAttachment,
} from "./http.ts";
import type { CapabilityAdapter, CapabilityResult } from "./registry.ts";
import { XAI_MODELS } from "./sources.ts";

export const XAI_API_KEY_REQUIRED = "this endpoint needs an xAI API key";
export const XAI_BASE_URL = "https://api.x.ai/v1";
export const MODELS = XAI_MODELS;

const generationSchema = z.object({
  request_id: z.string().min(1).max(256).optional(),
  status: z.enum(["pending", "done", "failed", "expired"]).optional(),
  error: z.unknown().optional(),
  data: z
    .array(z.object({ url: z.string().max(4000) }))
    .max(1)
    .optional(),
  video: z.object({ url: z.string().max(4000) }).optional(),
});

const searchSchema = z.object({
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

const PATH_V1_RE = /^\/v1\/?$/;

export function isXaiProvider(p: Provider): boolean {
  if (p.auth === "oauth") return p.subscription === "xai";
  if (p.kind !== "openai-compatible" || !p.baseUrl) return false;
  try {
    const u = new URL(p.baseUrl);
    return (
      u.origin === "https://api.x.ai" &&
      PATH_V1_RE.test(u.pathname) &&
      !u.username &&
      !u.password
    );
  } catch {
    return false;
  }
}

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
      const rawTransport = ctx.fetch ?? options.fetch?.(ctx.provider);
      if (!rawTransport)
        return toolError(
          "capability_unavailable",
          "the selected capability has no transport",
        );
      const transport = rawTransport;

      async function request(
        path: string,
        body?: Record<string, unknown> | FormData,
      ) {
        const res = await withAbort(
          transport(`${XAI_BASE_URL}${path}`, {
            method: body ? "POST" : "GET",
            ...(body && {
              body: body instanceof FormData ? body : JSON.stringify(body),
              headers:
                body instanceof FormData
                  ? {}
                  : { "content-type": "application/json" },
            }),
            signal,
            redirect: "error",
          }),
          signal,
        );
        if (res.ok) return res;
        void res.body?.cancel().catch(() => {});
        if (
          ctx.provider.auth === "oauth" &&
          (res.status === 401 || res.status === 403)
        )
          return toolError("xai_api_key_required", XAI_API_KEY_REQUIRED);
        return toolError(
          res.status === 429 ? "rate_limited" : "xai_http_error",
          `xAI request failed (HTTP ${res.status}).`,
        );
      }

      const json = (res: Response) => readJsonBody(res, 1024 * 1024, signal);
      const textOut = (text: string): CapabilityResult => ({
        status: "ok",
        ...clipOutput(stripInvisible(text), LIMITS.toolOutput),
      });

      try {
        signal.throwIfAborted();
        const parsed = CapabilityInput.parse(input);
        if (
          !isXaiProvider(ctx.provider) ||
          !(MODELS[slot] as readonly string[]).includes(ctx.selection.model)
        )
          return toolError(
            "capability_unavailable",
            "the selected xAI model is unavailable",
          );

        if (slot === "stt") {
          if (!validAudioAttachment(ctx.attachment))
            return toolError(
              "invalid_input",
              "an audio attachment is required",
            );
          const res = await request(
            "/stt",
            buildSttForm(
              ctx.selection.model,
              ctx.attachment,
              parsed.language ?? ctx.selection.options?.language,
              parsed.prompt,
            ),
          );
          return res instanceof Response
            ? await parseSttResult(res, 1024 * 1024, signal, false)
            : res;
        }

        const text = parsed.text;
        if (!text) return toolError("invalid_input", "text is required");

        if (slot === "tts") {
          const res = await request("/tts", {
            text,
            voice_id: ctx.selection.options?.voice ?? "eve",
            language: ctx.selection.options?.language ?? "auto",
          });
          if (!(res instanceof Response)) return res;
          const mediaType = AttachmentMediaType.parse(
            res.headers.get("content-type")?.split(";")[0],
          );
          if (!mediaType.startsWith("audio/"))
            throw new Error("unexpected audio type");
          return okMedia(
            "Generated speech.",
            await readBodyUpTo(res, LIMITS.attachmentBytes, signal),
            mediaType,
          );
        }

        if (slot === "image" || slot === "video") {
          const resource = slot === "image" ? "images" : "videos";
          let res = await request(`/${resource}/generations`, {
            model: ctx.selection.model,
            prompt: text,
            ...(slot === "image" && { n: 1, response_format: "url" }),
          });
          if (!(res instanceof Response)) return res;
          let data = generationSchema.parse(await json(res));
          if (data.request_id) {
            const path = `/${resource}/${encodeURIComponent(data.request_id)}`;
            ctx.progress?.(
              `xAI is generating your ${slot}; waiting for the result.`,
            );
            for (;;) {
              await delay(options.pollIntervalMs ?? 2000, undefined, {
                signal,
              });
              res = await request(path);
              if (!(res instanceof Response)) return res;
              data = generationSchema.parse(await json(res));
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
          const link = slot === "image" ? data.data?.[0]?.url : data.video?.url;
          if (!link) throw new Error("missing generated media");
          const mediaRes = await publicMediaGet(link, signal, {
            fetch: options.mediaFetch,
            lookup: options.lookup,
            maxRedirects: 0,
          });
          const body = await withAbort(
            readUpTo(mediaRes, LIMITS.attachmentBytes, signal),
            signal,
          );
          if (signal.aborted) signal.throwIfAborted();
          if (body.cut)
            return {
              ...textOut("Generated media exceeds the attachment limit."),
              url: new URL(link).href,
            };
          const mediaType = AttachmentMediaType.parse(
            mediaRes.headers.get("content-type")?.split(";")[0],
          );
          if (
            !(slot === "image"
              ? mediaType.startsWith("image/")
              : mediaType.startsWith("video/"))
          )
            throw new Error("unexpected media type");
          return okMedia(`Generated ${slot}.`, body.bytes, mediaType);
        }

        const res = await request("/responses", {
          model: ctx.selection.model,
          input: [{ role: "user", content: text }],
          tools: [{ type: slot }],
          stream: false,
        });
        if (!(res instanceof Response)) return res;
        const data = searchSchema.parse(await json(res));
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
        return textOut(
          [
            ...texts,
            ...[...links].filter((u) => isPublicHttpUrl(u, false)),
          ].join("\n\n"),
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
