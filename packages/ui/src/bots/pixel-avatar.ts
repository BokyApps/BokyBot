/**
 * U-12: the pixel avatar, ported from Sarel's Pixel Avatar Builder POC (2026-10-12). Each
 * head is drawn on a 32×32 grid from layered parts, and a bot keeps its parts as one short
 * code in the `Bot.avatar` field it already has: `preset:px1-<base36>`, which the
 * `preset:<name>` schema already accepts, so the protocol is unchanged.
 *
 * The code is only a number. It picks an index into each part list below, so nothing the
 * Hub sends (INV-21) ever becomes a colour, a path or markup: the SVG is built from this
 * file's tables alone.
 */

type RGB = readonly [number, number, number];
type Grid = (RGB | undefined)[];
type Mat = readonly string[];
type Mask = Set<number>;
type Pt = readonly [number, number, string];
type Tex = (x: number, y: number) => string | null;
type Spec = readonly (readonly number[])[];
export type Parts = Readonly<Record<string, string | number>>;
export interface Opt {
  readonly k: string | number;
  readonly n: string;
}

/* ---------- grid + pixel helpers ---------- */
const N = 32;
export const GRID_SIZE = N;
const DY = 3; // design rows are shifted down 3 so hats and antennas fit
const CC = new Map<string, RGB>();
function C(c: string | RGB): RGB {
  if (typeof c !== "string") return c;
  let v = CC.get(c);
  if (!v) {
    const n = Number.parseInt(c.slice(1), 16);
    v = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    CC.set(c, v);
  }
  return v;
}
function MIX(a: string | RGB, b: string | RGB, t: number): RGB {
  const p = C(a);
  const q = C(b);
  const m = (u: number, v: number) => Math.round(u + (v - u) * t);
  return [m(p[0], q[0]), m(p[1], q[1]), m(p[2], q[2])];
}
const kxy = (x: number, y: number) => (y + DY) * N + x;
const ok = (x: number, y: number) =>
  x >= 0 && x < N && y + DY >= 0 && y + DY < N;
function P(B: Grid, x: number, y: number, c: string | RGB | undefined) {
  if (c === undefined || !ok(x, y)) return;
  B[kxy(x, y)] = C(c);
}
function BL(B: Grid, x: number, y: number, c: string, a: number) {
  if (!ok(x, y)) return;
  const k = kxy(x, y);
  const o = B[k];
  if (o) B[k] = MIX(o, c, a);
  else if (a >= 0.5) B[k] = C(c);
}
// mask from row spans [y, x0, x1, x0, x1...]; mirrored around the vertical centre by default
function mk(spec: Spec, mirror = true): Mask {
  const m: Mask = new Set();
  for (const [y = 0, ...xs] of spec)
    for (let i = 0; i + 1 < xs.length; i += 2)
      for (let x = xs[i] ?? 0; x <= (xs[i + 1] ?? -1); x++) {
        if (ok(x, y)) m.add(kxy(x, y));
        if (mirror && ok(31 - x, y)) m.add(kxy(31 - x, y));
      }
  return m;
}
const minus = (a: Mask, b: Mask) => {
  const m = new Set(a);
  for (const k of b) m.delete(k);
  return m;
};
const union = (...ms: Mask[]) => new Set(ms.flatMap((s) => [...s]));
const mirrorPts = (list: readonly Pt[]): Pt[] =>
  list.concat(list.map(([x, y, c]) => [31 - x, y, c] as const));
const shape = (rows: readonly string[], ox: number, oy: number) => {
  const m: Mask = new Set();
  rows.forEach((r, y) => {
    [...r].forEach((ch, x) => {
      if (ch !== "." && ok(ox + x, oy + y)) m.add(kxy(ox + x, oy + y));
    });
  });
  return m;
};

interface PaintOpts {
  mode?: "auto" | "outer" | "flat" | undefined;
  px?: readonly Pt[] | undefined;
  tex?: Tex | null | undefined;
  top?: boolean | undefined;
  /** Combined silhouette mask for seamless shading across connected parts (e.g. front+back hair). */
  ctx?: Mask | undefined;
}
/* paint a mask with a 4-shade material [outline, shade, base, light], light from the top-left.
   auto: outline on the mask's own edge.  outer: fill, then outline just outside.  flat: fill only. */
function paint(B: Grid, m: Mask | undefined, mat: Mat, o: PaintOpts = {}) {
  if (!m?.size) return;
  const ref = o.ctx ?? m;
  const has = (x: number, y: number) => ok(x, y) && ref.has(kxy(x, y));
  let x0 = 99;
  let x1 = -99;
  let y0 = 99;
  let y1 = -99;
  for (const k of ref) {
    const x = k % N;
    const y = (k - x) / N - DY;
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y);
  }
  const list: [number, number][] = [];
  for (const k of m) {
    const x = k % N;
    const y = (k - x) / N - DY;
    list.push([x, y]);
  }
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const mode = o.mode ?? "auto";
  const px = o.px
    ? new Map(o.px.map(([x, y, c]) => [kxy(x, y), c]))
    : undefined;
  for (const [x, y] of list) {
    const L = has(x - 1, y);
    const R = has(x + 1, y);
    const U = has(x, y - 1);
    const D = has(x, y + 1);
    let c: number;
    if (mode === "auto") {
      if (!L || !R || !D || (!U && o.top !== false)) c = 0;
      else if (!has(x + 2, y) || !has(x, y + 2) || !has(x + 1, y + 1)) c = 1;
      else if (
        (!has(x - 2, y) || !has(x, y - 2) || !has(x - 1, y - 1)) &&
        y <= cy &&
        x <= cx + 1
      )
        c = 3;
      else c = 2;
    } else if (!D || (!R && x > cx)) c = 1;
    else if ((!U || (!L && x < cx)) && y <= cy) c = 3;
    else c = 2;
    if (c === 2 && o.tex) {
      const t = o.tex(x, y);
      if (t === "s") c = 1;
      else if (t === "l") c = 3;
      else if (t) {
        P(B, x, y, t);
        continue;
      }
    }
    const q = px?.get(kxy(x, y));
    if (q !== undefined && (c !== 0 || q === "o")) {
      // A one-letter shade (outline, shade, base, light), or a colour of its own.
      const qi = q.length === 1 ? "osbl".indexOf(q) : -1;
      if (qi < 0) {
        P(B, x, y, q);
        continue;
      }
      c = qi;
    }
    P(B, x, y, mat[c]);
  }
  if (mode === "outer")
    for (const [x, y] of list)
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const)
        if (!has(x + dx, y + dy)) P(B, x + dx, y + dy, mat[0]);
}

/* ---------- palettes ---------- */
interface Colour extends Opt {
  readonly c: Mat;
}
// biome-ignore format: pixel data, one part per line as in the POC
export const SKINS: readonly Colour[] = [
  { k: "porcelain", n: "Porcelain", c: ["#7a4232", "#e2a88a", "#f8cbb0", "#ffe3cf"] },
  { k: "peach", n: "Peach", c: ["#76402c", "#dc9a74", "#f3bc93", "#ffd6b4"] },
  { k: "honey", n: "Honey", c: ["#6b3522", "#d08a5c", "#eaa874", "#f9c896"] },
  { k: "olive", n: "Olive", c: ["#5e3420", "#b67a4e", "#cf9866", "#e4b585"] },
  { k: "bronze", n: "Bronze", c: ["#4a2616", "#93583a", "#ad724c", "#c58c62"] },
  { k: "umber", n: "Umber", c: ["#331a0e", "#6c3f26", "#855134", "#9e6743"] },
  { k: "deep", n: "Deep", c: ["#22110a", "#4e2c1a", "#633a24", "#7a4c32"] },
];
interface Chassis extends Colour {
  readonly tex?: Tex;
}
const brushedMetalTex: Tex = (x, y) => {
  if ((x === 11 && y === 7) || (x === 12 && y === 7) || (x === 10 && y === 8))
    return "l";
  if ((x === 22 && y === 21) || (x === 21 && y === 22)) return "s";
  return null;
};
const rustChassisTex: Tex = (x, y) => {
  // Weathered oxidation flecks and dark iron pits away from eyes/mouth bezel.
  if (y >= 13 && y <= 23 && x >= 10 && x <= 21) return null;
  if (
    (x === 10 && y === 7) ||
    (x === 21 && y === 8) ||
    (x === 9 && y === 21) ||
    (x === 22 && y === 20)
  )
    return "s";
  if (
    (x === 13 && y === 9) ||
    (x === 20 && y === 12) ||
    (x === 8 && y === 19) ||
    (x === 23 && y === 13)
  )
    return "#5a2515";
  if ((x === 18 && y === 7) || (x === 11 && y === 23) || (x === 22 && y === 22))
    return "l";
  return null;
};
// Robot chassis finishes share the 7 `skin` slot keys so existing `px1-` codes stay 100% compatible,
// with `"honey"` (BASE default) mapped to classic Steel gray.
// biome-ignore format: pixel data, one part per line as in the POC
export const CHASSIS: readonly Chassis[] = [
  { k: "honey", n: "Steel", c: ["#30343c", "#7d8691", "#a8b0b9", "#d6dce2"] },
  { k: "porcelain", n: "Chrome", c: ["#383e48", "#98a2ae", "#ccd4dd", "#f2f6fa"], tex: brushedMetalTex },
  { k: "deep", n: "Gunmetal", c: ["#141820", "#3a4250", "#556072", "#8492a6"] },
  { k: "peach", n: "Gold", c: ["#593a0b", "#b8821c", "#e4b23c", "#ffe688"], tex: brushedMetalTex },
  { k: "bronze", n: "Copper", c: ["#4a2014", "#984a2c", "#c86c44", "#f0a078"], tex: brushedMetalTex },
  { k: "umber", n: "Rust", c: ["#3b1910", "#7c341d", "#a64a28", "#d47342"], tex: rustChassisTex },
  { k: "olive", n: "Retro teal", c: ["#16383a", "#38787a", "#5ca4a2", "#9ad2cc"] },
];
// biome-ignore format: pixel data, one part per line as in the POC
export const HAIRC: readonly Colour[] = [
  { k: "black", n: "Black", c: ["#120c0a", "#2a2020", "#3b2f2c", "#5a4a44"] },
  { k: "espresso", n: "Espresso", c: ["#1f1009", "#3e2414", "#563420", "#74492c"] },
  { k: "chestnut", n: "Chestnut", c: ["#2e1709", "#5c3416", "#7c4a22", "#a06836"] },
  { k: "auburn", n: "Auburn", c: ["#3a120a", "#7a2e16", "#9c4120", "#c05e30"] },
  { k: "ginger", n: "Ginger", c: ["#5a2408", "#b8571c", "#da7a2c", "#f29e4a"] },
  { k: "blonde", n: "Blonde", c: ["#6b4a14", "#c99a3a", "#e6be5e", "#f8de90"] },
  { k: "silver", n: "Silver", c: ["#4a4c55", "#9a9ca6", "#c4c6ce", "#ebecf0"] },
  { k: "grey", n: "Grey", c: ["#34343a", "#66666d", "#88888e", "#b0b0b4"] },
  { k: "teal", n: "Teal", c: ["#0b3a40", "#137a7e", "#1fa3a3", "#4fd0c6"] },
  { k: "pink", n: "Pink", c: ["#5e1a3a", "#c8508a", "#ec7cb0", "#ffb0d4"] },
  { k: "purple", n: "Purple", c: ["#2a1448", "#5e3496", "#7e4fc0", "#a87ee0"] },
  { k: "blue", n: "Blue", c: ["#0f2250", "#2c50a8", "#3f6fd0", "#6e9cf0"] },
];
interface EyeColour extends Opt {
  readonly c: string;
  readonly g: Mat;
}
// biome-ignore format: pixel data, one part per line as in the POC
export const EYEC: readonly EyeColour[] = [
  { k: "brown", n: "Brown", c: "#6a3a1c", g: ["#0a3a55", "#1f8fd0", "#4fd2ff", "#d8f8ff"] },
  { k: "hazel", n: "Hazel", c: "#8a6324", g: ["#4a2a05", "#c77a12", "#ffb53a", "#fff0c0"] },
  { k: "green", n: "Green", c: "#3c7a3a", g: ["#0a4020", "#1fae5a", "#5cf08e", "#dcffe6"] },
  { k: "blue", n: "Blue", c: "#2d5fae", g: ["#0b2360", "#2b62d8", "#5aa0ff", "#dceaff"] },
  { k: "grey", n: "Grey", c: "#5b6876", g: ["#283848", "#7aa0b8", "#c8ecff", "#ffffff"] },
  { k: "violet", n: "Violet", c: "#6a3d9e", g: ["#4a0d3a", "#c03aa0", "#ff7ad8", "#ffe0f6"] },
];
// biome-ignore format: pixel data, one part per line as in the POC
export const HATC: readonly Colour[] = [
  { k: "red", n: "Red", c: ["#4e0e0e", "#a5232a", "#cc3a37", "#ea6556"] },
  { k: "orange", n: "Orange", c: ["#5a2a0a", "#c0601c", "#e2832c", "#f6aa52"] },
  { k: "yellow", n: "Yellow", c: ["#6a4a06", "#d4a01a", "#f2c83a", "#ffe680"] },
  { k: "green", n: "Green", c: ["#14330f", "#2f6326", "#3f8030", "#62a548"] },
  { k: "teal", n: "Teal", c: ["#0a3433", "#16706c", "#22928a", "#4cbcae"] },
  { k: "blue", n: "Blue", c: ["#0f2148", "#284c9c", "#3766c2", "#5f8ee0"] },
  { k: "navy", n: "Navy", c: ["#0b0f1c", "#1d2338", "#2b3350", "#435075"] },
  { k: "purple", n: "Purple", c: ["#2a1546", "#593294", "#7646b8", "#9d70d8"] },
  { k: "pink", n: "Pink", c: ["#5a1838", "#c24a82", "#e470a6", "#fca2c8"] },
  { k: "grey", n: "Grey", c: ["#2c2d31", "#5f6168", "#7f8189", "#a6a8ae"] },
  { k: "cream", n: "Cream", c: ["#5a4a32", "#cdb88f", "#e6d6b0", "#fbf1d6"] },
];
const STRAW = ["#5e3f14", "#b78a3a", "#d9ae55", "#f3d684"];
const RIBBON = ["#3a1d0e", "#5c2f17", "#7a4222", "#9a5a32"];
const GOLD = ["#6a420c", "#c48a1e", "#f0b93a", "#ffe27a"];
const DARK = ["#141117", "#2b2730", "#3d3844", "#5d5768"];
const CYAN = ["#0f4a66", "#2aa6d6", "#5fd8f5", "#c8fbff"];
const TEALG = ["#0b3d3a", "#1c9a8e", "#3fd0c0", "#b8fff4"];
const CREAM = ["#5a3b26", "#d9c49c", "#f4e4c4", "#fffaf0"];
const PUP = "#24130c";
const WH = "#fffaf0";
const TONGUE = "#d8545a";
const INNER = "#5a1a1a";
const TEETH = "#fff4e6";

/* ---------- part geometry (design coords, 0..31 wide) ---------- */
const rowsFrom = (a: number, b: number, x0: number, x1: number) => {
  const r: number[][] = [];
  for (let y = a; y <= b; y++) r.push([y, x0, x1]);
  return r;
};
// biome-ignore format: pixel data, one part per line as in the POC
const HEAD = mk([[4, 12, 15], [5, 10, 15], [6, 9, 15], [7, 8, 15], [8, 8, 15], ...rowsFrom(9, 20, 7, 15), [21, 8, 15], [22, 8, 15], [23, 9, 15], [24, 10, 15], [25, 12, 15]]);
// biome-ignore format: pixel data, one part per line as in the POC
const EARS = mk([[15, 6, 7], [16, 5, 7], [17, 5, 7], [18, 6, 7]]);
// biome-ignore format: pixel data, one part per line as in the POC
const ROBOT = mk([[5, 10, 15], [6, 8, 15], ...rowsFrom(7, 23, 7, 15), [24, 8, 15], [25, 10, 15]]);
// biome-ignore format: pixel data, one part per line as in the POC
const BOLTS = mk([[14, 5, 7], [15, 4, 7], [16, 4, 7], [17, 4, 7], [18, 5, 7]]);
// biome-ignore format: pixel data, one part per line as in the POC
const SOCKETS = mk(rowsFrom(14, 17, 10, 13));
const afroTex: Tex = (x, y) => {
  const cx = x >> 1;
  const cy = y >> 1;
  if ((cx + cy) % 3 === 0 && (x & 1) === 1 && (y & 1) === 1) return "s";
  if ((cx * 2 + cy) % 4 === 1 && (x & 1) === 0 && (y & 1) === 0) return "l";
  return null;
};

interface Hair extends Opt {
  front?: Mask;
  back?: Mask;
  shave?: Mask;
  px?: readonly Pt[];
  bpx?: readonly Pt[];
  btex?: Tex;
  ftex?: Tex;
  ftop?: boolean;
}
// biome-ignore format: pixel data, one part per line as in the POC
export const HAIRS: readonly Hair[] = [
  { k: "crop", n: "Short crop",
    front: mk([[3, 11, 15], [4, 9, 15], [5, 8, 15], [6, 7, 15], [7, 6, 15], [8, 6, 15], [9, 6, 15], [10, 6, 15], [11, 6, 15], [12, 6, 7, 9, 10, 13, 15], [13, 6, 7], [14, 7, 7]]),
    px: mirrorPts([[12, 5, "s"], [14, 6, "s"], [11, 7, "s"], [10, 8, "s"], [13, 9, "s"], [9, 10, "s"], [12, 10, "s"]]) },
  { k: "sidepart", n: "Side part",
    front: mk([[3, 11, 20], [4, 9, 22], [5, 8, 23], [6, 7, 24], [7, 6, 25], [8, 6, 25], [9, 6, 25], [10, 6, 25], [11, 6, 25], [12, 6, 17, 23, 25], [13, 6, 11, 24, 25], [14, 6, 8, 24, 24], [15, 7, 7]], false),
    px: [[20, 4, "o"], [19, 5, "s"], [18, 6, "s"], [17, 7, "s"], [16, 8, "s"], [15, 9, "s"], [14, 10, "s"], [22, 7, "s"], [21, 8, "s"], [23, 9, "s"], [11, 7, "s"], [10, 8, "s"], [9, 9, "s"], [13, 6, "s"], [12, 7, "l"]] },
  { k: "messy", n: "Messy",
    front: union(mk([[1, 10, 10, 14, 15], [2, 9, 11, 13, 15], [3, 9, 15], [4, 8, 15], [5, 7, 15], [6, 6, 15], [7, 5, 15], [8, 5, 15], [9, 6, 15], [10, 6, 15], [11, 6, 15], [12, 6, 8, 10, 12, 15, 15], [13, 6, 7], [14, 7, 7]]), mk([[0, 20, 20], [1, 19, 21], [2, 19, 21]], false)),
    px: mirrorPts([[12, 4, "s"], [11, 6, "s"], [13, 7, "s"], [9, 8, "s"], [12, 9, "s"], [8, 10, "s"], [14, 10, "s"]]) },
  { k: "bob", n: "Wavy bob",
    back: mk([[4, 8, 15], [5, 6, 15], [6, 5, 15], [7, 4, 15], [8, 4, 15], [9, 3, 15], [10, 3, 15], [11, 3, 15], [12, 3, 15], [13, 2, 15], [14, 2, 15], [15, 3, 15], [16, 3, 15], [17, 2, 15], [18, 2, 15], [19, 3, 15], [20, 3, 8], [21, 3, 8], [22, 4, 7]]),
    front: mk([[3, 11, 15], [4, 9, 15], [5, 7, 15], [6, 6, 15], [7, 5, 15], [8, 5, 15], [9, 4, 15], [10, 4, 15], [11, 4, 15], [12, 4, 8, 13, 15], [13, 4, 7], [14, 4, 7], [15, 4, 7], [16, 4, 7], [17, 4, 7], [18, 4, 7], [19, 4, 7], [20, 4, 6], [21, 4, 6]]),
    px: mirrorPts([[11, 5, "s"], [10, 6, "s"], [13, 7, "s"], [12, 8, "s"], [8, 9, "s"], [7, 10, "s"], [6, 14, "s"], [5, 17, "s"], [6, 19, "s"]]),
    btex: (x, y) => ((x + (y >> 1)) % 4 === 0 && y > 11 ? "s" : null) },
  { k: "long", n: "Long",
    back: mk([[4, 9, 15], [5, 7, 15], [6, 6, 15], [7, 5, 15], ...rowsFrom(8, 22, 4, 15), [23, 4, 9], [24, 4, 9], [25, 4, 8], [26, 4, 8], [27, 5, 7]]),
    front: mk([[3, 11, 15], [4, 9, 15], [5, 7, 15], [6, 6, 15], [7, 5, 15], [8, 5, 15], [9, 4, 15], [10, 4, 15], [11, 4, 15], [12, 4, 9, 13, 15], [13, 4, 8], [14, 4, 7], ...rowsFrom(15, 25, 4, 7), [26, 5, 7]]),
    px: mirrorPts([[13, 5, "s"], [12, 7, "s"], [11, 9, "s"], [10, 11, "s"], [6, 15, "s"], [5, 18, "s"], [6, 21, "s"], [5, 24, "s"]]),
    btex: (x, y) => (x % 3 === 0 && y > 14 ? "s" : null) },
  { k: "bun", n: "Top bun",
    back: mk([[0, 13, 15], [1, 12, 15], [2, 12, 15], [3, 13, 15]]),
    bpx: mirrorPts([[14, 1, "l"], [13, 2, "s"], [14, 3, "o"]]),
    front: mk([[3, 10, 15], [4, 9, 15], [5, 8, 15], [6, 7, 15], [7, 7, 15], [8, 6, 15], [9, 6, 15], [10, 6, 15], [11, 6, 15], [12, 6, 8], [13, 6, 7], [14, 6, 7], [15, 6, 6]]),
    px: mirrorPts([[13, 4, "s"], [12, 5, "s"], [11, 6, "s"], [10, 7, "s"], [9, 8, "s"], [14, 6, "s"], [13, 8, "s"]]) },
  { k: "mohawk", n: "Mohawk",
    shave: mk([[5, 10, 13], [6, 9, 13], [7, 8, 13], [8, 8, 13], [9, 7, 13], [10, 7, 14], [11, 7, 14]]),
    front: mk([[0, 15, 15], [1, 13, 15], [2, 13, 15], [3, 12, 15], [4, 12, 15], [5, 13, 15], [6, 13, 15], [7, 13, 15], [8, 14, 15], [9, 14, 15], [10, 15, 15]]),
    px: [[14, 2, "l"], [15, 1, "l"], [15, 3, "l"], [14, 5, "s"], [16, 4, "s"], [17, 6, "s"], [15, 7, "l"], [16, 8, "s"]] },
  { k: "afro", n: "Curly afro",
    back: mk([[0, 10, 15], [1, 7, 15], [2, 6, 15], [3, 4, 15], [4, 4, 15], [5, 3, 15], [6, 3, 15], [7, 2, 15], [8, 2, 15], [9, 3, 15], [10, 2, 15], [11, 2, 15], [12, 3, 15], [13, 3, 15], [14, 4, 15], [15, 4, 15], [16, 5, 15], [17, 6, 15]]),
    front: mk([[3, 9, 15], [4, 7, 15], [5, 6, 15], [6, 5, 15], [7, 5, 15], [8, 5, 15], [9, 5, 15], [10, 5, 15], [11, 6, 15], [12, 6, 8, 13, 15]]),
    btex: afroTex,
    ftex: afroTex },
  { k: "bald", n: "Bald" },
];

// biome-ignore format: pixel data, one part per line as in the POC
export const EYES: readonly Opt[] = [
  { k: "round", n: "Round" }, { k: "wink", n: "Wink" }, { k: "sleepy", n: "Sleepy" }, { k: "happy", n: "Happy" },
  { k: "sparkle", n: "Sparkle" }, { k: "determined", n: "Determined" }, { k: "glowing", n: "Glowing" }, { k: "dot", n: "Dot" },
];
// biome-ignore format: pixel data, one part per line as in the POC
export const BROWS: readonly Opt[] = [
  { k: "none", n: "None" }, { k: "thin", n: "Thin" }, { k: "arch", n: "Arched" }, { k: "thick", n: "Thick" },
  { k: "angry", n: "Angry" }, { k: "curious", n: "Curious" }, { k: "bushy", n: "Bushy grey" },
];
// biome-ignore format: pixel data, one part per line as in the POC
export const MOUTHS: readonly Opt[] = [
  { k: "smile", n: "Smile" }, { k: "grin", n: "Grin" }, { k: "open", n: "Open o" },
  { k: "smirk", n: "Smirk" }, { k: "neutral", n: "Neutral" }, { k: "tongue", n: "Tongue" },
];
// Robot mouth labels reuse the 6 mouth slots without a tongue: slot 5 is an LED audio wave.
// biome-ignore format: pixel data, one part per line as in the POC
export const ROBOT_MOUTHS: readonly Opt[] = [
  { k: "smile", n: "Smile" }, { k: "grin", n: "Grin" }, { k: "open", n: "Open" },
  { k: "smirk", n: "Smirk" }, { k: "neutral", n: "Neutral" }, { k: "tongue", n: "Wave" },
];
// biome-ignore format: pixel data, one part per line as in the POC
export const BEARDS: readonly Opt[] = [
  { k: "none", n: "None" }, { k: "mustache", n: "Mustache" }, { k: "goatee", n: "Goatee" },
  { k: "beard", n: "Full beard" }, { k: "stubble", n: "Stubble" },
];
// biome-ignore format: pixel data, one part per line as in the POC
export const BEARDC: readonly (Opt & { c?: Mat })[] = [{ k: "hair", n: "Same as hair" }, ...HAIRC];
// biome-ignore format: pixel data, one part per line as in the POC
export const WEAR: readonly Opt[] = [
  { k: "none", n: "None" }, { k: "round", n: "Round" }, { k: "square", n: "Square" }, { k: "shades", n: "Shades" },
  { k: "mask", n: "Domino" }, { k: "monocle", n: "Monocle" }, { k: "patch", n: "Eye patch" },
];
// biome-ignore format: pixel data, one part per line as in the POC
export const HATS: readonly (Opt & { cut?: number; fixed?: boolean })[] = [
  { k: "none", n: "None" }, { k: "straw", n: "Straw hat", cut: 8, fixed: true }, { k: "beanie", n: "Beanie", cut: 9 },
  { k: "bandana", n: "Bandana", cut: 8 }, { k: "visor", n: "Visor" }, { k: "knit", n: "Knit cap", cut: 8 },
  { k: "cap", n: "Cap, backwards", cut: 8 }, { k: "phones", n: "Headphones" }, { k: "crown", n: "Crown", fixed: true },
  { k: "party", n: "Party hat" },
];
// biome-ignore format: pixel data, one part per line as in the POC
export const FLAGS: readonly (Opt & { human?: boolean; hair?: boolean })[] = [
  { k: "freckles", n: "Freckles", human: true }, { k: "blush", n: "Blush", human: true }, { k: "starclip", n: "Star clip", human: true, hair: true },
  { k: "earring", n: "Earring", human: true }, { k: "stareye", n: "Star over eye" }, { k: "antenna", n: "Antenna" },
];

const STAR = ["..#..", ".###.", "#####", ".###.", ".#.#."];
// biome-ignore format: pixel data, one part per line as in the POC
const HM = {
  strawCrown: mk([[2, 12, 15], ...rowsFrom(3, 6, 10, 15)]),
  strawBand: mk([[5, 10, 15], [6, 10, 15]]),
  strawBrim: mk([[8, 4, 15], [9, 2, 15], [10, 3, 15]]),
  beanieDome: mk([[2, 11, 15], [3, 9, 15], [4, 8, 15], [5, 8, 15], [6, 7, 15], [7, 7, 15]]),
  beanieCuff: mk([[8, 6, 15], [9, 6, 15], [10, 6, 15]]),
  knitDome: mk([[4, 10, 15], [5, 8, 15], [6, 7, 15], [7, 7, 15], [8, 7, 15]]),
  knitCuff: mk([[9, 6, 15], [10, 6, 15]]),
  bandana: mk([[4, 11, 15], [5, 9, 15], [6, 8, 15], [7, 7, 15], [8, 7, 15], [9, 7, 15], [10, 7, 15]]),
  knot: mk([[9, 24, 26], [10, 24, 27], [11, 25, 26], [11, 27, 28], [12, 27, 29], [13, 28, 29], [12, 25, 25], [13, 25, 26], [14, 26, 26]], false),
  visorBand: mk([[6, 7, 15], [7, 7, 15]]),
  visorBill: mk([[9, 4, 15], [10, 5, 15]]),
  capDome: minus(mk([[3, 11, 15], [4, 9, 15], [5, 8, 15], [6, 8, 15], [7, 7, 15], [8, 7, 15], [9, 7, 15]]), mk([[7, 13, 15], [8, 13, 15], [9, 12, 15]])),
  capBrim: mk([[8, 6, 6], [9, 6, 6]]),
  phoneBand: mk([[1, 12, 15], [2, 10, 11], [3, 8, 9], [4, 7, 7], [5, 6, 6], [6, 6, 6], ...rowsFrom(7, 12, 5, 5)]),
  phoneBandBun: mk([[3, 9, 15], [4, 7, 8], [5, 6, 6], [6, 6, 6], ...rowsFrom(7, 12, 5, 5)]),
  phoneCups: mk([[13, 4, 6], ...rowsFrom(14, 18, 3, 6), [19, 4, 6]]),
  crown: mk([[1, 9, 9, 15, 15], [2, 9, 9, 14, 15], [3, 9, 10, 13, 15], [4, 9, 15], [5, 9, 15], [6, 9, 15]]),
  cone: mk([[2, 15, 15], [3, 15, 15], [4, 14, 15], [5, 14, 15], [6, 13, 15], [7, 13, 15], [8, 12, 15]]),
  pom: mk([[0, 15, 15], [1, 15, 15]]),
  starClip: shape(STAR, 19, 6),
  starEye: shape(STAR, 18, 14),
  earring: mk([[19, 25, 25], [20, 25, 25]], false),
  ball: mk([[0, 15, 15], [1, 15, 15]]),
  ballHigh: mk([[-1, 15, 15], [0, 15, 15]]),
};
// biome-ignore format: pixel data, one part per line as in the POC
const WEARM = {
  mask: minus(mk([[13, 10, 12], [14, 8, 15], [15, 7, 15], [16, 7, 15], [17, 8, 14], [18, 9, 13]]), mk([[15, 10, 13], [16, 10, 13], [17, 10, 13]])),
  shades: mk([[14, 8, 14], [15, 8, 14], [16, 9, 14], [17, 10, 13]]),
  patch: mk([[14, 10, 13], [15, 9, 14], [16, 9, 14], [17, 9, 14], [18, 10, 13]], false),
};

/* ---------- eyes ---------- */
const byK = <T extends Opt>(list: readonly T[], k: unknown): T =>
  list.find((o) => o.k === k) ?? (list[0] as T);
type Look = readonly [number, number];
const SIDES = [
  [11, -1],
  [19, 1],
] as const;
// closed eyes never glance
const NOLOOK = new Set(["closed", "happy", "x", "wink"]);

function eyePix(type: string, side: number, iris: string): Pt[] {
  const inner = side < 0 ? 1 : 0;
  const oX = side < 0 ? -1 : 2;
  // biome-ignore format: pixel data, one part per line as in the POC
  switch (type) {
    case "closed": return [[0, 2, PUP], [1, 2, PUP], [oX, 2, PUP]];
    case "happy": return [[-1, 2, PUP], [0, 1, PUP], [1, 1, PUP], [2, 2, PUP]];
    case "sleepy": return [[0, 1, PUP], [1, 1, PUP], [oX, 1, PUP], [0, 2, iris], [1, 2, iris]];
    case "sparkle": return [[0, 0, PUP], [1, 0, PUP], [oX, 0, PUP], [0, 1, WH], [1, 1, iris], [0, 2, iris], [1, 2, WH]];
    case "determined": return [[inner, 0, PUP], [0, 1, WH], [1, 1, iris], [0, 2, iris], [1, 2, iris]];
    case "dot": return [[inner, 1, PUP], [inner, 2, PUP]];
    case "x": { const b = side < 0 ? -1 : 0; return [[b, 0, PUP], [b + 2, 0, PUP], [b + 1, 1, PUP], [b, 2, PUP], [b + 2, 2, PUP]]; }
    default: return [[0, 0, PUP], [1, 0, PUP], [0, 1, WH], [1, 1, iris], [0, 2, iris], [1, 2, iris]];
  }
}
function drawHumanEyes(B: Grid, type: string, s: Parts, look: Look) {
  const ec = byK(EYEC, s.eyec);
  for (const [x0, side] of SIDES) {
    const t = type === "wink" ? (side < 0 ? "happy" : "round") : type;
    const [lx, ly] = NOLOOK.has(t) ? [0, 0] : look;
    if (t === "glowing") {
      const g = ec.g;
      for (let dy = -1; dy <= 3; dy++)
        for (let dx = -1; dx <= 2; dx++)
          BL(B, x0 + dx + lx, 15 + dy + ly, g[2] ?? "", 0.28);
      for (const [dx, dy, c] of [
        [0, 0, g[1]],
        [1, 0, g[1]],
        [0, 1, g[3]],
        [1, 1, g[2]],
        [0, 2, g[2]],
        [1, 2, g[1]],
      ] as const)
        P(B, x0 + dx + lx, 15 + dy + ly, c);
      continue;
    }
    for (const [dx, dy, c] of eyePix(t, side, ec.c))
      P(B, x0 + dx + lx, 15 + dy + ly, c);
  }
}
function drawRobotEyes(
  B: Grid,
  type: string,
  s: Parts,
  look: Look,
  glow?: boolean,
) {
  const g = byK(EYEC, s.eyec).g;
  // Recessed dark visor sockets with subtle inner bezel shading.
  paint(B, SOCKETS, ["#0b0d11", "#12151a", "#171c24", "#242b36"], {
    mode: "flat",
    tex: (_x, y) => (y === 14 ? "s" : null),
  });
  for (const [gx, side] of SIDES) {
    const t = type === "wink" ? (side < 0 ? "happy" : "round") : type;
    const [lx, ly] = NOLOOK.has(t) ? [0, 0] : look;
    const inner = side < 0 ? 1 : 0;
    const outer = side < 0 ? -1 : 2;
    const inSock = (x: number, y: number) =>
      x >= gx - 1 && x <= gx + 2 && y >= 14 && y <= 17;
    if (t === "glowing") {
      // Radiant overdriven bloom: soft halo onto faceplate + blazing full-socket fill.
      for (let dy = -2; dy <= 3; dy++)
        for (let dx = -2; dx <= 3; dx++) {
          const px = gx + dx;
          const py = 15 + dy;
          if (!inSock(px, py)) BL(B, px, py, g[2] ?? "", 0.32);
        }
      for (let dy = -1; dy <= 2; dy++)
        for (let dx = -1; dx <= 2; dx++)
          P(
            B,
            gx + dx,
            15 + dy,
            g[dx === -1 || dx === 2 || dy === -1 || dy === 2 ? 1 : 2],
          );
      for (const [dx, dy, c] of [
        [0, 0, "#ffffff"],
        [1, 0, "#ffffff"],
        [0, 1, g[3]],
        [1, 1, "#ffffff"],
      ] as const) {
        const px = gx + dx + lx;
        const py = 15 + dy + ly;
        if (inSock(px, py)) P(B, px, py, c);
      }
      continue;
    }
    if (t === "sparkle") {
      // Twinkling star-glint LED inside the socket (no outer bloom, crisp white twin glints).
      const cx = gx + lx;
      const cy = 15 + ly;
      const starPts: readonly [number, number, string | undefined][] = [
        [0, -1, g[1]],
        [1, 2, g[1]],
        [-1, 0, g[1]],
        [2, 1, g[1]],
        [0, 0, "#ffffff"],
        [1, 0, g[3]],
        [0, 1, g[3]],
        [1, 1, "#ffffff"],
      ];
      if (glow)
        for (let dy = -1; dy <= 2; dy++)
          for (let dx = -1; dx <= 2; dx++)
            BL(B, gx + dx, 15 + dy, g[1] ?? "", 0.35);
      for (const [dx, dy, c] of starPts) {
        const px = cx + dx;
        const py = cy + dy;
        if (inSock(px, py)) P(B, px, py, c);
      }
      continue;
    }
    let pts: (readonly [number, number, number])[];
    // biome-ignore format: pixel data, one part per line as in the POC
    switch (t) {
      case "closed": pts = [[-1, 1, 1], [0, 1, 1], [1, 1, 1], [2, 1, 1]]; break;
      case "happy": pts = [[-1, 1, 2], [0, 0, 3], [1, 0, 3], [2, 1, 2]]; break;
      case "sleepy": pts = [[0, 0, 0], [1, 0, 0], [0, 1, 3], [1, 1, 2]]; break;
      case "determined": pts = [[inner, 0, 3], [0, 1, 2], [1, 1, 2], [outer, 1, 1]]; break;
      case "dot": pts = [[inner, 0, 3], [inner, 1, 2]]; break;
      case "x": pts = [[-1, -1, 8], [2, -1, 8], [0, 0, 9], [1, 0, 9], [0, 1, 9], [1, 1, 9], [-1, 2, 8], [2, 2, 8]]; break;
      default: pts = [[0, 0, 3], [1, 0, 2], [0, 1, 2], [1, 1, 2]];
    }
    if (glow && t !== "x")
      for (let dy = -1; dy <= 2; dy++)
        for (let dx = -1; dx <= 2; dx++)
          BL(B, gx + dx, 15 + dy, g[1] ?? "", 0.45);
    for (const [dx, dy, ci] of pts) {
      const px = gx + dx + lx;
      const py = 15 + dy + ly;
      if (!inSock(px, py)) continue;
      P(
        B,
        px,
        py,
        ci === 9
          ? "#ff5a4d"
          : ci === 8
            ? "#d9382e"
            : g[glow && ci === 2 ? 3 : ci],
      );
    }
  }
}

function drawRobotMouth(
  B: Grid,
  kind: string,
  s: Parts,
  chassis: Mat,
  eqPhase?: number,
) {
  const g = byK(EYEC, s.eyec).g;
  const bezelCatch = MIX("#1c222c", chassis[2] ?? "#a8b0b9", 0.22);
  // Recessed dark LED matrix housing (bezel y=19..23, x=11..20; active 8x3 LED grid x=12..19, y=20..22).
  for (let y = 19; y <= 23; y++)
    for (let x = 11; x <= 20; x++) {
      const isEdge = x === 11 || x === 20 || y === 19 || y === 23;
      const c = isEdge
        ? y === 23 && x > 11 && x < 20
          ? bezelCatch
          : "#111419"
        : (x + y) % 2 === 0
          ? "#171c24"
          : "#1c222c";
      P(B, x, y, c);
    }
  const put = (
    pts: readonly (readonly [number, number])[],
    c: string | RGB | undefined,
  ) => {
    for (const [x, y] of pts) P(B, x, y, c);
  };
  if (eqPhase !== undefined || kind === "talk") {
    const phase = eqPhase ?? 1;
    // 3-band animated LED voice equalizer bars at (12..13), (15..16), (18..19).
    const heights: readonly [number, number, number] =
      phase === 0
        ? [1, 2, 1]
        : phase === 1
          ? [2, 3, 2]
          : phase === 2
            ? [3, 3, 3]
            : [3, 2, 3];
    const cols: readonly [number, number][] = [
      [12, 13],
      [15, 16],
      [18, 19],
    ];
    cols.forEach(([x0, x1], i) => {
      const h = heights[i] ?? 1;
      for (let r = 0; r < h; r++) {
        const y = 22 - r;
        const c = r === 2 ? g[3] : r === 1 ? g[2] : g[1];
        P(B, x0, y, c);
        P(B, x1, y, c);
      }
    });
    return;
  }
  // biome-ignore format: pixel data, one part per line as in the POC
  switch (kind) {
    case "grin":
      put([[12, 20], [14, 20], [17, 20], [19, 20], [13, 21], [15, 21], [16, 21], [18, 21]], g[2]);
      put([[13, 20], [15, 20], [16, 20], [18, 20]], g[3]);
      put([[14, 21], [17, 21], [14, 22], [15, 22], [16, 22], [17, 22]], g[1]);
      break;
    case "open":
      put([[14, 20], [17, 20], [14, 21], [17, 21]], g[2]);
      put([[15, 20], [16, 20]], g[3]);
      put([[14, 22], [15, 22], [16, 22], [17, 22]], g[1]);
      break;
    case "smirk":
      put([[13, 21], [14, 21], [15, 21], [16, 21]], g[2]);
      put([[17, 21], [18, 20]], g[3]);
      break;
    case "neutral":
      put([[13, 21], [18, 21]], g[1]);
      put([[14, 21], [15, 21], [16, 21], [17, 21]], g[2]);
      break;
    case "tongue":
      // Slot 5 is "Wave" on robots (no pink tongue): symmetric twin-peak LED voice waveform.
      put([[12, 21], [19, 21], [14, 22], [17, 22]], g[1]);
      put([[13, 21], [15, 21], [16, 21], [18, 21]], g[2]);
      put([[14, 20], [17, 20], [14, 21], [17, 21]], g[3]);
      break;
    case "wobble":
      put([[12, 22], [16, 22]], "#d9382e");
      put([[13, 21], [15, 21], [17, 21], [19, 21]], "#ff5a4d");
      put([[14, 20], [18, 20]], "#ff9b8f");
      break;
    default: // smile
      put([[13, 20], [18, 20], [14, 21], [17, 21]], g[2]);
      put([[15, 21], [16, 21]], g[3]);
      break;
  }
}

/* ---------- brows, mouth, facial hair ---------- */
function drawBrows(B: Grid, kind: string, hc: Mat) {
  const L = (
    pts: readonly (readonly [number, number])[],
    c: string | undefined,
  ) => {
    for (const [x, y] of pts) P(B, x, y, c);
  };
  const both = (
    pts: readonly (readonly [number, number])[],
    c: string | undefined,
  ) => {
    L(pts, c);
    L(
      pts.map(([x, y]) => [31 - x, y] as const),
      c,
    );
  };
  // biome-ignore format: pixel data, one part per line as in the POC
  switch (kind) {
    case "thin": both([[11, 13], [12, 13]], hc[0]); break;
    case "arch": both([[10, 14], [11, 13], [12, 13]], hc[0]); break;
    case "thick": both([[11, 12], [12, 12]], hc[1]); both([[10, 13], [11, 13], [12, 13], [13, 13]], hc[0]); break;
    case "angry": both([[10, 12], [11, 12], [12, 13], [13, 13]], hc[0]); break;
    case "curious": L([[10, 12], [11, 12], [12, 12], [9, 13]], hc[0]); L([[21, 14], [20, 13], [19, 13]], hc[0]); break;
    case "bushy": { const g = byK(HAIRC, "grey").c; both([[11, 11], [12, 11]], g[3]); both([[10, 12], [11, 12], [12, 12], [13, 12]], g[2]); both([[9, 13], [10, 13], [11, 13], [12, 13], [13, 13]], g[1]); break; }
  }
}
function drawMouth(B: Grid, kind: string, sk: Mat, hasChinHair = false) {
  const baseRgb = C(sk[2] ?? "#eaa874");
  const lum = (baseRgb[0] * 299 + baseRgb[1] * 587 + baseRgb[2] * 114) / 1000;
  // Dark skin tones need deeper line contrast and subtle warm lower-lip definition.
  const darkSkin = lum < 115;
  const ln: RGB = darkSkin ? C("#160705") : MIX(sk[0] ?? PUP, "#8a2a2a", 0.35);
  const lipHighlight = darkSkin
    ? MIX(sk[3] ?? "#9e6743", "#e08476", 0.52)
    : undefined;
  const put = (
    pts: readonly (readonly [number, number])[],
    c: string | RGB,
  ) => {
    for (const [x, y] of pts) P(B, x, y, c);
  };
  // biome-ignore format: pixel data, one part per line as in the POC
  switch (kind) {
    case "grin": put([[13, 21], [18, 21], [14, 22], [17, 22], [15, 23], [16, 23]], ln); put([[14, 21], [15, 21], [16, 21], [17, 21]], TEETH); put([[15, 22], [16, 22]], TONGUE); break;
    case "open": put([[15, 21], [16, 21], [14, 22], [17, 22], [15, 23], [16, 23]], ln); put([[15, 22]], INNER); put([[16, 22]], TONGUE); break;
    case "talk": put([[14, 21], [17, 21], [15, 22], [16, 22]], ln); put([[15, 21], [16, 21]], INNER); break;
    case "smirk":
      put([[14, 22], [15, 22], [16, 22], [17, 21], [18, 21]], ln);
      if (lipHighlight && !hasChinHair) put([[15, 23], [16, 23]], lipHighlight);
      break;
    case "neutral":
      put([[14, 22], [15, 22], [16, 22], [17, 22]], ln);
      if (lipHighlight && !hasChinHair) put([[15, 23], [16, 23]], lipHighlight);
      break;
    case "wobble": put([[13, 22], [14, 21], [15, 22], [16, 21], [17, 22], [18, 21]], ln); break;
    case "tongue": put([[14, 21], [15, 22], [16, 22], [17, 21]], ln); put([[16, 23]], TONGUE); P(B, 17, 23, MIX(TONGUE, ln, 0.5)); break;
    default:
      put([[14, 21], [15, 22], [16, 22], [17, 21]], ln);
      if (lipHighlight && !hasChinHair) put([[15, 23], [16, 23]], lipHighlight);
  }
}
// biome-ignore format: pixel data, one part per line as in the POC
const FH = {
  mustache: mk([[20, 12, 15], [21, 11, 12]]),
  goateeLip: mk([[20, 13, 15]]),
  goateeChin: mk([[23, 14, 15], [24, 13, 15], [25, 14, 15]]),
  beard: mk([[15, 7, 8], [16, 7, 8], [17, 7, 9], [18, 7, 9], [19, 7, 10], [20, 7, 15], [21, 7, 12], [22, 8, 12], [23, 8, 15], [24, 8, 15], [25, 9, 15], [26, 10, 15], [27, 12, 15]]),
  stubble: mk([[19, 7, 8], [20, 7, 12], [21, 7, 12], [22, 8, 12], [23, 9, 15], [24, 10, 15], [25, 12, 15]]),
};

/* ---------- the head renderer ---------- */
/** A frame's description (`stateFrame`): head overrides, a shift, and the overlays. */
interface Anim {
  eyes?: string;
  mouth?: string;
  brows?: string;
  look?: Look;
  ear?: boolean;
  glow?: boolean;
  eq?: number;
  dx: number;
  dy: number;
  shear: number;
  ov: [Overlay, number][];
}
type Overlay =
  | "bubble"
  | "gear"
  | "check"
  | "bang"
  | "xbadge"
  | "sweat"
  | "waves"
  | "speech"
  | "sparkle";
const str = (v: string | number | undefined) => String(v ?? "");
function shapeHairForHat(
  m: Mask | undefined,
  hairKey: string,
  hat: { k: string | number; cut?: number },
  isBack: boolean,
): Mask | undefined {
  if (!m) return m;
  const hatKey = str(hat.k);
  if (hatKey === "none") return m;
  const out: Mask = new Set();
  for (const k of m) {
    const x = k % N;
    const y = (k - x) / N - DY;
    // Fitted / covering hats: crop above brim and smoothly tuck wide hair beneath the cuff.
    if (hat.cut !== undefined) {
      const top = hat.cut;
      if (y < top) continue;
      if (hairKey === "afro" || hairKey === "bob" || hairKey === "long") {
        let minX = 0;
        if (y === top) minX = 6;
        else if (y === top + 1) minX = 5;
        else if (y === top + 2) minX = 4;
        else if (hairKey === "afro") minX = 4;
        if (x < minX || x > 31 - minX) continue;
      }
      out.add(k);
      continue;
    }
    // Non-covering headwear: resolve collisions cleanly with tall/wide hairstyles.
    if (hatKey === "phones") {
      if (hairKey === "afro") {
        // Compress afro gently under the headphone band and around ear cups.
        if (y <= 1) continue;
        if (y >= 12 && y <= 19 && (x < 5 || x > 26)) continue;
      }
      out.add(k);
      continue;
    }
    if (hatKey === "crown") {
      if (hairKey === "bun" && isBack) continue;
      if (hairKey === "mohawk" && y < 5) continue;
      if (hairKey === "afro" && y < 5 && x >= 8 && x <= 23) continue;
      out.add(k);
      continue;
    }
    if (hatKey === "party") {
      if (hairKey === "bun" && isBack) continue;
      if (hairKey === "mohawk" && y < 11) continue;
      if (hairKey === "afro") {
        // Gently round the top crown of the afro under the party cone (no vertical ear cutouts).
        if (y < 4) continue;
        if (y === 4 && (x < 6 || x > 25)) continue;
        if (y === 5 && (x < 5 || x > 26)) continue;
        if (y === 6 && (x < 4 || x > 27)) continue;
      }
      out.add(k);
      continue;
    }
    out.add(k);
  }
  return out;
}

function render(s: Parts, an: Partial<Anim> = {}): Grid {
  const B: Grid = new Array(N * N).fill(undefined);
  const robot = !!s.robot;
  const chassis = byK(CHASSIS, s.skin);
  const sk = robot ? chassis.c : byK(SKINS, s.skin).c;
  const hair = byK(HAIRS, s.hair);
  const hairKey = str(hair.k);
  const hc = byK(HAIRC, s.hairc).c;
  const hat = byK(HATS, s.hat);
  const hatKey = str(hat.k);
  const hatc = byK(HATC, s.hatc).c;
  const fc = s.beardc === "hair" ? hc : byK(HAIRC, s.beardc).c;
  const eyes = an.eyes ?? str(s.eyes);
  const mouth = an.mouth ?? str(s.mouth);
  const brows = an.brows ?? str(s.brows);
  const look = an.look ?? [0, 0];
  const each = (m: Mask, f: (x: number, y: number) => void) => {
    for (const k of m) {
      const x = k % N;
      f(x, (k - x) / N - DY);
    }
  };

  const backHair = !robot
    ? shapeHairForHat(hair.back, hairKey, hat, true)
    : undefined;
  const frontHair = !robot
    ? shapeHairForHat(hair.front, hairKey, hat, false)
    : undefined;
  const totalHair =
    backHair && frontHair
      ? union(backHair, frontHair)
      : (backHair ?? frontHair);
  // Front hair joins seamlessly with visible back hair (outside HEAD), while keeping a crisp hairline against face skin.
  const frontHairCtx =
    backHair && frontHair ? union(frontHair, minus(backHair, HEAD)) : frontHair;

  if (backHair)
    paint(B, backHair, hc, {
      tex: hair.btex,
      px: hair.bpx,
      ctx: totalHair,
    });
  if (robot) {
    const metal = chassis.c;
    paint(B, ROBOT, metal, {
      tex: chassis.tex,
      px: mirrorPts([
        [9, 8, "l"],
        [9, 9, "s"],
      ]),
    });
    for (let x = 8; x <= 23; x++)
      P(B, x, 11, MIX(metal[1] ?? "", metal[2] ?? "", 0.4));
    const earLed = an.ear ? (byK(EYEC, s.eyec).g[2] ?? "l") : "l";
    const earLedBright = an.ear ? (byK(EYEC, s.eyec).g[3] ?? "l") : "l";
    paint(B, BOLTS, metal, {
      px: mirrorPts([
        [5, 15, "l"],
        [6, 15, "l"],
        [5, 16, earLed],
        [6, 16, earLedBright],
        [6, 17, "s"],
        [7, 15, "b"],
        [7, 16, "b"],
        [7, 17, "s"],
      ]),
    });
  } else {
    paint(B, HEAD, sk);
    paint(B, EARS, sk);
  }
  if (!robot && s.blush) {
    const bc = MIX(sk[2] ?? "", "#ff5f74", 0.42);
    for (const x of [9, 10, 21, 22]) {
      P(B, x, 18, bc);
      BL(B, x, 19, "#ff5f74", 0.22);
    }
  }
  if (!robot && s.freckles) {
    const fr = MIX(sk[1] ?? "", sk[0] ?? "", 0.45);
    for (const [x, y] of [
      [11, 19],
      [13, 19],
      [12, 20],
      [8, 18],
      [20, 19],
      [18, 19],
      [19, 20],
      [23, 18],
    ] as const)
      P(B, x, y, fr);
  }
  if (robot) drawRobotEyes(B, eyes, s, look, an.glow);
  else drawHumanEyes(B, eyes, s, look);
  if (!robot) {
    P(B, 16, 19, sk[1]);
    P(B, 15, 18, MIX(sk[2] ?? "", sk[3] ?? "", 0.6));
  }
  // Draw facial hair BEFORE the mouth so every mouth expression stays crisp and clearly visible.
  if (!robot) {
    if (s.beard === "stubble")
      each(FH.stubble, (x, y) => {
        if ((x + y) % 2 === 0) BL(B, x, y, fc[1] ?? "", 0.3);
      });
    if (s.beard === "mustache")
      paint(B, FH.mustache, fc, {
        mode: "flat",
        px: mirrorPts([
          [11, 21, "o"],
          [12, 21, "s"],
          [12, 20, "s"],
          [14, 20, "l"],
        ]),
      });
    if (s.beard === "goatee") {
      paint(B, FH.goateeLip, fc, { mode: "flat" });
      paint(B, FH.goateeChin, fc, { mode: "auto" });
    }
    if (s.beard === "beard")
      paint(B, FH.beard, fc, {
        tex: (x, y) =>
          (x * 3 + y * 2) % 7 === 0 ? "s" : (x + y * 3) % 11 === 0 ? "l" : null,
      });
  }
  if (robot) drawRobotMouth(B, mouth, s, chassis.c, an.eq);
  else drawMouth(B, mouth, sk, s.beard === "beard" || s.beard === "goatee");
  if (!robot) {
    if (hair.shave)
      each(hair.shave, (x, y) => {
        // Smooth faded buzzed undercut (no screen-door checkerboard).
        BL(B, x, y, hc[1] ?? "", y >= 11 ? 0.14 : 0.24);
      });
    // When wearing headphones with a mohawk, route the headphone band cleanly behind the mohawk crest.
    if (hairKey === "mohawk" && hatKey === "phones")
      paint(B, HM.phoneBand, DARK, { mode: "outer" });
    if (frontHair)
      paint(B, frontHair, hc, {
        px: hair.px,
        top: hair.ftop,
        tex: hair.ftex ?? (hair.ftop === false ? hair.btex : null),
        ctx: frontHairCtx,
      });
    // Draw eyebrows after bangs so expressions (especially Thinking/Review curious brow) stay visible.
    drawBrows(B, brows, hc);
  }

  drawWear(B, str(s.eyewear));
  drawHat(
    B,
    hatKey,
    hatc,
    an.ear ? byK(EYEC, s.eyec).g[3] : undefined,
    robot ? "bald" : hairKey,
  );
  if (!robot && s.starclip && hairKey !== "bald" && hat.cut === undefined)
    paint(B, HM.starClip, GOLD, { mode: "outer", px: [[21, 7, "l"]] });
  if (!robot && s.earring) paint(B, HM.earring, TEALG, { mode: "outer" });
  if (s.stareye)
    paint(B, HM.starEye, CYAN, {
      mode: "outer",
      px: [
        [20, 16, "l"],
        [19, 15, "l"],
      ],
    });
  if (s.antenna) {
    let top = 0;
    while (top < 28 && !B[kxy(15, top)] && !B[kxy(16, top)]) top++;
    const highBall = top <= 2;
    const stemStart = highBall ? 1 : 2;
    const stemLight = robot ? (chassis.c[2] ?? "#aab2bb") : "#aab2bb";
    const stemShade = robot ? (chassis.c[1] ?? "#5f6771") : "#5f6771";
    for (let y = stemStart; y <= top; y++) {
      P(B, 15, y, stemLight);
      P(B, 16, y, stemShade);
    }
    const g = byK(EYEC, s.eyec).g;
    paint(
      B,
      highBall ? HM.ballHigh : HM.ball,
      an.glow ? [g[0] ?? "", g[2] ?? "", g[3] ?? "", "#ffffff"] : g,
      { mode: "outer" },
    );
  }
  return B;
}

function drawWear(B: Grid, kind: string) {
  const F = "#2a1c16";
  const put = (
    pts: readonly (readonly [number, number])[],
    c: string | undefined,
  ) => {
    for (const [x, y] of pts) P(B, x, y, c);
  };
  const both = (pts: readonly (readonly [number, number])[], c: string) => {
    put(pts, c);
    put(
      pts.map(([x, y]) => [31 - x, y] as const),
      c,
    );
  };
  // biome-ignore format: pixel data, one part per line as in the POC
  switch (kind) {
    case "round":
      both([[10, 14], [11, 14], [12, 14], [13, 14], [9, 15], [9, 16], [9, 17], [14, 15], [14, 16], [14, 17], [10, 18], [11, 18], [12, 18], [13, 18], [15, 15], [7, 15], [8, 15]], F);
      BL(B, 10, 15, "#ffffff", 0.55); BL(B, 18, 15, "#ffffff", 0.55); break;
    case "square":
      both([[9, 14], [10, 14], [11, 14], [12, 14], [13, 14], [14, 14], [9, 15], [9, 16], [9, 17], [14, 15], [14, 16], [14, 17], [9, 18], [10, 18], [11, 18], [12, 18], [13, 18], [14, 18], [15, 15], [7, 15], [8, 15]], "#3b2a22");
      both([[10, 14], [11, 14]], "#6a4c3c"); BL(B, 10, 15, "#ffffff", 0.5); BL(B, 18, 15, "#ffffff", 0.5); break;
    case "shades":
      paint(B, WEARM.shades, ["#0d0b10", "#141118", "#1d1924", "#2f2c40"], { mode: "outer" });
      both([[15, 14], [7, 14]], "#0d0b10");
      put([[9, 15], [10, 15], [17, 15], [18, 15], [11, 16], [19, 16]], "#8f9bc4"); break;
    case "mask": paint(B, WEARM.mask, ["#0b1024", "#1a2246", "#26315e", "#3d4d8c"]); break;
    case "monocle":
      put([[18, 14], [19, 14], [20, 14], [21, 14], [17, 15], [17, 16], [17, 17], [22, 15], [22, 16], [22, 17], [18, 18], [19, 18], [20, 18], [21, 18]], GOLD[2]);
      put([[18, 14], [17, 15]], GOLD[3]); put([[21, 18], [22, 17]], GOLD[1]);
      // Anchor chain neatly along cheek/jawline so it never floats in mid-air.
      put([[22, 19], [22, 20], [22, 21], [21, 22], [21, 23], [20, 24]], GOLD[1]);
      put([[22, 19], [21, 22]], GOLD[2]);
      BL(B, 18, 15, "#ffffff", 0.55); break;
    case "patch":
      paint(B, WEARM.patch, ["#120e0e", "#2a2222", "#3a3030", "#544646"]);
      for (const [x, y] of [[14, 13], [15, 13], [16, 12], [17, 12], [18, 11], [19, 11], [20, 11], [21, 10], [22, 10], [23, 10], [24, 9], [8, 14], [7, 14]] as const)
        if (ok(x, y) && B[kxy(x, y)] !== undefined) P(B, x, y, "#1a1414");
      break;
  }
}

// `ear`: the headphone cups' light while listening
function drawHat(B: Grid, k: string, hc: Mat, ear?: string, hairKey = "crop") {
  const weave: Tex = (x, y) => (((x >> 1) + (y >> 1)) % 2 ? "l" : null);
  // biome-ignore format: pixel data, one part per line as in the POC
  switch (k) {
    case "straw":
      paint(B, HM.strawCrown, STRAW, { mode: "outer", tex: weave });
      paint(B, HM.strawBand, RIBBON, { mode: "flat" });
      paint(B, HM.strawBrim, STRAW, { mode: "outer", tex: weave }); break;
    case "beanie":
      paint(B, HM.beanieDome, hc, { mode: "outer", tex: (x) => (x % 2 === 0 ? "s" : null) });
      paint(B, HM.beanieCuff, hc, { mode: "outer", tex: (x) => (x % 2 ? "s" : null) }); break;
    case "knit":
      paint(B, HM.knitDome, hc, { mode: "outer", tex: (x, y) => ((x + y) % 2 === 0 && y % 2 ? "s" : null) });
      paint(B, HM.knitCuff, hc, { mode: "outer", tex: (x) => (x % 2 ? "s" : null) }); break;
    case "bandana":
      paint(B, HM.bandana, hc, { mode: "outer", tex: (x, y) => (y % 3 === 0 && (x + (y % 2 ? 2 : 0)) % 4 === 0 ? "#fbe9d0" : null) });
      paint(B, HM.knot, hc, { mode: "outer" }); break;
    case "visor":
      paint(B, HM.visorBand, hc, { mode: "outer" });
      paint(B, HM.visorBill, hc, { mode: "outer" }); break;
    case "cap":
      paint(B, HM.capBrim, hc, { mode: "outer" });
      paint(B, HM.capDome, hc, { mode: "outer", tex: (x, y) => ((x === 15 || x === 16) && y < 7 ? "s" : null) });
      // Snapback strap across the rear keyhole opening + buckle pegs.
      for (let x = 12; x <= 19; x++) {
        P(B, x, 9, "#2b2730");
        P(B, x, 10, "#141117");
      }
      P(B, 14, 9, "#9a9ca6"); P(B, 16, 9, "#9a9ca6"); P(B, 18, 9, "#9a9ca6");
      P(B, 15, 2, hc[1]); P(B, 16, 2, hc[1]); P(B, 15, 1, hc[0]); P(B, 16, 1, hc[0]); break;
    case "phones": {
      if (hairKey !== "mohawk") {
        const band = hairKey === "bun" ? HM.phoneBandBun : HM.phoneBand;
        paint(B, band, DARK, { mode: "outer" });
      }
      paint(B, HM.phoneCups, hc, { mode: "outer", tex: (x) => (x === 6 || x === 25 ? "s" : null) });
      if (ear) { P(B, 4, 15, ear); P(B, 27, 15, ear); } break;
    }
    case "crown":
      paint(B, HM.crown, GOLD, { mode: "outer", px: [[12, 5, "#e0384a"], [19, 5, "#e0384a"], [15, 5, "#4aa8ff"], [16, 5, "#4aa8ff"]] }); break;
    case "party":
      paint(B, HM.cone, hc, { mode: "outer", tex: (_x, y) => (y % 3 === 0 ? "#fff3d6" : null) });
      paint(B, HM.pom, CREAM, { mode: "outer" }); break;
  }
}

/* ---------- states: frames at 8 fps ---------- */
export type State =
  | "idle"
  | "listening"
  | "thinking"
  | "talking"
  | "working"
  | "done"
  | "review"
  | "error";
// biome-ignore format: pixel data, one part per line as in the POC
export const STATES: readonly { k: State; n: string; hint: string }[] = [
  { k: "idle", n: "Idle", hint: "breathing, blinks now and then" },
  { k: "listening", n: "Listening", hint: "leans in, ears and antenna light up" },
  { k: "thinking", n: "Thinking", hint: "glances up, thought dots cycle" },
  { k: "talking", n: "Talking", hint: "mouth frames in step with the speech tick" },
  { k: "working", n: "Working", hint: "running a task: focused, gear spinning" },
  { k: "done", n: "Task done", hint: "happy hop and a sparkle burst" },
  { k: "review", n: "Needs review", hint: "an approval card is waiting on you" },
  { k: "error", n: "Blocked", hint: "an error: X eyes for a beat, then a sweat drop" },
];
export const FPS = 8;
const TALK = [
  "talk",
  "open",
  "talk",
  null,
  "open",
  "talk",
  null,
  null,
  "talk",
  "open",
  "open",
  "talk",
  null,
  null,
];

/** The POC's frame description for global frame `f`; `rm` (reduced motion) gives the key frame. */
export function stateFrame(st: State, s: Parts, f: number, rm: boolean): Anim {
  const a: Anim = { dx: 0, dy: 0, shear: 0, ov: [] };
  const blinkAt = (period: number, at: number) =>
    !rm && (f % period === at || f % period === at + 1);
  const curious = s.brows === "none" ? "none" : "curious";
  switch (st) {
    case "idle":
      a.dy = rm ? 0 : f % 16 < 8 ? 0 : 1;
      if (blinkAt(28, 20)) a.eyes = "closed";
      break;
    case "listening":
      // Whole-head lean right (away from left sound waves) + attentive glance without tearing headphones/heads.
      a.dx = 1;
      a.look = [-1, 0];
      a.ear = true;
      a.glow = rm ? true : f % 6 < 3;
      a.ov.push(["waves", rm ? 2 : ([1, 2, 2, 0][f % 4] ?? 0)]);
      if (blinkAt(36, 30)) a.eyes = "closed";
      break;
    case "thinking":
      a.look = [1, -1];
      a.brows = curious;
      a.ov.push(["bubble", rm ? 3 : Math.floor(f / 3) % 4]);
      break;
    case "talking": {
      const m = rm ? "open" : TALK[f % TALK.length];
      if (m) a.mouth = m;
      if (s.robot) {
        a.eq = rm
          ? 2
          : m === "open"
            ? f % 4 === 1
              ? 3
              : 2
            : m === "talk"
              ? 1
              : 0;
      }
      a.ov.push(["speech", m ? (m === "open" ? 2 : 1) : 0]);
      if (blinkAt(42, 37)) a.eyes = "closed";
      break;
    }
    case "working":
      a.eyes = s.eyes === "glowing" ? "glowing" : "determined";
      a.look = [0, 1];
      a.ov.push(["gear", rm ? 0 : Math.floor(f / 2) % 2]);
      break;
    case "done": {
      const c = rm ? 4 : f % 24;
      // Keep reduced motion grounded (dy=0) and cap the animated hop so tall hats/antennas never clip.
      a.dy = rm ? 0 : ([0, 0, -1, -2, -2, -1][c] ?? 0);
      if (c < 18) {
        a.eyes = "happy";
        a.mouth = "grin";
      }
      if (c >= 2 && c < 12) a.ov.push(["sparkle", Math.min(3, (c - 2) >> 1)]);
      if (c >= 3) a.ov.push(["check", 1]);
      break;
    }
    case "review":
      a.look = [1, 0];
      a.brows = curious;
      a.mouth = "neutral";
      a.ov.push(["bang", rm ? 1 : f % 6 < 4 ? 1 : 0]);
      break;
    case "error": {
      const c = rm ? 2 : f % 24;
      if (c < 6) a.eyes = "x";
      a.mouth = "wobble";
      a.ov.push(["xbadge", 1]);
      if (c >= 4) a.ov.push(["sweat", rm ? 1 : Math.min(3, (c - 4) >> 2)]);
      break;
    }
  }
  return a;
}

const SIDE4 = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const;
// biome-ignore format: pixel data, one part per line as in the POC
const GEAR = [
  ["...#...", ".#####.", ".##.##.", "###.###", ".##.##.", ".#####.", "...#..."],
  ["#.....#", ".#####.", ".##.##.", ".#...#.", ".##.##.", ".#####.", "#.....#"],
];
// biome-ignore format: pixel data, one part per line as in the POC
const SWEAT = [[1, 0], [0, 1], [1, 1], [2, 1], [0, 2], [1, 2], [2, 2], [1, 3]] as const;
// biome-ignore format: pixel data, one part per line as in the POC
const SPARKS = [[3, 6], [2, 17], [6, 27], [26, 28], [29, 18], [11, 1], [21, 1]] as const;
type Pts = readonly (readonly [number, number])[];

const setPx = (F: Grid, x: number, y: number, c: string) => {
  if (x >= 0 && x < N && y >= 0 && y < N) F[y * N + x] = C(c);
};

const paintPts = (F: Grid, pts: Pts, c: string) => {
  for (const [x, y] of pts) setPx(F, x, y, c);
};

/** Draws a rounded badge box in the top-right corner of grid `F`. */
function paintBadgeBox(F: Grid, ink: string, fill: string) {
  for (let y = 1; y <= 7; y++)
    for (let x = 24; x <= 30; x++)
      if (!((y === 1 || y === 7) && (x === 24 || x === 30)))
        setPx(F, x, y, fill);
  for (let x = 25; x <= 29; x++) {
    setPx(F, x, 0, ink);
    setPx(F, x, 8, ink);
  }
  for (let y = 2; y <= 6; y++) {
    setPx(F, 23, y, ink);
    setPx(F, 31, y, ink);
  }
  paintPts(
    F,
    [
      [24, 1],
      [30, 1],
      [24, 7],
      [30, 7],
    ],
    ink,
  );
}

/**
 * Draws the state overlays onto a 32×32 grid `F`. Shared by `compose` (full avatar) and
 * `badgeFrameUrl` (standalone progress indicator beside topical chat names).
 */
function paintOverlays(F: Grid, ov: Anim["ov"]) {
  const put = (x: number, y: number, c: string) => setPx(F, x, y, c);
  const all = (pts: Pts, c: string) => paintPts(F, pts, c);
  const box = (ink: string, fill: string) => paintBadgeBox(F, ink, fill);
  for (const [kind, v] of ov) {
    if (kind === "bubble") {
      box("#5a3b26", "#f4e4c4");
      for (let i = 0; i < v; i++) put(25 + i * 2, 4, "#5a3b26");
      put(21, 9, "#f4e4c4");
      all(
        [
          [22, 9],
          [21, 10],
          [22, 10],
        ],
        "#5a3b26",
      );
    } else if (kind === "gear") {
      const g = GEAR[v ? 1 : 0] ?? [];
      const ink = "#2a2420";
      const on = (x: number, y: number) => g[y]?.[x] === "#";
      for (let y = 0; y < 7; y++)
        for (let x = 0; x < 7; x++)
          if (on(x, y))
            for (const [dx, dy] of SIDE4)
              if (!on(x + dx, y + dy)) put(24 + x + dx, 1 + y + dy, ink);
      for (let y = 0; y < 7; y++)
        for (let x = 0; x < 7; x++)
          if (on(x, y))
            put(
              24 + x,
              1 + y,
              y < 3 && x < 4
                ? "#e6eaee"
                : y > 4 || x > 4
                  ? "#7d8691"
                  : "#b4bcc5",
            );
      put(27, 4, ink);
    } else if (kind === "check") {
      box("#174a22", "#3fae5a");
      // biome-ignore format: pixel data
      all([[25, 4], [26, 5], [27, 6], [28, 5], [29, 4], [29, 3], [26, 4], [27, 5], [28, 4], [28, 3]], "#f4ffe8");
      for (let x = 25; x <= 29; x++) put(x, 2, x < 27 ? "#6fd085" : "#3fae5a");
    } else if (kind === "bang") {
      if (!v) {
        box("#5a3b26", "#7a5a2a");
        all(
          [
            [27, 2],
            [27, 3],
            [27, 4],
            [27, 6],
          ],
          "#3a2a1a",
        );
        continue;
      }
      box("#5a3200", "#f5b748");
      all(
        [
          [27, 2],
          [27, 3],
          [27, 4],
          [27, 6],
        ],
        "#2a1a11",
      );
      all(
        [
          [26, 2],
          [25, 2],
        ],
        "#ffe49a",
      );
    } else if (kind === "xbadge") {
      box("#4e0e0e", "#d6463e");
      // biome-ignore format: pixel data
      all([[25, 2], [26, 3], [27, 4], [28, 5], [29, 6], [29, 2], [28, 3], [26, 5], [25, 6]], "#fff0e6");
    } else if (kind === "sweat") {
      const y0 = 8 + v;
      for (const [x, y] of SWEAT)
        for (const [dx, dy] of SIDE4)
          if (!SWEAT.some(([px, py]) => px === x + dx && py === y + dy))
            put(4 + x + dx, y0 + y + dy, "#1f5f8f");
      for (const [x, y] of SWEAT)
        put(4 + x, y0 + y, y > 1 && x > 0 ? "#5fb6ea" : "#a8e2ff");
      put(4, y0 + 1, "#ffffff");
    } else if (kind === "waves") {
      // biome-ignore format: pixel data
      if (v >= 1) all([[3, 19], [2, 20], [2, 21], [2, 22], [3, 23]], "#f5b748");
      // biome-ignore format: pixel data
      if (v >= 2) all([[1, 17], [0, 18], [0, 19], [0, 20], [0, 21], [0, 22], [0, 23], [0, 24], [1, 25]], "#f5b748");
    } else if (kind === "speech") {
      if (v >= 1)
        all(
          [
            [27, 24],
            [28, 24],
          ],
          "#f5b748",
        );
      if (v >= 2)
        all(
          [
            [27, 22],
            [28, 21],
            [27, 26],
            [28, 27],
          ],
          "#f5b748",
        );
    } else if (kind === "sparkle") {
      for (const [x, y] of SPARKS) {
        if (v === 0 || v === 3) put(x, y, v ? "#c99a3a" : "#fff3c4");
        else {
          put(x, y, "#ffffff");
          for (const [dx, dy] of SIDE4) put(x + dx, y + dy, "#f5b748");
          if (v === 2)
            for (const [dx, dy] of SIDE4)
              put(x + 2 * dx, y + 2 * dy, "#c99a3a");
        }
      }
    }
  }
}

/** One 32×32 frame: the shifted head (clamped to canvas bounds so nothing clips), then overlays. */
function compose(s: Parts, a: Anim): Grid {
  const H = render(s, a);
  let minX = N;
  let maxX = -1;
  let minY = N;
  let maxY = -1;
  for (let y = 0; y < N; y++)
    for (let x = 0; x < N; x++)
      if (H[y * N + x] !== undefined) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
  const dx =
    maxX >= minX ? Math.max(-minX, Math.min(N - 1 - maxX, a.dx)) : a.dx;
  const dy =
    maxY >= minY ? Math.max(-minY, Math.min(N - 1 - maxY, a.dy)) : a.dy;
  const F: Grid = new Array(N * N).fill(undefined);
  for (let y = 0; y < N; y++)
    for (let x = 0; x < N; x++) {
      const c = H[y * N + x];
      if (!c) continue;
      const nx = x + dx + (a.shear && y < 17 ? a.shear : 0);
      const ny = y + dy;
      if (nx >= 0 && nx < N && ny >= 0 && ny < N) F[ny * N + nx] = c;
    }
  paintOverlays(F, a.ov);
  return F;
}

/** A pixel's colour as `#rrggbb`, or "" for a clear one. */
const at = (g: readonly (RGB | undefined)[], i: number) => {
  const c = g[i];
  return c
    ? `#${((1 << 24) | (c[0] << 16) | (c[1] << 8) | c[2]).toString(16).slice(1)}`
    : "";
};

/**
 * A frame as a CSS `url()` of an SVG data URI: one path per colour, one unit per pixel,
 * `crispEdges` so it scales without a blur. A data URI rather than an `<svg>` element, so
 * the chat's DOM stays free of anything the XSS corpus refuses, and the Hub's CSP already
 * allows `img-src data:`.
 */
function url(g: readonly (RGB | undefined)[], box = `0 0 ${N} ${N}`) {
  const d = new Map<string, string>();
  for (let y = 0; y < N; y++)
    for (let x = 0; x < N; ) {
      const h = at(g, y * N + x);
      let e = x + 1;
      if (h) {
        while (e < N && at(g, y * N + e) === h) e++;
        d.set(h, `${d.get(h) ?? ""}M${x} ${y}h${e - x}v1h-${e - x}z`);
      }
      x = e;
    }
  const paths = [...d].map(([f, p]) => `<path fill="${f}" d="${p}"/>`).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}" shape-rendering="crispEdges">${paths}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

// Every avatar on screen asks for a frame 8 times a second; most of them repeat.
const FRAMES = new Map<string, string>();
/**
 * State `st`'s frame `f` as a CSS `url()`, or its key frame when `rm`. Cached by look and
 * frame description, so a state's cycle is drawn once per bot, not once per tick.
 */
export function frameUrl(s: Parts, st: State, f: number, rm: boolean): string {
  const a = stateFrame(st, s, f, rm);
  const key = `${encode(s)}|${JSON.stringify(a)}`;
  let u = FRAMES.get(key);
  if (u === undefined) {
    if (FRAMES.size >= 2000) FRAMES.clear();
    u = url(compose(s, a));
    FRAMES.set(key, u);
  }
  return u;
}
const BADGE_FRAMES = new Map<string, string>();
/**
 * Standalone pixel-art progress badge for a non-idle state (shown next to topical chat
 * names, matching the avatar's own overlays). Returns `undefined` for `idle`.
 */
export function badgeFrameUrl(
  st: State,
  f: number,
  rm: boolean,
): string | undefined {
  if (st === "idle") return undefined;
  let phase: number;
  let box = "22 -1 11 11";
  let ov: Anim["ov"] | undefined;
  switch (st) {
    case "thinking":
      phase = rm ? 3 : Math.floor(f / 3) % 4;
      ov = [["bubble", phase]];
      box = "21 0 11 11";
      break;
    case "working":
      phase = rm ? 0 : Math.floor(f / 2) % 2;
      ov = [["gear", phase]];
      break;
    case "done": {
      const c = f % 24;
      phase = rm || c < 2 || c >= 12 ? 0 : (Math.floor((c - 2) / 2) % 2) + 1;
      ov = [["check", 1]];
      break;
    }
    case "review":
      phase = rm ? 1 : f % 6 < 4 ? 1 : 0;
      ov = [["bang", phase]];
      break;
    case "error":
      phase = 1;
      ov = [["xbadge", 1]];
      break;
    case "listening":
      phase = rm ? 2 : ([1, 2, 2, 0][f % 4] ?? 0);
      break;
    case "talking": {
      const m = rm ? "open" : TALK[f % TALK.length];
      phase = m === "open" ? 2 : m === "talk" ? 1 : 0;
      box = "21 0 11 11";
      break;
    }
  }
  const key = `${st}|${phase}`;
  let u = BADGE_FRAMES.get(key);
  if (u === undefined) {
    const F: Grid = new Array(N * N).fill(undefined);
    if (ov) paintOverlays(F, ov);
    if (st === "done" && phase > 0) {
      const bright: Pts =
        phase === 1
          ? [
              [23, 0],
              [31, 8],
            ]
          : [
              [31, 0],
              [23, 8],
            ];
      const warm: Pts =
        phase === 1
          ? [
              [31, 0],
              [23, 8],
            ]
          : [
              [23, 0],
              [31, 8],
            ];
      paintPts(F, bright, "#fff3c4");
      paintPts(F, warm, "#f5b748");
    } else if (st === "listening") {
      paintBadgeBox(F, "#5a3200", "#fef3c7");
      setPx(F, 25, 4, "#5a3200");
      if (phase >= 1) {
        paintPts(
          F,
          [
            [27, 3],
            [27, 4],
            [27, 5],
          ],
          "#b45309",
        );
      }
      if (phase >= 2) {
        paintPts(
          F,
          [
            [29, 2],
            [29, 3],
            [29, 4],
            [29, 5],
            [29, 6],
          ],
          "#d97706",
        );
      }
    } else if (st === "talking") {
      paintBadgeBox(F, "#5a3200", "#f5b748");
      setPx(F, 21, 9, "#f5b748");
      paintPts(
        F,
        [
          [22, 9],
          [21, 10],
          [22, 10],
        ],
        "#5a3200",
      );
      paintPts(
        F,
        [
          [25, 4],
          [27, 4],
          [29, 4],
        ],
        "#2a1a11",
      );
      if (phase >= 1) {
        paintPts(
          F,
          [
            [27, 3],
            [27, 5],
          ],
          "#2a1a11",
        );
      }
      if (phase >= 2) {
        paintPts(
          F,
          [
            [25, 3],
            [25, 5],
            [29, 3],
            [29, 5],
            [27, 2],
            [27, 6],
          ],
          "#2a1a11",
        );
      }
    }
    u = url(F, box);
    BADGE_FRAMES.set(key, u);
  }
  return u;
}

/** Returns the 32×32 pixel grid for a state frame (useful for bounds & regression tests). */
export function frameGrid(
  s: Parts,
  st: State,
  f: number,
  rm: boolean,
): readonly (readonly [number, number, number] | undefined)[] {
  return compose(s, stateFrame(st, s, f, rm));
}

/** Returns the 32×32 idle key-frame grid for a set of avatar parts. */
export function idleGrid(
  s: Parts,
): readonly (readonly [number, number, number] | undefined)[] {
  return frameGrid(s, "idle", 0, true);
}

/**
 * Computes a tight, balanced square bounding box around the occupied pixels in a 32×32 grid,
 * with `pad` pixels of breathing room on each side.
 */
export function cropBounds(
  grid: readonly (readonly [number, number, number] | undefined)[],
  pad = 1,
): { x: number; y: number; size: number } {
  let minX = N;
  let maxX = -1;
  let minY = N;
  let maxY = -1;
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      if (grid[y * N + x] !== undefined) {
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      }
    }
  }
  if (maxX < minX || maxY < minY) {
    return { x: 0, y: 0, size: N };
  }
  const width = maxX - minX + 1;
  const height = maxY - minY + 1;
  const size = Math.min(N, Math.max(width, height) + pad * 2);
  const x = Math.max(
    0,
    Math.min(N - size, Math.round((minX + maxX + 1 - size) / 2)),
  );
  const y = Math.max(
    0,
    Math.min(N - size, Math.round((minY + maxY + 1 - size) / 2)),
  );
  return { x, y, size };
}

/** One still frame, optionally cropped to an SVG viewBox (the builder's eye and face chips). */
const STILLS = new Map<string, string>();
export function still(s: Parts, box?: string): string {
  const key = `${encode(s)}|${box ?? ""}`;
  let u = STILLS.get(key);
  if (u === undefined) {
    if (STILLS.size >= 2000) STILLS.clear();
    u = url(idleGrid(s), box);
    STILLS.set(key, u);
  }
  return u;
}

/* ---------- the code ---------- */
// biome-ignore format: pixel data, one part per line as in the POC
export const BASE: Parts = { robot: 0, skin: "honey", hair: "crop", hairc: "chestnut", eyes: "round", eyec: "brown", brows: "arch", mouth: "smile", beard: "none", beardc: "hair", eyewear: "none", hat: "none", hatc: "red", freckles: 0, blush: 1, starclip: 0, earring: 0, stareye: 0, antenna: 0 };
const BIT: readonly Opt[] = [
  { k: 0, n: "Off" },
  { k: 1, n: "On" },
];
// biome-ignore format: pixel data, one part per line as in the POC
const FIELDS: readonly (readonly [string, readonly Opt[]])[] = [["robot", BIT], ["skin", SKINS], ["hair", HAIRS], ["hairc", HAIRC], ["eyes", EYES], ["eyec", EYEC], ["brows", BROWS], ["mouth", MOUTHS], ["beard", BEARDS], ["beardc", BEARDC], ["eyewear", WEAR], ["hat", HATS], ["hatc", HATC], ...FLAGS.map((f) => [str(f.k), BIT] as const)];
const MAX = FIELDS.reduce((m, [, l]) => m * l.length, 1);

/** The short code for a set of parts: `px1-` and one base-36 number, 13 characters at most. */
export function encode(s: Parts): string {
  let n = 0;
  for (let i = FIELDS.length - 1; i >= 0; i--) {
    const [k, list] = FIELDS[i] as (typeof FIELDS)[number];
    n =
      n * list.length +
      Math.max(
        0,
        list.findIndex((o) => o.k === s[k]),
      );
  }
  return `px1-${n.toString(36)}`;
}

/** The parts a code names, or undefined for anything that isn't one this build can read. */
export function decode(code: string): Parts | undefined {
  if (!/^px1-[0-9a-z]{1,9}$/.test(code)) return undefined;
  let n = Number.parseInt(code.slice(4), 36);
  if (n >= MAX) return undefined;
  const s: Record<string, string | number> = {};
  for (const [k, list] of FIELDS) {
    s[k] = (list[n % list.length] as Opt).k;
    n = Math.floor(n / list.length);
  }
  return s;
}

export interface Preset {
  id: string;
  n: string;
  g: "sketch" | "bots";
  s: Parts;
}
// biome-ignore format: pixel data, one part per line as in the POC
export const PRESETS: readonly Preset[] = (
  [
    { id: "straw-star", n: "straw star", g: "sketch", s: { skin: "honey", hair: "crop", hairc: "chestnut", eyes: "wink", hat: "straw", stareye: 1 } },
    { id: "beanie-glasses", n: "beanie glasses", g: "sketch", s: { skin: "honey", hair: "messy", hairc: "espresso", eyewear: "round", hat: "beanie", hatc: "green" } },
    { id: "bandana-freckles", n: "bandana freckles", g: "sketch", s: { skin: "peach", hair: "crop", hairc: "espresso", hat: "bandana", hatc: "red", freckles: 1 } },
    { id: "yellow-visor", n: "yellow visor", g: "sketch", s: { skin: "peach", hair: "crop", hairc: "chestnut", eyes: "wink", hat: "visor", hatc: "yellow" } },
    { id: "knit-cap", n: "knit cap", g: "sketch", s: { skin: "honey", hair: "crop", hairc: "grey", brows: "bushy", beard: "mustache", beardc: "grey", hat: "knit", hatc: "grey" } },
    { id: "teal-mask", n: "teal mask", g: "sketch", s: { skin: "peach", hair: "long", hairc: "teal", eyewear: "mask", earring: 1, blush: 0 } },
    { id: "star-clip", n: "star clip", g: "sketch", s: { skin: "peach", hair: "bob", hairc: "chestnut", starclip: 1 } },
    { id: "robot-straw", n: "robot straw", g: "sketch", s: { robot: 1, eyec: "blue", hat: "straw", antenna: 1 } },
    { id: "boss", n: "Boss", g: "bots", s: { skin: "bronze", hair: "sidepart", hairc: "black", eyes: "determined", brows: "thick", mouth: "smirk", beard: "stubble", hat: "crown", blush: 0 } },
    { id: "coder", n: "Coder", g: "bots", s: { skin: "olive", hair: "messy", hairc: "purple", eyec: "green", mouth: "grin", eyewear: "square", hat: "phones", hatc: "teal" } },
    { id: "researcher", n: "Researcher", g: "bots", s: { skin: "porcelain", hair: "bun", hairc: "auburn", eyes: "sparkle", eyec: "blue", brows: "curious", mouth: "open", eyewear: "monocle", freckles: 1 } },
    { id: "sysadmin", n: "SysAdmin", g: "bots", s: { skin: "umber", hair: "crop", hairc: "black", eyes: "sleepy", brows: "thick", mouth: "neutral", beard: "beard", hat: "beanie", hatc: "navy", blush: 0 } },
  ] as const
).map((p) => ({ ...p, s: { ...BASE, ...p.s } }));

/**
 * The default bots' keys (H-21 seeds `preset:boss` and the rest) name their presets. A
 * Map, not a record, so `preset:constructor` can never answer from a prototype.
 */
const BOTS = new Map(
  PRESETS.filter((p) => p.g === "bots").map((p) => [p.id, p.s]),
);

/**
 * The parts to draw for whatever a bot's `avatar` holds: a default bot's key, a built code,
 * or — for `preset:default`, an uploaded asset id or a newer Hub's key — the plain head.
 */
export function avatarParts(avatar: string | undefined): Parts {
  const key = /^preset:([a-z0-9-]{1,32})$/.exec(avatar ?? "")?.[1];
  if (key === undefined) return BASE;
  return BOTS.get(key) ?? decode(key) ?? BASE;
}

/**
 * The avatar key for a user (U-12). Users keep no avatar and there are no uploads, so the id
 * picks one of the POC's sketch presets: the same face on every device, never stored.
 */
export function userAvatar(userId: string): string {
  const sketches = PRESETS.filter((p) => p.g === "sketch");
  let h = 0;
  for (const ch of userId) h = (h * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return `preset:${encode((sketches[h % sketches.length] as Preset).s)}`;
}
