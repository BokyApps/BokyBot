/**
 * The vision bridge (H-44): images and screenshots go through a vision model
 * and come back as text, for runs whose active model has no vision.
 *
 * The bridge does not know or care which provider sits behind the `LlmProvider`
 * it is given — the caller resolves a vision-capable model (a configured
 * vision provider and model, H-16's department) and hands over its adapter.
 * Images ride the shared `LlmMessage` attachments, so both chat adapters
 * translate them and the mock passes them through untouched.
 *
 * Which model counts as "the vision model", and when a run without vision
 * calls the bridge, is decided by the bot's configuration (H-20) and the agent
 * loop, not here. Until they exist this is a library call with tests.
 */
import { checkImages } from "./images.ts";
import type { LlmImage, LlmProvider } from "./types.ts";

export const DEFAULT_BRIDGE_PROMPT =
  "Describe this image in enough detail that someone who cannot see it understands what matters in it.";
/** Most images described in one call. */
export const DEFAULT_BRIDGE_MAX_IMAGES = 4;
/** Longest description accepted, in characters; longer answers are cut. */
export const DEFAULT_BRIDGE_MAX_CHARS = 8000;

export interface DescribeInput {
  /** The images to describe. */
  images: readonly LlmImage[];
  /** What to ask about them. Default: a plain description. */
  prompt?: string | undefined;
  /** Model name the vision adapter runs under. */
  model: string;
  /** Aborts the request. */
  signal?: AbortSignal | undefined;
  /** Most images per call. Default {@link DEFAULT_BRIDGE_MAX_IMAGES}. */
  maxImages?: number | undefined;
  /** Longest description kept, in characters. Default {@link DEFAULT_BRIDGE_MAX_CHARS}. */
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

/**
 * Describes `images` through a vision-capable provider and returns the text.
 * Collects the answer's text deltas; reasoning and tool calls the model makes
 * unasked are left out (a description is text, not a turn). An empty
 * description is a failure, not an answer.
 */
export async function describeImages(
  llm: LlmProvider,
  input: DescribeInput,
): Promise<DescribeResult> {
  const maxImages = input.maxImages ?? DEFAULT_BRIDGE_MAX_IMAGES;
  const maxChars = input.maxChars ?? DEFAULT_BRIDGE_MAX_CHARS;
  if (!Number.isInteger(maxImages) || maxImages < 1) {
    return {
      ok: false,
      error: {
        code: "bad_image",
        message: "maxImages: must be a positive number",
      },
    };
  }
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    return {
      ok: false,
      error: {
        code: "bad_image",
        message: "maxChars: must be a positive number",
      },
    };
  }
  if (input.images.length === 0) {
    return {
      ok: false,
      error: { code: "bad_image", message: "images: none given" },
    };
  }
  if (input.images.length > maxImages) {
    return {
      ok: false,
      error: { code: "bad_image", message: "images: more than allowed" },
    };
  }
  const invalid = checkImages(input.images);
  if (invalid) {
    return { ok: false, error: { code: "bad_image", message: invalid } };
  }
  if (input.signal?.aborted) {
    return {
      ok: false,
      error: { code: "timeout", message: "the request was cancelled" },
    };
  }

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
    switch (event.type) {
      case "text": {
        if (truncated) break;
        const room = maxChars - text.length;
        if (event.text.length <= room) {
          text += event.text;
        } else {
          text += `${event.text.slice(0, room)}…[truncated]`;
          truncated = true;
        }
        break;
      }
      case "done":
        if (event.reason === "cancelled") {
          return {
            ok: false,
            error: { code: "timeout", message: "the request was cancelled" },
          };
        }
        return text === ""
          ? {
              ok: false,
              error: {
                code: "bad_response",
                message: "the description was empty",
              },
            }
          : { ok: true, text };
      case "error":
        return {
          ok: false,
          error: { code: "bad_response", message: event.message },
        };
      default:
        // Reasoning, tool calls and usage are not the description.
        break;
    }
  }
  return {
    ok: false,
    error: {
      code: "bad_response",
      message: "the provider stream ended without finishing",
    },
  };
}
