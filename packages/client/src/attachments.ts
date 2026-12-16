/**
 * U-23: where the client fetches an image a tool produced.
 *
 * A screenshot travels as a typed attachment: the message or trace step carries the id, and
 * the Hub holds the bytes and serves them to the session that owns them. No image is base64
 * inside a message, and none is scraped out of the (untrusted) tool text (INV-06).
 *
 * OB-47: `uploadFile` is the other direction: a file a person attaches to a chat message.
 * It posts the bytes to the Hub's own `POST /api/uploads` with the page's session cookie
 * (`credentials: "same-origin"`), and the Hub answers with the typed `Attachment` a
 * `chat.send` then names. The Hub decides the media type from the bytes; the name here is
 * only a display label.
 */
import {
  type Attachment,
  Attachment as AttachmentSchema,
  LIMITS,
} from "@bokybot/protocol";
import { HubUrlError } from "./errors.ts";
import {
  type DecodedImage,
  decodeImageBlob,
  paintOverWhite,
  paintSurfaceFactories,
} from "./image-canvas.ts";

/** The Hub's route for one attachment's bytes, relative to the Hub's own origin. */
export function attachmentPath(id: Attachment["id"]): string {
  return `/api/attachments/${id}`;
}

/**
 * The absolute URL of an attachment on the given Hub, for a client that does not run on the
 * Hub's origin (the desktop and mobile shells): the socket URL says which HTTP scheme the
 * Hub speaks, so `wss:` becomes `https:` and `ws:` becomes `http:`.
 */
export function attachmentUrl(id: Attachment["id"], hubUrl: string): string {
  let url: URL;
  try {
    url = new URL(hubUrl);
  } catch {
    throw new HubUrlError("the Hub URL is not a valid URL");
  }
  url.protocol =
    url.protocol === "wss:"
      ? "https:"
      : url.protocol === "ws:"
        ? "http:"
        : url.protocol;
  url.pathname = attachmentPath(id);
  url.search = "";
  url.hash = "";
  return url.toString();
}

/** A refused or failed upload. `status` is 0 when no HTTP answer arrived. */
export class UploadError extends Error {
  constructor(
    readonly status: number,
    /** The Hub's code (`too_large`, `signed_out`, `origin`, …), or our own. */
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "UploadError";
  }
}

export interface UploadFileOptions {
  /** Cancels the upload; the promise rejects with the abort reason. */
  signal?: AbortSignal;
  /** Bytes sent so far and the file's size, from XHR where it is available. */
  onProgress?: (sent: number, total: number) => void;
  /**
   * A Hub origin for a client that is not served by the Hub (the desktop app). Default:
   * this page's own origin, which is the only one the session cookie is sent to.
   */
  baseUrl?: string;
  /** For tests: the fetch implementation. Ignored when XHR carries progress. */
  fetch?: typeof fetch;
  /** For tests: custom JPEG re-encoder invoked when JPEG EOI repair needs re-encoding. */
  reencodeJpeg?: (bytes: Uint8Array) => Promise<Uint8Array | null>;
}

function uploadUrl(baseUrl: string | undefined, name: string): string {
  const base = (baseUrl ?? "").replace(/\/+$/, "");
  return `${base}/api/uploads?name=${encodeURIComponent(name)}`;
}

async function responseError(res: Response): Promise<UploadError> {
  let code = "upload_failed";
  try {
    const body: unknown = await res.json();
    if (
      body &&
      typeof body === "object" &&
      typeof (body as { error?: unknown }).error === "string"
    ) {
      code = (body as { error: string }).error;
    }
  } catch {
    // A body that is not JSON says nothing useful; the status is the answer.
  }
  return new UploadError(
    res.status,
    code,
    `the upload was refused (${res.status})`,
  );
}

function parseAttachment(body: unknown, status: number): Attachment {
  const parsed = AttachmentSchema.safeParse(body);
  if (!parsed.success) {
    throw new UploadError(
      status,
      "bad_response",
      "the Hub's answer is not an attachment",
    );
  }
  return parsed.data;
}

/** Upper bound for eager in-memory byte materialization before upload (covers 25 MiB cap + headroom). */
const MAX_MATERIALIZE_BYTES = 30 * 1024 * 1024;
const JPEG_REENCODE_QUALITIES = [0.92, 0.82, 0.72] as const;

/**
 * True when `bytes` begins with JPEG SOI + marker (`FF D8 FF`) yet fails the
 * Hub's full-buffer EOI check (for instance vendor/XMP trailers after `FF D9`
 * or an omitted final `FF D9` marker from a mobile screenshot editor).
 */
export function needsJpegRepair(bytes: Uint8Array): boolean {
  if (
    bytes.byteLength < 3 ||
    bytes[0] !== 0xff ||
    bytes[1] !== 0xd8 ||
    bytes[2] !== 0xff
  ) {
    return false;
  }
  let end = bytes.byteLength - 1;
  while (end >= 2 && bytes[end] === 0x00) end--;
  return !(end >= 3 && bytes[end - 1] === 0xff && bytes[end] === 0xd9);
}

/**
 * Where a JPEG's image data ends, from a walk of its marker segments and scans:
 * - `complete`: a real `EOI`; `end` is just past it (anything after is a trailer);
 * - `truncated`: at least one scan began and the data stops without `EOI`; `end` is where
 *   the usable bytes stop, so `EOI` can be appended there;
 * - `invalid`: no `SOF` and no scan carrying data before the data stops (a file of headers
 *   and zero padding is not an image), or a structure that is not JPEG.
 */
export type JpegExtent =
  | { kind: "complete"; end: number }
  | { kind: "truncated"; end: number }
  | { kind: "invalid" };

function isSofMarker(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

type JpegWalkResult =
  | { kind: "complete"; end: number }
  | { kind: "truncated"; end: number }
  | { kind: "empty" }
  | { kind: "invalid" };

function walkJpegStructure(bytes: Uint8Array): JpegWalkResult {
  const n = bytes.byteLength;
  if (n < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return { kind: "invalid" };
  }
  let sawSof = false;
  let sawSos = false;
  // Scans that carried real non-zero/stuffed entropy data (not just zeros or RST markers).
  let scansWithData = 0;
  // Data stopping at `at` is usable only once a scan carried real data (all of it before `at`).
  const stop = (at: number): JpegWalkResult =>
    sawSof && scansWithData > 0
      ? { kind: "truncated", end: at }
      : sawSof && sawSos
        ? { kind: "empty" }
        : { kind: "invalid" };
  let i = 2;
  while (i < n) {
    const segmentStart = i;
    if (bytes[i] !== 0xff) return stop(segmentStart);
    while (i < n && bytes[i] === 0xff) i++;
    if (i >= n) return stop(segmentStart);
    const marker = bytes[i++] ?? 0;
    if (marker === 0x00 || marker === 0xd8) return stop(segmentStart);
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9) {
      if (sawSof && scansWithData > 0) return { kind: "complete", end: i };
      return sawSof && sawSos ? { kind: "empty" } : { kind: "invalid" };
    }
    if (i + 2 > n) return stop(segmentStart);
    const segLen = ((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0);
    if (segLen < 2 || i + segLen > n) return stop(segmentStart);
    if (isSofMarker(marker)) {
      if (segLen < 8) return stop(segmentStart);
      const height = ((bytes[i + 3] ?? 0) << 8) | (bytes[i + 4] ?? 0);
      const width = ((bytes[i + 5] ?? 0) << 8) | (bytes[i + 6] ?? 0);
      const nf = bytes[i + 7] ?? 0;
      if (height === 0 || width === 0 || nf === 0 || segLen !== 8 + 3 * nf) {
        return stop(segmentStart);
      }
      sawSof = true;
    }
    if (marker === 0xda) {
      if (!sawSof) return { kind: "invalid" };
      if (segLen < 6) return stop(segmentStart);
      const ns = bytes[i + 2] ?? 0;
      if (ns === 0 || segLen !== 6 + 2 * ns) return stop(segmentStart);
    }
    i += segLen;
    if (marker !== 0xda) continue;
    sawSos = true;
    // Entropy-coded data: `FF 00` is a stuffed literal `0xFF`, `FF D0..D7` a restart, `FF` runs fill.
    // Trailing `0x00` bytes inside a scan may be legitimate Huffman bits (e.g. `40 00 00`), so
    // they are preserved verbatim when appending `EOI`; only scans with zero non-zero/stuffed
    // entropy bytes are rejected as empty.
    let scanHasData = false;
    for (;;) {
      if (i >= n) {
        return scanHasData ? { kind: "truncated", end: n } : stop(segmentStart);
      }
      const b = bytes[i] ?? 0;
      if (b !== 0xff) {
        if (b !== 0x00) scanHasData = true;
        i++;
        continue;
      }
      const ffStart = i;
      let j = i + 1;
      while (j < n && bytes[j] === 0xff) j++;
      if (j >= n) {
        return scanHasData
          ? { kind: "truncated", end: ffStart }
          : stop(segmentStart);
      }
      const next = bytes[j] ?? 0;
      if (next === 0x00) {
        scanHasData = true;
        i = j + 1;
        continue;
      }
      if (next >= 0xd0 && next <= 0xd7) {
        i = j + 1;
        continue;
      }
      if (scanHasData) scansWithData++;
      if (next === 0xd9) {
        return scansWithData > 0
          ? { kind: "complete", end: j + 1 }
          : { kind: "empty" };
      }
      i = j - 1;
      break;
    }
  }
  return stop(n);
}

/** Walks `bytes` as a JPEG to find where its image data ends (see `JpegExtent`). */
export function jpegExtent(bytes: Uint8Array): JpegExtent {
  const walked = walkJpegStructure(bytes);
  return walked.kind === "empty" ? { kind: "invalid" } : walked;
}

/**
 * Repairs a JPEG's ending without touching its image data: cuts anything after `EOI`
 * (vendor, XMP or motion-photo trailers, `0x00` padding), or, for a JPEG whose last scan
 * simply stops (Xiaomi/HyperOS `*-edit.jpg` screenshots omit `FF D9`), appends `FF D9` while
 * preserving every byte of the entropy scan. `null` when the bytes are not a JPEG with at
 * least one scan that carries real entropy data.
 */
export function repairJpegLossless(bytes: Uint8Array): Uint8Array | null {
  const extent = jpegExtent(bytes);
  if (extent.kind === "invalid") return null;
  if (extent.kind === "complete") return bytes.slice(0, extent.end);
  const out = new Uint8Array(extent.end + 2);
  out.set(bytes.subarray(0, extent.end));
  out[extent.end] = 0xff;
  out[extent.end + 1] = 0xd9;
  return out;
}

function isCleanJpeg(
  bytes: Uint8Array | null | undefined,
): bytes is Uint8Array {
  return (
    !!bytes &&
    bytes.byteLength >= 4 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff &&
    !needsJpegRepair(bytes)
  );
}

/**
 * The last resort, for a JPEG whose structure `repairJpegLossless` could not follow (or a
 * lossless-repaired JPEG that exceeded the Hub's image cap by a few bytes): decode it, draw
 * it onto a transparent canvas, and re-encode only when the draw provably covered every
 * pixel. A draw that painted nothing (or part) is refused, never encoded as a blank white
 * image. Retries `OffscreenCanvas` if DOM `<canvas>` encoding returns `null`.
 */
async function reencodeJpegInBrowser(
  bytes: Uint8Array,
): Promise<Uint8Array | null> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: "image/jpeg" });
  let decoded: DecodedImage;
  try {
    decoded = await decodeImageBlob(blob);
  } catch {
    return null;
  }
  let fallback: Uint8Array | null = null;
  try {
    for (const makeSurface of paintSurfaceFactories(
      decoded.width,
      decoded.height,
    )) {
      const surface = makeSurface();
      if (!surface) continue;
      try {
        paintOverWhite(surface, decoded.source, "full");
        for (const quality of JPEG_REENCODE_QUALITIES) {
          const out = await surface.toBlob("image/jpeg", quality);
          if (!out || out.size === 0) continue;
          const outBytes = new Uint8Array(await out.arrayBuffer());
          if (!isCleanJpeg(outBytes)) continue;
          if (outBytes.byteLength <= LIMITS.attachmentBytes) return outBytes;
          fallback ??= outBytes;
        }
      } catch {
        // An unpainted draw or encoder failure on this surface must not emit a blank JPEG.
      } finally {
        surface.release();
      }
    }
    return fallback;
  } finally {
    decoded.release();
  }
}

/**
 * Makes a JPEG upload pass the Hub's end-marker check without changing its pixels when it
 * can: trailers after `FF D9` are cut and a missing `FF D9` is appended (`repairJpegLossless`).
 * Only a JPEG whose structure cannot be followed (or whose lossless repair slightly exceeds
 * the Hub's image cap) is re-encoded, and only from a draw that provably painted. Known-empty
 * scans (headers followed only by zeros/restarts) and unrepairable inputs return `buf`
 * unchanged so the Hub refuses them rather than storing a blank or flat gray image.
 */
export async function normalizeJpegArrayBuffer(
  buf: ArrayBuffer,
  reencode?: (bytes: Uint8Array) => Promise<Uint8Array | null>,
): Promise<ArrayBuffer> {
  const bytes = new Uint8Array(buf);
  if (!needsJpegRepair(bytes)) return buf;
  const walked = walkJpegStructure(bytes);
  if (walked.kind === "empty") return buf;
  const lossless =
    walked.kind === "complete"
      ? bytes.slice(0, walked.end)
      : walked.kind === "truncated"
        ? (() => {
            const out = new Uint8Array(walked.end + 2);
            out.set(bytes.subarray(0, walked.end));
            out[walked.end] = 0xff;
            out[walked.end + 1] = 0xd9;
            return out;
          })()
        : null;
  if (isCleanJpeg(lossless)) {
    if (lossless.byteLength <= LIMITS.attachmentBytes) {
      return lossless.slice().buffer;
    }
    // Appending EOI pushed a right-at-the-cap JPEG over the Hub's image limit: re-encode
    // from the clean EOI-terminated bytes so it fits under the cap.
    try {
      const shrunk = await (reencode ?? reencodeJpegInBrowser)(lossless);
      if (isCleanJpeg(shrunk) && shrunk.byteLength <= LIMITS.attachmentBytes) {
        return shrunk.slice().buffer;
      }
    } catch {
      // Fall through to the lossless bytes below.
    }
    return lossless.slice().buffer;
  }
  try {
    const repaired = await (reencode ?? reencodeJpegInBrowser)(bytes);
    if (isCleanJpeg(repaired)) return repaired.slice().buffer;
  } catch {
    // Graceful fallback to original buffer.
  }
  return buf;
}

/**
 * Reads a `Blob` or `File` into a detached in-memory `ArrayBuffer`.
 *
 * Mobile Chromium/WebView file pickers can return `File` objects backed by transient
 * `content://` URIs that fail `XMLHttpRequest.send(file)` with `ERR_UPLOAD_FILE_CHANGED`.
 */
export async function readBlobBytes(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === "function") {
    return await blob.arrayBuffer();
  }
  if (typeof FileReader === "undefined") {
    throw new Error("cannot read file bytes");
  }
  return await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (
        reader.result instanceof ArrayBuffer ||
        Object.prototype.toString.call(reader.result) === "[object ArrayBuffer]"
      ) {
        resolve(reader.result as ArrayBuffer);
      } else {
        reject(new Error("file read did not return an ArrayBuffer"));
      }
    };
    reader.onerror = () => {
      reject(reader.error ?? new Error("file read failed"));
    };
    reader.onabort = () => {
      reject(new Error("file read aborted"));
    };
    reader.readAsArrayBuffer(blob);
  });
}

async function uploadViaFetch(
  fetchImpl: typeof fetch,
  url: string,
  body: Blob | ArrayBuffer,
  signal: AbortSignal | undefined,
): Promise<Attachment> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      body,
      credentials: "same-origin",
      ...(signal ? { signal } : {}),
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new UploadError(
      0,
      "disconnected",
      "the upload did not reach the Hub",
    );
  }
  if (!res.ok) throw await responseError(res);
  let bodyJson: unknown;
  try {
    bodyJson = await res.json();
  } catch {
    throw new UploadError(
      res.status,
      "bad_response",
      "the Hub's answer is not JSON",
    );
  }
  return parseAttachment(bodyJson, res.status);
}

async function materializeUploadPayload(
  file: Blob,
  signal: AbortSignal | undefined,
  reencodeJpeg?: (bytes: Uint8Array) => Promise<Uint8Array | null>,
): Promise<Blob | ArrayBuffer> {
  if (file.size > MAX_MATERIALIZE_BYTES) return file;
  let bytes: ArrayBuffer;
  try {
    bytes = await readBlobBytes(file);
  } catch {
    if (signal?.aborted) {
      throw new UploadError(0, "aborted", "the upload was cancelled");
    }
    throw new UploadError(0, "unreadable", "couldn't read the selected file");
  }
  if (signal?.aborted) {
    throw new UploadError(0, "aborted", "the upload was cancelled");
  }
  return await normalizeJpegArrayBuffer(bytes, reencodeJpeg);
}

/**
 * OB-47: posts one file's raw bytes and resolves with the Hub's `Attachment`. The session
 * cookie goes with it (`same-origin`): a Hub page, the mobile WebView and the desktop app's
 * Hub origin all use the same cookie, never a token in a URL.
 */
export async function uploadFile(
  file: Blob,
  name: string,
  options: UploadFileOptions = {},
): Promise<Attachment> {
  const url = uploadUrl(options.baseUrl, name);
  const signal = options.signal;
  const xhrAvailable =
    options.fetch === undefined && typeof XMLHttpRequest !== "undefined";
  if (options.onProgress && xhrAvailable) {
    if (signal?.aborted) {
      throw new UploadError(0, "aborted", "the upload was cancelled");
    }
    const payload = await materializeUploadPayload(
      file,
      signal,
      options.reencodeJpeg,
    );
    if (signal?.aborted) {
      throw new UploadError(0, "aborted", "the upload was cancelled");
    }
    let xhrErrored = false;
    try {
      return await new Promise<Attachment>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("POST", url);
        xhr.withCredentials = true;
        xhr.responseType = "text";
        const onAbort = () => {
          cleanup();
          xhr.abort();
          reject(new UploadError(0, "aborted", "the upload was cancelled"));
        };
        const cleanup = () => {
          signal?.removeEventListener("abort", onAbort);
        };
        if (signal) {
          if (signal.aborted) {
            reject(new UploadError(0, "aborted", "the upload was cancelled"));
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        }
        if (xhr.upload) {
          xhr.upload.onprogress = (event) => {
            if (event.lengthComputable)
              options.onProgress?.(event.loaded, event.total);
          };
        }
        xhr.onerror = () => {
          cleanup();
          xhrErrored = true;
          reject(
            new UploadError(
              0,
              "disconnected",
              "the upload did not reach the Hub",
            ),
          );
        };
        xhr.onabort = () => {
          cleanup();
          reject(new UploadError(0, "aborted", "the upload was cancelled"));
        };
        xhr.onload = () => {
          cleanup();
          let body: unknown;
          try {
            body = JSON.parse(xhr.responseText);
          } catch {
            body = undefined;
          }
          if (xhr.status < 200 || xhr.status >= 300) {
            const code =
              body &&
              typeof body === "object" &&
              typeof (body as { error?: unknown }).error === "string"
                ? (body as { error: string }).error
                : "upload_failed";
            reject(
              new UploadError(
                xhr.status,
                code,
                `the upload was refused (${xhr.status})`,
              ),
            );
            return;
          }
          try {
            resolve(parseAttachment(body, xhr.status));
          } catch (e) {
            reject(e);
          }
        };
        try {
          xhr.send(payload);
        } catch {
          cleanup();
          xhrErrored = true;
          reject(
            new UploadError(
              0,
              "disconnected",
              "the upload did not reach the Hub",
            ),
          );
        }
      });
    } catch (err) {
      if (xhrErrored && !signal?.aborted && typeof fetch === "function") {
        return await uploadViaFetch(fetch, url, payload, signal);
      }
      throw err;
    }
  }

  const payload =
    !signal?.aborted &&
    (options.fetch === undefined || options.reencodeJpeg !== undefined)
      ? await materializeUploadPayload(file, signal, options.reencodeJpeg)
      : file;
  return await uploadViaFetch(options.fetch ?? fetch, url, payload, signal);
}
