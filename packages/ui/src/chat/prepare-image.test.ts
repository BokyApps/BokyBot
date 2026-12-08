import { describe, expect, test } from "bun:test";
import { LIMITS } from "@bokybot/protocol";
import {
  DEFAULT_MAX_IMAGE_BYTES,
  fitDimensions,
  isLikelyImage,
  needsImagePreparation,
  prepareImageUpload,
  replaceImageExtension,
} from "./prepare-image.ts";

describe("mobile screenshot preparation helpers", () => {
  test("isLikelyImage detects raster images by MIME or extension while excluding SVG", () => {
    expect(isLikelyImage({ type: "image/png" }, "shot.png")).toBe(true);
    expect(isLikelyImage({ type: "image/heic" }, "IMG_001.heic")).toBe(true);
    expect(isLikelyImage({ type: "" }, "IMG_001.HEIC")).toBe(true);
    expect(
      isLikelyImage({ type: "application/octet-stream" }, "photo.avif"),
    ).toBe(true);
    expect(isLikelyImage({ type: "image/svg+xml" }, "vector.svg")).toBe(false);
    expect(isLikelyImage({ type: "application/pdf" }, "doc.pdf")).toBe(false);
    expect(isLikelyImage({ type: "text/plain" }, "notes.txt")).toBe(false);
  });

  test("needsImagePreparation skips <= 5 MiB PNG/JPEG/WebP/GIF and flags oversized or mobile formats", () => {
    expect(
      needsImagePreparation(
        { type: "image/png", size: 1024 },
        "screenshot.png",
      ),
    ).toBe(false);
    expect(
      needsImagePreparation(
        { type: "image/jpeg", size: DEFAULT_MAX_IMAGE_BYTES },
        "photo.jpg",
      ),
    ).toBe(false);
    expect(
      needsImagePreparation({ type: "image/webp", size: 400_000 }, "shot.webp"),
    ).toBe(false);
    expect(
      needsImagePreparation({ type: "image/gif", size: 400_000 }, "anim.gif"),
    ).toBe(false);

    // Oversized screenshot (> 5 MiB)
    expect(
      needsImagePreparation(
        { type: "image/png", size: LIMITS.attachmentBytes + 1 },
        "huge.png",
      ),
    ).toBe(true);

    // Non-web mobile formats regardless of size
    expect(
      needsImagePreparation({ type: "image/heic", size: 100_000 }, "IMG.heic"),
    ).toBe(true);
    expect(
      needsImagePreparation({ type: "image/heif", size: 100_000 }, "IMG.heif"),
    ).toBe(true);
    expect(
      needsImagePreparation({ type: "image/avif", size: 100_000 }, "IMG.avif"),
    ).toBe(true);
    expect(needsImagePreparation({ type: "", size: 100_000 }, "IMG.heic")).toBe(
      true,
    );

    // Non-images and SVG stay untouched
    expect(
      needsImagePreparation(
        { type: "image/svg+xml", size: LIMITS.attachmentBytes + 100 },
        "huge.svg",
      ),
    ).toBe(false);
    expect(
      needsImagePreparation(
        { type: "application/pdf", size: LIMITS.attachmentBytes + 100 },
        "doc.pdf",
      ),
    ).toBe(false);
  });

  test("replaceImageExtension and fitDimensions preserve proportions and extensions", () => {
    expect(replaceImageExtension("Screenshot.PNG", "image/jpeg")).toBe(
      "Screenshot.jpg",
    );
    expect(replaceImageExtension("IMG_1234.heic", "image/jpeg")).toBe(
      "IMG_1234.jpg",
    );
    expect(replaceImageExtension("clipboard", "image/jpeg")).toBe(
      "clipboard.jpg",
    );

    expect(fitDimensions(1080, 2400, 4096, 16_000_000)).toEqual({
      width: 1080,
      height: 2400,
    });
    expect(fitDimensions(2160, 8192, 4096, 16_000_000)).toEqual({
      width: 1080,
      height: 4096,
    });
    const cappedPixels = fitDimensions(4000, 5000, 8192, 16_000_000);
    expect(cappedPixels.width * cappedPixels.height).toBeLessThanOrEqual(
      16_000_000 + 5000,
    );
    expect(cappedPixels.width).toBeLessThan(4000);
  });

  test("prepareImageUpload leaves <= 5 MiB PNG untouched without calling transcoder", async () => {
    let calls = 0;
    const input = new File([new Uint8Array(1024)], "screenshot.png", {
      type: "image/png",
    });
    const out = await prepareImageUpload(input, input.name, {
      transcode: async () => {
        calls++;
        return new Blob(["x"], { type: "image/jpeg" });
      },
    });
    expect(calls).toBe(0);
    expect(out.converted).toBe(false);
    expect(out.file).toBe(input);
    expect(out.name).toBe("screenshot.png");
    expect(out.mediaType).toBe("image/png");
  });

  test("prepareImageUpload converts oversized PNG and HEIC photos to JPEG under limit", async () => {
    const big = new File(
      [new Uint8Array(LIMITS.attachmentBytes + 1)],
      "Screenshot_20261208.png",
      { type: "image/png" },
    );
    const convertedBig = await prepareImageUpload(big, big.name, {
      transcode: async () => new Blob(["jpeg-bytes"], { type: "image/jpeg" }),
    });
    expect(convertedBig.converted).toBe(true);
    expect(convertedBig.name).toBe("Screenshot_20261208.jpg");
    expect(convertedBig.mediaType).toBe("image/jpeg");
    expect(convertedBig.file.size).toBeLessThanOrEqual(LIMITS.attachmentBytes);

    const heic = new File([new Uint8Array(2048)], "IMG_001.heic", {
      type: "image/heic",
    });
    const convertedHeic = await prepareImageUpload(heic, heic.name, {
      transcode: async () => new Blob(["jpeg-heic"], { type: "image/jpeg" }),
    });
    expect(convertedHeic.converted).toBe(true);
    expect(convertedHeic.name).toBe("IMG_001.jpg");
    expect(convertedHeic.mediaType).toBe("image/jpeg");
  });

  test("prepareImageUpload falls back gracefully when transcoding fails or canvas is unavailable", async () => {
    const heic = new File([new Uint8Array(1024)], "IMG_002.heic", {
      type: "image/heic",
    });

    const noCanvas = await prepareImageUpload(heic, heic.name);
    expect(noCanvas.converted).toBe(false);
    expect(noCanvas.file).toBe(heic);

    const threw = await prepareImageUpload(heic, heic.name, {
      transcode: async () => {
        throw new Error("decode error");
      },
    });
    expect(threw.converted).toBe(false);
    expect(threw.file).toBe(heic);

    const stillTooLarge = await prepareImageUpload(heic, heic.name, {
      maxBytes: 100,
      transcode: async () =>
        new Blob([new Uint8Array(200)], { type: "image/jpeg" }),
    });
    expect(stillTooLarge.converted).toBe(false);
    expect(stillTooLarge.file).toBe(heic);
  });
});
