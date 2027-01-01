/**
 * Monster pixel-art avatar builder & 32x32 renderer, matching the exact aesthetic,
 * shading, state animations, and compact `preset:<code >` encoding (`pxm1-<base36>`)
 * of BokyBot's Human and Robot avatars.
 */
import {
  ARMS_LEFT,
  BULB,
  CYCLOPS,
  CYCLOPS_CROSSED,
  CYCLOPS_HAPPY,
  CYCLOPS_LENS,
  CYCLOPS_MASK,
  CYCLOPS_PATCH,
  CYCLOPS_SHADE,
  CYCLOPS_SHUT,
  EAR_FIN,
  EYE_MARKS,
  type EyeArt,
  FIERCE,
  GOOGLY,
  HOLLOW,
  HOLLOW_CORE,
  HORN,
  type Inks,
  MONOCLE_CHAIN,
  MOUTH_ART,
  mirrored,
  PAIR_MARKS,
  SAIL,
  SCAR,
  SLEEPY,
  SPIDER,
  SPINE_MIDDLE,
  SPINES_LEFT,
  SPOTS,
  type Sprite,
  STALK,
  STRIPES,
  type StampOpts,
  stamp,
  TRIPLE,
  TUFT,
} from "./monster-art.ts";
import {
  BL,
  byK,
  C,
  type Colour,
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

/* ---------- Head geometry (design coords 0..31, DY=3) ---------- */

// biome-ignore format: pixel masks
const HEAD_GOBLIN = mk([
  [5, 11, 15], [6, 9, 15], [7, 8, 15], [8, 8, 15],
  ...rowsFrom(9, 19, 7, 15),
  [20, 8, 15], [21, 9, 15], [22, 10, 15], [23, 11, 15], [24, 12, 15], [25, 14, 15],
]);
// biome-ignore format: pixel masks
const EARS_GOBLIN = mk([
  [10, 1, 2], [11, 1, 4], [12, 1, 6], [13, 2, 7], [14, 3, 7], [15, 4, 7], [16, 5, 7], [17, 6, 7],
]);

// biome-ignore format: pixel masks
const HEAD_BRUTE = mk([
  [5, 9, 15], [6, 8, 15], ...rowsFrom(7, 14, 7, 15), [15, 6, 15], [16, 6, 15],
  ...rowsFrom(17, 23, 5, 15), [24, 6, 15], [25, 8, 15],
]);
// biome-ignore format: pixel masks
const EARS_BRUTE = mk([[11, 5, 7], [12, 4, 7], [13, 4, 7], [14, 4, 7], [15, 5, 7]]);

// A puddle of a head: the bottom edge sags into drips.
// biome-ignore format: pixel masks
const HEAD_BLOB = mk([
  [5, 13, 15], [6, 11, 15], [7, 10, 15], [8, 9, 15], [9, 8, 15],
  ...rowsFrom(10, 14, 7, 15),
  ...rowsFrom(15, 21, 6, 15),
  [22, 6, 15], [23, 5, 15], [24, 5, 15], [25, 5, 10, 12, 15], [26, 6, 8, 13, 15],
]);

const PUP = "#180d14";
const WH = "#fffaf0";
const TONGUE = "#e2586a";
const INNER = "#4a121b";
const TEETH = "#fff6e8";

const materialInks = (mat: Mat): Inks => ({
  o: mat[0],
  s: mat[1],
  D: mat[1],
  b: mat[2],
  l: mat[3],
  L: mat[3],
  w: "#ffffff",
});

/* ---------- Horns and crests ---------- */

type HideTop = ((x: number, y: number) => boolean) | undefined;

/** Crest pixels a hat would sit on. Fitted hats flatten everything but the side horns. */
function hiddenByHat(hatKey: string, topKind: string): HideTop {
  if (hatKey === "crown") return (x, y) => x >= 8 && x <= 23 && y < 5;
  if (hatKey === "party") {
    // The inner tentacles curl outwards, so the cone has to hide a wider patch of them.
    const left = topKind === "tentacles" ? 8 : 11;
    return (x, y) => x >= left && x <= 31 - left && y < 7;
  }
  return undefined;
}

function stampPair(B: Grid, left: Sprite, inks: Inks, opts: StampOpts) {
  const { dx = 0 } = opts;
  stamp(B, left, inks, opts);
  stamp(B, mirrored(left), inks, { ...opts, dx: -dx });
}

/** Crests that grow from behind the head, so its own outline seats them on any shape. */
function drawTopBehind(
  B: Grid,
  kind: string,
  topc: Mat,
  sk: Mat,
  bulb: Mat,
  fitted: boolean,
  skip: HideTop,
) {
  const inks = materialInks(topc);
  const opts = { outline: topc[0], skip };
  if (kind === "antennae") {
    stampPair(B, STALK, materialInks(sk), { outline: sk[0] });
    const bulbInks = materialInks(bulb);
    stamp(B, BULB, bulbInks, { outline: bulb[0] });
    stamp(B, BULB, bulbInks, { outline: bulb[0], dx: 31 - 2 * BULB.x - 3 });
  } else if (fitted) {
    return;
  } else if (kind === "spikes") {
    for (const spine of SPINES_LEFT) stampPair(B, spine, inks, opts);
    stamp(B, SPINE_MIDDLE, inks, opts);
  } else if (kind === "tentacles") {
    for (const arm of ARMS_LEFT) stampPair(B, arm, inks, opts);
  } else if (kind === "fin") {
    stamp(B, SAIL, inks, opts);
  }
}

/** Crests that sit on the head itself. */
function drawTopFront(
  B: Grid,
  kind: string,
  topc: Mat,
  headKind: string,
  fitted: boolean,
  skip: HideTop,
) {
  const inks = materialInks(topc);
  if (kind === "horns") {
    // The slime's crown is narrower, so its horns move in to meet it.
    const nudge = headKind === "blob" ? 1 : 0;
    stampPair(B, HORN, inks, { outline: topc[0], dx: nudge, dy: nudge });
  } else if (kind === "tuft" && !fitted) {
    stamp(B, TUFT, inks, { outline: topc[0], skip });
  }
}

/* ---------- Monster Eyes ---------- */

const CLOSED_STATES = new Set(["closed", "happy", "x"]);

function drawEye(
  B: Grid,
  { eye, pupil, reach = 1 }: EyeArt,
  inks: Inks,
  [lx, ly]: Look,
) {
  stamp(B, eye, inks);
  const inside = (x: number, y: number) => {
    const ch = eye.rows[y - eye.y]?.[x - eye.x] ?? ".";
    return ch === "w" || ch === "i";
  };
  stamp(B, pupil, inks, {
    dx: lx * reach,
    dy: ly,
    skip: (x, y) => !inside(x, y),
  });
}

/** A closed lid, a happy arc or an X, `width` pixels across. */
function drawEyeMark(
  B: Grid,
  mode: string,
  [x, y, width]: readonly [number, number, number],
) {
  for (let i = 0; i < width; i++) {
    const end = i === 0 || i === width - 1;
    if (width < 4) {
      P(B, x + i, y, PUP);
    } else if (mode === "x") {
      P(B, x + i, y - 1 + Math.min(i, 3), PUP);
      P(B, x + i, y + 2 - Math.min(i, 3), PUP);
    } else {
      P(B, x + i, y + (end === (mode === "happy") ? 1 : 0), PUP);
    }
  }
}

function drawCyclopsState(B: Grid, mode: string, sk: Mat, inks: Inks) {
  if (mode === "closed") {
    stamp(B, CYCLOPS_SHUT, { ...materialInks(sk), o: PUP });
  } else if (mode === "happy") {
    stamp(B, CYCLOPS_HAPPY, inks);
  } else {
    stamp(B, CYCLOPS_CROSSED, inks);
  }
}

function drawMonsterEyes(
  B: Grid,
  eyeKind: string,
  s: Parts,
  sk: Mat,
  an: MonsterAnimState,
  patched: boolean,
) {
  const { c, g } = byK(MONSTER_EYEC, s.meyec);
  const inks: Inks = {
    ...materialInks(sk),
    o: PUP,
    p: PUP,
    w: WH,
    i: an.glow ? g[2] : c,
  };
  const look: Look = an.look ?? [0, 0];
  const mode = an.eyes ?? "";
  // An eye patch hides the left eye, so nothing should peek out around it.
  const shown = <T>(left: number, all: readonly T[]) =>
    patched ? all.filter((_, i) => i !== left) : all;

  if (eyeKind === "cyclops") {
    if (CLOSED_STATES.has(mode)) drawCyclopsState(B, mode, sk, inks);
    else drawEye(B, CYCLOPS, inks, look);
    return;
  }
  if (CLOSED_STATES.has(mode)) {
    for (const mark of shown(0, EYE_MARKS[eyeKind] ?? PAIR_MARKS)) {
      drawEyeMark(B, mode, mark);
    }
    return;
  }
  if (eyeKind === "glowing") {
    for (const socket of shown(0, HOLLOW)) {
      for (let y = socket.y - 1; y <= socket.y + 4; y++) {
        for (let x = socket.x - 1; x <= socket.x + 4; x++) {
          const corner =
            (x < socket.x || x > socket.x + 3) &&
            (y < socket.y || y > socket.y + 3);
          if (!corner) BL(B, x, y, g[2] ?? c, an.glow ? 0.5 : 0.3);
        }
      }
      stamp(B, socket, inks);
    }
    for (const core of shown(0, HOLLOW_CORE)) {
      stamp(B, core, { w: g[3], i: g[2] }, { dx: look[0], dy: look[1] });
    }
    return;
  }
  if (eyeKind === "spider") {
    for (const bead of shown(0, SPIDER)) {
      stamp(B, bead, { ...inks, i: an.glow ? g[2] : g[1] });
    }
    return;
  }
  const art =
    eyeKind === "fierce"
      ? FIERCE
      : eyeKind === "sleepy"
        ? SLEEPY
        : eyeKind === "googly"
          ? GOOGLY
          : TRIPLE;
  for (const eye of shown(0, art)) drawEye(B, eye, inks, look);
}

/** Eyewear cut for one big eye: two-lens frames would slice straight through it. */
function drawCyclopsWear(B: Grid, kind: string) {
  const dark = { o: "#0d0b10", b: "#1d1924", l: "#544646", g: "#8f9bc4" };
  const lens = (shape: keyof typeof CYCLOPS_LENS, inks: Inks) => {
    CYCLOPS.eye.rows.forEach((row, j) => {
      [...row].forEach((ch, i) => {
        if (ch === "w")
          BL(B, CYCLOPS.eye.x + i, CYCLOPS.eye.y + j, "#9fd8f5", 0.22);
      });
    });
    stamp(B, CYCLOPS_LENS[shape], inks);
  };
  switch (kind) {
    case "round":
      lens("round", { f: "#4a3226", h: "#8a6450", a: "#4a3226" });
      break;
    case "square":
      lens("square", { f: "#3b2a22", h: "#7d5a47", a: "#3b2a22" });
      break;
    case "monocle": {
      const gold = { f: "#c48a1e", h: "#ffe27a" };
      lens("round", { ...gold, f: "#f0b93a" });
      stamp(B, MONOCLE_CHAIN, gold);
      break;
    }
    case "shades":
      stamp(B, CYCLOPS_SHADE, dark);
      break;
    case "mask":
      stamp(
        B,
        CYCLOPS_MASK,
        materialInks(["#0b1024", "#1a2246", "#26315e", "#3d4d8c"]),
        {
          skip: (x, y) =>
            (CYCLOPS.eye.rows[y - CYCLOPS.eye.y]?.[x - CYCLOPS.eye.x] ??
              ".") !== ".",
        },
      );
      break;
    case "patch":
      stamp(B, CYCLOPS_PATCH, { ...dark, b: "#3a3030" });
      break;
  }
}

/* ---------- Monster Mouths ---------- */

function drawMonsterMouth(B: Grid, kind: string, sk: Mat) {
  const art = MOUTH_ART[kind] ?? MOUTH_ART.fangs;
  if (!art) return;
  stamp(B, art, {
    o: MIX(sk[0] ?? PUP, PUP, 0.35),
    s: sk[1],
    m: INNER,
    T: TEETH,
    r: TONGUE,
    R: MIX(TONGUE, INNER, 0.4),
  });
}

/* ---------- Markings ---------- */

function drawMarking(B: Grid, kind: string, sk: Mat) {
  const edge = C(sk[0] ?? PUP).join();
  // Markings stay on the skin: never on the outline, never outside the head.
  const skip = (x: number, y: number) => {
    const under = ok(x, y) ? B[kxy(x, y)] : undefined;
    return !under || under.join() === edge;
  };
  const pigment = MIX(sk[1] ?? PUP, sk[0] ?? PUP, 0.2);
  if (kind === "spots") {
    for (const spot of SPOTS) stamp(B, spot, { s: pigment }, { skip });
  } else if (kind === "stripes") {
    for (const stripe of STRIPES) stamp(B, stripe, { s: pigment }, { skip });
  } else if (kind === "scar") {
    const tissue = MIX(sk[3] ?? WH, "#ffe2dc", 0.45);
    stamp(
      B,
      SCAR,
      { l: tissue, o: MIX(sk[0] ?? PUP, "#9c2440", 0.45) },
      { skip },
    );
  } else if (kind === "blush") {
    for (const x of [8, 9, 10, 21, 22, 23]) {
      if (!skip(x, 18)) BL(B, x, 18, "#ff7398", 0.72);
    }
    for (const x of [9, 22]) BL(B, x, 19, "#ff7398", 0.45);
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

function drawHead(B: Grid, kind: string, sk: Mat, ears: boolean) {
  const nose = () => {
    P(B, 15, 18, sk[3]);
    P(B, 16, 18, sk[1]);
  };
  if (kind === "brute") {
    if (ears) paint(B, EARS_BRUTE, sk);
    paint(B, HEAD_BRUTE, sk, {
      px: mirrorPts([
        [9, 11, "l"],
        [10, 11, "l"],
        [11, 11, "l"],
        [12, 11, "l"],
        [9, 12, "s"],
        [10, 12, "s"],
        [11, 12, "s"],
        [12, 12, "s"],
      ]),
    });
    nose();
  } else if (kind === "blob") {
    paint(B, HEAD_BLOB, sk, {
      px: [
        [11, 8, "#ffffff"],
        [12, 8, "#ffffff"],
        [10, 9, "#ffffff"],
        [10, 10, "#ffffff"],
        [10, 12, "l"],
        [22, 21, "l"],
        [23, 20, "l"],
      ],
    });
  } else {
    if (ears) {
      const inner = MIX(sk[1] ?? PUP, sk[0] ?? PUP, 0.35);
      paint(B, EARS_GOBLIN, sk);
      for (const [x, y] of [
        [4, 13],
        [5, 13],
        [5, 14],
        [6, 14],
        [6, 15],
      ] as const) {
        P(B, x, y, inner);
        P(B, 31 - x, y, inner);
      }
    }
    paint(B, HEAD_GOBLIN, sk);
    nose();
  }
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
  const wearKey = str(s.eyewear || "none");
  const hatKey = str(s.hat || "none");
  const glowC = byK(MONSTER_EYEC, s.meyec).g;

  const fitted = hatCut !== undefined;
  const skip = hiddenByHat(hatKey, topKind);
  const phones = hatKey === "phones";
  const finned = topKind === "fin" && !phones;
  const lit = an.glow || an.ear;
  const bulb = lit
    ? [glowC[0] ?? "", glowC[2] ?? "", glowC[3] ?? "", "#ffffff"]
    : topc;

  // The headphone band runs behind horns and crests instead of slicing through them.
  if (phones) drawHat(B, "phoneBand", hatc);
  drawTopBehind(B, topKind, topc, sk, bulb, fitted, skip);
  if (finned) {
    stampPair(B, EAR_FIN, materialInks(topc), { outline: topc[0] });
  }
  // Fins replace the ears, and headphone cups cover them.
  drawHead(B, headKind, sk, !finned && !phones);
  drawMarking(B, str(s.mmark || "none"), sk);
  drawTopFront(B, topKind, topc, headKind, fitted, skip);
  drawMonsterEyes(B, eyeKind, s, sk, an, wearKey === "patch");
  drawMonsterMouth(B, mouthKind, sk);

  if (eyeKind === "cyclops") drawCyclopsWear(B, wearKey);
  else if (wearKey !== "none") drawWear(B, wearKey);
  if (hatKey !== "none") {
    drawHat(B, hatKey, hatc, an.ear ? glowC[3] : undefined, "monster");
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
