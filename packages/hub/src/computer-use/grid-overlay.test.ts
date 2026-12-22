import { expect, test } from "bun:test";
import {
  buildCoarseGrid,
  buildCoordinateRulerPng,
  buildFineGrid,
  COARSE_NEIGHBORHOOD_PAD_CELLS,
  coarseNeighborhoodCrop,
  cropRgba,
  decodePngRgba,
  encodePngRgba,
  FINE_GRID_COLS,
  FINE_GRID_MARGIN,
  FINE_GRID_ROWS,
  fitImageToDimensionBounds,
  type RgbaImage,
  resizeRgba,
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

test("builds 12x8 coarse grid, tightened neighborhood crop, 9x9 margined fine grid, and 200px ruler", () => {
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
  expect(COARSE_NEIGHBORHOOD_PAD_CELLS).toBe(0.55);
  // 2.1x2.1 coarse cells of (50x50) -> ~105x105
  expect(crop!.width).toBeLessThan(120);
  expect(crop!.height).toBeLessThan(120);

  const fine = buildFineGrid(clean, crop!);
  expect(fine.cols).toBe(FINE_GRID_COLS);
  expect(fine.rows).toBe(FINE_GRID_ROWS);
  expect(fine.margin).toBe(FINE_GRID_MARGIN);
  expect(fine.cells).toHaveLength(81);
  expect(fine.cells[0]?.label).toBe("R1C1");
  expect(fine.cells[80]?.label).toBe("R9C9");
  const centerCell = fine.cells.find((c) => c.label === "R5C5")!;
  expect(centerCell.cx).toBeCloseTo(crop!.x + crop!.width / 2, 0);
  expect(centerCell.cy).toBeCloseTo(crop!.y + crop!.height / 2, 0);
  const fineDec = decodePngRgba(fine.png);
  expect(fineDec.width).toBe(crop!.width * 3 + FINE_GRID_MARGIN * 2);
  expect(fineDec.height).toBe(crop!.height * 3 + FINE_GRID_MARGIN * 2);

  // Invalid labels return null
  expect(coarseNeighborhoodCrop(clean, "Z9")).toBeNull();
  expect(coarseNeighborhoodCrop(clean, "A1X")).toBeNull();

  // Large crops clamp proportionally so canvas stays <= 1568px
  const huge = solidImage(1600, 1200);
  const hugeFine = buildFineGrid(huge, {
    x: 100,
    y: 100,
    width: 700,
    height: 600,
  });
  const hugeDec = decodePngRgba(hugeFine.png);
  expect(Math.max(hugeDec.width, hugeDec.height)).toBeLessThanOrEqual(1568);

  const ruled = buildCoordinateRulerPng(clean, 200);
  const ruledDec = decodePngRgba(ruled);
  expect(ruledDec.width).toBe(600);
  expect(ruledDec.height).toBe(400);
});

test("1734x1084 dark UI close X at (1585, 366): centered coarse labels, unoccluded interior fine grid, <= 16px from K4", () => {
  const img = solidImage(1734, 1084, [18, 18, 28, 255]);
  const targetX = 1585;
  const targetY = 366;
  const half = 10; // 20x20px white close X

  for (let d = -half; d <= half; d++) {
    for (let t = -1; t <= 1; t++) {
      const pts = [
        [targetX + d, targetY + d + t],
        [targetX + d, targetY - d + t],
      ];
      for (const [px, py] of pts) {
        if (px! < 0 || py! < 0 || px! >= img.width || py! >= img.height)
          continue;
        const i = (py! * img.width + px!) * 4;
        img.data[i] = 250;
        img.data[i + 1] = 250;
        img.data[i + 2] = 255;
        img.data[i + 3] = 255;
      }
    }
  }

  // Coarse grid preserves dimensions and centers labels so (1585, 366) is closer to K3 than K4.
  const coarse = buildCoarseGrid(img);
  const coarseDec = decodePngRgba(coarse.png);
  expect(coarseDec.width).toBe(1734);
  expect(coarseDec.height).toBe(1084);
  const k3 = coarse.cells.find((c) => c.label === "K3")!;
  const k4 = coarse.cells.find((c) => c.label === "K4")!;
  const distK3 = Math.hypot(targetX - k3.cx, targetY - k3.cy);
  const distK4 = Math.hypot(targetX - k4.cx, targetY - k4.cy);
  expect(distK3).toBeLessThan(distK4);

  // Even when Pass 1 picks neighbor K4, tightened crop still contains (1585, 366).
  const crop = coarseNeighborhoodCrop(img, "K4")!;
  expect(crop.width).toBe(304);
  expect(crop.height).toBe(286);
  expect(targetX).toBeGreaterThanOrEqual(crop.x);
  expect(targetX).toBeLessThan(crop.x + crop.width);
  expect(targetY).toBeGreaterThanOrEqual(crop.y);
  expect(targetY).toBeLessThan(crop.y + crop.height);

  const fine = buildFineGrid(img, crop);
  const fineDec = decodePngRgba(fine.png);
  const margin = fine.margin;
  expect(margin).toBe(24);
  const zoomed = resizeRgba(
    cropRgba(img, crop),
    crop.width * 3,
    crop.height * 3,
  );
  expect(fineDec.width).toBe(zoomed.width + 48);
  expect(fineDec.height).toBe(zoomed.height + 48);

  // Compute exact grid line pixel coordinates inside interior so we only compare non-line pixels.
  const gridXs = new Set<number>();
  const gridYs = new Set<number>();
  for (let c = 1; c < fine.cols; c++) {
    const x = Math.round((c * zoomed.width) / fine.cols);
    gridXs.add(x);
    gridXs.add(x + 1 < zoomed.width ? x + 1 : x - 1);
  }
  for (let r = 1; r < fine.rows; r++) {
    const y = Math.round((r * zoomed.height) / fine.rows);
    gridYs.add(y);
    gridYs.add(y + 1 < zoomed.height ? y + 1 : y - 1);
  }

  // Every non-grid-line pixel over the 20x20 close X MUST match the clean upscaled crop exactly
  // (zero dark pill background or text occlusion inside the interior image).
  let checkedPixels = 0;
  for (
    let y = (targetY - half - crop.y) * 3;
    y <= (targetY + half - crop.y) * 3;
    y++
  ) {
    if (gridYs.has(y)) continue;
    for (
      let x = (targetX - half - crop.x) * 3;
      x <= (targetX + half - crop.x) * 3;
      x++
    ) {
      if (gridXs.has(x)) continue;
      const fi = ((margin + y) * fineDec.width + (margin + x)) * 4;
      const zi = (y * zoomed.width + x) * 4;
      expect(fineDec.data[fi]).toBe(zoomed.data[zi]);
      expect(fineDec.data[fi + 1]).toBe(zoomed.data[zi + 1]);
      expect(fineDec.data[fi + 2]).toBe(zoomed.data[zi + 2]);
      checkedPixels++;
    }
  }
  expect(checkedPixels).toBeGreaterThan(2500);

  // Verify the outer margins actually contain white label glyph pixels.
  let topMarginLabelPixels = 0;
  for (let y = 0; y < margin - 1; y++) {
    for (let x = margin; x < margin + zoomed.width; x++) {
      const i = (y * fineDec.width + x) * 4;
      if ((fineDec.data[i] ?? 0) > 200) topMarginLabelPixels++;
    }
  }
  expect(topMarginLabelPixels).toBeGreaterThan(100);

  // Nearest 9x9 subcell center is within 16px of (1585, 366).
  const nearest = fine.cells.reduce((best, cell) =>
    Math.hypot(cell.cx - targetX, cell.cy - targetY) <
    Math.hypot(best.cx - targetX, best.cy - targetY)
      ? cell
      : best,
  );
  expect(nearest.label).toBe("R2C7");
  expect(
    Math.hypot(nearest.cx - targetX, nearest.cy - targetY),
  ).toBeLessThanOrEqual(16);
});
