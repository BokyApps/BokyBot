/**
 * Generates repo-bundled BokyBot favicon, Apple touch icon, PWA icons, and web app manifest
 * from Boss's `preset:boss` idle key-frame pixel grid in `packages/ui/src/bots/pixel-avatar.ts`.
 *
 * Usage: bun run scripts/generate-brand-assets.ts
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import {
  avatarParts,
  cropBounds,
  GRID_SIZE,
  idleGrid,
} from "../packages/ui/src/bots/pixel-avatar.ts";

type RGB = readonly [number, number, number];
type Grid = readonly (RGB | undefined)[];

const BACKDROP_HEX = "#5b5bd6";
const BACKDROP_RGB: RGB = [0x5b, 0x5b, 0xd6];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i] ?? 0;
    const entry = CRC_TABLE[(crc ^ byte) & 0xff] ?? 0;
    crc = entry ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) {
    out[4 + i] = type.charCodeAt(i);
  }
  out.set(data, 8);
  view.setUint32(
    8 + data.length,
    crc32(out.subarray(4, 8 + data.length)),
    false,
  );
  return out;
}

/** Encodes a raw RGBA buffer into a valid 8-bit RGBA PNG without external dependencies. */
export function encodePng(
  width: number,
  height: number,
  rgba: Uint8Array,
): Uint8Array {
  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression method
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // interlace method

  const stride = width * 4;
  const scanlines = new Uint8Array(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const dstRow = y * (1 + stride);
    scanlines[dstRow] = 0; // filter: None
    scanlines.set(rgba.subarray(y * stride, (y + 1) * stride), dstRow + 1);
  }
  const idat = deflateSync(scanlines, { level: 9 });

  const chunks = [
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", new Uint8Array(0)),
  ];
  const totalLength = chunks.reduce((sum, part) => sum + part.length, 0);
  const png = new Uint8Array(totalLength);
  let offset = 0;
  for (const part of chunks) {
    png.set(part, offset);
    offset += part.length;
  }
  return png;
}

/** Encodes multiple PNG-compressed frames into a multi-resolution `.ico` container. */
export function encodeIco(
  frames: readonly { size: number; png: Uint8Array }[],
): Uint8Array {
  const headerSize = 6;
  const dirSize = frames.length * 16;
  const totalBytes =
    headerSize +
    dirSize +
    frames.reduce((sum, frame) => sum + frame.png.length, 0);
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);

  view.setUint16(0, 0, true); // reserved
  view.setUint16(2, 1, true); // ICO type
  view.setUint16(4, frames.length, true);

  let dataOffset = headerSize + dirSize;
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    if (!frame) continue;
    const entryOffset = headerSize + i * 16;
    const dim = frame.size >= 256 ? 0 : frame.size;
    out[entryOffset] = dim;
    out[entryOffset + 1] = dim;
    out[entryOffset + 2] = 0; // palette colors
    out[entryOffset + 3] = 0; // reserved
    view.setUint16(entryOffset + 4, 1, true); // color planes
    view.setUint16(entryOffset + 6, 32, true); // bits per pixel
    view.setUint32(entryOffset + 8, frame.png.length, true);
    view.setUint32(entryOffset + 12, dataOffset, true);
    out.set(frame.png, dataOffset);
    dataOffset += frame.png.length;
  }

  return out;
}

function fillBackdrop(
  rgba: Uint8Array,
  size: number,
  rgb: RGB,
  radius: number,
): void {
  if (radius <= 0) {
    for (let i = 0; i < size * size; i++) {
      const p = i * 4;
      rgba[p] = rgb[0];
      rgba[p + 1] = rgb[1];
      rgba[p + 2] = rgb[2];
      rgba[p + 3] = 255;
    }
    return;
  }

  const rSq = radius * radius;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let inside = 0;
      for (let sy = 0; sy < 4; sy++) {
        const py = y + (sy + 0.5) / 4;
        const cy = Math.max(radius, Math.min(size - radius, py));
        for (let sx = 0; sx < 4; sx++) {
          const px = x + (sx + 0.5) / 4;
          const cx = Math.max(radius, Math.min(size - radius, px));
          const dx = px - cx;
          const dy = py - cy;
          if (dx * dx + dy * dy <= rSq) inside++;
        }
      }
      const alpha = Math.round((inside / 16) * 255);
      const p = (y * size + x) * 4;
      if (alpha > 0) {
        rgba[p] = rgb[0];
        rgba[p + 1] = rgb[1];
        rgba[p + 2] = rgb[2];
        rgba[p + 3] = alpha;
      }
    }
  }
}

function occupiedBounds(grid: Grid) {
  let minX = GRID_SIZE;
  let maxX = -1;
  let minY = GRID_SIZE;
  let maxY = -1;
  for (let y = 0; y < GRID_SIZE; y++) {
    for (let x = 0; x < GRID_SIZE; x++) {
      if (grid[y * GRID_SIZE + x] !== undefined) {
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      }
    }
  }
  return {
    minX,
    maxX,
    minY,
    maxY,
    width: maxX - minX + 1,
    height: maxY - minY + 1,
  };
}

function setPixel(
  rgba: Uint8Array,
  size: number,
  x: number,
  y: number,
  rgb: RGB,
): void {
  if (x < 0 || x >= size || y < 0 || y >= size) return;
  const p = (y * size + x) * 4;
  rgba[p] = rgb[0];
  rgba[p + 1] = rgb[1];
  rgba[p + 2] = rgb[2];
  rgba[p + 3] = 255;
}

/** Draws occupied sprite pixels centered on `dstSize × dstSize` at exact integer `scale`. */
function blitInteger(
  rgba: Uint8Array,
  dstSize: number,
  grid: Grid,
  scale: number,
): void {
  const bounds = occupiedBounds(grid);
  const ox = Math.floor((dstSize - bounds.width * scale) / 2);
  const oy = Math.floor((dstSize - bounds.height * scale) / 2);
  for (let sy = bounds.minY; sy <= bounds.maxY; sy++) {
    for (let sx = bounds.minX; sx <= bounds.maxX; sx++) {
      const rgb = grid[sy * GRID_SIZE + sx];
      if (!rgb) continue;
      const dx0 = ox + (sx - bounds.minX) * scale;
      const dy0 = oy + (sy - bounds.minY) * scale;
      for (let py = 0; py < scale; py++) {
        for (let px = 0; px < scale; px++) {
          setPixel(rgba, dstSize, dx0 + px, dy0 + py, rgb);
        }
      }
    }
  }
}

/** Samples `box` onto `dstSize × dstSize` via symmetric nearest-neighbor sampling. */
function blitNearestSquare(
  rgba: Uint8Array,
  dstSize: number,
  grid: Grid,
  box: { x: number; y: number; size: number },
): void {
  for (let y = 0; y < dstSize; y++) {
    const sy =
      box.y +
      Math.min(box.size - 1, Math.floor(((y + 0.5) * box.size) / dstSize));
    for (let x = 0; x < dstSize; x++) {
      const sx =
        box.x +
        Math.min(box.size - 1, Math.floor(((x + 0.5) * box.size) / dstSize));
      const rgb = grid[sy * GRID_SIZE + sx];
      if (rgb) setPixel(rgba, dstSize, x, y, rgb);
    }
  }
}

function renderIntegerPng(
  grid: Grid,
  size: number,
  scale: number,
  radius: number,
): Uint8Array {
  const rgba = new Uint8Array(size * size * 4);
  fillBackdrop(rgba, size, BACKDROP_RGB, radius);
  blitInteger(rgba, size, grid, scale);
  return encodePng(size, size, rgba);
}

function renderNearestPng(
  grid: Grid,
  box: { x: number; y: number; size: number },
  size: number,
  radius: number,
): Uint8Array {
  const rgba = new Uint8Array(size * size * 4);
  fillBackdrop(rgba, size, BACKDROP_RGB, radius);
  blitNearestSquare(rgba, size, grid, box);
  return encodePng(size, size, rgba);
}

function hexOf(rgb: RGB): string {
  return `#${((1 << 24) | (rgb[0] << 16) | (rgb[1] << 8) | rgb[2]).toString(16).slice(1)}`;
}

function buildFaviconSvg(
  grid: Grid,
  box: { x: number; y: number; size: number },
): string {
  const byColor = new Map<string, string>();
  for (let y = box.y; y < box.y + box.size; y++) {
    for (let x = box.x; x < box.x + box.size; ) {
      const rgb = grid[y * GRID_SIZE + x];
      if (!rgb) {
        x++;
        continue;
      }
      const hex = hexOf(rgb);
      let end = x + 1;
      while (end < box.x + box.size) {
        const next = grid[y * GRID_SIZE + end];
        if (!next || hexOf(next) !== hex) break;
        end++;
      }
      const len = end - x;
      byColor.set(
        hex,
        `${byColor.get(hex) ?? ""}M${x - box.x} ${y - box.y}h${len}v1h-${len}z`,
      );
      x = end;
    }
  }
  const paths = [...byColor]
    .map(([fill, d]) => `<path fill="${fill}" d="${d}"/>`)
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${box.size} ${box.size}" shape-rendering="crispEdges"><title>BokyBot</title><rect width="${box.size}" height="${box.size}" rx="6" fill="${BACKDROP_HEX}" shape-rendering="auto"/>${paths}</svg>\n`;
}

function buildWebManifest(): string {
  return `${JSON.stringify(
    {
      name: "BokyBot",
      short_name: "BokyBot",
      start_url: "/",
      display: "standalone",
      background_color: "#fafaf9",
      theme_color: BACKDROP_HEX,
      icons: [
        {
          src: "/icon-192.png",
          sizes: "192x192",
          type: "image/png",
          purpose: "any",
        },
        {
          src: "/icon-512.png",
          sizes: "512x512",
          type: "image/png",
          purpose: "any",
        },
      ],
    },
    null,
    2,
  )}\n`;
}

export function generateBrandAssets(outDir: string): void {
  const grid = idleGrid(avatarParts("preset:boss"));
  const box = cropBounds(grid, 1);

  const png16 = renderNearestPng(grid, box, 16, 3.5);
  const png32 = renderIntegerPng(grid, 32, 1, 7);
  const png48 = renderNearestPng(grid, box, 48, 10.5);
  const ico = encodeIco([
    { size: 16, png: png16 },
    { size: 32, png: png32 },
    { size: 48, png: png48 },
  ]);
  const appleTouch = renderIntegerPng(grid, 180, 5, 0);
  const icon192 = renderIntegerPng(grid, 192, 6, 42);
  const icon512 = renderIntegerPng(grid, 512, 16, 112);

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "favicon.svg"), buildFaviconSvg(grid, box));
  writeFileSync(join(outDir, "favicon-32x32.png"), png32);
  writeFileSync(join(outDir, "favicon.ico"), ico);
  writeFileSync(join(outDir, "apple-touch-icon.png"), appleTouch);
  writeFileSync(join(outDir, "icon-192.png"), icon192);
  writeFileSync(join(outDir, "icon-512.png"), icon512);
  writeFileSync(join(outDir, "manifest.webmanifest"), buildWebManifest());
}

if (import.meta.main) {
  const here = dirname(fileURLToPath(import.meta.url));
  const publicDir = join(here, "..", "packages", "ui", "public");
  generateBrandAssets(publicDir);
  console.log(`Generated BokyBot brand assets in ${publicDir}`);
}
