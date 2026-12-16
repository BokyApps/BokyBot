/**
 * Real Chromium proof for image uploads (the blank-white-screenshot regression):
 *
 * 1. A real JPEG missing its `FF D9` end marker (as Xiaomi/HyperOS `*-edit.jpg` crops are)
 *    does not decode with `createImageBitmap`; after `normalizeJpegArrayBuffer` it decodes to
 *    exactly the original's pixels (the repair is lossless).
 * 2. A draw that paints nothing (an unloaded `<img>`) or only part (the missing-EOI `<img>`)
 *    is refused by `paintOverWhite`; a genuinely all-white JPEG passes.
 * 3. `prepareImageUpload` composites a transparent PNG onto white, and leaves an image the
 *    browser cannot decode untouched instead of encoding a blank canvas.
 *
 * Run: `PLAYWRIGHT_MODULE=/path/to/playwright-core bun run e2e:image-upload`
 * (`CHROMIUM_PATH` picks a browser binary).
 */
import { join } from "node:path";

interface Page {
  goto(url: string): Promise<unknown>;
  addScriptTag(options: { content: string }): Promise<unknown>;
  evaluate<T>(fn: () => Promise<T>): Promise<T>;
}
interface Browser {
  newPage(): Promise<Page>;
  close(): Promise<void>;
}
interface Playwright {
  chromium: {
    launch(options: {
      args: string[];
      executablePath?: string;
    }): Promise<Browser>;
  };
}

const built = await Bun.build({
  entrypoints: [join(import.meta.dir, "image-upload-entry.ts")],
  target: "browser",
  format: "iife",
});
if (!built.success) throw new AggregateError(built.logs, "bundle failed");
const bundle = await built.outputs[0]?.text();
if (!bundle) throw new Error("empty bundle");

const modulePath = process.env.PLAYWRIGHT_MODULE ?? "playwright-core";
const { chromium } = (await import(modulePath)) as Playwright;
const browser = await chromium.launch({
  args: ["--no-sandbox"],
  ...(process.env.CHROMIUM_PATH
    ? { executablePath: process.env.CHROMIUM_PATH }
    : {}),
});
try {
  const page = await browser.newPage();
  await page.goto("about:blank");
  await page.addScriptTag({ content: bundle });
  const failures = await page.evaluate(async () => {
    // biome-ignore lint/suspicious/noExplicitAny: the bundle's API, set on window
    const api = (globalThis as any).imageUpload;
    const failures: string[] = [];
    const check = (ok: boolean, what: string) => {
      if (!ok) failures.push(what);
    };
    const W = 446;
    const H = 368;
    const canvas = (w: number, h: number) =>
      Object.assign(document.createElement("canvas"), { width: w, height: h });
    const surfaceOf = (c: HTMLCanvasElement) => ({
      ctx: c.getContext("2d", { willReadFrequently: true }),
      width: c.width,
      height: c.height,
    });
    const encode = (c: HTMLCanvasElement, type: string) =>
      new Promise<Uint8Array>((resolve, reject) =>
        c.toBlob(
          (b) =>
            b
              ? b.arrayBuffer().then((a) => resolve(new Uint8Array(a)))
              : reject(new Error("toBlob")),
          type,
          0.92,
        ),
      );
    const pixelsOf = async (bytes: Uint8Array) => {
      const bitmap = await createImageBitmap(
        new Blob([bytes.slice()], { type: "image/jpeg" }),
      );
      const c = canvas(bitmap.width, bitmap.height);
      const ctx = c.getContext("2d");
      ctx?.drawImage(bitmap, 0, 0);
      bitmap.close();
      return ctx?.getImageData(0, 0, c.width, c.height).data;
    };
    const decodes = async (bytes: Uint8Array) => {
      try {
        (await createImageBitmap(new Blob([bytes.slice()]))).close();
        return true;
      } catch {
        return false;
      }
    };

    // A real screenshot-like JPEG: a gradient with text.
    const art = canvas(W, H);
    const g = art.getContext("2d");
    if (!g) return ["no 2d context"];
    const grad = g.createLinearGradient(0, 0, W, H);
    grad.addColorStop(0, "#d03030");
    grad.addColorStop(1, "#3030d0");
    g.fillStyle = grad;
    g.fillRect(0, 0, W, H);
    g.fillStyle = "#000";
    g.font = "40px sans-serif";
    g.fillText("BokyBot", 40, 100);
    const full = await encode(art, "image/jpeg");
    const original = await pixelsOf(full);
    const noEoi = full.slice(0, -2);
    const noEoiPadded = new Uint8Array([...noEoi, ...new Array(256).fill(0)]);

    // 1. Lossless repair.
    check(!(await decodes(noEoi)), "missing-EOI JPEG should not decode");
    for (const [label, broken] of [
      ["missing EOI", noEoi],
      ["missing EOI + NUL padding", noEoiPadded],
      ["post-EOI trailer", new Uint8Array([...full, 0x4d, 0x49, 0x55, 0x49])],
    ] as const) {
      const repaired = new Uint8Array(
        await api.normalizeJpegArrayBuffer(broken.slice().buffer, async () => {
          throw new Error("must not re-encode");
        }),
      );
      check(
        repaired.at(-2) === 0xff && repaired.at(-1) === 0xd9,
        `${label}: ends in FF D9`,
      );
      const px = await pixelsOf(repaired).catch(() => undefined);
      check(!!px, `${label}: repaired JPEG decodes`);
      let same = !!px && !!original && px.length === original.length;
      for (let i = 0; same && px && original && i < px.length; i++) {
        if (px[i] !== original[i]) same = false;
      }
      check(same, `${label}: repaired pixels equal the original's`);
    }

    // 2. The painted-pixel guard against real draws.
    const refuses = (source: CanvasImageSource) => {
      try {
        api.paintOverWhite(surfaceOf(canvas(W, H)), source, "full");
        return false;
      } catch (e) {
        return e instanceof api.UnpaintedCanvasError;
      }
    };
    check(refuses(new Image(W, H)), "an unloaded <img> is refused");
    const url = URL.createObjectURL(new Blob([noEoi], { type: "image/jpeg" }));
    const partial = new Image();
    await new Promise((r) => {
      partial.onload = r;
      partial.onerror = r;
      partial.src = url;
    });
    check(refuses(partial), "a partly decoded missing-EOI <img> is refused");
    URL.revokeObjectURL(url);
    const white = canvas(W, H);
    const wctx = white.getContext("2d");
    if (wctx) {
      wctx.fillStyle = "#ffffff";
      wctx.fillRect(0, 0, W, H);
    }
    const whiteJpeg = await encode(white, "image/jpeg");
    const decodedWhite = await api.decodeImageBlob(
      new Blob([whiteJpeg.slice()], { type: "image/jpeg" }),
    );
    check(!refuses(decodedWhite.source), "a genuinely white JPEG passes");
    decodedWhite.release();

    // 3. prepareImageUpload: transparent PNG composited on white; undecodable left alone.
    const logo = canvas(400, 300);
    const lctx = logo.getContext("2d");
    if (lctx) {
      lctx.fillStyle = "#008000";
      lctx.fillRect(200, 0, 200, 300);
    }
    const png = await encode(logo, "image/png");
    // Labelled HEIC so it takes the conversion path; Chromium decodes the PNG inside.
    const asHeic = new File([png.slice()], "logo.heic", { type: "image/heic" });
    const prepared = await api.prepareImageUpload(asHeic, asHeic.name);
    check(prepared.converted, "transparent image converts");
    const out = await pixelsOf(
      new Uint8Array(await prepared.file.arrayBuffer()),
    ).catch(() => undefined);
    const at = (x: number, y: number) => {
      const i = (y * 400 + x) * 4;
      return out ? [out[i], out[i + 1], out[i + 2], out[i + 3]] : [];
    };
    const [r0, g0, b0] = at(10, 10);
    check(
      (r0 ?? 0) > 245 && (g0 ?? 0) > 245 && (b0 ?? 0) > 245,
      "transparent area became white",
    );
    const [r1, g1, b1] = at(390, 290);
    check(
      (r1 ?? 255) < 30 && (g1 ?? 0) > 100 && (b1 ?? 255) < 30,
      "green area stayed green",
    );
    const junk = new File([new Uint8Array(4096).fill(7)], "x.heic", {
      type: "image/heic",
    });
    const left = await api.prepareImageUpload(junk, junk.name);
    check(
      !left.converted && left.file === junk,
      "undecodable image left as is",
    );
    return failures;
  });
  if (failures.length > 0) {
    console.error(`image-upload e2e FAILED:\n- ${failures.join("\n- ")}`);
    process.exitCode = 1;
  } else {
    console.log("image-upload e2e: all checks passed in Chromium");
  }
} finally {
  await browser.close();
}
