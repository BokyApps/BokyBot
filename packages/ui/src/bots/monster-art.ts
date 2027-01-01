/**
 * Hand-placed pixel art for Monster avatars, and the small stamper that draws it.
 *
 * Every sprite is a block of rows at a design coordinate. One character is one pixel:
 *   .  clear          o  outline            l b s  light, base, shade (light from the top-left)
 *   L D  light and shade that keep their tone when a left-hand part is mirrored to the right
 *   w  white          i  iris               p  pupil
 *   T  tooth          m  mouth interior     r  tongue
 */
import { type Grid, kxy, P, type RGB } from "./pixel-kit.ts";

export interface Sprite {
  readonly x: number;
  readonly y: number;
  readonly rows: readonly string[];
}

export type Inks = Readonly<Record<string, string | RGB | undefined>>;

export interface StampOpts {
  /** Colour of a one-pixel outline drawn just outside the sprite. */
  outline?: string | undefined;
  dx?: number;
  dy?: number;
  /** Pixels to leave out, such as the ones a crown would sit on. */
  skip?: ((x: number, y: number) => boolean) | undefined;
}

const SIDES = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const;

export function stamp(
  B: Grid,
  sprite: Sprite,
  inks: Inks,
  { outline, dx = 0, dy = 0, skip }: StampOpts = {},
) {
  const drawn: [number, number][] = [];
  sprite.rows.forEach((row, j) => {
    [...row].forEach((ch, i) => {
      const x = sprite.x + dx + i;
      const y = sprite.y + dy + j;
      if (ch === "." || skip?.(x, y)) return;
      P(B, x, y, inks[ch]);
      drawn.push([x, y]);
    });
  });
  if (!outline) return;
  const own = new Set(drawn.map(([x, y]) => kxy(x, y)));
  for (const [x, y] of drawn) {
    for (const [sx, sy] of SIDES) {
      if (!own.has(kxy(x + sx, y + sy))) P(B, x + sx, y + sy, outline);
    }
  }
}

const RELIT: Readonly<Record<string, string>> = { l: "s", s: "l" };

/** The right-hand twin of a left-hand sprite, relit so the light still comes from the left. */
export function mirrored({ x, y, rows }: Sprite): Sprite {
  const width = Math.max(...rows.map((r) => r.length));
  return {
    x: 32 - x - width,
    y,
    rows: rows.map((r) =>
      [...r.padEnd(width, ".")]
        .reverse()
        .map((ch) => RELIT[ch] ?? ch)
        .join(""),
    ),
  };
}

/* ---------- Horns and crests ---------- */

/** Ridged horns that sweep out of the temples and hook back up to a point. */
export const HORN: Sprite = {
  x: 3,
  y: 0,
  rows: [
    "..L.....",
    ".Lb.....",
    "lbb.....",
    "lbbs....",
    "lDDs....",
    "lbbbs...",
    ".lbbDbb.",
    ".sbbDbbb",
    "...sDbbb",
  ],
};

/** A fan of five separate spines; the head is drawn over their roots. */
export const SPINES_LEFT: readonly Sprite[] = [
  { x: 4, y: 5, rows: ["L...", "lb..", ".lbs", ".lbs", "..bs", "...s"] },
  {
    x: 8,
    y: 1,
    rows: ["L...", "ls..", "lbs.", "lbs.", "lbbs", "lbbs", "lbbs", "lbbs"],
  },
];
export const SPINE_MIDDLE: Sprite = {
  x: 13,
  y: -1,
  rows: [
    "..ls..",
    "..ls..",
    ".lbss.",
    ".lbss.",
    ".lbss.",
    "lbbbss",
    "lbbbss",
    "lbbbss",
    "lbbbss",
  ],
};

export const STALK: Sprite = {
  x: 7,
  y: 3,
  rows: ["b...", ".b..", "..b.", "...b", "...b", "...b"],
};
export const BULB: Sprite = {
  x: 5,
  y: -1,
  rows: [".lb.", "lwbb", "lbbs", ".ss."],
};

/** Windswept hair: loose locks on top and a pointed fringe. */
export const TUFT: Sprite = {
  x: 5,
  y: -1,
  rows: [
    "........l.....l.......",
    "...l...lbb...lb.......",
    "...lb..lbbs.lbb...l...",
    "...lbb.lbbsblbbs.lb...",
    "l..lbbblbbbblbbbslbs..",
    "lb.lbbbbbbbbbbbbbbbs..",
    ".lblbbbbsbbbbbsbbbbbs.",
    ".lbbbsbbbbbbbsbbbbbsbs",
    ".sbbs...sbbbbs..sbbbbs",
    "..ss.....sbbs....sbbs.",
    "...................s..",
  ],
};

/** Two curling arms a side; the head is drawn over their roots. */
export const ARMS_LEFT: readonly Sprite[] = [
  {
    x: 2,
    y: 2,
    rows: [
      "..Lb....",
      ".lb.b...",
      ".lb.....",
      ".lbb....",
      "..lbb...",
      "...lbbb.",
      "....sbbb",
      ".....sbb",
    ],
  },
  {
    x: 8,
    y: -1,
    rows: [
      ".Lbb...",
      "lb.bs..",
      "b...bs.",
      "....bs.",
      "...lbs.",
      "...lb..",
      "...lbs.",
      "....lbs",
      "....lbs",
    ],
  },
];

/** A webbed sail stretched between five rays; the head is drawn over its root. */
export const SAIL: Sprite = {
  x: 6,
  y: -1,
  rows: [
    ".........LL.........",
    "....L...DLLD...L....",
    "....LD.DDLLDD.DL....",
    "....DLDDDLLDDDLD....",
    "L...DLDDDLLDDDLD...L",
    "LD.DDLDDDLLDDDLDD.DL",
    "DLDDDDLDDLLDDLDDDDLD",
    ".DLDDDLDDLLDDLDDDLD.",
    "..DLDDLDDLLDDLDDLD..",
    "...DLDDLDLLDLDDLD...",
  ],
};
export const EAR_FIN: Sprite = {
  x: 1,
  y: 10,
  rows: [
    "L......",
    "DL.....",
    "DDL....",
    ".DDLD..",
    "LLLLLLL",
    ".DDDLDD",
    ".DDL...",
    ".DL....",
    ".L.....",
  ],
};

/* ---------- Eyes ---------- */

export interface EyeArt {
  readonly eye: Sprite;
  /** Moves with the glance and never leaves the eye's own interior. */
  readonly pupil: Sprite;
  /** How many pixels a full sideways glance moves the pupil. */
  readonly reach?: number;
}

export const CYCLOPS: EyeArt = {
  eye: {
    x: 11,
    y: 11,
    rows: [
      "..oooooo..",
      ".owwwwwwo.",
      "owwwwwwwwo",
      "owwwwwwwwo",
      "owwwwwwwwo",
      ".owwwwwwo.",
      "..oooooo..",
    ],
  },
  pupil: { x: 14, y: 12, rows: [".ii.", "iwpi", "ippi", ".ii."] },
  reach: 2,
};
export const CYCLOPS_SHUT: Sprite = {
  x: 11,
  y: 11,
  rows: [
    "..ssssss..",
    ".sbbbbbbs.",
    "sbbbbbbbbs",
    "obbbbbbbbo",
    ".oobbbboo.",
    "...oooo...",
  ],
};
export const CYCLOPS_HAPPY: Sprite = {
  x: 11,
  y: 12,
  rows: ["...oooo...", ".oooooooo.", "ooo....ooo", "oo......oo"],
};
export const CYCLOPS_CROSSED: Sprite = {
  x: 12,
  y: 11,
  rows: [
    "oo....oo",
    ".oo..oo.",
    "..oooo..",
    "..oooo..",
    ".oo..oo.",
    "oo....oo",
  ],
};

const SMALL_EYE = [".ooo.", "owiio", "oiiio", "oiiio", ".ooo."];
export const TRIPLE: readonly EyeArt[] = [
  {
    eye: { x: 9, y: 13, rows: SMALL_EYE },
    pupil: { x: 11, y: 15, rows: ["p"] },
  },
  {
    eye: { x: 18, y: 13, rows: SMALL_EYE },
    pupil: { x: 20, y: 15, rows: ["p"] },
  },
  {
    eye: {
      x: 13,
      y: 8,
      rows: [".oooo.", "owiiio", "oiiiio", "oiiiio", ".oooo."],
    },
    pupil: { x: 15, y: 10, rows: ["pp"] },
  },
];

export const FIERCE: readonly EyeArt[] = [
  {
    eye: {
      x: 8,
      y: 13,
      rows: ["oo....", "oooo..", "oiiooo", ".oiiio", "..ooo."],
    },
    pupil: { x: 10, y: 15, rows: ["p", "p"] },
  },
  {
    eye: {
      x: 18,
      y: 13,
      rows: ["....oo", "..oooo", "oooiio", "oiiio.", ".ooo.."],
    },
    pupil: { x: 21, y: 15, rows: ["p", "p"] },
  },
];

const HOLLOW_EYE = [".oo.", "oooo", "oooo", ".oo."];
export const HOLLOW: readonly Sprite[] = [
  { x: 9, y: 14, rows: HOLLOW_EYE },
  { x: 19, y: 14, rows: HOLLOW_EYE },
];
export const HOLLOW_CORE: readonly Sprite[] = [
  { x: 10, y: 15, rows: ["wi", "ii"] },
  { x: 20, y: 15, rows: ["wi", "ii"] },
];

const SLEEPY_EYE = [".ssss.", "ssssss", "oooooo", ".wwww.", "..oo.."];
export const SLEEPY: readonly EyeArt[] = [
  {
    eye: { x: 8, y: 13, rows: SLEEPY_EYE },
    pupil: { x: 10, y: 16, rows: ["ip"] },
  },
  {
    eye: { x: 18, y: 13, rows: SLEEPY_EYE },
    pupil: { x: 20, y: 16, rows: ["ip"] },
  },
];

const BEAD = [".oo.", "owoo", "oooo", ".ii."];
const SMALL_BEAD = ["wo", "oo"];
export const SPIDER: readonly Sprite[] = [
  { x: 10, y: 14, rows: BEAD },
  { x: 18, y: 14, rows: BEAD },
  { x: 9, y: 11, rows: SMALL_BEAD },
  { x: 21, y: 11, rows: SMALL_BEAD },
  { x: 13, y: 10, rows: SMALL_BEAD },
  { x: 17, y: 10, rows: SMALL_BEAD },
];

export const GOOGLY: readonly EyeArt[] = [
  {
    eye: {
      x: 8,
      y: 12,
      rows: [".oooo.", "owwwwo", "owwwwo", "owwwwo", "owwwwo", ".oooo."],
    },
    pupil: { x: 10, y: 14, rows: ["pp", "pi"] },
  },
  {
    eye: {
      x: 18,
      y: 13,
      rows: [".ooo.", "owwwo", "owwwo", "owwwo", ".ooo."],
    },
    pupil: { x: 20, y: 14, rows: ["pp", "pi"] },
  },
];

/** Where the closed, happy and crossed-out marks go for each eye: [x, y, width]. */
export const EYE_MARKS: Readonly<
  Record<string, readonly (readonly [number, number, number])[]>
> = {
  triple: [
    [9, 15, 4],
    [19, 15, 4],
    [14, 10, 4],
  ],
  spider: [
    [9, 15, 4],
    [19, 15, 4],
    [9, 12, 2],
    [21, 12, 2],
    [13, 11, 2],
    [17, 11, 2],
  ],
  googly: [
    [8, 15, 6],
    [19, 15, 4],
  ],
};
export const PAIR_MARKS = [
  [9, 15, 4],
  [19, 15, 4],
] as const;

/* ---------- Mouths ---------- */

export const MOUTH_ART: Readonly<Record<string, Sprite>> = {
  fangs: {
    x: 11,
    y: 19,
    rows: ["o........o", ".oooooooo.", ".oTmmmmTo.", "..TooooT.."],
  },
  jagged: {
    x: 10,
    y: 18,
    rows: [
      "o..........o",
      ".oooooooooo.",
      ".oTmTmmTmTo.",
      ".omTmTTmTmo.",
      "..oooooooo..",
    ],
  },
  stitched: {
    x: 10,
    y: 19,
    rows: ["..o.o..o.o..", "o.o.o..o.o.o", ".oooooooooo.", "..o.o..o.o.."],
  },
  roar: {
    x: 11,
    y: 18,
    rows: [
      ".oooooooo.",
      "oTmTmmTmTo",
      "oTmmmmmmTo",
      "ommrrrrmmo",
      "oTrrrrrrTo",
      ".oooooooo.",
    ],
  },
  derpy: {
    x: 11,
    y: 19,
    rows: [
      "o.........",
      ".o......oo",
      "..oooooo..",
      "..T..rrR..",
      ".....rrR..",
    ],
  },
  underbite: {
    x: 11,
    y: 18,
    rows: [
      ".T......T.",
      "oTo....oTo",
      "oTTo..oTTo",
      ".oooooooo.",
      "..ssssss..",
    ],
  },
  // Moods every monster shares, whatever its resting mouth.
  talk: { x: 13, y: 20, rows: ["oooooo", "oTmmTo", ".orro."] },
  open: {
    x: 12,
    y: 19,
    rows: [".oooooo.", "oTmmmmTo", "ommrrmmo", ".orrrro.", "..oooo.."],
  },
  grin: {
    x: 11,
    y: 19,
    rows: [
      "oooooooooo",
      "oTTTTTTTTo",
      ".oTmmmmTo.",
      "..orrrro..",
      "...oooo...",
    ],
  },
  neutral: { x: 12, y: 21, rows: ["oooooooo", ".T....T."] },
  wobble: { x: 12, y: 20, rows: [".oo..oo.", "o..oo..o"] },
};

/* ---------- Markings ---------- */

export const SPOTS: readonly Sprite[] = [
  { x: 19, y: 6, rows: [".ss", "sss", "ss."] },
  { x: 10, y: 8, rows: ["ss", "ss"] },
  { x: 14, y: 7, rows: ["s"] },
  { x: 8, y: 19, rows: ["ss", "ss"] },
  { x: 22, y: 19, rows: ["ss", "s."] },
  { x: 11, y: 22, rows: ["s"] },
];
export const STRIPES: readonly Sprite[] = [
  { x: 11, y: 6, rows: ["s..ss..s", "ss.ss.ss", ".s.ss.s.", "...ss..."] },
  { x: 8, y: 18, rows: ["sss", "...", "ss."] },
  { x: 21, y: 18, rows: ["sss", "...", ".ss"] },
];
export const SCAR: Sprite = {
  x: 17,
  y: 7,
  rows: ["o.l..", ".o...", "l.o.l", "...o.", "..l.o"],
};

/* ---------- Eyewear for a single eye ---------- */

/** One lens around the cyclops eye: `f` frame, `h` frame highlight, `a` arms. */
export const CYCLOPS_LENS: Readonly<Record<"round" | "square", Sprite>> = {
  round: {
    x: 8,
    y: 10,
    rows: [
      ".....hhffff.....",
      "....h......f....",
      "...h........f...",
      "aah..........faa",
      "..f..........f..",
      "..f..........f..",
      "...f........f...",
      "....f......f....",
      ".....ffffff.....",
    ],
  },
  square: {
    x: 8,
    y: 10,
    rows: [
      "..hhhhffffffff..",
      "..h..........f..",
      "..h..........f..",
      "aaf..........faa",
      "..f..........f..",
      "..f..........f..",
      "..f..........f..",
      "..f..........f..",
      "..ffffffffffff..",
    ],
  },
};
export const MONOCLE_CHAIN: Sprite = {
  x: 20,
  y: 18,
  rows: [".h", ".f", ".h", "f.", "h.", "f."],
};
export const CYCLOPS_SHADE: Sprite = {
  x: 8,
  y: 11,
  rows: [
    "oooooooooooooooo",
    ".obgbbgbbbbbbbo.",
    ".obbgbbgbbbbbbo.",
    ".obbbgbbgbbbbbo.",
    "..obbbbbbbbbbo..",
    "...obbbbbbbbo...",
    "....oooooooo....",
  ],
};
export const CYCLOPS_MASK: Sprite = {
  x: 7,
  y: 11,
  rows: [
    "..oooooooooooooo..",
    "ooblllbbbbbbbbssoo",
    "obbbbbbbbbbbbbbsso",
    "obbbbbbbbbbbbbbsso",
    ".obbbbbbbbbbbbsso.",
    "..obbbbbbbbbbsso..",
    "...oooooooooooo...",
  ],
};
/** Flipped up, because covering a cyclops's only eye helps nobody. */
export const CYCLOPS_PATCH: Sprite = {
  x: 8,
  y: 6,
  rows: [
    "........ooooo.oo",
    "........olbboo..",
    "........obbbbo..",
    ".....oooobbbo...",
    "..ooo....ooo....",
    "oo..............",
  ],
};
