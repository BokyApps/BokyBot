/**
 * Image attachments for model requests (H-44): validation shared by the chat
 * adapters. `LlmMessage` may carry images; each adapter translates them into
 * its API's blocks, and refuses the turn when they do not validate. Every
 * refusal names the rule, never the bytes.
 *
 * Error events here carry no machine-readable code yet: the code vocabulary
 * lands with H-43, and a follow-up attaches it to these refusals.
 */
import type { mockLlm } from "@bokybot/protocol/testing";

export type LlmImage = mockLlm.LlmImage;

/** What the chat APIs accept. Anything else is refused before the network. */
export const IMAGE_MEDIA_TYPES: readonly string[] = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
];

/** Largest single image, in bytes. Under every provider's own limit. */
export const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** Most images on one request. */
export const DEFAULT_MAX_IMAGES = 8;

export interface ImageLimits {
  maxImageBytes: number;
  maxImages: number;
}

export const DEFAULT_IMAGE_LIMITS: Readonly<ImageLimits> = {
  maxImageBytes: DEFAULT_MAX_IMAGE_BYTES,
  maxImages: DEFAULT_MAX_IMAGES,
};

/**
 * Validates every image on every message of a request. Adapters call this
 * before anything goes on the wire, so a bad image fails the turn instead of
 * one provider's 400.
 */
export function checkRequestImages(
  messages: readonly mockLlm.LlmMessage[],
  limits: ImageLimits = DEFAULT_IMAGE_LIMITS,
): string | undefined {
  const all: LlmImage[] = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    if (message.images) all.push(...message.images);
  }
  return checkImages(all.length === 0 ? undefined : all, limits);
}

/**
 * Validates `images` for a request. Returns the refusal message, or undefined
 * when every image may go on the wire.
 */
export function checkImages(
  images: readonly LlmImage[] | undefined,
  limits: ImageLimits = DEFAULT_IMAGE_LIMITS,
): string | undefined {
  if (!images || images.length === 0) return undefined;
  if (images.length > limits.maxImages) {
    return "the request has more images than allowed";
  }
  for (const image of images) {
    if (!IMAGE_MEDIA_TYPES.includes(image.mediaType)) {
      return "an image has an unsupported media type";
    }
    if (image.data.length === 0) {
      return "an image is empty";
    }
    if (image.data.length > limits.maxImageBytes) {
      return "an image is over the size limit";
    }
  }
  return undefined;
}

/** Base64 for the wire. Copies into a fresh buffer first (see H-24). */
export function base64Image(image: LlmImage): string {
  return Buffer.from(Uint8Array.from(image.data)).toString("base64");
}
