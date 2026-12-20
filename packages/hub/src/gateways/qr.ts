import { type QrCodeGenerateSvgOptions, renderSVG } from "uqr";

/** Maximum raw QR payload accepted for SVG rendering (bytes/chars). */
export const MAX_QR_INPUT_CHARS = 2_048;

/** Maximum size of the returned SVG data URL (matches protocol GatewayQrResult). */
export const MAX_QR_DATA_URL_CHARS = 32_768;

export interface RenderQrOptions {
  /** Error correction level. Defaults to "M". */
  ecc?: "L" | "M" | "Q" | "H";
  /** Quiet-zone border modules around the matrix. Defaults to 2. */
  border?: number;
  /** Pixel width/height per module in SVG viewBox coordinates. Defaults to 6. */
  pixelSize?: number;
  /** Background color. Defaults to "#ffffff". */
  whiteColor?: string;
  /** Foreground module color. Defaults to "#000000". */
  blackColor?: string;
}

const DEFAULT_QR_OPTIONS: Required<RenderQrOptions> = {
  ecc: "M",
  border: 2,
  pixelSize: 6,
  whiteColor: "#ffffff",
  blackColor: "#000000",
};

function validateQrInput(text: string): string {
  if (typeof text !== "string" || text.length === 0) {
    throw new Error("QR payload must be a non-empty string");
  }
  if (text.length > MAX_QR_INPUT_CHARS) {
    throw new Error(
      `QR payload exceeds maximum length of ${MAX_QR_INPUT_CHARS} characters`,
    );
  }
  return text;
}

function normalizeColor(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  const trimmed = value.trim();
  if (/^#[0-9a-fA-F]{3,8}$/.test(trimmed)) return trimmed;
  if (/^[a-zA-Z]{3,20}$/.test(trimmed)) return trimmed;
  return fallback;
}

/**
 * Renders raw QR text as a standalone SVG string using `uqr` (MIT, zero deps).
 * Pure and safe for embedding inside an `<img>` data URL; never interpolates
 * raw input text into SVG markup.
 */
export function renderQrSvg(
  text: string,
  options: RenderQrOptions = {},
): string {
  const payload = validateQrInput(text);
  const border = Math.min(
    8,
    Math.max(0, Math.floor(options.border ?? DEFAULT_QR_OPTIONS.border)),
  );
  const pixelSize = Math.min(
    24,
    Math.max(1, Math.floor(options.pixelSize ?? DEFAULT_QR_OPTIONS.pixelSize)),
  );
  const svgOptions: QrCodeGenerateSvgOptions = {
    ecc: options.ecc ?? DEFAULT_QR_OPTIONS.ecc,
    border,
    pixelSize,
    whiteColor: normalizeColor(
      options.whiteColor,
      DEFAULT_QR_OPTIONS.whiteColor,
    ),
    blackColor: normalizeColor(
      options.blackColor,
      DEFAULT_QR_OPTIONS.blackColor,
    ),
  };
  return renderSVG(payload, svgOptions);
}

/** Encodes an SVG string as a base64 `data:image/svg+xml;base64,...` URL bounded by {@link MAX_QR_DATA_URL_CHARS}. */
export function svgToQrDataUrl(svg: string): string {
  const dataUrl = `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
  if (dataUrl.length > MAX_QR_DATA_URL_CHARS) {
    throw new Error(
      `Rendered QR SVG data URL exceeds ${MAX_QR_DATA_URL_CHARS} characters`,
    );
  }
  return dataUrl;
}

/**
 * Renders raw QR text as a base64-encoded `data:image/svg+xml;base64,...` URL
 * bounded by {@link MAX_QR_DATA_URL_CHARS}.
 */
export function renderQrSvgDataUrl(
  text: string,
  options: RenderQrOptions = {},
): string {
  return svgToQrDataUrl(renderQrSvg(text, options));
}
