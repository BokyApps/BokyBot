import { describe, expect, test } from "bun:test";
import {
  MAX_QR_DATA_URL_CHARS,
  MAX_QR_INPUT_CHARS,
  renderQrSvg,
  renderQrSvgDataUrl,
} from "./qr.ts";

describe("qr helper", () => {
  test("renders valid standalone SVG markup", () => {
    const svg = renderQrSvg("2@fake-whatsapp-qr-payload");
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain("</svg>");
    expect(svg).toContain("viewBox=");
    expect(svg).not.toContain("<script");
    expect(svg).not.toContain("fake-whatsapp-qr-payload");
  });

  test("renders safe base64 SVG data URL under protocol size cap", () => {
    const url = renderQrSvgDataUrl("https://example.com/pair?ref=12345");
    expect(url.startsWith("data:image/svg+xml;base64,")).toBe(true);
    expect(url.length).toBeLessThanOrEqual(MAX_QR_DATA_URL_CHARS);
    const decoded = Buffer.from(
      url.slice("data:image/svg+xml;base64,".length),
      "base64",
    ).toString("utf8");
    expect(decoded.startsWith("<svg")).toBe(true);
    expect(decoded).toContain("</svg>");
  });

  test("sanitizes invalid color options instead of injecting attributes", () => {
    const svg = renderQrSvg("safe", {
      blackColor: '" onclick="alert(1)',
      whiteColor: "javascript:bad",
    });
    expect(svg).not.toContain("onclick");
    expect(svg).not.toContain("javascript:");
    expect(svg).toContain("#000000");
    expect(svg).toContain("#ffffff");
  });

  test("rejects empty and oversized payloads", () => {
    expect(() => renderQrSvg("")).toThrow(/non-empty/);
    expect(() => renderQrSvg("a".repeat(MAX_QR_INPUT_CHARS + 1))).toThrow(
      /maximum length/,
    );
  });
});
