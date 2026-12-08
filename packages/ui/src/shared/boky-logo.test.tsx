import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { Conversation } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { createUiServer } from "../../../hub/src/static.ts";
import { BOTS_COLUMN, ChatView } from "../chat/ChatView.tsx";
import { WizardPage } from "../onboarding/OnboardingWizard.tsx";
import { AuthScreen } from "../settings/AuthScreen.tsx";
import { authApi } from "../settings/auth-api.ts";
import { ShellFrame } from "../shell/ShellFrame.tsx";
import { BOSS_LOGO_VIEWBOX, BokyLogo, bossLogoImageUrl } from "./BokyLogo.tsx";

withDom();

afterEach(() => {
  rtl.cleanup();
  window.localStorage.clear();
});

const UI_DIR = join(import.meta.dir, "../..");
const PUBLIC_DIR = join(UI_DIR, "public");

interface PngInfo {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  idat: Uint8Array;
  chunkTypes: string[];
}

function parsePng(bytes: Uint8Array): PngInfo {
  expect([...bytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatParts: Uint8Array[] = [];
  const chunkTypes: string[] = [];

  while (offset < bytes.byteLength) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(
      bytes[offset + 4] ?? 0,
      bytes[offset + 5] ?? 0,
      bytes[offset + 6] ?? 0,
      bytes[offset + 7] ?? 0,
    );
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    chunkTypes.push(type);
    if (type === "IHDR") {
      expect(length).toBe(13);
      width = view.getUint32(offset + 8, false);
      height = view.getUint32(offset + 12, false);
      bitDepth = bytes[offset + 16] ?? 0;
      colorType = bytes[offset + 17] ?? 0;
    } else if (type === "IDAT") {
      idatParts.push(data);
    }
    offset += 12 + length;
  }

  expect(chunkTypes[0]).toBe("IHDR");
  expect(chunkTypes.at(-1)).toBe("IEND");

  const idatLength = idatParts.reduce((sum, part) => sum + part.length, 0);
  const idat = new Uint8Array(idatLength);
  let pos = 0;
  for (const part of idatParts) {
    idat.set(part, pos);
    pos += part.length;
  }
  return { width, height, bitDepth, colorType, idat, chunkTypes };
}

describe("BokyLogo component", () => {
  test("renders decorative Boss-face mark by default without inline <svg> or <img>", () => {
    const html = renderToStaticMarkup(<BokyLogo />);
    expect(html).toContain('data-boky-logo="boss"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain('role="img"');
    expect(html).not.toContain("aria-label=");
    expect(html).toContain("pixel-sprite");
    expect(html).toContain("bg-[#5b5bd6]");
    expect(html).toContain("background-image:url(&quot;data:image/svg+xml,");
    expect(html).not.toMatch(/<(svg|img|canvas)[\s>]/i);
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(html).not.toMatch(/\ssrc=/i);

    const svg = decodeURIComponent(
      bossLogoImageUrl()
        .replace(/^url\("data:image\/svg\+xml,/, "")
        .replace(/"\)$/, ""),
    );
    expect(BOSS_LOGO_VIEWBOX).toBe("2 2 28 28");
    expect(svg).toContain('viewBox="2 2 28 28"');
    expect(svg).toContain('shape-rendering="crispEdges"');
    expect(svg).toContain('fill="#f0b93a"');
    expect(svg).toContain('fill="#ad724c"');
    const tags = new Set([...svg.matchAll(/<\/?([a-z]+)/g)].map((m) => m[1]));
    expect([...tags].sort()).toEqual(["path", "svg"]);
  });

  test("renders accessible brand mark when label is provided", () => {
    const html = renderToStaticMarkup(<BokyLogo label="BokyBot" />);
    expect(html).toContain('data-boky-logo="boss"');
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="BokyBot"');
    expect(html).toContain('title="BokyBot"');
    expect(html).not.toContain('aria-hidden="true"');
  });
});

describe("index.html and repo-bundled brand assets", () => {
  test("index.html links all favicons, apple-touch-icon, manifest, and theme-color", () => {
    const html = readFileSync(join(UI_DIR, "index.html"), "utf8");
    expect(html).toContain('<meta name="theme-color"');
    expect(html).toContain('href="/favicon.ico"');
    expect(html).toContain('href="/favicon-32x32.png"');
    expect(html).toContain('href="/favicon.svg"');
    expect(html).toContain('href="/apple-touch-icon.png"');
    expect(html).toContain('href="/manifest.webmanifest"');
  });

  test("favicon.svg is crisp, inert, and contains Boss's pixel art on the brand tile", () => {
    const svg = readFileSync(join(PUBLIC_DIR, "favicon.svg"), "utf8");
    expect(svg).toStartWith('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain('viewBox="0 0 28 28"');
    expect(svg).toContain('shape-rendering="crispEdges"');
    expect(svg).toContain("<title>BokyBot</title>");
    expect(svg).toContain('fill="#5b5bd6"');
    expect(svg).toContain('fill="#f0b93a"');
    expect(svg).toContain('fill="#ad724c"');
    const tags = new Set([...svg.matchAll(/<\/?([a-z]+)/g)].map((m) => m[1]));
    expect([...tags].sort()).toEqual(["path", "rect", "svg", "title"]);
    expect(svg).not.toMatch(/script|href|on[a-z]+=|url\(/i);
  });

  test("generated PNGs and multi-size ICO have valid headers and expected dimensions", () => {
    for (const [name, expectedSize] of [
      ["favicon-32x32.png", 32],
      ["apple-touch-icon.png", 180],
      ["icon-192.png", 192],
      ["icon-512.png", 512],
    ] as const) {
      const bytes = readFileSync(join(PUBLIC_DIR, name));
      const png = parsePng(bytes);
      expect(png.width).toBe(expectedSize);
      expect(png.height).toBe(expectedSize);
      expect(png.bitDepth).toBe(8);
      expect(png.colorType).toBe(6);

      if (name === "apple-touch-icon.png") {
        const raw = inflateSync(png.idat);
        // Row 0 filter byte (0) followed by top-left pixel RGBA (#5b5bd6 opaque).
        expect([raw[1], raw[2], raw[3], raw[4]]).toEqual([
          0x5b, 0x5b, 0xd6, 0xff,
        ]);
        // Every pixel on apple-touch-icon.png must be opaque (no transparent corners on iOS).
        const stride = expectedSize * 4 + 1;
        for (let y = 0; y < expectedSize; y++) {
          for (let x = 0; x < expectedSize; x++) {
            expect(raw[y * stride + 1 + x * 4 + 3]).toBe(255);
          }
        }
      }
    }

    const ico = readFileSync(join(PUBLIC_DIR, "favicon.ico"));
    const icoView = new DataView(ico.buffer, ico.byteOffset, ico.byteLength);
    expect(icoView.getUint16(0, true)).toBe(0);
    expect(icoView.getUint16(2, true)).toBe(1);
    expect(icoView.getUint16(4, true)).toBe(3);

    const sizes: number[] = [];
    for (let i = 0; i < 3; i++) {
      const entryOffset = 6 + i * 16;
      const width = ico[entryOffset] ?? 0;
      const height = ico[entryOffset + 1] ?? 0;
      const byteSize = icoView.getUint32(entryOffset + 8, true);
      const dataOffset = icoView.getUint32(entryOffset + 12, true);
      expect(width).toBe(height);
      sizes.push(width);
      const framePng = parsePng(
        ico.subarray(dataOffset, dataOffset + byteSize),
      );
      expect(framePng.width).toBe(width);
      expect(framePng.height).toBe(height);
    }
    expect(sizes).toEqual([16, 32, 48]);
  });

  test("manifest.webmanifest is valid and points to the PWA icons", () => {
    const manifest = JSON.parse(
      readFileSync(join(PUBLIC_DIR, "manifest.webmanifest"), "utf8"),
    ) as {
      name: string;
      short_name: string;
      start_url: string;
      display: string;
      background_color: string;
      theme_color: string;
      icons: { src: string; sizes: string; type: string; purpose?: string }[];
    };
    expect(manifest.name).toBe("BokyBot");
    expect(manifest.short_name).toBe("BokyBot");
    expect(manifest.start_url).toBe("/");
    expect(manifest.display).toBe("standalone");
    expect(manifest.background_color).toBe("#fafaf9");
    expect(manifest.theme_color).toBe("#5b5bd6");
    expect(manifest.icons).toEqual([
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
    ]);
  });

  test("Hub static server serves all brand assets with exact MIME types and no SPA fallback", async () => {
    const server = createUiServer(PUBLIC_DIR);
    const expected: readonly [string, string][] = [
      ["/favicon.svg", "image/svg+xml"],
      ["/favicon-32x32.png", "image/png"],
      ["/favicon.ico", "image/x-icon"],
      ["/apple-touch-icon.png", "image/png"],
      ["/icon-192.png", "image/png"],
      ["/icon-512.png", "image/png"],
      ["/manifest.webmanifest", "application/manifest+json; charset=utf-8"],
    ];
    for (const [path, mime] of expected) {
      const res = await server.serve(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("content-type"), path).toBe(mime);
      expect(res.headers.get("cache-control"), path).toBe("no-cache");
      if (path === "/favicon.svg") {
        expect(res.headers.get("content-security-policy")).toContain("sandbox");
      }
    }
  });
});

describe("BokyLogo UI placement", () => {
  const main: Conversation = { ...f.conversation, kind: "main" };

  test("ShellFrame mobile header renders decorative Boss logo beside BokyBot", () => {
    const view = rtl.render(
      <ShellFrame
        tab="chats"
        fills
        off={new Set()}
        body={<div>Body</div>}
        settingsOpen={false}
        onCloseSettings={() => {}}
      />,
    );
    const header = view.container.querySelector("header");
    expect(header).toBeTruthy();
    const logo = header?.querySelector('[data-boky-logo="boss"]');
    expect(logo).toBeTruthy();
    expect(logo?.getAttribute("aria-hidden")).toBe("true");
    expect(header?.textContent).toContain("BokyBot");
  });

  test("AuthScreen shows Boss logo mark across signin, setup, and invite modes", () => {
    const api = authApi({
      fetch: async () => new Response("{}", { status: 500 }),
    });
    for (const [mode, heading] of [
      ["signin", "Sign in to BokyBot"],
      ["setup", "Create your admin account"],
      ["invite", "Join this Hub"],
    ] as const) {
      const html = renderToStaticMarkup(
        <AuthScreen api={api} mode={mode} onSignedIn={() => {}} />,
      );
      expect(html).toContain('data-boky-logo="boss"');
      expect(html).toContain(heading);
    }
  });

  test("WizardPage shows Boss logo mark beside Set up BokyBot", () => {
    const html = renderToStaticMarkup(
      <WizardPage step="passkey">
        <div>Step body</div>
      </WizardPage>,
    );
    expect(html).toContain('data-boky-logo="boss"');
    expect(html).toContain("Set up BokyBot");
  });

  test("ChatView desktop sidebar renders logo + BokyBot when expanded and accessible logo mark when collapsed to rail", () => {
    const expanded = rtl.render(
      <ChatView
        conversations={[main]}
        selected={main}
        messages={[]}
        bots={[f.boss]}
        activeBotId={f.boss.id}
        clock={() => f.conversation.updatedAt}
        initialBotsWidth={BOTS_COLUMN.default}
        onSelect={() => {}}
        onSelectBot={() => {}}
        onSend={async () => {}}
      />,
    );
    const expandedBrand = rtl
      .within(expanded.container)
      .getByTestId("sidebar-brand");
    const expandedLogo = expandedBrand.querySelector('[data-boky-logo="boss"]');
    expect(expandedLogo?.getAttribute("aria-hidden")).toBe("true");
    expect(expandedBrand.textContent).toContain("BokyBot");
    expanded.unmount();

    const collapsed = rtl.render(
      <ChatView
        conversations={[main]}
        selected={main}
        messages={[]}
        bots={[f.boss]}
        activeBotId={f.boss.id}
        clock={() => f.conversation.updatedAt}
        initialBotsWidth={BOTS_COLUMN.rail}
        onSelect={() => {}}
        onSelectBot={() => {}}
        onSend={async () => {}}
      />,
    );
    const collapsedBrand = rtl
      .within(collapsed.container)
      .getByTestId("sidebar-brand");
    const collapsedLogo = collapsedBrand.querySelector(
      '[data-boky-logo="boss"]',
    );
    expect(collapsedLogo?.getAttribute("role")).toBe("img");
    expect(collapsedLogo?.getAttribute("aria-label")).toBe("BokyBot");
    expect(collapsedLogo?.getAttribute("aria-hidden")).toBeNull();
    expect(collapsedBrand.textContent).toBe("");
  });
});
