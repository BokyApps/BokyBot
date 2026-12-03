/** U-12: without a browser the avatar is its state's key frame, so static markup pins it. */
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { BotAvatar, createTicker } from "./BotAvatar.tsx";
import {
  avatarParts,
  BASE,
  encode,
  frameUrl,
  PRESETS,
} from "./pixel-avatar.ts";

const render = (props: Parameters<typeof BotAvatar>[0]) =>
  renderToStaticMarkup(<BotAvatar {...props} />);
const code = (id: string) => encode(PRESETS.find((p) => p.id === id)?.s ?? {});

describe("which look a key gets", () => {
  test("each default bot's key draws its own preset", () => {
    for (const id of ["boss", "coder", "researcher", "sysadmin"])
      expect(render({ avatar: `preset:${id}` })).toContain(
        `data-avatar="${code(id)}"`,
      );
  });

  test("a built code draws itself, and the marker is the re-encoded code, not the Hub's text", () => {
    const html = render({ avatar: `preset:${code("teal-mask")}` });
    expect(html).toContain(`data-avatar="${code("teal-mask")}"`);
  });

  test("an unknown key or an upload is the plain head, and the URL is never drawn", () => {
    for (const avatar of [
      "preset:robot-7",
      "ast_pic0000001",
      "https://evil.example/x.svg",
    ]) {
      const html = render({ avatar });
      expect(html).toContain(`data-avatar="${encode(BASE)}"`);
      expect(html).not.toContain("evil.example");
    }
  });
});

describe("how it is drawn", () => {
  test("it is 48px by default, pixel-crisp, and decorative: the row already names the speaker", () => {
    const html = render({ avatar: "preset:boss" });
    expect(html).toContain("size-12");
    expect(html).toContain("pixel-sprite");
    expect(html).toContain('aria-hidden="true"');
    expect(render({ avatar: "preset:boss", className: "size-24" })).toContain(
      "size-24",
    );
  });

  test("the art is a CSS background, so the element can neither run nor embed anything", () => {
    const html = render({ avatar: "preset:sysadmin", state: "thinking" });
    expect(html).toContain("background-image:url(&quot;data:image/svg+xml,");
    expect(html).not.toMatch(/<(svg|img|canvas)[\s>]/i);
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(html).not.toMatch(/\s(src|href)=/i);
  });

  test("with no browser to tick, each state draws its key frame, so a static page shows every badge", () => {
    for (const state of ["idle", "listening", "done", "error"] as const) {
      const html = render({ avatar: "preset:boss", state });
      expect(html).toContain(`data-state="${state}"`);
      const key = frameUrl(avatarParts("preset:boss"), state, 0, true);
      expect(html).toContain(key.replaceAll('"', "&quot;"));
    }
  });
});

describe("the shared ticker", () => {
  const fake = (reduced = false) => {
    const timers: (() => void)[] = [];
    let stopped = 0;
    const ticker = createTicker(
      (tick, ms) => {
        expect(ms).toBe(125); // 8 frames a second
        timers.push(tick);
        return timers.length;
      },
      () => stopped++,
      () => reduced,
    );
    return { ticker, timers, stopped: () => stopped };
  };

  test("any number of avatars share one timer, and every one of them sees each frame", () => {
    const { ticker, timers } = fake();
    const seen: number[] = [];
    for (let i = 0; i < 5; i++) ticker.subscribe(() => seen.push(i));
    expect(timers.length).toBe(1);
    timers[0]?.();
    expect(seen).toEqual([0, 1, 2, 3, 4]);
    expect(ticker.frame()).toBe(1);
  });

  test("the timer stops when the last avatar goes, and starts again with the next", () => {
    const { ticker, timers, stopped } = fake();
    const offs = [ticker.subscribe(() => {}), ticker.subscribe(() => {})];
    offs[0]?.();
    expect(stopped()).toBe(0);
    offs[1]?.();
    expect(stopped()).toBe(1);
    ticker.subscribe(() => {});
    expect(timers.length).toBe(2);
  });

  test("with reduced motion no timer starts, and the frame stays the key frame's -1", () => {
    const { ticker, timers } = fake(true);
    ticker.subscribe(() => {});
    expect(timers.length).toBe(0);
    expect(ticker.frame()).toBe(-1);
  });
});
