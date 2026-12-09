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
): Promise<Blob | ArrayBuffer> {
  if (file.size > MAX_MATERIALIZE_BYTES) return file;
  try {
    return await readBlobBytes(file);
  } catch {
    if (signal?.aborted) {
      throw new UploadError(0, "aborted", "the upload was cancelled");
    }
    throw new UploadError(0, "unreadable", "couldn't read the selected file");
  }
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
    const payload = await materializeUploadPayload(file, signal);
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
    options.fetch === undefined && !signal?.aborted
      ? await materializeUploadPayload(file, signal)
      : file;
  return await uploadViaFetch(options.fetch ?? fetch, url, payload, signal);
}
