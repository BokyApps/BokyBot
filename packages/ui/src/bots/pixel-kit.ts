/**
 * Shared 32x32 pixel-art grid primitives used by Human, Robot, and Monster avatar renderers.
 */

export type RGB = readonly [number, number, number];
export type Grid = (RGB | undefined)[];
export type Mat = readonly string[];
export type Mask = Set<number>;
export type Pt = readonly [number, number, string];
export type Tex = (x: number, y: number) => string | null;
export type Spec = readonly (readonly number[])[];
export type Parts = Readonly<Record<string, string | number>>;
export type Look = readonly [number, number];

export interface Opt {
  readonly k: string | number;
  readonly n: string;
}

export interface Colour extends Opt {
  readonly c: Mat;
}

export interface PaintOpts {
  mode?: "auto" | "outer" | "flat" | undefined;
  px?: readonly Pt[] | undefined;
  tex?: Tex | null | undefined;
  top?: boolean | undefined;
  /** Combined silhouette mask for seamless shading across connected parts (e.g. front+back hair). */
  ctx?: Mask | undefined;
}

export const GRID_SIZE = 32;
export const DY = 3; // design rows are shifted down 3 so hats, horns, and antennas fit

const CC = new Map<string, RGB>();

export function C(c: string | RGB): RGB {
  if (typeof c !== "string") return c;
  let v = CC.get(c);
  if (!v) {
    const n = Number.parseInt(c.slice(1), 16);
    v = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    CC.set(c, v);
  }
  return v;
}

export function MIX(a: string | RGB, b: string | RGB, t: number): RGB {
  const p = C(a);
  const q = C(b);
  const m = (u: number, v: number) => Math.round(u + (v - u) * t);
  return [m(p[0], q[0]), m(p[1], q[1]), m(p[2], q[2])];
}

export const kxy = (x: number, y: number) => (y + DY) * GRID_SIZE + x;

export const ok = (x: number, y: number) =>
  x >= 0 && x < GRID_SIZE && y + DY >= 0 && y + DY < GRID_SIZE;

export function P(B: Grid, x: number, y: number, c: string | RGB | undefined) {
  if (c === undefined || !ok(x, y)) return;
  B[kxy(x, y)] = C(c);
}

export function BL(B: Grid, x: number, y: number, c: string, a: number) {
  if (!ok(x, y)) return;
  const k = kxy(x, y);
  const o = B[k];
  if (o) B[k] = MIX(o, c, a);
  else if (a >= 0.5) B[k] = C(c);
}

// Mask from row spans [y, x0, x1, x0, x1...]; mirrored around the vertical centre by default.
export function mk(spec: Spec, mirror = true): Mask {
  const m: Mask = new Set();
  for (const [y = 0, ...xs] of spec) {
    for (let i = 0; i + 1 < xs.length; i += 2) {
      for (let x = xs[i] ?? 0; x <= (xs[i + 1] ?? -1); x++) {
        if (ok(x, y)) m.add(kxy(x, y));
        if (mirror && ok(31 - x, y)) m.add(kxy(31 - x, y));
      }
    }
  }
  return m;
}

export const minus = (a: Mask, b: Mask): Mask => {
  const m = new Set(a);
  for (const k of b) m.delete(k);
  return m;
};

export const union = (...ms: Mask[]): Mask =>
  new Set(ms.flatMap((s) => [...s]));

export const mirrorPts = (list: readonly Pt[]): Pt[] =>
  list.concat(list.map(([x, y, c]) => [31 - x, y, c] as const));

export const shape = (
  rows: readonly string[],
  ox: number,
  oy: number,
): Mask => {
  const m: Mask = new Set();
  rows.forEach((r, y) => {
    [...r].forEach((ch, x) => {
      if (ch !== "." && ok(ox + x, oy + y)) m.add(kxy(ox + x, oy + y));
    });
  });
  return m;
};

export const rowsFrom = (a: number, b: number, x0: number, x1: number) => {
  const r: number[][] = [];
  for (let y = a; y <= b; y++) r.push([y, x0, x1]);
  return r;
};

export const byK = <T extends Opt>(list: readonly T[], k: unknown): T =>
  list.find((o) => o.k === k) ?? (list[0] as T);

export const str = (v: string | number | undefined) => String(v ?? "");

/**
 * Paint a mask with a 4-shade material [outline, shade, base, light], light from the top-left.
 * auto: outline on the mask's own edge. outer: fill, then outline just outside. flat: fill only.
 */
export function paint(
  B: Grid,
  m: Mask | undefined,
  mat: Mat,
  o: PaintOpts = {},
) {
  if (!m?.size) return;
  const ref = o.ctx ?? m;
  const has = (x: number, y: number) => ok(x, y) && ref.has(kxy(x, y));
  let x0 = 99;
  let x1 = -99;
  let y0 = 99;
  let y1 = -99;
  for (const k of ref) {
    const x = k % GRID_SIZE;
    const y = (k - x) / GRID_SIZE - DY;
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y);
  }
  const list: [number, number][] = [];
  for (const k of m) {
    const x = k % GRID_SIZE;
    const y = (k - x) / GRID_SIZE - DY;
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
      ) {
        c = 3;
      } else {
        c = 2;
      }
    } else if (!D || (!R && x > cx)) {
      c = 1;
    } else if ((!U || (!L && x < cx)) && y <= cy) {
      c = 3;
    } else {
      c = 2;
    }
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
      const qi = q.length === 1 ? "osbl".indexOf(q) : -1;
      if (qi < 0) {
        P(B, x, y, q);
        continue;
      }
      c = qi;
    }
    P(B, x, y, mat[c]);
  }
  if (mode === "outer") {
    for (const [x, y] of list) {
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        if (!has(x + dx, y + dy)) P(B, x + dx, y + dy, mat[0]);
      }
    }
  }
}
