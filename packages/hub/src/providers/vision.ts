import { checkImages } from "./images.ts";
import type { LlmImage, LlmProvider } from "./types.ts";

export const DEFAULT_BRIDGE_PROMPT =
  "Describe this image in enough detail that someone who cannot see it understands what matters in it.";
export const DEFAULT_BRIDGE_MAX_IMAGES = 4;
export const DEFAULT_BRIDGE_MAX_CHARS = 8000;

export interface DescribeInput {
  images: readonly LlmImage[];
  prompt?: string | undefined;
  model: string;
  signal?: AbortSignal | undefined;
  maxImages?: number | undefined;
  maxChars?: number | undefined;
}

export type DescribeResult =
  | { ok: true; text: string }
  | {
      ok: false;
      error: {
        code: "bad_image" | "bad_response" | "timeout";
        message: string;
      };
    };

const fail = (
  code: "bad_image" | "bad_response" | "timeout",
  message: string,
): DescribeResult => ({ ok: false, error: { code, message } });

export async function describeImages(
  llm: LlmProvider,
  input: DescribeInput,
): Promise<DescribeResult> {
  const maxImages = input.maxImages ?? DEFAULT_BRIDGE_MAX_IMAGES;
  const maxChars = input.maxChars ?? DEFAULT_BRIDGE_MAX_CHARS;
  if (!Number.isInteger(maxImages) || maxImages < 1)
    return fail("bad_image", "maxImages: must be a positive number");
  if (!Number.isInteger(maxChars) || maxChars < 1)
    return fail("bad_image", "maxChars: must be a positive number");
  if (input.images.length === 0) return fail("bad_image", "images: none given");
  if (input.images.length > maxImages)
    return fail("bad_image", "images: more than allowed");
  const invalid = checkImages(input.images);
  if (invalid) return fail("bad_image", invalid);
  if (input.signal?.aborted)
    return fail("timeout", "the request was cancelled");

  let text = "";
  let truncated = false;
  for await (const event of llm.stream({
    model: input.model,
    messages: [
      {
        role: "user",
        content: input.prompt ?? DEFAULT_BRIDGE_PROMPT,
        images: input.images,
      },
    ],
    ...(input.signal ? { signal: input.signal } : {}),
  })) {
    if (event.type === "text" && !truncated) {
      const room = maxChars - text.length;
      if (event.text.length <= room) {
        text += event.text;
      } else {
        text += `${event.text.slice(0, room)}…[truncated]`;
        truncated = true;
      }
    } else if (event.type === "done") {
      if (event.reason === "cancelled")
        return fail("timeout", "the request was cancelled");
      return text === ""
        ? fail("bad_response", "the description was empty")
        : { ok: true, text };
    } else if (event.type === "error") {
      return fail("bad_response", event.message);
    }
  }
  return fail("bad_response", "the provider stream ended without finishing");
}
