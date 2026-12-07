/**
 * U-12: the avatar code is Hub-stored text (INV-21), so what decodes, what doesn't, and
 * what the drawing is built from are pinned here.
 */
import { describe, expect, test } from "bun:test";
import { BotFields } from "@bokybot/protocol";
import {
  avatarParts,
  BASE,
  badgeFrameUrl,
  decode,
  encode,
  FPS,
  frameUrl,
  PRESETS,
  STATES,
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
