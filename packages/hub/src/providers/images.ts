import type { mockLlm } from "@bokybot/protocol/testing";

export type LlmImage = mockLlm.LlmImage;

export const IMAGE_MEDIA_TYPES: readonly string[] = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
];

const IMAGE_MEDIA_SET = new Set(IMAGE_MEDIA_TYPES);

export const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_IMAGES = 8;

export interface ImageLimits {
  maxImageBytes: number;
  maxImages: number;
}

export const DEFAULT_IMAGE_LIMITS: Readonly<ImageLimits> = {
  maxImageBytes: DEFAULT_MAX_IMAGE_BYTES,
  maxImages: DEFAULT_MAX_IMAGES,
};

function validateImage(
  image: LlmImage,
  limits: ImageLimits,
): string | undefined {
  if (!IMAGE_MEDIA_SET.has(image.mediaType))
    return "an image has an unsupported media type";
  if (image.data.length === 0) return "an image is empty";
  if (image.data.length > limits.maxImageBytes)
    return "an image is over the size limit";
  return undefined;
}

export function checkRequestImages(
  messages: readonly mockLlm.LlmMessage[],
  limits: ImageLimits = DEFAULT_IMAGE_LIMITS,
): string | undefined {
  let count = 0;
  for (const message of messages) {
    if (
      (message.role !== "user" && message.role !== "assistant") ||
      !message.images?.length
    )
      continue;
    count += message.images.length;
    if (count > limits.maxImages)
      return "the request has more images than allowed";
    for (const image of message.images) {
      const err = validateImage(image, limits);
      if (err) return err;
    }
  }
  return undefined;
}

export function checkImages(
  images: readonly LlmImage[] | undefined,
  limits: ImageLimits = DEFAULT_IMAGE_LIMITS,
): string | undefined {
  if (!images || images.length === 0) return undefined;
  if (images.length > limits.maxImages)
    return "the request has more images than allowed";
  for (const image of images) {
    const err = validateImage(image, limits);
    if (err) return err;
  }
  return undefined;
}

export function base64Image(image: LlmImage): string {
  return Buffer.from(Uint8Array.from(image.data)).toString("base64");
}
