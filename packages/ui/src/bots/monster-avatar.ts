/**
 * Monster pixel-art avatar builder & 32x32 renderer, matching the exact aesthetic,
 * shading, state animations, and compact `preset:<code >` encoding (`pxm1-<base36>`)
 * of BokyBot's Human and Robot avatars.
 */
import {
  BL,
  byK,
  type Colour,
  GRID_SIZE,
  type Grid,
  kxy,
  type Look,
  type Mat,
  MIX,
  mirrorPts,
  mk,
  type Opt,
  ok,
  P,
  type Parts,
  paint,
  rowsFrom,
  str,
} from "./pixel-kit.ts";

/* ---------- Monster palettes ---------- */

export const MONSTER_HEADS: readonly Opt[] = [
  { k: "goblin", n: "Goblin" },
  { k: "brute", n: "Brute" },
  { k: "blob", n: "Slime" },
];

// biome-ignore format: compact 4-shade [outline, shade, base, light] palette rows
export const MONSTER_SKINS: readonly Colour[] = [
  { k: "slime", n: "Slime", c: ["#163b18", "#3a8a36", "#5ec44d", "#a2f082"] },
  { k: "moss", n: "Moss", c: ["#1e331c", "#4b733c", "#6f9c54", "#a2cc7a"] },
  { k: "grape", n: "Nightshade", c: ["#261240", "#5c3090", "#824ec2", "#b584f0"] },
  { k: "cobalt", n: "Abyss", c: ["#102248", "#2854a4", "#4482d8", "#84beff"] },
  { k: "crimson", n: "Imp", c: ["#420e12", "#9c262c", "#d24442", "#ff8274"] },
  { k: "tangerine", n: "Pumpkin", c: ["#4e2008", "#b85818", "#e68228", "#ffb85e"] },
  { k: "bubblegum", n: "Bubblegum", c: ["#4e1634", "#b84480", "#e672ae", "#ffaad6"] },
  { k: "bone", n: "Crypt", c: ["#36343c", "#8a868c", "#c6c2c0", "#f0ece6"] },
];

export const MONSTER_TOPS: readonly Opt[] = [
  { k: "horns", n: "Horns" },
  { k: "spikes", n: "Spikes" },
  { k: "antennae", n: "Antennae" },
  { k: "tuft", n: "Wild tuft" },
  { k: "tentacles", n: "Tentacles" },
  { k: "fin", n: "Sea fin" },
  { k: "none", n: "Smooth" },
];

// biome-ignore format: compact 4-shade horn / crest / tuft palette rows
export const MONSTER_TOPC: readonly Colour[] = [
  { k: "ivory", n: "Ivory", c: ["#4a3a28", "#b59d7a", "#e4d2b4", "#fff7e6"] },
  { k: "obsidian", n: "Obsidian", c: ["#110e18", "#2a2438", "#423a54", "#6b6084"] },
  { k: "crimson", n: "Crimson", c: ["#4a0d14", "#a8242e", "#dc4446", "#ff827a"] },
  { k: "gold", n: "Gold", c: ["#5c3b0a", "#bd8618", "#ebb838", "#ffe88a"] },
  { k: "slime", n: "Slime", c: ["#143d18", "#2f8c36", "#58c84e", "#a4f488"] },
  { k: "violet", n: "Violet", c: ["#2a124a", "#6232a0", "#8e58d4", "#c494ff"] },
  { k: "teal", n: "Teal", c: ["#0b3b3c", "#1a7f7e", "#34b5ae", "#84eee2"] },
  { k: "tangerine", n: "Flame", c: ["#541e06", "#c45616", "#f08424", "#ffc264"] },
];

export const MONSTER_EYES: readonly Opt[] = [
  { k: "cyclops", n: "Cyclops" },
  { k: "triple", n: "Three-eyed" },
  { k: "fierce", n: "Fierce" },
  { k: "glowing", n: "Hollow glow" },
  { k: "sleepy", n: "Sleepy" },
  { k: "spider", n: "Spider" },
  { k: "googly", n: "Googly" },
];

export interface MonsterEyeColour extends Opt {
  readonly c: string;
  readonly g: Mat;
}

// biome-ignore format: vivid monster iris & glow palettes
export const MONSTER_EYEC: readonly MonsterEyeColour[] = [
  { k: "acid", n: "Acid", c: "#d9b424", g: ["#4e3804", "#c49610", "#ffe042", "#fff8c2"] },
  { k: "crimson", n: "Crimson", c: "#d9363e", g: ["#4c0a10", "#c2242e", "#ff5258", "#ffd4d6"] },
  { k: "cyan", n: "Cyan", c: "#24a8d8", g: ["#0a3a54", "#1d8cc4", "#4fd8ff", "#d8f9ff"] },
  { k: "toxic", n: "Toxic", c: "#3ac452", g: ["#0c4218", "#20a842", "#5ef478", "#dcffe2"] },
  { k: "violet", n: "Violet", c: "#9a4ce0", g: ["#360c5a", "#8834d0", "#c67aff", "#f0dcff"] },
  { k: "pearl", n: "Ghost", c: "#9eb4c8", g: ["#283848", "#80a4c0", "#cce8ff", "#ffffff"] },
];

export const MONSTER_MOUTHS: readonly Opt[] = [
  { k: "fangs", n: "Fangs" },
  { k: "jagged", n: "Jagged" },
  { k: "stitched", n: "Stitched" },
  { k: "roar", n: "Roaring" },
  { k: "derpy", n: "Derpy" },
  { k: "underbite", n: "Tusks" },
];

export const MONSTER_MARKS: readonly Opt[] = [
  { k: "none", n: "Plain" },
  { k: "spots", n: "Spots" },
  { k: "stripes", n: "Stripes" },
  { k: "scar", n: "Scar" },
  { k: "blush", n: "Blush" },
];

/* ---------- Head & top geometry (design coords 0..31, DY=3) ---------- */

// biome-ignore format: pixel masks
const HEAD_GOBLIN = mk([
  [5, 11, 15], [6, 9, 15], [7, 8, 15], [8, 8, 15],
  ...rowsFrom(9, 19, 7, 15),
  [20, 8, 15], [21, 9, 15], [22, 10, 15], [23, 11, 15], [24, 12, 15], [25, 14, 15],
]);
// biome-ignore format: pixel masks
const EARS_GOBLIN = mk([
  [12, 3, 5], [13, 2, 7], [14, 3, 7], [15, 4, 7], [16, 5, 7], [17, 6, 7],
]);

// biome-ignore format: pixel masks
const HEAD_BRUTE = mk([
  [5, 9, 15], [6, 8, 15], ...rowsFrom(7, 15, 7, 15),
  ...rowsFrom(16, 23, 6, 15), [24, 7, 15], [25, 9, 15],
]);
// biome-ignore format: pixel masks
const EARS_BRUTE = mk([[14, 5, 7], [15, 5, 7], [16, 5, 7], [17, 6, 7]]);

// biome-ignore format: pixel masks
const HEAD_BLOB = mk([
  [5, 13, 15], [6, 11, 15], [7, 10, 15], [8, 9, 15], [9, 8, 15],
  ...rowsFrom(10, 14, 7, 15),
  ...rowsFrom(15, 22, 6, 15),
  [23, 6, 15], [24, 7, 15], [25, 9, 15],
]);

// biome-ignore format: pixel masks for monster horns/crests/tufts
const TOP_MASKS = {
  horns: mk([
    [1, 6, 7], [2, 5, 8], [3, 6, 9], [4, 7, 10], [5, 8, 11], [6, 9, 11], [7, 9, 10],
  ]),
  spikes: mk([
    [1, 15, 15], [2, 14, 15], [3, 14, 15], [4, 13, 15], [5, 13, 15],
    [3, 10, 10], [4, 9, 11], [5, 9, 11], [6, 9, 11],
  ]),
  tuft: mk([
    [1, 14, 15], [2, 12, 15], [3, 9, 15], [4, 8, 15], [5, 7, 15],
    [6, 7, 15], [7, 8, 15], [8, 11, 12, 15, 15],
  ]),
  tentacles: mk([
    [1, 8, 9], [2, 7, 10], [3, 7, 8, 10, 11], [4, 10, 12], [5, 11, 13], [6, 11, 14],
    [2, 14, 15], [3, 14, 15], [4, 14, 15], [5, 14, 15],
  ]),
  fin: mk([
    [0, 15, 15], [1, 14, 15], [2, 14, 15], [3, 13, 15], [4, 13, 15], [5, 14, 15], [6, 14, 15],
  ]),
  finCheeks: mk([[16, 4, 5], [17, 4, 6], [18, 5, 6]]),
  antBulbs: mk([[1, 9, 10], [2, 9, 10]]),
};

const PUP = "#180d14";
const WH = "#fffaf0";
const TONGUE = "#e2586a";
const INNER = "#4a121b";
const TEETH = "#fff6e8";

const NOLOOK = new Set(["closed", "happy", "x"]);

/* ---------- Monster Eyes ---------- */

function drawMonsterEyes(
  B: Grid,
  eyeKind: string,
  override: string | undefined,
  s: Parts,
  look: Look,
  glow?: boolean,
) {
  const ec = byK(MONSTER_EYEC, s.meyec);
  const g = ec.g;
  const iris = glow ? (g[2] ?? ec.c) : ec.c;
  const hi = glow ? (g[3] ?? WH) : WH;
  const stateMode = override ?? eyeKind;
  const [lx, ly] = NOLOOK.has(stateMode) ? [0, 0] : look;

  const put = (
    pts: readonly (readonly [number, number])[],
    c: string | undefined,
  ) => {
    for (const [x, y] of pts) P(B, x, y, c);
  };

  if (eyeKind === "cyclops") {
    // Giant central cyclops eye (x=12..19, y=12..17).
    const socket = mk([
      [12, 13, 15],
      [13, 12, 15],
      [14, 12, 15],
      [15, 12, 15],
      [16, 12, 15],
      [17, 13, 15],
    ]);
    if (stateMode === "closed") {
      paint(B, socket, [PUP, "#2b1d28", "#3a2936", "#503b4a"], {
        mode: "flat",
      });
      for (let x = 12; x <= 19; x++) P(B, x, 15, PUP);
      return;
    }
    if (stateMode === "happy") {
      put(
        [
          [12, 16],
          [13, 15],
          [14, 14],
          [15, 14],
          [16, 14],
          [17, 14],
          [18, 15],
          [19, 16],
        ],
        PUP,
      );
      return;
    }
    if (stateMode === "x") {
      put(
        [
          [13, 13],
          [14, 14],
          [15, 15],
          [16, 15],
          [17, 14],
          [18, 13],
          [13, 17],
          [14, 16],
          [17, 16],
          [18, 17],
        ],
        "#e03a3e",
      );
      return;
    }
    // Crisp white sclera + outline ring
    for (const k of socket) {
      const x = k % GRID_SIZE;
      const y = (k - x) / GRID_SIZE - 3;
      const edge =
        !socket.has(kxy(x - 1, y)) ||
        !socket.has(kxy(x + 1, y)) ||
        !socket.has(kxy(x, y - 1)) ||
        !socket.has(kxy(x, y + 1));
      P(B, x, y, edge ? PUP : WH);
    }
    const cx = 15 + lx;
    const cy = 14 + ly;
    for (let dy = 0; dy <= 2; dy++) {
      for (let dx = -1; dx <= 2; dx++) {
        const px = cx + dx;
        const py = cy + dy;
        if (px >= 13 && px <= 18 && py >= 13 && py <= 16) {
          P(B, px, py, dx === 0 || dx === 1 ? (dy === 1 ? PUP : iris) : iris);
        }
      }
    }
    P(B, Math.max(13, Math.min(18, cx)), Math.max(13, Math.min(16, cy)), hi);
    return;
  }

  const drawPairState = (mode: string) => {
    const sides = [
      [11, -1],
      [19, 1],
    ] as const;
    for (const [x0, side] of sides) {
      const oX = side < 0 ? -1 : 2;
      if (mode === "closed") {
        put(
          [
            [x0, 16],
            [x0 + 1, 16],
            [x0 + oX, 16],
          ],
          PUP,
        );
      } else if (mode === "happy") {
        put(
          [
            [x0 - 1, 16],
            [x0, 15],
            [x0 + 1, 15],
            [x0 + 2, 16],
          ],
          PUP,
        );
      } else if (mode === "x") {
        const b = side < 0 ? -1 : 0;
        put(
          [
            [x0 + b, 14],
            [x0 + b + 2, 14],
            [x0 + b + 1, 15],
            [x0 + b, 16],
            [x0 + b + 2, 16],
          ],
          "#e03a3e",
        );
      }
    }
  };

  if (stateMode === "closed" || stateMode === "happy" || stateMode === "x") {
    drawPairState(stateMode);
    if (eyeKind === "triple") {
      if (stateMode === "closed")
        put(
          [
            [15, 11],
            [16, 11],
          ],
          PUP,
        );
      else if (stateMode === "happy")
        put(
          [
            [14, 11],
            [15, 10],
            [16, 10],
            [17, 11],
          ],
          PUP,
        );
      else
        put(
          [
            [14, 10],
            [17, 10],
            [15, 11],
            [16, 11],
            [14, 12],
            [17, 12],
          ],
          "#e03a3e",
        );
    }
    return;
  }

  const sides = [
    [10, -1],
    [19, 1],
  ] as const;

  if (eyeKind === "glowing") {
    for (const [x0] of sides) {
      for (let dy = 0; dy <= 3; dy++) {
        for (let dx = -1; dx <= 3; dx++) {
          const px = x0 + dx;
          const py = 14 + dy;
          if (dx >= 0 && dx <= 2 && dy >= 0 && dy <= 2) {
            P(B, px, py, "#140d18");
          } else {
            BL(B, px, py, g[2] ?? iris, 0.25);
          }
        }
      }
      const px = Math.max(x0, Math.min(x0 + 2, x0 + 1 + lx));
      const py = Math.max(14, Math.min(16, 15 + ly));
      P(B, px, py, hi);
      P(B, px, Math.min(16, py + 1), g[2] ?? iris);
    }
    return;
  }

  if (eyeKind === "fierce") {
    for (const [x0, side] of sides) {
      const inner = side < 0 ? 2 : 0;
      const outer = side < 0 ? 0 : 2;
      // Angled brow-slanted outline + slit pupil
      P(B, x0 + outer, 14, PUP);
      P(B, x0 + 1, 14, PUP);
      P(B, x0 + inner, 15, PUP);
      P(B, x0 + outer, 15, iris);
      P(B, x0 + 1, 15, iris);
      P(B, x0 + outer, 16, iris);
      P(B, x0 + 1, 16, iris);
      P(B, x0 + inner, 16, iris);
      P(B, x0 + 1, 17, PUP);
      const sx = Math.max(x0, Math.min(x0 + 2, x0 + 1 + lx));
      P(B, sx, 15, PUP);
      P(B, sx, 16, PUP);
      P(B, x0 + outer, 15, hi);
    }
    return;
  }

  if (eyeKind === "sleepy") {
    for (const [x0] of sides) {
      for (let dx = 0; dx <= 2; dx++) {
        P(B, x0 + dx, 14, PUP);
        P(B, x0 + dx, 15, PUP);
        P(B, x0 + dx, 16, WH);
        P(B, x0 + dx, 17, iris);
      }
      const px = Math.max(x0, Math.min(x0 + 2, x0 + 1 + lx));
      P(B, px, 16, iris);
      P(B, px, 17, PUP);
      P(B, x0, 16, hi);
    }
    return;
  }

  if (eyeKind === "spider") {
    // 4 glossy spider eyes: 2 big lower + 2 smaller upper outer
    for (const [x0, side] of sides) {
      for (let dy = 0; dy <= 2; dy++) {
        for (let dx = 0; dx <= 2; dx++) {
          P(B, x0 + dx, 15 + dy, dy === 0 || dy === 2 ? PUP : iris);
        }
      }
      P(B, x0 + 1, 16, PUP);
      P(B, x0, 15, hi);
      const ox = side < 0 ? 8 : 22;
      P(B, ox, 12, PUP);
      P(B, ox + 1, 12, PUP);
      P(B, ox, 13, iris);
      P(B, ox + 1, 13, hi);
    }
    return;
  }

  if (eyeKind === "googly") {
    // Left eye huge (x=9..12, y=14..17), right eye smaller (x=19..21, y=15..17)
    for (let y = 14; y <= 17; y++) {
      for (let x = 9; x <= 12; x++) {
        const edge = x === 9 || x === 12 || y === 14 || y === 17;
        P(B, x, y, edge ? PUP : WH);
      }
    }
    P(B, 11 + Math.min(0, lx), 15, iris);
    P(B, 11, 15 + Math.max(0, ly), PUP);
    P(B, 10, 15, hi);

    for (let y = 15; y <= 17; y++) {
      for (let x = 19; x <= 21; x++) {
        const edge = x === 19 || x === 21 || y === 15 || y === 17;
        P(B, x, y, edge ? PUP : WH);
      }
    }
    P(B, 20, 16, PUP);
    P(B, 20, 15, iris);
    return;
  }

  // Default: "triple" (2 expressive eyes + 3rd forehead eye)
  for (const [x0] of sides) {
    for (let y = 15; y <= 17; y++) {
      for (let x = x0; x <= x0 + 2; x++) {
        P(B, x, y, y === 15 ? PUP : WH);
      }
    }
    const px = Math.max(x0, Math.min(x0 + 2, x0 + 1 + lx));
    P(B, px, 16, iris);
    P(B, px, 17, PUP);
    P(B, x0, 16, hi);
  }
  // Third forehead eye (x=14..17, y=10..12)
  put(
    [
      [15, 10],
      [16, 10],
      [14, 11],
      [17, 11],
      [15, 12],
      [16, 12],
    ],
    PUP,
  );
  P(B, 15, 11, lx < 0 ? PUP : iris);
  P(B, 16, 11, lx > 0 ? PUP : hi);
}

/* ---------- Monster Mouths ---------- */

function drawMonsterMouth(B: Grid, kind: string, sk: Mat) {
  const ln = sk[0] ?? PUP;
  const put = (
    pts: readonly (readonly [number, number])[],
    c: string | undefined,
  ) => {
    for (const [x, y] of pts) P(B, x, y, c);
  };
  switch (kind) {
    case "talk":
      put(
        [
          [13, 20],
          [18, 20],
          [14, 21],
          [17, 21],
          [15, 22],
          [16, 22],
        ],
        ln,
      );
      put(
        [
          [14, 20],
          [15, 20],
          [16, 20],
          [17, 20],
        ],
        TEETH,
      );
      put(
        [
          [15, 21],
          [16, 21],
        ],
        INNER,
      );
      break;
    case "open":
    case "roar":
      put(
        [
          [13, 19],
          [14, 19],
          [15, 19],
          [16, 19],
          [17, 19],
          [18, 19],
          [12, 20],
          [19, 20],
          [12, 21],
          [19, 21],
          [12, 22],
          [19, 22],
          [13, 23],
          [14, 23],
          [15, 23],
          [16, 23],
          [17, 23],
          [18, 23],
        ],
        ln,
      );
      for (let y = 20; y <= 22; y++) {
        for (let x = 13; x <= 18; x++) P(B, x, y, INNER);
      }
      put(
        [
          [13, 20],
          [15, 20],
          [18, 20],
          [14, 22],
          [17, 22],
        ],
        TEETH,
      );
      put(
        [
          [15, 22],
          [16, 22],
        ],
        TONGUE,
      );
      break;
    case "jagged":
      put(
        [
          [10, 20],
          [11, 21],
          [12, 20],
          [13, 21],
          [14, 20],
          [15, 21],
          [16, 20],
          [17, 21],
          [18, 20],
          [19, 21],
          [20, 20],
          [21, 21],
        ],
        ln,
      );
      put(
        [
          [12, 21],
          [14, 21],
          [16, 21],
          [18, 21],
          [20, 21],
        ],
        TEETH,
      );
      break;
    case "stitched":
      for (let x = 11; x <= 20; x++) P(B, x, 21, ln);
      for (const x of [12, 15, 16, 19]) {
        P(B, x, 20, ln);
        P(B, x, 22, ln);
      }
      break;
    case "derpy":
      put(
        [
          [14, 21],
          [15, 21],
          [16, 21],
          [17, 21],
        ],
        ln,
      );
      put(
        [
          [15, 22],
          [16, 22],
        ],
        TONGUE,
      );
      P(B, 16, 23, MIX(TONGUE, ln, 0.35));
      break;
    case "underbite":
      for (let x = 12; x <= 19; x++) P(B, x, 21, ln);
      put(
        [
          [13, 20],
          [13, 19],
          [18, 20],
          [18, 19],
        ],
        TEETH,
      );
      break;
    default:
      // fangs
      put(
        [
          [12, 20],
          [13, 21],
          [14, 21],
          [15, 21],
          [16, 21],
          [17, 21],
          [18, 21],
          [19, 20],
        ],
        ln,
      );
      put(
        [
          [13, 22],
          [18, 22],
        ],
        TEETH,
      );
      break;
  }
}

/* ---------- Monster Renderer ---------- */

export interface MonsterAnimState {
  eyes?: string | undefined;
  mouth?: string | undefined;
  look?: Look | undefined;
  ear?: boolean | undefined;
  glow?: boolean | undefined;
}

export function renderMonsterHead(
  B: Grid,
  s: Parts,
  an: MonsterAnimState,
  hatCut: number | undefined,
  drawWear: (B: Grid, kind: string) => void,
  drawHat: (
    B: Grid,
    k: string,
    hc: Mat,
    ear?: string,
    hairKey?: string,
  ) => void,
  hatc: Mat,
) {
  const headKind = str(s.mhead || "goblin");
  const sk = byK(MONSTER_SKINS, s.mskin).c;
  const topKind = str(s.mtop || "horns");
  const topc = byK(MONSTER_TOPC, s.mtopc).c;
  const eyeKind = str(s.meyes || "cyclops");
  const mouthKind = an.mouth ?? str(s.mmouth || "fangs");
  const markKind = str(s.mmark || "none");
  const look: Look = an.look ?? [0, 0];

  // 1. Head + ears silhouette
  if (headKind === "brute") {
    paint(B, HEAD_BRUTE, sk, {
      px: mirrorPts([
        [9, 12, "s"],
        [10, 12, "s"],
        [11, 12, "s"],
        [12, 12, "s"],
      ]),
    });
    paint(B, EARS_BRUTE, sk);
  } else if (headKind === "blob") {
    paint(B, HEAD_BLOB, sk, {
      px: [
        [10, 9, "#ffffff"],
        [11, 8, "#ffffff"],
        [10, 10, sk[3] ?? "#ffffff"],
        [12, 8, sk[3] ?? "#ffffff"],
      ],
    });
  } else {
    paint(B, HEAD_GOBLIN, sk);
    paint(B, EARS_GOBLIN, sk, {
      px: mirrorPts([
        [4, 14, "s"],
        [5, 14, "s"],
        [5, 15, "s"],
      ]),
    });
  }

  // 2. Monster markings (spots, stripes, scar, blush)
  if (markKind === "spots") {
    const spotC = sk[1] ?? "#224422";
    for (const [x, y] of [
      [10, 8],
      [11, 8],
      [10, 9],
      [21, 9],
      [22, 10],
      [9, 19],
      [10, 20],
      [21, 19],
      [22, 18],
    ] as const) {
      if (ok(x, y) && B[kxy(x, y)] !== undefined) P(B, x, y, spotC);
    }
  } else if (markKind === "stripes") {
    const stripeC = sk[1] ?? "#224422";
    for (const [x, y] of [
      [8, 10],
      [9, 10],
      [22, 10],
      [23, 10],
      [8, 18],
      [9, 18],
      [10, 18],
      [21, 18],
      [22, 18],
      [23, 18],
      [8, 20],
      [9, 20],
      [22, 20],
      [23, 20],
    ] as const) {
      if (ok(x, y) && B[kxy(x, y)] !== undefined) P(B, x, y, stripeC);
    }
  } else if (markKind === "scar") {
    const scarC = MIX(sk[0] ?? PUP, "#702030", 0.45);
    for (const [x, y] of [
      [19, 8],
      [20, 9],
      [21, 10],
      [22, 11],
      [20, 8],
      [19, 9],
      [21, 9],
      [22, 10],
    ] as const) {
      if (ok(x, y) && B[kxy(x, y)] !== undefined) P(B, x, y, scarC);
    }
  } else if (markKind === "blush") {
    const bc = MIX(sk[2] ?? "#5ec44d", "#ff6688", 0.5);
    for (const x of [9, 10, 21, 22]) {
      P(B, x, 18, bc);
      BL(B, x, 19, "#ff6688", 0.25);
    }
  }

  // 3. Monster horns / spikes / antennae / tuft / tentacles / fin (trimmed if fitted hat covers top)
  const allowCrown = hatCut === undefined;
  if (allowCrown) {
    if (topKind === "horns") {
      paint(B, TOP_MASKS.horns, topc, {
        mode: "outer",
        px: mirrorPts([
          [7, 3, "s"],
          [8, 5, "s"],
        ]),
      });
    } else if (topKind === "spikes") {
      paint(B, TOP_MASKS.spikes, topc, { mode: "outer" });
    } else if (topKind === "antennae") {
      const stalkC = sk[1] ?? "#3a8a36";
      for (const [x, y] of [
        [11, 5],
        [11, 4],
        [10, 3],
        [20, 5],
        [20, 4],
        [21, 3],
      ] as const) {
        P(B, x, y, stalkC);
      }
      const glowC = byK(MONSTER_EYEC, s.meyec).g;
      paint(
        B,
        TOP_MASKS.antBulbs,
        an.glow || an.ear
          ? [glowC[0] ?? "", glowC[2] ?? "", glowC[3] ?? "", "#ffffff"]
          : topc,
        { mode: "outer" },
      );
    } else if (topKind === "tuft") {
      paint(B, TOP_MASKS.tuft, topc, {
        mode: "auto",
        px: mirrorPts([
          [11, 5, "s"],
          [13, 6, "s"],
          [10, 6, "l"],
        ]),
      });
    } else if (topKind === "tentacles") {
      paint(B, TOP_MASKS.tentacles, topc, {
        mode: "outer",
        px: mirrorPts([
          [8, 2, "l"],
          [11, 4, "s"],
        ]),
      });
    } else if (topKind === "fin") {
      paint(B, TOP_MASKS.fin, topc, { mode: "outer" });
      paint(B, TOP_MASKS.finCheeks, topc, { mode: "outer" });
    }
  } else if (topKind === "fin") {
    paint(B, TOP_MASKS.finCheeks, topc, { mode: "outer" });
  }

  // 4. Eyes & Mouth
  drawMonsterEyes(B, eyeKind, an.eyes, s, look, an.glow);
  drawMonsterMouth(B, mouthKind, sk);

  // 5. Eyewear & Hats (reuse BokyBot's exact pixel accessories!)
  const wearKey = str(s.eyewear || "none");
  if (wearKey !== "none") drawWear(B, wearKey);
  const hatKey = str(s.hat || "none");
  if (hatKey !== "none") {
    const earGlow = an.ear ? byK(MONSTER_EYEC, s.meyec).g[3] : undefined;
    drawHat(B, hatKey, hatc, earGlow, "bald");
  }
}

/* ---------- Encoding (`pxm1-<base36>`) & Presets ---------- */

export const MONSTER_BASE: Parts = {
  style: "monster",
  robot: 0,
  mhead: "goblin",
  mskin: "slime",
  mtop: "horns",
  mtopc: "ivory",
  meyes: "cyclops",
  meyec: "acid",
  mmouth: "fangs",
  mmark: "none",
  eyewear: "none",
  hat: "none",
  hatc: "red",
};

export function createMonsterCodec(
  wearList: readonly Opt[],
  hatList: readonly Opt[],
  hatcList: readonly Opt[],
) {
  const fields: readonly (readonly [string, readonly Opt[]])[] = [
    ["mhead", MONSTER_HEADS],
    ["mskin", MONSTER_SKINS],
    ["mtop", MONSTER_TOPS],
    ["mtopc", MONSTER_TOPC],
    ["meyes", MONSTER_EYES],
    ["meyec", MONSTER_EYEC],
    ["mmouth", MONSTER_MOUTHS],
    ["mmark", MONSTER_MARKS],
    ["eyewear", wearList],
    ["hat", hatList],
    ["hatc", hatcList],
  ];
  const max = fields.reduce((acc, [, list]) => acc * list.length, 1);

  const encodeMonster = (s: Parts): string => {
    let n = 0;
    for (let i = fields.length - 1; i >= 0; i--) {
      const [k, list] = fields[i] as (typeof fields)[number];
      n =
        n * list.length +
        Math.max(
          0,
          list.findIndex((o) => o.k === s[k]),
        );
    }
    return `pxm1-${n.toString(36)}`;
  };

  const decodeMonster = (code: string): Parts | undefined => {
    if (!/^pxm1-[0-9a-z]{1,9}$/.test(code)) return undefined;
    let n = Number.parseInt(code.slice(5), 36);
    if (!Number.isFinite(n) || n < 0 || n >= max) return undefined;
    const out: Record<string, string | number> = { style: "monster", robot: 0 };
    for (const [k, list] of fields) {
      out[k] = (list[n % list.length] as Opt).k;
      n = Math.floor(n / list.length);
    }
    return out;
  };

  const randomMonster = (rand: () => number = Math.random): Parts => {
    const pick = <T extends Opt>(list: readonly T[]): string | number =>
      (list[Math.floor(rand() * list.length)] ?? (list[0] as T)).k;
    return {
      style: "monster",
      robot: 0,
      mhead: pick(MONSTER_HEADS),
      mskin: pick(MONSTER_SKINS),
      mtop: pick(MONSTER_TOPS),
      mtopc: pick(MONSTER_TOPC),
      meyes: pick(MONSTER_EYES),
      meyec: pick(MONSTER_EYEC),
      mmouth: pick(MONSTER_MOUTHS),
      mmark: pick(MONSTER_MARKS),
      eyewear: rand() < 0.28 ? pick(wearList) : "none",
      hat: rand() < 0.35 ? pick(hatList) : "none",
      hatc: pick(hatcList),
    };
  };

  return { encodeMonster, decodeMonster, randomMonster };
}

export interface MonsterPreset {
  readonly id: string;
  readonly n: string;
  readonly s: Parts;
}

export const MONSTER_PRESETS: readonly MonsterPreset[] = (
  [
    {
      id: "goblin-king",
      n: "Goblin",
      s: {
        mhead: "goblin",
        mskin: "moss",
        mtop: "horns",
        mtopc: "ivory",
        meyes: "fierce",
        meyec: "acid",
        mmouth: "fangs",
        mmark: "scar",
        hat: "crown",
      },
    },
    {
      id: "bloop-slime",
      n: "Bloop",
      s: {
        mhead: "blob",
        mskin: "slime",
        mtop: "antennae",
        mtopc: "teal",
        meyes: "cyclops",
        meyec: "cyan",
        mmouth: "derpy",
        mmark: "blush",
      },
    },
    {
      id: "chomper-brute",
      n: "Chomper",
      s: {
        mhead: "brute",
        mskin: "grape",
        mtop: "spikes",
        mtopc: "tangerine",
        meyes: "triple",
        meyec: "acid",
        mmouth: "underbite",
        mmark: "stripes",
        hat: "phones",
        hatc: "teal",
      },
    },
    {
      id: "stitch-imp",
      n: "Stitch",
      s: {
        mhead: "goblin",
        mskin: "cobalt",
        mtop: "tentacles",
        mtopc: "violet",
        meyes: "glowing",
        meyec: "crimson",
        mmouth: "stitched",
        mmark: "spots",
        hat: "beanie",
        hatc: "purple",
      },
    },
  ] as const
).map((p) => ({ ...p, s: { ...MONSTER_BASE, ...p.s } }));
