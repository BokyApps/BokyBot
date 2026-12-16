/**
 * A pixel-accurate stand-in for a 2D canvas, for tests of code that must prove a draw
 * painted (`paintOverWhite`) where Bun has no canvas. It keeps real RGBA pixels and supports
 * what that code uses: `clearRect`, `fillRect` (`#rrggbb`, `source-over` and
 * `destination-over`), `drawImage` of a `FakeImage`, `getImageData`, `save`/`restore`.
 *
 * `installFakeCanvas` puts it behind `document.createElement("canvas")` and
 * `createImageBitmap`, so the real decode → paint → encode path runs against it.
 */

/** One pixel as `[r, g, b, a]`. */
export type Rgba = readonly [number, number, number, number];

/**
 * An image a fake canvas can draw. `pixel(x, y)` gives its colour at source coordinates;
 * without `pixel`, drawing it does nothing at all: the silent no-op of an undecoded image.
 */
export interface FakeImage {
  width: number;
  height: number;
  pixel?: (x: number, y: number) => Rgba;
}

export interface FakeContext {
  readonly width: number;
  readonly height: number;
  /** The canvas pixels, RGBA, row-major. */
  readonly pixels: Uint8ClampedArray;
  globalCompositeOperation: string;
  globalAlpha: number;
  fillStyle: string;
  imageSmoothingEnabled: boolean;
  imageSmoothingQuality: string;
  drawCalls: number;
  save(): void;
  restore(): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  drawImage(
    image: FakeImage,
    dx: number,
    dy: number,
    dw?: number,
    dh?: number,
  ): void;
  getImageData(
    x: number,
    y: number,
    w: number,
    h: number,
  ): {
    data: Uint8ClampedArray<ArrayBuffer>;
    width: number;
    height: number;
    colorSpace: "srgb";
  };
  pixelAt(x: number, y: number): Rgba;
}

function parseHex(style: string): Rgba {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(style.trim());
  if (!m) throw new Error(`fake canvas: unsupported fillStyle ${style}`);
  return [
    Number.parseInt(m[1] ?? "0", 16),
    Number.parseInt(m[2] ?? "0", 16),
    Number.parseInt(m[3] ?? "0", 16),
    255,
  ];
}

/** `src` over `dst` (straight alpha, 0–255), rounded like a canvas would. */
function over(src: Rgba, dst: Rgba): Rgba {
  const sa = src[3] / 255;
  const da = dst[3] / 255;
  const oa = sa + da * (1 - sa);
  if (oa === 0) return [0, 0, 0, 0];
  const ch = (s: number, d: number) =>
    Math.round((s * sa + d * da * (1 - sa)) / oa);
  return [
    ch(src[0], dst[0]),
    ch(src[1], dst[1]),
    ch(src[2], dst[2]),
    Math.round(oa * 255),
  ];
}

export function createFakeContext(width: number, height: number): FakeContext {
  const pixels = new Uint8ClampedArray(width * height * 4);
  const stack: { op: string; alpha: number; fill: string }[] = [];
  const read = (x: number, y: number): Rgba => {
    const i = (y * width + x) * 4;
    return [
      pixels[i] ?? 0,
      pixels[i + 1] ?? 0,
      pixels[i + 2] ?? 0,
      pixels[i + 3] ?? 0,
    ];
  };
  const write = (x: number, y: number, c: Rgba) => {
    const i = (y * width + x) * 4;
    pixels[i] = c[0];
    pixels[i + 1] = c[1];
    pixels[i + 2] = c[2];
    pixels[i + 3] = c[3];
  };
  const region = (x: number, y: number, w: number, h: number) => ({
    x0: Math.max(0, Math.floor(x)),
    y0: Math.max(0, Math.floor(y)),
    x1: Math.min(width, Math.floor(x + w)),
    y1: Math.min(height, Math.floor(y + h)),
  });
  const ctx: FakeContext = {
    width,
    height,
    pixels,
    globalCompositeOperation: "source-over",
    globalAlpha: 1,
    fillStyle: "#000000",
    imageSmoothingEnabled: true,
    imageSmoothingQuality: "low",
    drawCalls: 0,
    save() {
      stack.push({
        op: ctx.globalCompositeOperation,
        alpha: ctx.globalAlpha,
        fill: ctx.fillStyle,
      });
    },
    restore() {
      const s = stack.pop();
      if (!s) return;
      ctx.globalCompositeOperation = s.op;
      ctx.globalAlpha = s.alpha;
      ctx.fillStyle = s.fill;
    },
    clearRect(x, y, w, h) {
      const r = region(x, y, w, h);
      for (let yy = r.y0; yy < r.y1; yy++)
        for (let xx = r.x0; xx < r.x1; xx++) write(xx, yy, [0, 0, 0, 0]);
    },
    fillRect(x, y, w, h) {
      const c = parseHex(ctx.fillStyle);
      const r = region(x, y, w, h);
      for (let yy = r.y0; yy < r.y1; yy++)
        for (let xx = r.x0; xx < r.x1; xx++) {
          const dst = read(xx, yy);
          if (ctx.globalCompositeOperation === "destination-over") {
            write(xx, yy, over(dst, c));
          } else if (ctx.globalCompositeOperation === "source-over") {
            write(xx, yy, over(c, dst));
          } else {
            throw new Error(
              `fake canvas: unsupported op ${ctx.globalCompositeOperation}`,
            );
          }
        }
    },
    drawImage(image, dx, dy, dw = image.width, dh = image.height) {
      ctx.drawCalls++;
      const pixel = image.pixel;
      if (!pixel) return;
      if (ctx.globalCompositeOperation !== "source-over") {
        throw new Error("fake canvas: drawImage only supports source-over");
      }
      const r = region(dx, dy, dw, dh);
      for (let yy = r.y0; yy < r.y1; yy++)
        for (let xx = r.x0; xx < r.x1; xx++) {
          // Nearest-neighbour sampling of the source.
          const sx = Math.min(
            image.width - 1,
            Math.floor(((xx - dx + 0.5) * image.width) / dw),
          );
          const sy = Math.min(
            image.height - 1,
            Math.floor(((yy - dy + 0.5) * image.height) / dh),
          );
          write(xx, yy, over(pixel(sx, sy), read(xx, yy)));
        }
    },
    getImageData(x, y, w, h) {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let yy = 0; yy < h; yy++) {
        const from = ((y + yy) * width + x) * 4;
        data.set(pixels.subarray(from, from + w * 4), yy * w * 4);
      }
      return { data, width: w, height: h, colorSpace: "srgb" as const };
    },
    pixelAt: read,
  };
  return ctx;
}

/**
 * The bytes a fake canvas "encodes" to: a JPEG-shaped buffer (`FF D8 FF … FF D9`) carrying
 * the RGBA of the top-left and bottom-right pixels, so a test can see what was encoded.
 */
export function fakeJpegOf(ctx: FakeContext, quality: number): Uint8Array {
  const a = ctx.pixelAt(0, 0);
  const b = ctx.pixelAt(ctx.width - 1, ctx.height - 1);
  return new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xe0,
    Math.round(quality * 100),
    ...a,
    ...b,
    0xff,
    0xd9,
  ]);
}

export interface FakeCanvasInstall {
  /** Every context a canvas handed out, in order. */
  contexts: FakeContext[];
  /** How many encodes (`toBlob`) ran. */
  encodes: number;
  restore(): void;
}

/**
 * Installs a fake `document.createElement("canvas")` and `createImageBitmap` that decodes
 * every blob to `image` (or rejects, when `image` is `null`). Call `restore()` after.
 */
export function installFakeCanvas(image: FakeImage | null): FakeCanvasInstall {
  const g = globalThis as Record<string, unknown>;
  const saved = {
    document: Object.getOwnPropertyDescriptor(g, "document"),
    createImageBitmap: Object.getOwnPropertyDescriptor(g, "createImageBitmap"),
    OffscreenCanvas: Object.getOwnPropertyDescriptor(g, "OffscreenCanvas"),
    Image: Object.getOwnPropertyDescriptor(g, "Image"),
  };
  const install: FakeCanvasInstall = {
    contexts: [],
    encodes: 0,
    restore() {
      for (const [key, desc] of Object.entries(saved)) {
        if (desc) Object.defineProperty(g, key, desc);
        else delete g[key];
      }
    },
  };
  const createCanvas = () => {
    let ctx: FakeContext | null = null;
    const canvas = {
      width: 300,
      height: 150,
      getContext(kind: string) {
        if (kind !== "2d") return null;
        ctx = createFakeContext(canvas.width, canvas.height);
        install.contexts.push(ctx);
        return ctx;
      },
      toBlob(cb: (b: Blob | null) => void, type: string, quality: number) {
        install.encodes++;
        const c = ctx;
        queueMicrotask(() =>
          cb(
            c
              ? new Blob([fakeJpegOf(c, quality).slice().buffer], { type })
              : null,
          ),
        );
      },
    };
    return canvas;
  };
  const define = (key: string, value: unknown) =>
    Object.defineProperty(g, key, {
      configurable: true,
      writable: true,
      value,
    });
  define("document", {
    createElement: (tag: string) => {
      if (tag !== "canvas") throw new Error(`fake document: <${tag}>`);
      return createCanvas();
    },
  });
  define("OffscreenCanvas", undefined);
  define("Image", undefined);
  define("createImageBitmap", async () => {
    if (!image) throw new Error("The source image could not be decoded.");
    return { ...image, close() {} };
  });
  return install;
}
