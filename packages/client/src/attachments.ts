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

function trimJpegTrailingMetadata(bytes: Uint8Array): Uint8Array | null {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null;
  }
  let i = 2;
  let sawSof = false;
  let sawSos = false;
  while (i < bytes.byteLength) {
    if (bytes[i] !== 0xff) return null;
    while (i < bytes.byteLength && bytes[i] === 0xff) i++;
    if (i >= bytes.byteLength) return null;
    const marker = bytes[i++] ?? 0;
    if (marker === 0x00) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd8) return null;
    if (marker === 0xd9) {
      return sawSof && sawSos ? bytes.subarray(0, i) : null;
    }
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      sawSof = true;
    }
    if (i + 2 > bytes.byteLength) return null;
    const segLen = ((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0);
    if (segLen < 2 || i + segLen > bytes.byteLength) return null;
    i += segLen;
    if (marker === 0xda) {
      sawSos = true;
      while (i < bytes.byteLength) {
        if (bytes[i] !== 0xff) {
          i++;
          continue;
        }
        let j = i + 1;
        while (j < bytes.byteLength && bytes[j] === 0xff) j++;
        if (j >= bytes.byteLength) return null;
        const next = bytes[j] ?? 0;
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          i = j + 1;
          continue;
        }
        if (next === 0xd9) {
          return sawSof ? bytes.subarray(0, j + 1) : null;
        }
        i = j - 1;
        break;
      }
    }
  }
  return null;
}

async function encodeCanvasJpeg(
  source: CanvasImageSource,
  width: number,
  height: number,
): Promise<Uint8Array | null> {
  if (width <= 0 || height <= 0) return null;
  let fallback: Uint8Array | null = null;
  if (typeof OffscreenCanvas === "function") {
    try {
      const offscreen = new OffscreenCanvas(width, height);
      const ctx = offscreen.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(source, 0, 0, width, height);
        for (const quality of JPEG_REENCODE_QUALITIES) {
          const outBlob = await offscreen.convertToBlob({
            type: "image/jpeg",
            quality,
          });
          if (outBlob.size === 0) continue;
          const outBytes = new Uint8Array(await outBlob.arrayBuffer());
          if (
            outBytes.byteLength >= 4 &&
            outBytes[0] === 0xff &&
            outBytes[1] === 0xd8 &&
            outBytes[2] === 0xff &&
            !needsJpegRepair(outBytes)
          ) {
            if (outBytes.byteLength <= LIMITS.attachmentBytes) return outBytes;
            fallback ??= outBytes;
          }
        }
      }
    } catch {
      // Fall back to DOM canvas below.
    }
  }
  if (typeof document === "undefined") return fallback;
  const canvas = document.createElement("canvas");
  try {
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return fallback;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(source, 0, 0, width, height);
    for (const quality of JPEG_REENCODE_QUALITIES) {
      const outBlob = await new Promise<Blob | null>((resolve) => {
        try {
          canvas.toBlob((b) => resolve(b), "image/jpeg", quality);
        } catch {
          resolve(null);
        }
      });
      if (!outBlob || outBlob.size === 0) continue;
      const outBytes = new Uint8Array(await outBlob.arrayBuffer());
      if (
        outBytes.byteLength >= 4 &&
        outBytes[0] === 0xff &&
        outBytes[1] === 0xd8 &&
        outBytes[2] === 0xff &&
        !needsJpegRepair(outBytes)
      ) {
        if (outBytes.byteLength <= LIMITS.attachmentBytes) return outBytes;
        fallback ??= outBytes;
      }
    }
    return fallback;
  } catch {
    return fallback;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

async function reencodeJpegInBrowser(
  bytes: Uint8Array,
): Promise<Uint8Array | null> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: "image/jpeg" });
  if (typeof createImageBitmap === "function") {
    let bitmap: ImageBitmap | undefined;
    try {
      bitmap = await createImageBitmap(blob);
      return await encodeCanvasJpeg(bitmap, bitmap.width, bitmap.height);
    } catch {
      // Fall back to HTMLImageElement below when createImageBitmap fails.
    } finally {
      bitmap?.close();
    }
  }
  if (
    typeof Image !== "function" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return null;
  }
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("image load failed"));
      el.src = objectUrl;
    });
    return await encodeCanvasJpeg(
      img,
      img.naturalWidth || img.width,
      img.naturalHeight || img.height,
    );
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Repairs JPEG uploads whose bytes have trailing post-EOI vendor metadata or lack a final
 * `FF D9` EOI marker: first tries lossless marker-walking trim, then falls back to browser
 * canvas re-encoding. Returns `buf` unchanged if valid, non-JPEG, or unrepairable.
 */
export async function normalizeJpegArrayBuffer(
  buf: ArrayBuffer,
  reencode?: (bytes: Uint8Array) => Promise<Uint8Array | null>,
): Promise<ArrayBuffer> {
  const bytes = new Uint8Array(buf);
  if (!needsJpegRepair(bytes)) return buf;
  const trimmed = trimJpegTrailingMetadata(bytes);
  if (trimmed && trimmed.byteLength >= 4 && !needsJpegRepair(trimmed)) {
    return trimmed.slice().buffer;
  }
  try {
    const repaired = await (reencode ?? reencodeJpegInBrowser)(bytes);
    if (
      repaired &&
      repaired.byteLength >= 4 &&
      repaired[0] === 0xff &&
      repaired[1] === 0xd8 &&
      repaired[2] === 0xff &&
      !needsJpegRepair(repaired)
    ) {
      return repaired.slice().buffer;
    }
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
