import { expect, test } from "bun:test";
import {
  buildCoarseGrid,
  buildCoordinateRulerPng,
  buildFineGrid,
  coarseNeighborhoodCrop,
  decodePngRgba,
  encodePngRgba,
  fitImageToDimensionBounds,
  type RgbaImage,
} from "./grid-overlay.ts";

function solidImage(
  width: number,
  height: number,
  rgba: readonly [number, number, number, number] = [30, 60, 120, 255],
): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = rgba[0];
    data[i * 4 + 1] = rgba[1];
    data[i * 4 + 2] = rgba[2];
    data[i * 4 + 3] = rgba[3];
  }
  return { width, height, data };
}

test("round-trips RGBA and RGB PNG encoding/decoding", () => {
  const img = solidImage(64, 48, [12, 128, 240, 255]);
  const pngRgba = encodePngRgba(img, { level: 1, rgb: false });
  const decRgba = decodePngRgba(pngRgba);
  expect(decRgba.width).toBe(64);
  expect(decRgba.height).toBe(48);
  expect(decRgba.data[0]).toBe(12);
  expect(decRgba.data[1]).toBe(128);
  expect(decRgba.data[2]).toBe(240);
  expect(decRgba.data[3]).toBe(255);

  const pngRgb = encodePngRgba(img, { level: 1, rgb: true });
  const decRgb = decodePngRgba(pngRgb);
  expect(decRgb.width).toBe(64);
  expect(decRgb.height).toBe(48);
  expect(decRgb.data[0]).toBe(12);
  expect(decRgb.data[1]).toBe(128);
  expect(decRgb.data[2]).toBe(240);
  expect(decRgb.data[3]).toBe(255);
});

test("fitImageToDimensionBounds enforces TypeSafe Jev [280, 1568] pixel bounds proportionally", () => {
  // Too large (e.g. 1920x1080)
  const big = fitImageToDimensionBounds(solidImage(1920, 1080), 280, 1568);
  expect(big.resized).toBe(true);
  expect(big.image.width).toBe(1568);
  expect(big.image.height).toBeGreaterThanOrEqual(280);
  expect(big.image.height).toBeLessThanOrEqual(1568);

  // Wayland HiDPI logical 1734x1084
  const hidpi = fitImageToDimensionBounds(solidImage(1734, 1084), 280, 1568);
  expect(hidpi.resized).toBe(true);
  expect(hidpi.image.width).toBe(1568);
  expect(hidpi.image.height).toBe(980);

  // Too small (120x80)
  const tiny = fitImageToDimensionBounds(solidImage(120, 80), 280, 1568);
  expect(tiny.resized).toBe(true);
  expect(tiny.image.width).toBeGreaterThanOrEqual(280);
  expect(tiny.image.height).toBeGreaterThanOrEqual(280);

  // Already within bounds
  const ok = fitImageToDimensionBounds(solidImage(800, 600), 280, 1568);
  expect(ok.resized).toBe(false);
  expect(ok.image.width).toBe(800);
  expect(ok.image.height).toBe(600);
});

test("builds 12x8 coarse grid, 3x3 neighborhood crop, 5x5 fine grid, and 200px ruler", () => {
  const clean = solidImage(600, 400);
  const coarse = buildCoarseGrid(clean);
  expect(coarse.cells).toHaveLength(96);
  expect(coarse.cells[0]?.label).toBe("A1");
  expect(coarse.cells[95]?.label).toBe("L8");
  const coarseDec = decodePngRgba(coarse.png);
  expect(coarseDec.width).toBe(600);
  expect(coarseDec.height).toBe(400);

  const crop = coarseNeighborhoodCrop(clean, "F4");
  expect(crop).not.toBeNull();
  const fine = buildFineGrid(clean, crop!);
  expect(fine.cells).toHaveLength(25);
  expect(fine.cells[0]?.label).toBe("R1C1");
  expect(fine.cells[24]?.label).toBe("R5C5");
  expect(fine.cells[12]!.cx).toBeGreaterThanOrEqual(crop!.x);
  expect(fine.cells[12]!.cx).toBeLessThanOrEqual(crop!.x + crop!.width);
  const fineDec = decodePngRgba(fine.png);
  expect(fineDec.width).toBeGreaterThan(crop!.width);

  const ruled = buildCoordinateRulerPng(clean, 200);
  const ruledDec = decodePngRgba(ruled);
  expect(ruledDec.width).toBe(600);
  expect(ruledDec.height).toBe(400);
});
