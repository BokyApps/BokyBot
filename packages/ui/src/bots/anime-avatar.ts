/**
 * Experimental customizable non-pixelated Anime avatar system.
 *
 * Layered transparent WebP part assets (generated via Antigravity's Nano Banana
 * `image-generator` and aligned to a shared 1:1 master head template) are composed
 * purely via CSS multi-layer `background-image` on a `<span>` (no `<img>`/`<svg>`
 * DOM elements, honoring INV-21 and strict CSP) without `image-rendering: pixelated`.
 *
 * Encoded compactly as `an1-<base36>` so it fits inside BokyBot's existing
 * `preset:[a-z0-9-]{1,32}` protocol Avatar schema with zero breaking changes.
 */

import type { State } from "./pixel-avatar.ts";
import type { Opt, Parts } from "./pixel-kit.ts";

export interface SwatchOpt extends Opt {
  readonly c: string;
}

export const ANIME_HEADS: readonly Opt[] = [
  { k: "soft", n: "Classic" },
  { k: "sharp", n: "Sharp" },
  { k: "round", n: "Round" },
];

export const ANIME_SKINS: readonly SwatchOpt[] = [
  { k: "porcelain", n: "Porcelain", c: "#fff0e5" },
  { k: "peach", n: "Peach", c: "#fde0cc" },
  { k: "honey", n: "Honey", c: "#eab78b" },
  { k: "olive", n: "Olive", c: "#d19d72" },
  { k: "bronze", n: "Bronze", c: "#ad744d" },
  { k: "umber", n: "Umber", c: "#7c4b30" },
];

export const ANIME_HAIRS: readonly Opt[] = [
  { k: "short", n: "Spiky" },
  { k: "bob", n: "Bob" },
  { k: "long", n: "Long" },
  { k: "twintails", n: "Twin tails" },
  { k: "messy", n: "Wolf cut" },
  { k: "ponytail", n: "Ponytail" },
];

export const ANIME_HAIRC: readonly SwatchOpt[] = [
  { k: "midnight", n: "Midnight", c: "#282938" },
  { k: "chestnut", n: "Chestnut", c: "#6f442e" },
  { k: "blonde", n: "Blonde", c: "#e8c46a" },
  { k: "sakura", n: "Sakura", c: "#f29ab8" },
  { k: "crimson", n: "Crimson", c: "#c73848" },
  { k: "violet", n: "Violet", c: "#7d58c8" },
  { k: "ocean", n: "Ocean", c: "#3d7edb" },
  { k: "silver", n: "Silver", c: "#dce2ec" },
];

export const ANIME_EYES: readonly Opt[] = [
  { k: "bright", n: "Bright" },
  { k: "fierce", n: "Sharp" },
  { k: "sleepy", n: "Sleepy" },
  { k: "happy", n: "Happy" },
  { k: "wink", n: "Wink" },
  { k: "starry", n: "Starry" },
];

export const ANIME_EYEC: readonly SwatchOpt[] = [
  { k: "blue", n: "Sapphire", c: "#2d7bf0" },
  { k: "emerald", n: "Emerald", c: "#2aa866" },
  { k: "amber", n: "Amber", c: "#e09624" },
  { k: "rose", n: "Crimson", c: "#dc3d5e" },
  { k: "violet", n: "Violet", c: "#8a4ee0" },
  { k: "obsidian", n: "Obsidian", c: "#343844" },
];

export const ANIME_MOUTHS: readonly Opt[] = [
  { k: "smile", n: "Smile" },
  { k: "grin", n: "Grin" },
  { k: "smirk", n: "Smirk" },
  { k: "cat", n: "Cat :3" },
  { k: "open", n: "Open" },
  { k: "neutral", n: "Neutral" },
];

export const ANIME_ACCS: readonly Opt[] = [
  { k: "none", n: "None" },
  { k: "glasses", n: "Glasses" },
  { k: "headphones", n: "Headphones" },
  { k: "catears", n: "Cat ears" },
  { k: "starclip", n: "Star clip" },
  { k: "visor", n: "Cyber visor" },
];

export const ANIME_BASE: Parts = {
  style: "anime",
  robot: 0,
  ahead: "soft",
  askin: "peach",
  ahair: "short",
  ahairc: "ocean",
  aeyes: "bright",
  aeyec: "blue",
  amouth: "smile",
  aacc: "none",
};

const ANIME_FIELDS: readonly (readonly [string, readonly Opt[]])[] = [
  ["ahead", ANIME_HEADS],
  ["askin", ANIME_SKINS],
  ["ahair", ANIME_HAIRS],
  ["ahairc", ANIME_HAIRC],
  ["aeyes", ANIME_EYES],
  ["aeyec", ANIME_EYEC],
  ["amouth", ANIME_MOUTHS],
  ["aacc", ANIME_ACCS],
];

const ANIME_MAX = ANIME_FIELDS.reduce((acc, [, list]) => acc * list.length, 1);

export function isAnimeParts(s: Parts): boolean {
  return s.style === "anime";
}

export function encodeAnime(s: Parts): string {
  let n = 0;
  for (let i = ANIME_FIELDS.length - 1; i >= 0; i--) {
    const [k, list] = ANIME_FIELDS[i] as (typeof ANIME_FIELDS)[number];
    n =
      n * list.length +
      Math.max(
        0,
        list.findIndex((o) => o.k === s[k]),
      );
  }
  return `an1-${n.toString(36)}`;
}

export function decodeAnime(code: string): Parts | undefined {
  if (!/^an1-[0-9a-z]{1,9}$/.test(code)) return undefined;
  let n = Number.parseInt(code.slice(4), 36);
  if (!Number.isFinite(n) || n < 0 || n >= ANIME_MAX) return undefined;
  const out: Record<string, string | number> = { style: "anime", robot: 0 };
  for (const [k, list] of ANIME_FIELDS) {
    out[k] = (list[n % list.length] as Opt).k;
    n = Math.floor(n / list.length);
  }
  return out;
}

export function randomAnime(rand: () => number = Math.random): Parts {
  const pick = <T extends Opt>(list: readonly T[]): string | number =>
    (list[Math.floor(rand() * list.length)] ?? (list[0] as T)).k;
  return {
    style: "anime",
    robot: 0,
    ahead: pick(ANIME_HEADS),
    askin: pick(ANIME_SKINS),
    ahair: pick(ANIME_HAIRS),
    ahairc: pick(ANIME_HAIRC),
    aeyes: pick(ANIME_EYES),
    aeyec: pick(ANIME_EYEC),
    amouth: pick(ANIME_MOUTHS),
    aacc: rand() < 0.55 ? pick(ANIME_ACCS) : "none",
  };
}

export interface AnimePreset {
  readonly id: string;
  readonly n: string;
  readonly s: Parts;
}

export const ANIME_PRESETS: readonly AnimePreset[] = (
  [
    {
      id: "anime-sora",
      n: "Sora",
      s: {
        ahead: "soft",
        askin: "peach",
        ahair: "short",
        ahairc: "ocean",
        aeyes: "bright",
        aeyec: "blue",
        amouth: "grin",
        aacc: "headphones",
      },
    },
    {
      id: "anime-hana",
      n: "Hana",
      s: {
        ahead: "round",
        askin: "porcelain",
        ahair: "bob",
        ahairc: "sakura",
        aeyes: "starry",
        aeyec: "violet",
        amouth: "cat",
        aacc: "starclip",
      },
    },
    {
      id: "anime-ren",
      n: "Ren",
      s: {
        ahead: "sharp",
        askin: "honey",
        ahair: "messy",
        ahairc: "midnight",
        aeyes: "fierce",
        aeyec: "amber",
        amouth: "smirk",
        aacc: "visor",
      },
    },
    {
      id: "anime-miko",
      n: "Miko",
      s: {
        ahead: "soft",
        askin: "porcelain",
        ahair: "long",
        ahairc: "crimson",
        aeyes: "wink",
        aeyec: "emerald",
        amouth: "smile",
        aacc: "catears",
      },
    },
  ] as const
).map((p) => ({ ...p, s: { ...ANIME_BASE, ...p.s } }));

/* ---------- Smooth vector state overlay badges (non-pixelated) ---------- */

const ANIME_OVERLAYS = new Map<string, string>();

function animeStateOverlayUrl(
  st: State,
  f: number,
  rm: boolean,
): string | undefined {
  if (st === "idle") return undefined;
  let phase = 0;
  let inner = "";
  switch (st) {
    case "thinking": {
      phase = rm ? 3 : Math.floor(f / 3) % 4;
      const dots =
        phase >= 1
          ? '<circle cx="80" cy="20" r="2.2" fill="#4b3526"/>' +
            (phase >= 2
              ? '<circle cx="87" cy="20" r="2.2" fill="#4b3526"/>'
              : "") +
            (phase >= 3
              ? '<circle cx="94" cy="20" r="2.2" fill="#4b3526"/>'
              : "")
          : "";
      inner = `<circle cx="71" cy="36" r="3.2" fill="#fffaf0" stroke="#4b3526" stroke-width="2"/><circle cx="76" cy="30" r="4.2" fill="#fffaf0" stroke="#4b3526" stroke-width="2"/><rect x="73" y="10" width="28" height="20" rx="10" fill="#fffaf0" stroke="#4b3526" stroke-width="2.2"/>${dots}`;
      break;
    }
    case "listening": {
      phase = rm ? 2 : ([1, 2, 2, 0][f % 4] ?? 0);
      const a1 =
        phase >= 1
          ? '<path d="M16 44a14 14 0 0 0 0 20" fill="none" stroke="#f59e0b" stroke-width="3.2" stroke-linecap="round"/>'
          : "";
      const a2 =
        phase >= 2
          ? '<path d="M9 38a22 22 0 0 0 0 32" fill="none" stroke="#f59e0b" stroke-width="3.2" stroke-linecap="round"/>'
          : "";
      inner = `${a1}${a2}`;
      break;
    }
    case "talking": {
      phase = rm ? 2 : f % 4 < 2 ? 2 : 1;
      inner = `<path d="M84 62l8-4" stroke="#f59e0b" stroke-width="3" stroke-linecap="round"/>${
        phase >= 2
          ? '<path d="M85 70l9 0M84 78l8 4" stroke="#f59e0b" stroke-width="3" stroke-linecap="round"/>'
          : ""
      }`;
      break;
    }
    case "working": {
      phase = rm ? 0 : Math.floor(f / 2) % 2;
      const rot = phase === 1 ? " rotate(22.5 87 21)" : "";
      inner = `<g transform="${rot}"><circle cx="87" cy="21" r="12" fill="#3b82f6" stroke="#1e3a8a" stroke-width="2.2"/><path d="M87 6v4M87 32v4M72 21h4M98 21h4M76.4 10.4l2.8 2.8M94.8 28.8l2.8 2.8M97.6 10.4l-2.8 2.8M79.2 28.8l-2.8 2.8" stroke="#1e3a8a" stroke-width="3" stroke-linecap="round"/><circle cx="87" cy="21" r="4.5" fill="#eff6ff" stroke="#1e3a8a" stroke-width="1.8"/></g>`;
      break;
    }
    case "done": {
      phase = rm ? 1 : f % 6 < 3 ? 1 : 2;
      const sp =
        phase === 1
          ? '<path d="M18 16l2 5 5 2-5 2-2 5-2-5-5-2 5-2z" fill="#fbbf24"/>'
          : '<path d="M22 20l1.5 3.5 3.5 1.5-3.5 1.5L22 30l-1.5-3.5L17 25l3.5-1.5z" fill="#fde68a"/>';
      inner = `<circle cx="87" cy="21" r="12" fill="#22c55e" stroke="#14532d" stroke-width="2.2"/><path d="M81 21.5l4 4 8.5-8.5" fill="none" stroke="#ffffff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>${sp}`;
      break;
    }
    case "review": {
      phase = rm ? 1 : f % 6 < 4 ? 1 : 0;
      const fill = phase ? "#f59e0b" : "#fbbf24";
      inner = `<circle cx="87" cy="21" r="12" fill="${fill}" stroke="#78350f" stroke-width="2.2"/><path d="M87 14v8" stroke="#ffffff" stroke-width="3.2" stroke-linecap="round"/><circle cx="87" cy="27" r="2" fill="#ffffff"/>`;
      break;
    }
    case "error": {
      phase = rm ? 1 : f % 6 < 3 ? 1 : 2;
      const sy = phase === 2 ? 33 : 30;
      inner = `<circle cx="87" cy="21" r="12" fill="#ef4444" stroke="#7f1d1d" stroke-width="2.2"/><path d="M82 16l10 10M92 16l-10 10" stroke="#ffffff" stroke-width="3" stroke-linecap="round"/><path d="M18 ${sy}c0 0-5 7-5 10a5 5 0 0 0 10 0c0-3-5-10-5-10z" fill="#60a5fa" stroke="#1d4ed8" stroke-width="1.8"/>`;
      break;
    }
  }
  const key = `${st}|${phase}`;
  let u = ANIME_OVERLAYS.get(key);
  if (u === undefined) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 108 108">${inner}</svg>`;
    u = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
    ANIME_OVERLAYS.set(key, u);
  }
  return u;
}

const safeKey = (list: readonly Opt[], value: unknown): string =>
  String(list.find((o) => o.k === value)?.k ?? (list[0] as Opt).k);

const ASSET_BASE = "/avatars/anime";

/**
 * Composes CSS multi-layer `background-image` URLs (topmost first) for an Anime avatar.
 * All paths come strictly from validated table keys, never raw user input (INV-21).
 */
export function animeFrameBackground(
  s: Parts,
  st: State,
  f: number,
  rm: boolean,
): string {
  const head = safeKey(ANIME_HEADS, s.ahead);
  const skin = safeKey(ANIME_SKINS, s.askin);
  const hair = safeKey(ANIME_HAIRS, s.ahair);
  const hairc = safeKey(ANIME_HAIRC, s.ahairc);
  const baseEyes = safeKey(ANIME_EYES, s.aeyes);
  const eyec = safeKey(ANIME_EYEC, s.aeyec);
  const baseMouth = safeKey(ANIME_MOUTHS, s.amouth);
  const acc = safeKey(ANIME_ACCS, s.aacc);

  // Live micro-expressions driven by the shared 8fps ticker:
  const blink =
    !rm &&
    (st === "idle" || st === "listening") &&
    (f % 28 === 20 || f % 28 === 21);
  const effectiveEyes = blink ? "closed" : st === "done" ? "happy" : baseEyes;
  const talkOpen = st === "talking" && (rm || f % 4 === 1 || f % 4 === 2);
  const effectiveMouth = talkOpen ? "open" : baseMouth;

  const eyeFile =
    effectiveEyes === "happy" || effectiveEyes === "closed"
      ? `eyes_${effectiveEyes}.webp`
      : `eyes_${effectiveEyes}_${eyec}.webp`;

  const layers: string[] = [];
  const overlay = animeStateOverlayUrl(st, f, rm);
  if (overlay) layers.push(overlay);
  if (acc !== "none") layers.push(`url("${ASSET_BASE}/acc_${acc}.webp")`);
  layers.push(`url("${ASSET_BASE}/hair_front_${hair}_${hairc}.webp")`);
  layers.push(`url("${ASSET_BASE}/mouth_${effectiveMouth}.webp")`);
  layers.push(`url("${ASSET_BASE}/${eyeFile}")`);
  layers.push(`url("${ASSET_BASE}/head_${head}_${skin}.webp")`);
  layers.push(`url("${ASSET_BASE}/hair_back_${hair}_${hairc}.webp")`);
  return layers.join(", ");
}

export function animeStillBackground(s: Parts): string {
  return animeFrameBackground(s, "idle", 0, true);
}
