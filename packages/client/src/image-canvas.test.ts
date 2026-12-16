import { afterEach, describe, expect, test } from "bun:test";
import {
  createFakeContext,
  type FakeCanvasInstall,
  type FakeImage,
  fakeJpegOf,
  installFakeCanvas,
} from "../testing/fake-canvas.ts";
import { normalizeJpegArrayBuffer } from "./attachments.ts";
import {
  countPaintedPixels,
  createPaintSurface,
  decodeImageBlob,
  meetsCoverage,
  type PaintSurface,
  paintOverWhite,
  UnpaintedCanvasError,
} from "./image-canvas.ts";

/** A fake context as the surface `paintOverWhite` takes (it uses only the shared API). */
function surfaceOf(
  ctx: ReturnType<typeof createFakeContext>,
): Pick<PaintSurface, "ctx" | "width" | "height"> {
  return {
    ctx: ctx as unknown as PaintSurface["ctx"],
    width: ctx.width,
    height: ctx.height,
  };
}

const solid =
  (r: number, g: number, b: number, a = 255) =>
  (): readonly [number, number, number, number] => [r, g, b, a];

describe("the painted-pixel guard", () => {
  test("a draw that silently did nothing is refused and never filled white", () => {
    const ctx = createFakeContext(446, 368);
    const undecoded: FakeImage = { width: 446, height: 368 };
    let thrown: unknown;
    try {
      paintOverWhite(surfaceOf(ctx), undecoded as never, "full");
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(UnpaintedCanvasError);
    expect((thrown as UnpaintedCanvasError).count).toEqual({
      painted: 0,
      total: 446 * 368,
    });
    expect(ctx.drawCalls).toBe(1);
    // The canvas is still transparent: no white was put down to be encoded.
    expect(ctx.pixelAt(0, 0)).toEqual([0, 0, 0, 0]);
    expect(ctx.pixelAt(445, 367)).toEqual([0, 0, 0, 0]);
    // `"any"` refuses it too: not one pixel was painted.
    expect(() =>
      paintOverWhite(surfaceOf(ctx), undecoded as never, "any"),
    ).toThrow(UnpaintedCanvasError);
  });

  test("a genuinely all-white opaque image passes (no false refusal)", () => {
    const ctx = createFakeContext(446, 368);
    const white: FakeImage = {
      width: 446,
      height: 368,
      pixel: solid(255, 255, 255),
    };
    paintOverWhite(surfaceOf(ctx), white as never, "full");
    expect(countPaintedPixels(ctx, 446, 368)).toEqual({
      painted: 446 * 368,
      total: 446 * 368,
    });
    expect(ctx.pixelAt(0, 0)).toEqual([255, 255, 255, 255]);
  });

  test("an opaque image keeps its own pixels: white goes behind, never over", () => {
    const ctx = createFakeContext(40, 20);
    const red: FakeImage = { width: 40, height: 20, pixel: solid(200, 30, 40) };
    paintOverWhite(surfaceOf(ctx), red as never, "full");
    expect(ctx.pixelAt(0, 0)).toEqual([200, 30, 40, 255]);
    expect(ctx.pixelAt(39, 19)).toEqual([200, 30, 40, 255]);
  });

  test("a partial decode is refused for an opaque source (full coverage)", () => {
    const ctx = createFakeContext(100, 100);
    // Only the top 90 rows decoded: the rest stayed transparent, as Chromium draws a JPEG
    // that lost its end marker.
    const partial: FakeImage = {
      width: 100,
      height: 100,
      pixel: (_x, y) => (y < 90 ? [10, 20, 30, 255] : [0, 0, 0, 0]),
    };
    expect(() =>
      paintOverWhite(surfaceOf(ctx), partial as never, "full"),
    ).toThrow(UnpaintedCanvasError);
  });

  test("a transparent PNG/WebP is composited onto white only after it is proven painted", () => {
    const ctx = createFakeContext(10, 10);
    // Left half transparent, right half half-transparent blue.
    const logo: FakeImage = {
      width: 10,
      height: 10,
      pixel: (x) => (x < 5 ? [0, 0, 0, 0] : [0, 0, 255, 128]),
    };
    paintOverWhite(surfaceOf(ctx), logo as never, "any");
    expect(ctx.pixelAt(0, 0)).toEqual([255, 255, 255, 255]);
    const blended = ctx.pixelAt(9, 9);
    expect(blended[3]).toBe(255);
    expect(blended[2]).toBe(255);
    expect(blended[0]).toBeGreaterThan(100);
    expect(blended[0]).toBeLessThan(140);
    // The same image under "full" is refused: half of it is transparent.
    expect(() =>
      paintOverWhite(
        surfaceOf(createFakeContext(10, 10)),
        logo as never,
        "full",
      ),
    ).toThrow(UnpaintedCanvasError);
  });

  test("countPaintedPixels reads large canvases back in strips", () => {
    const ctx = createFakeContext(2048, 1100);
    let reads = 0;
    const counting = {
      getImageData: (x: number, y: number, w: number, h: number) => {
        reads++;
        return ctx.getImageData(x, y, w, h);
      },
    };
    const img: FakeImage = {
      width: 2048,
      height: 1100,
      pixel: (_x, y) => (y === 1099 ? [0, 0, 0, 0] : [1, 2, 3, 255]),
    };
    ctx.drawImage(img, 0, 0);
    expect(countPaintedPixels(counting as never, 2048, 1100)).toEqual({
      painted: 2048 * 1099,
      total: 2048 * 1100,
    });
    expect(reads).toBe(3);
  });

  test("meetsCoverage", () => {
    expect(meetsCoverage({ painted: 4, total: 4 }, "full")).toBe(true);
    expect(meetsCoverage({ painted: 3, total: 4 }, "full")).toBe(false);
    expect(meetsCoverage({ painted: 1, total: 4 }, "any")).toBe(true);
    expect(meetsCoverage({ painted: 0, total: 4 }, "any")).toBe(false);
    expect(meetsCoverage({ painted: 0, total: 0 }, "any")).toBe(false);
  });
});

describe("the browser JPEG re-encode (last resort)", () => {
  let fake: FakeCanvasInstall | undefined;
  afterEach(() => {
    fake?.restore();
    fake = undefined;
  });

  // SOI + an APP0 segment whose length runs past the end: no structure to repair losslessly.
  const UNFOLLOWABLE = new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x40, 0x00, 0x4a, 0x46, 0x49, 0x46,
  ]);

  test("an image that decodes but paints nothing is uploaded as-is, never as a white JPEG", async () => {
    fake = installFakeCanvas({ width: 446, height: 368 });
    const out = await normalizeJpegArrayBuffer(UNFOLLOWABLE.slice().buffer);
    expect(new Uint8Array(out)).toEqual(UNFOLLOWABLE);
    expect(fake.contexts[0]?.drawCalls).toBe(1);
    expect(fake.encodes).toBe(0);
  });

  test("an image nothing can decode is uploaded as-is", async () => {
    fake = installFakeCanvas(null);
    const out = await normalizeJpegArrayBuffer(UNFOLLOWABLE.slice().buffer);
    expect(new Uint8Array(out)).toEqual(UNFOLLOWABLE);
    expect(fake.encodes).toBe(0);
  });

  test("an image that really paints is re-encoded from its own pixels", async () => {
    fake = installFakeCanvas({
      width: 30,
      height: 20,
      pixel: (x) => (x < 15 ? [250, 0, 0, 255] : [0, 0, 250, 255]),
    });
    const out = new Uint8Array(
      await normalizeJpegArrayBuffer(UNFOLLOWABLE.slice().buffer),
    );
    expect(fake.encodes).toBe(1);
    expect([out[0], out[1], out[2]]).toEqual([0xff, 0xd8, 0xff]);
    // Top-left red, bottom-right blue: the image, not a white page.
    expect(Array.from(out.subarray(5, 13))).toEqual([
      250, 0, 0, 255, 0, 0, 250, 255,
    ]);
  });

  test("createPaintSurface prefers a DOM canvas and decodeImageBlob uses createImageBitmap", async () => {
    fake = installFakeCanvas({ width: 3, height: 2, pixel: solid(1, 2, 3) });
    const decoded = await decodeImageBlob(new Blob([new Uint8Array([1])]));
    expect([decoded.width, decoded.height]).toEqual([3, 2]);
    const surface = createPaintSurface(3, 2);
    expect(surface).not.toBeNull();
    expect(fake.contexts).toHaveLength(1);
    expect(createPaintSurface(0, 2)).toBeNull();
    surface?.release();
    decoded.release();
  });

  test("falls back to OffscreenCanvas when DOM canvas toBlob returns null", async () => {
    fake = installFakeCanvas({
      width: 10,
      height: 10,
      pixel: solid(40, 80, 120),
    });
    const origCreate = document.createElement.bind(document);
    document.createElement = ((tag: string) => {
      const el = origCreate(tag) as HTMLCanvasElement;
      if (tag === "canvas") {
        el.toBlob = (cb) => cb(null);
      }
      return el;
    }) as typeof document.createElement;
    let offscreenEncodes = 0;
    Object.defineProperty(globalThis, "OffscreenCanvas", {
      configurable: true,
      writable: true,
      value: class FakeOffscreenCanvas {
        private ctx: ReturnType<typeof createFakeContext> | null = null;
        constructor(
          public width: number,
          public height: number,
        ) {}
        getContext(kind: string) {
          if (kind !== "2d") return null;
          this.ctx = createFakeContext(this.width, this.height);
          return this.ctx;
        }
        async convertToBlob(opts: { type: string; quality: number }) {
          offscreenEncodes++;
          return this.ctx
            ? new Blob([fakeJpegOf(this.ctx, opts.quality).slice().buffer], {
                type: opts.type,
              })
            : null;
        }
      },
    });
    const out = new Uint8Array(
      await normalizeJpegArrayBuffer(UNFOLLOWABLE.slice().buffer),
    );
    expect(offscreenEncodes).toBe(1);
    expect([out[0], out[1], out[2]]).toEqual([0xff, 0xd8, 0xff]);
    expect(Array.from(out.subarray(5, 9))).toEqual([40, 80, 120, 255]);
  });
});
