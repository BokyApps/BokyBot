/**
 * U-12: the avatar code is Hub-stored text (INV-21), so what decodes, what doesn't, and
 * what the drawing is built from are pinned here.
 */

import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { BotFields } from "@bokybot/protocol";
import {
  ANIME_ACCS,
  ANIME_BASE,
  ANIME_EYEC,
  ANIME_EYES,
  ANIME_HAIRC,
  ANIME_HAIRS,
  ANIME_HEADS,
  ANIME_MOUTHS,
  ANIME_PRESETS,
  ANIME_SKINS,
  animeFrameBackground,
  avatarParts,
  BASE,
  BEARDS,
  badgeFrameUrl,
  CHASSIS,
  decode,
  EYES,
  encode,
  FPS,
  frameGrid,
  frameUrl,
  HAIRS,
  HATS,
  MONSTER_BASE,
  MONSTER_EYES,
  MONSTER_HEADS,
  MONSTER_MARKS,
  MONSTER_MOUTHS,
  MONSTER_PRESETS,
  MONSTER_SKINS,
  MONSTER_TOPS,
  MOUTHS,
  type Parts,
  PRESETS,
  ROBOT_MOUTHS,
  randomParts,
  SKINS,
  STATES,
  stateFrame,
  still,
  userAvatar,
} from "./pixel-avatar.ts";

const svgOf = (css: string) =>
  decodeURIComponent(
    css.replace(/^url\("data:image\/svg\+xml,/, "").replace(/"\)$/, ""),
  );

describe("the avatar code", () => {
  test("every preset survives a round trip, and its code is a key the schema accepts", () => {
    for (const p of PRESETS) {
      const code = encode(p.s);
      expect(decode(code)).toEqual(p.s);
      // Stored as `preset:<code>`: the existing `Bot.avatar` field, no protocol change.
      expect(
        BotFields.safeParse({ name: "x", avatar: `preset:${code}` }).success,
      ).toBe(true);
    }
  });

  test("twelve presets are twelve different codes", () => {
    expect(new Set(PRESETS.map((p) => encode(p.s))).size).toBe(12);
  });

  test("anything that isn't a code this build wrote decodes to nothing", () => {
    for (const bad of [
      "",
      "px1-",
      "px1-ZZ",
      "px2-1",
      "px1-1.5",
      "px1--1",
      " px1-1",
      // Past the last valid code: every part list's length multiplied.
      "px1-zzzzzzzzz",
      // Longer than any code, so a huge number can't round its way in.
      "px1-1000000000",
      "constructor",
    ])
      expect(decode(bad)).toBeUndefined();
  });

  test("a decoded code only ever holds values from the part lists", () => {
    const s = decode("px1-1u7k87w75");
    expect(s?.robot).toBe(1);
    expect(s?.hat).toBe("straw");
  });
});

describe("which parts a bot's avatar key draws", () => {
  test("the default bots' keys draw their presets", () => {
    for (const id of ["boss", "coder", "researcher", "sysadmin"]) {
      const preset = PRESETS.find((p) => p.id === id);
      expect(avatarParts(`preset:${id}`)).toEqual(preset?.s ?? {});
    }
  });

  test("a built code draws what it names", () => {
    const coder = PRESETS.find((p) => p.id === "coder")?.s ?? BASE;
    expect(avatarParts(`preset:${encode(coder)}`)).toEqual(coder);
  });

  test("anything else draws the plain head, never a prototype's or a URL's", () => {
    for (const other of [
      undefined,
      "preset:default",
      "preset:robot-7",
      "preset:constructor",
      "preset:__proto__",
      "ast_pic0000001",
      "https://evil.example/x.svg",
      `preset:${encode(BASE)}x`,
    ])
      expect(avatarParts(other)).toEqual(BASE);
  });
});

describe("the drawing", () => {
  test("a frame is an SVG of paths and nothing else, whatever the avatar key held", () => {
    const parts = avatarParts('preset:"><script>');
    for (const st of STATES) {
      const svg = svgOf(frameUrl(parts, st.k, 5, false));
      expect(svg).toStartWith('<svg xmlns="http://www.w3.org/2000/svg"');
      // Only the svg and its paths: nothing to run, fetch or embed.
      const tags = new Set([...svg.matchAll(/<\/?([a-z]+)/g)].map((m) => m[1]));
      expect([...tags].sort()).toEqual(["path", "svg"]);
      expect(svg).not.toMatch(/script|href|on[a-z]+=|url\(/i);
      // The only attribute values are colours and path data.
      for (const [, v] of svg.matchAll(/fill="([^"]*)"/g))
        expect(v).toMatch(/^#[0-9a-f]{6}$/);
      for (const [, v] of svg.matchAll(/ d="([^"]*)"/g))
        expect(v).toMatch(/^[Mhvz0-9 -]+$/);
    }
  });

  test("the POC's eight states, at 8 frames a second", () => {
    expect(STATES.map((s) => s.k)).toEqual([
      "idle",
      "listening",
      "thinking",
      "talking",
      "working",
      "done",
      "review",
      "error",
    ]);
    expect(FPS).toBe(8);
  });

  test("each state's key frame carries its own overlay, and idle carries none", () => {
    const boss = PRESETS.find((p) => p.id === "boss")?.s ?? BASE;
    const key = (st: (typeof STATES)[number]["k"]) =>
      svgOf(frameUrl(boss, st, 0, true));
    // A colour only that state's overlay paints: thought bubble, waves/speech/bang amber,
    // gear highlight, the check badge's green, the X badge's red.
    const marks: [(typeof STATES)[number]["k"], string][] = [
      ["thinking", "#f4e4c4"],
      ["listening", "#f5b748"],
      ["talking", "#f5b748"],
      ["working", "#e6eaee"],
      ["done", "#3fae5a"],
      ["review", "#f5b748"],
      ["error", "#d6463e"],
    ];
    for (const [st, colour] of marks)
      expect(key(st)).toContain(`fill="${colour}"`);
    for (const [, colour] of marks)
      expect(key("idle")).not.toContain(`fill="${colour}"`);
  });

  test("frames follow the POC's sequences: a breath every 16, dots every 3, a 24-frame hop", () => {
    const s = PRESETS[8]?.s ?? BASE;
    const at = (st: (typeof STATES)[number]["k"], f: number) =>
      frameUrl(s, st, f, false);
    expect(at("idle", 8)).not.toBe(at("idle", 0)); // breathes down a row
    expect(at("idle", 16)).toBe(at("idle", 0));
    expect(at("idle", 20)).not.toBe(at("idle", 16)); // a blink at frame 20 of 28
    expect(at("thinking", 2)).toBe(at("thinking", 0));
    expect(at("thinking", 3)).not.toBe(at("thinking", 0));
    expect(at("thinking", 12)).toBe(at("thinking", 0));
    expect(at("working", 2)).not.toBe(at("working", 0));
    expect(at("working", 4)).toBe(at("working", 0));
    expect(at("done", 24)).toBe(at("done", 0));
    expect(at("done", 3)).not.toBe(at("done", 0));
    // blocked: X eyes, then the sweat drop from frame 4
    expect(at("error", 3)).not.toContain(encodeURIComponent('fill="#a8e2ff"'));
    expect(at("error", 4)).toContain(encodeURIComponent('fill="#a8e2ff"'));
  });

  test("with reduced motion every state holds its key frame, whatever the tick", () => {
    const s = PRESETS[9]?.s ?? BASE;
    for (const st of STATES)
      for (const f of [1, 7, 13, 50])
        expect(frameUrl(s, st.k, f, true)).toBe(frameUrl(s, st.k, 0, true));
  });

  test("a different bot is a different picture", () => {
    const boss = PRESETS.find((p) => p.id === "boss")?.s ?? BASE;
    const coder = PRESETS.find((p) => p.id === "coder")?.s ?? BASE;
    expect(frameUrl(coder, "idle", 0, true)).not.toBe(
      frameUrl(boss, "idle", 0, true),
    );
  });

  test("a still can be cropped to a viewBox for the builder's close-up chips", () => {
    expect(svgOf(still(BASE, "6 14 20 10"))).toContain('viewBox="6 14 20 10"');
  });

  test("a still is cached by its look and crop, so two different asks never share a frame", () => {
    // Repeated asks are stable...
    expect(still(BASE, "6 14 20 10")).toBe(still(BASE, "6 14 20 10"));
    // ...but a cache keyed on the look alone would hand the first crop back for the second...
    expect(still(BASE, "6 14 20 10")).not.toBe(still(BASE, "6 12 20 20"));
    // ...and one keyed on the crop alone would confuse two different looks.
    expect(still(BASE)).not.toBe(still(PRESETS[9]?.s ?? BASE));
  });

  test("standalone progress badges render an SVG data URI for every non-idle state and none for idle", () => {
    expect(badgeFrameUrl("idle", 0, false)).toBeUndefined();
    expect(badgeFrameUrl("idle", 0, true)).toBeUndefined();
    for (const st of STATES) {
      if (st.k === "idle") continue;
      const key = badgeFrameUrl(st.k, 0, true);
      expect(key).toBeDefined();
      expect(svgOf(key as string)).toContain("<svg");
      // Every frame in a 24-frame cycle must stay non-empty and XSS-safe (`svg` + `path` only).
      const animated = new Set<string>();
      for (let f = 0; f < 24; f++) {
        expect(badgeFrameUrl(st.k, f, true)).toBe(key);
        const frame = badgeFrameUrl(st.k, f, false) as string;
        animated.add(frame);
        const svg = svgOf(frame);
        const tags = new Set(
          [...svg.matchAll(/<\/?([a-z]+)/g)].map((m) => m[1]),
        );
        expect([...tags].sort()).toEqual(["path", "svg"]);
        expect(svg).toContain("<path ");
        for (const [, v] of svg.matchAll(/fill="([^"]*)"/g))
          expect(v).toMatch(/^#[0-9a-f]{6}$/);
        for (const [, v] of svg.matchAll(/ d="([^"]*)"/g))
          expect(v).toMatch(/^[Mhvz0-9 -]+$/);
      }
      if (st.k !== "error") {
        expect(animated.size).toBeGreaterThan(1);
      }
    }
    // Animated progress badges advance across frames.
    expect(badgeFrameUrl("thinking", 3, false)).not.toBe(
      badgeFrameUrl("thinking", 0, false),
    );
    expect(badgeFrameUrl("working", 2, false)).not.toBe(
      badgeFrameUrl("working", 0, false),
    );
  });
});

describe("a user's avatar", () => {
  test("is a sketch preset picked by the user id: the same every time, and a key the schema accepts", () => {
    const sketches = new Set(
      PRESETS.filter((p) => p.g === "sketch").map((p) => encode(p.s)),
    );
    for (const id of ["usr_owner00001", "usr_member0001", ""]) {
      const key = userAvatar(id);
      expect(key).toBe(userAvatar(id));
      expect(sketches.has(key.slice("preset:".length))).toBe(true);
      expect(BotFields.safeParse({ name: "x", avatar: key }).success).toBe(
        true,
      );
    }
  });
});

const hexAt = (
  grid: readonly (readonly [number, number, number] | undefined)[],
  x: number,
  y: number,
) => {
  const c = grid[y * 32 + x];
  return c
    ? `#${((1 << 24) | (c[0] << 16) | (c[1] << 8) | c[2]).toString(16).slice(1)}`
    : undefined;
};

const gridSignature = (
  grid: readonly (readonly [number, number, number] | undefined)[],
) => grid.map((c) => (c ? `${c[0]},${c[1]},${c[2]}` : "")).join("|");

describe("visual regression invariants", () => {
  const robotBase: Parts = { ...BASE, robot: 1, eyec: "blue" };

  test("all 6 robot mouth options render distinct LED expressions with zero pink tongue pixels, plus animated talking EQ and red error wobble", () => {
    expect(ROBOT_MOUTHS.length).toBe(MOUTHS.length);
    for (const m of ROBOT_MOUTHS) {
      expect(m.n.toLowerCase()).not.toContain("tongue");
    }

    const mouthFrames = ROBOT_MOUTHS.map((m) =>
      gridSignature(frameGrid({ ...robotBase, mouth: m.k }, "idle", 0, true)),
    );
    expect(new Set(mouthFrames).size).toBe(ROBOT_MOUTHS.length);

    // Robots must never render pink tongue pixels (#d8545a / #ff7a82), even when legacy slot "tongue" is saved.
    for (const m of MOUTHS) {
      const svg = svgOf(
        frameUrl({ ...robotBase, mouth: m.k }, "idle", 0, true),
      );
      expect(svg).not.toContain("#d8545a");
      expect(svg).not.toContain("#ff7a82");
    }

    // Talking animates multiple distinct equalizer levels on robots.
    const eqFrames = new Set(
      [0, 1, 2, 3, 4, 5].map((f) =>
        gridSignature(frameGrid(robotBase, "talking", f, false)),
      ),
    );
    expect(eqFrames.size).toBeGreaterThanOrEqual(3);

    // Error state lights a red wobble waveform inside the LED mouth (y=20..22 design -> 23..25 final).
    const errGrid = frameGrid(robotBase, "error", 2, false);
    const mouthRed = [];
    for (let y = 23; y <= 25; y++)
      for (let x = 12; x <= 19; x++)
        if (hexAt(errGrid, x, y) === "#ff5a4d") mouthRed.push([x, y]);
    expect(mouthRed.length).toBeGreaterThanOrEqual(4);
  });

  test("all 7 robot chassis finishes map bijectively to skin slots, round-trip cleanly, and shade head/bolts/antenna distinctly", () => {
    expect(CHASSIS.map((c) => c.k).sort()).toEqual(
      SKINS.map((s) => s.k).sort(),
    );
    // Default BASE skin ("honey") maps to Steel so existing saved robots keep their classic gray look.
    expect(CHASSIS.find((c) => c.k === BASE.skin)?.n).toBe("Steel");

    const signatures = new Set<string>();
    for (const finish of CHASSIS) {
      const parts: Parts = {
        ...robotBase,
        skin: finish.k,
        antenna: 1,
      };
      const code = encode(parts);
      expect(decode(code)).toEqual(parts);

      const grid = frameGrid(parts, "idle", 0, true);
      signatures.add(gridSignature(grid));

      const svg = svgOf(frameUrl(parts, "idle", 0, true));
      // Outline, shade, base, and highlight of the selected chassis must all appear on the rendered robot.
      for (const hex of finish.c) {
        expect(svg).toContain(`fill="${hex}"`);
      }
      // Forehead interior pixel (15, 8 design -> 15, 11 final) uses the chassis base color.
      expect(hexAt(grid, 15, 11)).toBe(finish.c[2]);
      // Antenna stem left pixel (15, 3 design -> 15, 6 final) coordinates with the chassis base finish.
      expect(hexAt(grid, 15, 6)).toBe(finish.c[2]);
    }
    expect(signatures.size).toBe(CHASSIS.length);
  });

  test("all 8 robot eye styles are distinct and error X eyes stay strictly inside the dark sockets", () => {
    const eyeFrames = EYES.map((e) =>
      gridSignature(frameGrid({ ...robotBase, eyes: e.k }, "idle", 0, true)),
    );
    expect(new Set(eyeFrames).size).toBe(EYES.length);

    const errGrid = frameGrid(robotBase, "error", 2, false);
    const isSocket = (x: number, y: number) =>
      y >= 17 && y <= 20 && ((x >= 10 && x <= 13) || (x >= 18 && x <= 21));
    for (let y = 14; y <= 22; y++) {
      for (let x = 7; x <= 24; x++) {
        const h = hexAt(errGrid, x, y);
        if (h === "#ff5a4d" || h === "#d9382e") {
          expect(isSocket(x, y)).toBe(true);
        }
      }
    }
  });

  test("every hairstyle is distinct, curly afro covers the crown/forehead, and long hair is open under the chin", () => {
    const hairFrames = HAIRS.map((h) =>
      gridSignature(frameGrid({ ...BASE, hair: h.k }, "idle", 0, true)),
    );
    expect(new Set(hairFrames).size).toBe(HAIRS.length);

    // Afro must have no bare honey skin across the forehead/crown (design y=4..8 -> final y=7..11).
    const afroGrid = frameGrid(
      { ...BASE, hair: "afro", skin: "honey" },
      "idle",
      0,
      true,
    );
    const honeyColors = new Set(["#6b3522", "#d08a5c", "#eaa874", "#f9c896"]);
    for (let y = 7; y <= 11; y++) {
      for (let x = 9; x <= 22; x++) {
        expect(honeyColors.has(hexAt(afroGrid, x, y) ?? "")).toBe(false);
      }
    }

    // Long hair must leave transparent open space beneath the chin (design y=26..27 -> final y=29..30).
    const longGrid = frameGrid({ ...BASE, hair: "long" }, "idle", 0, true);
    for (let y = 29; y <= 30; y++) {
      for (let x = 12; x <= 19; x++) {
        expect(hexAt(longGrid, x, y)).toBeUndefined();
      }
    }
  });

  test("all 6 mouth expressions remain distinct with every facial hair style, and grin keeps visible teeth", () => {
    for (const b of BEARDS) {
      const signatures = MOUTHS.map((m) =>
        gridSignature(
          frameGrid(
            { ...BASE, beard: b.k, beardc: "espresso", mouth: m.k },
            "idle",
            0,
            true,
          ),
        ),
      );
      expect(new Set(signatures).size).toBe(MOUTHS.length);
      const grinSvg = svgOf(
        frameUrl(
          { ...BASE, beard: b.k, beardc: "espresso", mouth: "grin" },
          "idle",
          0,
          true,
        ),
      );
      expect(grinSvg).toContain('fill="#fff4e6"');
    }
  });

  test("eyebrows remain visible over bangs, beanies, and visors in thinking and review states", () => {
    const cases: Parts[] = [
      { ...BASE, hair: "sidepart", hairc: "black" },
      { ...BASE, hair: "crop", hat: "beanie", hatc: "navy" },
      { ...BASE, hair: "crop", hat: "visor", hatc: "yellow" },
    ];
    for (const base of cases) {
      for (const st of ["thinking", "review"] as const) {
        const withoutBrows = gridSignature(
          frameGrid({ ...base, brows: "none" }, st, 0, true),
        );
        const withBrows = gridSignature(
          frameGrid({ ...base, brows: "thick" }, st, 0, true),
        );
        expect(withBrows).not.toBe(withoutBrows);
      }
    }
  });

  test("eyewear and extras respect geometry boundaries (square glare, patch strap, monocle chain, clips/earrings)", () => {
    // Square glasses right lens glare sits on glass interior (18, 15 -> final 18, 18), not frame (17, 18).
    const sqGrid = frameGrid({ ...BASE, eyewear: "square" }, "idle", 0, true);
    expect(hexAt(sqGrid, 17, 18)).toBe("#3b2a22");
    expect(hexAt(sqGrid, 18, 18)).not.toBe("#3b2a22");

    // Eye-patch strap never pokes outside x=7..24 on robot or bald heads.
    for (const p of [
      { ...robotBase, eyewear: "patch" },
      { ...BASE, hair: "bald", eyewear: "patch" },
    ]) {
      const g = frameGrid(p, "idle", 0, true);
      expect(hexAt(g, 25, 12)).toBeUndefined(); // design (25, 9)
      expect(hexAt(g, 6, 16)).toBeUndefined(); // design (6, 13)
    }

    // Monocle chain stays inside cheek/jaw without floating pixels at design x>=24, y>=22 (final y>=25).
    const monoGrid = frameGrid(
      { ...BASE, eyewear: "monocle" },
      "idle",
      0,
      true,
    );
    for (let y = 25; y <= 28; y++) {
      for (let x = 24; x <= 26; x++) {
        expect(hexAt(monoGrid, x, y)).toBeUndefined();
      }
    }

    // Hair clips and earrings are skipped on robots; hair clip is skipped on bald heads.
    expect(
      gridSignature(
        frameGrid({ ...robotBase, starclip: 1, earring: 1 }, "idle", 0, true),
      ),
    ).toBe(gridSignature(frameGrid(robotBase, "idle", 0, true)));
    expect(
      gridSignature(
        frameGrid({ ...BASE, hair: "bald", starclip: 1 }, "idle", 0, true),
      ),
    ).toBe(
      gridSignature(frameGrid({ ...BASE, hair: "bald" }, "idle", 0, true)),
    );
  });

  test("animated frames keep full avatar height/width inside 32x32 bounds and reduced motion stays grounded on done", () => {
    const stressParts: Parts[] = [
      ...PRESETS.map((p) => p.s),
      { ...BASE, hat: "party", hatc: "pink" },
      { ...robotBase, antenna: 1 },
      { ...robotBase, hat: "straw", antenna: 1 },
      { ...BASE, hair: "afro" },
      { ...BASE, hair: "bun" },
      { ...BASE, hair: "mohawk" },
      { ...BASE, hair: "long" },
      { ...BASE, beard: "beard" },
      { ...BASE, hat: "bandana", hatc: "red" },
      { ...BASE, hat: "phones", hatc: "teal" },
    ];

    const nonEmptyCount = (
      g: readonly (readonly [number, number, number] | undefined)[],
    ) => g.filter((c) => c !== undefined).length;

    for (const p of stressParts) {
      // Reduced motion on done must not freeze mid-hop.
      expect(stateFrame("done", p, 0, true).dy).toBe(0);
      expect(stateFrame("listening", p, 0, false).shear).toBe(0);

      // Idle breathing (frame 8) must never drop pixels off the bottom edge.
      const idle0 = frameGrid(p, "idle", 0, false);
      const idle8 = frameGrid(p, "idle", 8, false);
      expect(nonEmptyCount(idle8)).toBe(nonEmptyCount(idle0));

      // Done peak hop (frame 3) has check+sparkle overlays added, so head pixels must never clip off top;
      // check that the top row never loses the avatar's own top outline when shifted.
      const done3 = frameGrid(p, "done", 3, false);
      expect(nonEmptyCount(done3)).toBeGreaterThanOrEqual(nonEmptyCount(idle0));

      // Listening lean (frame 1) must never lose pixels off the right edge (e.g. bandana knot).
      const lis1 = frameGrid(p, "listening", 1, false);
      expect(nonEmptyCount(lis1)).toBeGreaterThanOrEqual(nonEmptyCount(idle0));
    }
  });
});

describe("monster pixel avatars (pxm1)", () => {
  const sig = (g: readonly (readonly [number, number, number] | undefined)[]) =>
    g.map((c) => (c ? `${c[0]},${c[1]},${c[2]}` : ".")).join("|");

  test("all monster presets round-trip cleanly and satisfy the protocol Avatar schema", () => {
    const codes = new Set<string>();
    for (const p of MONSTER_PRESETS) {
      const code = encode(p.s);
      expect(code).toMatch(/^pxm1-[0-9a-z]{1,9}$/);
      expect(decode(code)).toEqual(p.s);
      expect(avatarParts(`preset:${code}`)).toEqual(p.s);
      expect(
        BotFields.safeParse({ name: p.n, avatar: `preset:${code}` }).success,
      ).toBe(true);
      codes.add(code);
    }
    expect(codes.size).toBe(MONSTER_PRESETS.length);
  });

  test("invalid monster codes decode to undefined", () => {
    for (const bad of ["pxm1-", "pxm1-ZZ", "pxm1-zzzzzzzzz", "pxm1--1"]) {
      expect(decode(bad)).toBeUndefined();
    }
  });

  test("every monster head, skin, horn/top, eye, mouth, and marking renders a distinct 32x32 sprite", () => {
    expect(
      new Set(
        MONSTER_HEADS.map((o) =>
          sig(frameGrid({ ...MONSTER_BASE, mhead: o.k }, "idle", 0, true)),
        ),
      ).size,
    ).toBe(MONSTER_HEADS.length);
    expect(
      new Set(
        MONSTER_SKINS.map((o) =>
          sig(frameGrid({ ...MONSTER_BASE, mskin: o.k }, "idle", 0, true)),
        ),
      ).size,
    ).toBe(MONSTER_SKINS.length);
    expect(
      new Set(
        MONSTER_TOPS.map((o) =>
          sig(frameGrid({ ...MONSTER_BASE, mtop: o.k }, "idle", 0, true)),
        ),
      ).size,
    ).toBe(MONSTER_TOPS.length);
    expect(
      new Set(
        MONSTER_EYES.map((o) =>
          sig(frameGrid({ ...MONSTER_BASE, meyes: o.k }, "idle", 0, true)),
        ),
      ).size,
    ).toBe(MONSTER_EYES.length);
    expect(
      new Set(
        MONSTER_MOUTHS.map((o) =>
          sig(frameGrid({ ...MONSTER_BASE, mmouth: o.k }, "idle", 0, true)),
        ),
      ).size,
    ).toBe(MONSTER_MOUTHS.length);
    expect(
      new Set(
        MONSTER_MARKS.map((o) =>
          sig(frameGrid({ ...MONSTER_BASE, mmark: o.k }, "idle", 0, true)),
        ),
      ).size,
    ).toBe(MONSTER_MARKS.length);
  });

  test("codes saved before the art polish still name the same monsters", () => {
    const saved = new Map<string, string>([
      ["goblin-king", "pxm1-1l2fer"],
      ["bloop-slime", "pxm1-yaw2"],
      ["chomper-brute", "pxm1-98a3qv"],
      ["stitch-imp", "pxm1-e4fbjl"],
    ]);
    for (const p of MONSTER_PRESETS) {
      expect(encode(p.s)).toBe(saved.get(p.id) ?? "");
    }
  });

  test("no crest, hat or head leaves pixels floating away from the monster", () => {
    const pieces = (g: ReturnType<typeof frameGrid>) => {
      const left = new Set(g.flatMap((c, i) => (c ? [i] : [])));
      let count = 0;
      for (const start of left) {
        count++;
        left.delete(start);
        const queue = [start];
        for (const i of queue) {
          for (const dy of [-1, 0, 1]) {
            for (const dx of [-1, 0, 1]) {
              const x = (i % 32) + dx;
              const next = i + dy * 32 + dx;
              if (x >= 0 && x < 32 && left.delete(next)) queue.push(next);
            }
          }
        }
      }
      return count;
    };
    for (const head of MONSTER_HEADS) {
      for (const top of MONSTER_TOPS) {
        for (const hat of HATS) {
          const s = { ...MONSTER_BASE, mhead: head.k, mtop: top.k, hat: hat.k };
          const label = `${head.k} ${top.k} ${hat.k}`;
          expect([label, pieces(frameGrid(s, "idle", 0, true))]).toEqual([
            label,
            1,
          ]);
        }
      }
    }
  });

  test("each mood changes a monster's face, whatever its resting mouth", () => {
    const face = (mouth: string | number, st: "idle" | "done" | "review") =>
      // Chin rows only, so badges and glances cannot make two moods look different.
      sig(
        frameGrid({ ...MONSTER_BASE, mmouth: mouth }, st, 0, true).slice(
          22 * 32,
        ),
      );
    for (const mouth of MONSTER_MOUTHS) {
      const moods = [
        face(mouth.k, "idle"),
        face(mouth.k, "done"),
        face(mouth.k, "review"),
      ];
      expect(new Set(moods).size).toBe(3);
    }
  });

  test("horns and antennae still show beside a fitted hat", () => {
    for (const top of ["horns", "antennae"]) {
      const hatted = { ...MONSTER_BASE, hat: "beanie" };
      expect(
        sig(frameGrid({ ...hatted, mtop: top }, "idle", 0, true)),
      ).not.toBe(sig(frameGrid({ ...hatted, mtop: "none" }, "idle", 0, true)));
    }
  });

  test("monster animated states stay inside 32x32 bounds and produce valid path-only SVGs", () => {
    const count = (
      g: readonly (readonly [number, number, number] | undefined)[],
    ) => g.filter((c) => c !== undefined).length;
    for (const p of MONSTER_PRESETS) {
      const idle0 = frameGrid(p.s, "idle", 0, false);
      const idle8 = frameGrid(p.s, "idle", 8, false);
      expect(count(idle8)).toBe(count(idle0));
      for (const st of STATES) {
        const svg = svgOf(frameUrl(p.s, st.k, 3, false));
        expect(svg).toStartWith('<svg xmlns="http://www.w3.org/2000/svg"');
        expect(svg).not.toMatch(/script|href|on[a-z]+=|url\(/i);
      }
    }
  });
});

describe("experimental customizable anime avatars (an1)", () => {
  test("all anime presets round-trip cleanly and satisfy the protocol Avatar schema", () => {
    const codes = new Set<string>();
    for (const p of ANIME_PRESETS) {
      const code = encode(p.s);
      expect(code).toMatch(/^an1-[0-9a-z]{1,9}$/);
      expect(decode(code)).toEqual(p.s);
      expect(avatarParts(`preset:${code}`)).toEqual(p.s);
      expect(
        BotFields.safeParse({ name: p.n, avatar: `preset:${code}` }).success,
      ).toBe(true);
      codes.add(code);
    }
    expect(codes.size).toBe(ANIME_PRESETS.length);
  });

  test("invalid anime codes decode to undefined", () => {
    for (const bad of ["an1-", "an1-ZZ", "an1-zzzzzzzzz", "an1--1"]) {
      expect(decode(bad)).toBeUndefined();
    }
  });

  test("every referenced anime part WebP asset exists on disk in public/avatars/anime", () => {
    const dir = join(import.meta.dir, "../../public/avatars/anime");
    for (const head of ANIME_HEADS) {
      for (const skin of ANIME_SKINS) {
        expect(existsSync(join(dir, `head_${head.k}_${skin.k}.webp`))).toBe(
          true,
        );
      }
    }
    for (const hair of ANIME_HAIRS) {
      for (const hairc of ANIME_HAIRC) {
        expect(
          existsSync(join(dir, `hair_front_${hair.k}_${hairc.k}.webp`)),
        ).toBe(true);
        expect(
          existsSync(join(dir, `hair_back_${hair.k}_${hairc.k}.webp`)),
        ).toBe(true);
      }
    }
    for (const eyes of ANIME_EYES) {
      if (eyes.k === "happy") {
        expect(existsSync(join(dir, "eyes_happy.webp"))).toBe(true);
      } else {
        for (const eyec of ANIME_EYEC) {
          expect(existsSync(join(dir, `eyes_${eyes.k}_${eyec.k}.webp`))).toBe(
            true,
          );
        }
      }
    }
    expect(existsSync(join(dir, "eyes_closed.webp"))).toBe(true);
    for (const mouth of ANIME_MOUTHS) {
      expect(existsSync(join(dir, `mouth_${mouth.k}.webp`))).toBe(true);
    }
    for (const acc of ANIME_ACCS) {
      if (acc.k !== "none") {
        expect(existsSync(join(dir, `acc_${acc.k}.webp`))).toBe(true);
      }
    }
  });

  test("anime frames layer smooth WebP parts and non-pixelated state badges without crispEdges", () => {
    const idleBg = animeFrameBackground(ANIME_BASE, "idle", 0, true);
    expect(idleBg).toContain('url("/avatars/anime/head_soft_peach.webp")');
    expect(idleBg).toContain(
      'url("/avatars/anime/hair_front_short_ocean.webp")',
    );
    expect(idleBg).toContain(
      'url("/avatars/anime/hair_back_short_ocean.webp")',
    );
    expect(idleBg).not.toContain("data:image/svg+xml");

    const thinkBg = animeFrameBackground(ANIME_BASE, "thinking", 0, true);
    expect(thinkBg).toContain("data:image/svg+xml,");
    expect(thinkBg).not.toContain("crispEdges");

    const talkBg = animeFrameBackground(ANIME_BASE, "talking", 1, false);
    expect(talkBg).toContain('url("/avatars/anime/mouth_open.webp")');
  });

  test("randomParts stays within the active style category and produces valid round-tripping codes", () => {
    const seeds = [0.1, 0.42, 0.77, 0.95];
    let i = 0;
    const rand = () => seeds[i++ % seeds.length] ?? 0.5;
    for (const start of [
      BASE,
      { ...BASE, robot: 1 },
      MONSTER_BASE,
      ANIME_BASE,
    ]) {
      const next = randomParts(start, rand);
      const code = encode(next);
      expect(decode(code)).toEqual(next);
      expect(
        BotFields.safeParse({ name: "rand", avatar: `preset:${code}` }).success,
      ).toBe(true);
    }
  });
});
