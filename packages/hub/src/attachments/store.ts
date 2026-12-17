/**
 * Images a node's tool produces, kept for the chat client (U-23).
 *
 * The tool saves a file on the device, uploads the bytes here while the call runs
 * (`attachment.put`, in chunks), and its `tool.result` references the ids the Hub minted. The
 * Hub stores the bytes as one file per attachment in the data directory and hands a client
 * `GET /api/attachments/<id>` — so a screenshot reaches a client as a typed attachment, and
 * nothing is ever scraped out of tool text (INV-06).
 *
 * Three rules hold the whole thing together:
 *
 * - **Ownership comes from the call, not the connection** (INV-03). An upload is staged under
 *   the device that sent it *and* the `callId` it names, and only becomes readable when a
 *   `tool.result` for that call, on that device, claims it — at which point the run's user owns
 *   it. A node can't attach an image to someone else's run, and a shared device's member owns
 *   the images their own runs produced.
 * - **An upload is staged only for a call the Hub has pending on that device**, and at most
 *   `MAX_ATTACHMENTS` of them per call; the router drops whatever is left when the call ends.
 *   A node can't park images on the Hub for calls that never ran (U-23 review 4).
 * - **Nothing is stored unless it finished and is what it says it is.** The Hub keeps an
 *   upload in memory until the last chunk arrives, checks the byte count against the size the
 *   first chunk declared, and only then writes the file and the row — after checking the
 *   bytes' magic numbers against the declared media type, so an SVG or a script labelled
 *   `image/png` is dropped, not served as one (U-23 review 7). A truncated or lying upload
 *   leaves nothing behind.
 */
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type Attachment,
  type AttachmentId,
  AttachmentMediaType,
  type AttachmentPutParams,
  type AttachmentPutResult,
  type DeviceId,
  ErrorCode,
  LIMITS,
  MAX_ATTACHMENTS,
  newId,
  RpcError,
  type ToolCallId,
  type UserId,
} from "@bokybot/protocol";
import type { NodeConnection } from "../connection.ts";
import type { Logger } from "../log.ts";
import { silentLogger } from "../log.ts";
import type { AttachmentRow, AttachmentsRepo } from "../storage/attachments.ts";
import {
  hasValidJpegEoi,
  type JpegNormalizeResult,
  type JpegNormalizer,
  structuralJpegNormalizer,
  trimJpegTrailingMetadata,
} from "./jpeg.ts";
import { createNativeJpegNormalizer } from "./jpeg-native.ts";

export { hasValidJpegEoi, trimJpegTrailingMetadata };

/** Bytes in one chunk, from the protocol. The node splits on the same number. */
const CHUNK_BYTES = LIMITS.attachmentChunkBytes;
/** Images one user may have stored. A bound, so a busy Hub's disk can't grow without end. */
const MAX_PER_USER = 256;
/** OB-31: bytes one user's attachments may hold; the oldest go first past it. */
const MAX_BYTES_PER_USER = 4 * 1024 * 1024 * 1024;
/** Uploads held in memory at once, across every device: a backstop, not the real limit. */
const MAX_STAGED = 64;

/**
 * ISO-BMFF major brands that identify still images or image sequences (HEIC/HEIF/AVIF),
 * rather than MP4/QuickTime video, even though both share the `ftyp` box header.
 */
const ISO_BMFF_IMAGE_BRANDS = new Set([
  "heic",
  "heix",
  "hevc",
  "hevx",
  "heim",
  "heis",
  "hevm",
  "hevs",
  "mif1",
  "msf1",
  "avif",
  "avis",
  "miaf",
  "jxl ",
]);

/** ISO-BMFF major brands dedicated to audio-only M4A/AAC containers. */
const ISO_BMFF_AUDIO_BRANDS = new Set(["M4A ", "M4B ", "M4P ", "f4a ", "f4b "]);

/**
 * The first bytes each allowed media type must have (U-23 review 7). The label on the wire is
 * a claim; this is what makes the Hub's "the media type the Hub validated" true.
 *
 * A person's text upload is not a magic-number type: it is decided by decoding the whole
 * upload (see `uploadKind`). Its label on the wire is `application/octet-stream`, so a client
 * built before OB-47 parses the attachment unchanged.
 */
const MAGIC: Record<AttachmentMediaType, (bytes: Buffer) => boolean> = {
  "audio/mpeg": (b) =>
    b.subarray(0, 3).toString("latin1") === "ID3" ||
    (b.length >= 2 && b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0),
  "audio/wav": (b) =>
    b.subarray(0, 4).toString("latin1") === "RIFF" &&
    b.subarray(8, 12).toString("latin1") === "WAVE",
  "audio/ogg": (b) => b.subarray(0, 4).toString("latin1") === "OggS",
  "audio/webm": (b) =>
    b.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])),
  "video/webm": (b) =>
    b.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])),
  "video/mp4": (b) => {
    if (b.length < 12 || b.subarray(4, 8).toString("latin1") !== "ftyp") {
      return false;
    }
    const brand = b.subarray(8, 12).toString("latin1");
    return (
      !ISO_BMFF_IMAGE_BRANDS.has(brand) && !ISO_BMFF_AUDIO_BRANDS.has(brand)
    );
  },
  "audio/mp4": (b) => {
    if (b.length < 12 || b.subarray(4, 8).toString("latin1") !== "ftyp") {
      return false;
    }
    return !ISO_BMFF_IMAGE_BRANDS.has(b.subarray(8, 12).toString("latin1"));
  },
  "image/png": (b) =>
    b
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  "image/jpeg": (b) =>
    b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  "image/webp": (b) =>
    b.subarray(0, 4).toString("latin1") === "RIFF" &&
    b.subarray(8, 12).toString("latin1") === "WEBP",
  "image/gif": (b) =>
    ["GIF87a", "GIF89a"].includes(b.subarray(0, 6).toString("latin1")),
  // OB-31: files a bot sends. A zip (and so a .docx or .xlsx) starts with a local file
  // header, or the end record when it is empty.
  "application/pdf": (b) => b.subarray(0, 5).toString("latin1") === "%PDF-",
  "application/zip": (b) =>
    b.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) ||
    b.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x05, 0x06])),
  // Anything at all: what makes it safe is that it is only ever served as a download.
  "application/octet-stream": () => true,
};

/** The types a client shows inline (U-23): only these may come from a node's upload. */
const INLINE = (type: AttachmentMediaType) =>
  type.startsWith("image/") ||
  type.startsWith("audio/") ||
  type.startsWith("video/");

/**
 * Checks whether `bytes` begins with a non-image ISO-BMFF `ftyp` container header
 * (used by MP4 video and Safari/iOS `.m4a` / `audio/mp4` voice recordings).
 */
export function isIsoBmffMediaContainer(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) return false;
  const ftyp = String.fromCharCode(
    bytes[4] ?? 0,
    bytes[5] ?? 0,
    bytes[6] ?? 0,
    bytes[7] ?? 0,
  );
  if (ftyp !== "ftyp") return false;
  const brand = String.fromCharCode(
    bytes[8] ?? 0,
    bytes[9] ?? 0,
    bytes[10] ?? 0,
    bytes[11] ?? 0,
  );
  return !ISO_BMFF_IMAGE_BRANDS.has(brand);
}

/** Checks whether `bytes` begins with an ADTS AAC frame sync header (`0xFFFx`, layer `00`). */
export function isAdtsAacBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 2 &&
    bytes[0] === 0xff &&
    ((bytes[1] ?? 0) & 0xf6) === 0xf0
  );
}

export type VoiceAudioMime =
  | "audio/webm"
  | "audio/ogg"
  | "audio/mpeg"
  | "audio/wav"
  | "audio/mp4"
  | "audio/aac";

/**
 * Validates a voice recording's declared `Content-Type` against its magic bytes,
 * supporting Safari/iOS `audio/mp4` (`audio/x-m4a`, `audio/m4a`) and `audio/aac`
 * without altering the wire `AttachmentMediaType` enum.
 */
export function validateVoiceAudioBytes(
  declaredContentType: string | undefined,
  bytes: Uint8Array,
): VoiceAudioMime | undefined {
  if (bytes.byteLength === 0 || !declaredContentType) return undefined;
  const base = declaredContentType.split(";")[0]?.trim().toLowerCase() ?? "";
  const buf = Buffer.from(bytes);
  switch (base) {
    case "audio/webm":
      return MAGIC["audio/webm"](buf) ? "audio/webm" : undefined;
    case "audio/ogg":
      return MAGIC["audio/ogg"](buf) ? "audio/ogg" : undefined;
    case "audio/mpeg":
    case "audio/mp3":
      return MAGIC["audio/mpeg"](buf) ? "audio/mpeg" : undefined;
    case "audio/wav":
    case "audio/wave":
    case "audio/x-wav":
      return MAGIC["audio/wav"](buf) ? "audio/wav" : undefined;
    case "audio/mp4":
    case "audio/x-m4a":
    case "audio/m4a":
      return isIsoBmffMediaContainer(bytes) ? "audio/mp4" : undefined;
    case "audio/aac":
    case "audio/x-aac":
      if (isAdtsAacBytes(bytes)) return "audio/aac";
      if (isIsoBmffMediaContainer(bytes)) return "audio/mp4";
      return undefined;
    default:
      return undefined;
  }
}

/**
 * Returns a clean filename with the right extension for Whisper / OpenAI / Groq / xAI
 * multipart transcription endpoints (which reject extensionless `"audio"` or mismatched `.webm`).
 */
export function audioFilenameForMime(
  mimeType: string | undefined,
  stem = "audio",
): string {
  const base = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  switch (base) {
    case "audio/mp4":
    case "audio/x-m4a":
    case "audio/m4a":
      return `${stem}.m4a`;
    case "audio/aac":
    case "audio/x-aac":
      return `${stem}.aac`;
    case "audio/ogg":
      return `${stem}.ogg`;
    case "audio/mpeg":
    case "audio/mp3":
      return `${stem}.mp3`;
    case "audio/wav":
    case "audio/wave":
    case "audio/x-wav":
      return `${stem}.wav`;
    default:
      return `${stem}.webm`;
  }
}

/** The media type the bytes are, or undefined: never the catch-all. */
export function attachmentMediaType(
  bytes: Uint8Array,
): AttachmentMediaType | undefined {
  const buffer = Buffer.from(bytes);
  return (Object.keys(MAGIC) as AttachmentMediaType[]).find(
    (type) => type !== "application/octet-stream" && MAGIC[type](buffer),
  );
}

/** OB-31: a sent file's label from its first bytes; `application/octet-stream` when unknown. */
export function fileMediaType(head: Uint8Array): AttachmentMediaType {
  return attachmentMediaType(head) ?? "application/octet-stream";
}

/**
 * OB-47: what the Hub's own sniffing calls a person's upload. Two values are internal only:
 * a text or JSON upload is told to clients as `application/octet-stream` (the wire enum has
 * no text type, so a deployed client parses it), and `loadAttachments` sniffs the stored
 * bytes again to feed it to the model as fenced text.
 */
export type UploadKind =
  | AttachmentMediaType
  | "text/plain"
  | "application/json";

/**
 * OB-47: an uploaded file's kind from all of its bytes. Images, sounds, videos, PDFs and
 * zips keep OB-31's magic-number labels; valid UTF-8 text with no NULs is `text/plain`, a
 * JSON object or array is `application/json`, and everything else is a plain file. SVG is
 * text here, never an image, however it is named.
 */
export function uploadKind(bytes: Uint8Array): UploadKind {
  const known = attachmentMediaType(bytes);
  if (known) return known;
  if (bytes.includes(0)) return "application/octet-stream";
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return "application/octet-stream";
  }
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      JSON.parse(trimmed);
      return "application/json";
    } catch {
      // Not JSON after all: it is still text.
    }
  }
  return "text/plain";
}

/**
 * OB-47: the label a person's upload carries on the wire. The internal text kinds are
 * `application/octet-stream` here: OB-47's fix round keeps the protocol's enum as deployed
 * clients know it.
 */
export function uploadMediaType(bytes: Uint8Array): AttachmentMediaType {
  const kind = uploadKind(bytes);
  return kind === "text/plain" || kind === "application/json"
    ? "application/octet-stream"
    : kind;
}

/** OB-47: the bytes of a text or JSON upload the model reads inline (≤ 100 KB). */
export const UPLOAD_TEXT_MAX_BYTES = 100 * 1024;
/** OB-47: how long an unclaimed upload waits for its message before it is evicted. */
export const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
/** Longest upload name kept: the protocol's `UntrustedLabel`. */
const UPLOAD_NAME_MAX = 128;

/** Cuts to `max` UTF-16 code units without splitting a surrogate pair. */
function capText(text: string, max: number): string {
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out;
}

/**
 * OB-47: a person's file name as the Hub stores and shows it. Controls, separators and
 * invisible characters are removed (a name is text in a prompt and a download header, never
 * a path), `.`/`..` become "file", and the result is capped. A name is never used as a path
 * by the Hub itself: the bytes live under `attachments/<id>` and a file the model can't open
 * is only ever named in a note.
 */
export function sanitizeUploadName(raw: string | undefined): string {
  let clean = "";
  for (const ch of raw ?? "") {
    const c = ch.codePointAt(0) ?? 0;
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || "/\\".includes(ch)) continue;
    if (
      c === 0x00ad ||
      c === 0x061c ||
      (c >= 0x200b && c <= 0x200f) ||
      (c >= 0x2028 && c <= 0x202e) ||
      (c >= 0x2060 && c <= 0x2069) ||
      (c >= 0xfe00 && c <= 0xfe0f) ||
      c === 0xfeff ||
      (c >= 0xe0000 && c <= 0xe007f) ||
      (c >= 0xe0100 && c <= 0xe01ef)
    )
      continue;
    clean += ch;
  }
  clean = clean.trim().replace(/\s+/g, " ");
  if (clean === "" || clean === "." || clean === "..") return "file";
  return capText(clean, UPLOAD_NAME_MAX);
}

/** Bytes a sent file's type is read from. */
export const SNIFF_BYTES = 64;

/** Whether the router still has `callId` pending on `deviceId`: what gates staging an upload. */
export type PendingCallCheck = (
  deviceId: DeviceId,
  callId: ToolCallId,
) => boolean;

interface StagedUpload {
  /** The Hub's id, minted on the first chunk and quoted back on every answer. */
  id: AttachmentId;
  /** The connection that sent it, so a dead node's uploads are dropped. */
  conn: NodeConnection;
  deviceId: DeviceId;
  callId: ToolCallId;
  mediaType: AttachmentMediaType;
  name: string | undefined;
  /** Declared on the first chunk. */
  size: number;
  chunks: Buffer[];
  received: number;
  complete: boolean;
}

export interface AttachmentStoreOptions {
  /** The Hub's data directory: bytes live in `<dir>/attachments/<id>`, mode 0600. */
  dir: string;
  attachments: AttachmentsRepo;
  logger?: Logger;
  now?: () => number;
  /** Most images one user may have stored. Default `MAX_PER_USER`. */
  maxPerUser?: number;
  /** Most uploads held in memory at once. Default `MAX_STAGED`. */
  maxStaged?: number;
  /** OB-31: most bytes one user's attachments may hold. Default `MAX_BYTES_PER_USER`. */
  maxBytesPerUser?: number;
  /** OB-47: the largest file one upload may be. Default `LIMITS.fileBytes`. */
  maxUploadBytes?: number;
  /**
   * JPEG strict validation and auto-repair normalizer. Defaults to
   * `createNativeJpegNormalizer({ logger })` when omitted.
   */
  jpeg?: JpegNormalizer;
}

/** Result of reading a stored attachment for model consumption (`readForModel`). */
export type ModelAttachmentRead =
  | { row: AttachmentRow; bytes: Uint8Array; rejected?: false; busy?: false }
  | {
      row: AttachmentRow;
      bytes?: undefined;
      rejected: true;
      busy?: false;
      reason: string;
    }
  | {
      row: AttachmentRow;
      bytes?: undefined;
      rejected: false;
      busy: true;
      reason: string;
    };

export interface AttachmentStore {
  /** Hub adapters use the same validation, ownership and eviction path as node uploads. */
  save(
    userId: UserId,
    callId: ToolCallId,
    media: { bytes: Uint8Array; mediaType: AttachmentMediaType; name?: string },
  ): Promise<Attachment>;
  /**
   * `node.methods["attachment.put"]`: one chunk of an image, for a call the Hub has pending
   * on this device (`isPending`, injected by the router). The Hub mints the id on the first
   * chunk and repeats it on every answer, so the node can quote it in later chunks and in its
   * `tool.result`. Throws `RpcError` (InvalidParams, NotFound, RateLimited) on a refusal,
   * which names the rule and never the input.
   */
  put(
    conn: NodeConnection,
    params: AttachmentPutParams,
    isPending: PendingCallCheck,
  ): Promise<AttachmentPutResult>;
  /**
   * The attachments a `tool.result` may carry: the ones this device uploaded for this call,
   * declaring the same media type and size, whose bytes match that media type. Everything
   * else — an id that was never uploaded, another call's, another device's, metadata or bytes
   * that don't match — is dropped, so a node can't make the Hub invent an image or borrow
   * one. The run's `userId` owns them from here.
   */
  claim(
    userId: UserId,
    deviceId: DeviceId,
    callId: ToolCallId,
    declared: readonly Attachment[] | undefined,
  ): Promise<Attachment[]>;
  /** Drops a connection's unfinished uploads: its node is gone, so they will never be claimed. */
  dropConnection(conn: NodeConnection): void;
  /**
   * Drops a call's staged uploads: the router ends the call, so nothing can claim them any
   * more (U-23 review 4). Claimed uploads are gone from staging already.
   */
  dropCall(callId: ToolCallId): void;
  /**
   * OB-31: a file a bot sends, copied in from `source` (a file the caller already checked
   * and opened; streamed, never held whole). Labelled by its first bytes. The oldest of the
   * user's attachments go first until it fits the count and byte budgets. Throws on a size
   * of 0 or over `maxBytes`, or when the bytes don't match the size it said.
   */
  saveFile(
    userId: UserId,
    callId: ToolCallId,
    file: {
      source: ReadableStream<Uint8Array>;
      size: number;
      name: string;
      maxBytes: number;
    },
  ): Promise<Attachment>;
  /** Deletes one stored attachment — its row and its file — if it is this user's. */
  remove(userId: UserId, id: AttachmentId): Promise<boolean>;
  /** The stored metadata for one attachment, if it is this user's. */
  get(userId: UserId, id: AttachmentId): AttachmentRow | null;
  /** The file holding the bytes, for the fetch route. */
  fileFor(id: AttachmentId): string;
  /**
   * OB-47: stores one person's upload, unclaimed until a chat message names it. Its type is
   * the bytes' own (`uploadMediaType`), images are capped at `LIMITS.attachmentBytes`, and
   * the per-user count and byte budgets evict the oldest as before. Throws `RpcError` on
   * an empty or oversized body.
   */
  saveUpload(
    userId: UserId,
    upload: { bytes: Uint8Array; name: string; maxBytes?: number },
  ): Promise<Attachment>;
  /**
   * OB-47: claims uploads for one message, all or nothing. Synchronous, so the caller can
   * make it part of the same transaction as the message insert; null when any id is not
   * this user's, missing, or already claimed.
   */
  claimUploads(
    userId: UserId,
    ids: readonly AttachmentId[],
  ): Attachment[] | null;
  /** OB-47: deletes unclaimed uploads older than `before`; returns how many. */
  evictUnclaimed(before?: number): Promise<number>;
  /** The bytes and row of one attachment, if it is this user's and still on disk. */
  read(
    userId: UserId,
    id: AttachmentId,
  ): Promise<{ row: AttachmentRow; bytes: Uint8Array } | null>;
  /**
   * Reads an attachment for model consumption, normalizing/repairing already-stored malformed
   * JPEGs in memory (with a bounded LRU cache) so strict downstream vision decoders accept
   * historical attachments without mutating files on disk. Returns `{ row, rejected: true, reason }`
   * when a stored JPEG is unrepairable, or `{ row, rejected: false, busy: true, reason }` when
   * codec workers are temporarily busy/timed out (without caching or forwarding raw bytes).
   */
  readForModel(
    userId: UserId,
    id: AttachmentId,
  ): Promise<ModelAttachmentRead | null>;
}

export function createAttachmentStore(
  options: AttachmentStoreOptions,
): AttachmentStore {
  const log = options.logger ?? silentLogger;
  const now = options.now ?? Date.now;
  const maxPerUser = options.maxPerUser ?? MAX_PER_USER;
  const maxStaged = options.maxStaged ?? MAX_STAGED;
  const maxBytesPerUser = options.maxBytesPerUser ?? MAX_BYTES_PER_USER;
  const maxUploadBytes = options.maxUploadBytes ?? LIMITS.fileBytes;
  const jpeg = options.jpeg ?? createNativeJpegNormalizer({ logger: log });
  const bytesDir = join(options.dir, "attachments");
  const staged = new Map<AttachmentId, StagedUpload>();

  // Bounded in-memory LRU cache for `readForModel` JPEG normalization.
  // Keyed by `${id}:${row.size}`. Freshly validated/repaired uploads are seeded as `"valid"`
  // so normal turns incur zero re-check subprocesses.
  type ModelJpegCacheEntry =
    | { kind: "valid" }
    | { kind: "repaired"; bytes: Uint8Array }
    | { kind: "rejected"; reason: string };
  const MAX_MODEL_CACHE_ENTRIES = 128;
  const MAX_MODEL_CACHE_BYTES = 32 * 1024 * 1024;
  const modelJpegCache = new Map<string, ModelJpegCacheEntry>();
  let modelJpegCacheBytes = 0;

  const entryBytes = (entry: ModelJpegCacheEntry): number =>
    entry.kind === "repaired" ? entry.bytes.byteLength : 0;

  function cacheGet(key: string): ModelJpegCacheEntry | undefined {
    const hit = modelJpegCache.get(key);
    if (!hit) return undefined;
    // Refresh LRU recency.
    modelJpegCache.delete(key);
    modelJpegCache.set(key, hit);
    return hit;
  }

  function cacheSet(key: string, entry: ModelJpegCacheEntry): void {
    const added = entryBytes(entry);
    if (added > MAX_MODEL_CACHE_BYTES) return;
    const prev = modelJpegCache.get(key);
    if (prev) {
      modelJpegCacheBytes -= entryBytes(prev);
      modelJpegCache.delete(key);
    }
    while (
      modelJpegCache.size >= MAX_MODEL_CACHE_ENTRIES ||
      modelJpegCacheBytes + added > MAX_MODEL_CACHE_BYTES
    ) {
      const oldestKey = modelJpegCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = modelJpegCache.get(oldestKey);
      modelJpegCache.delete(oldestKey);
      if (oldest) modelJpegCacheBytes -= entryBytes(oldest);
    }
    modelJpegCache.set(key, entry);
    modelJpegCacheBytes += added;
  }

  function cacheDeleteId(id: AttachmentId): void {
    const prefix = `${id}:`;
    for (const [k, v] of modelJpegCache) {
      if (k.startsWith(prefix)) {
        modelJpegCacheBytes -= entryBytes(v);
        modelJpegCache.delete(k);
      }
    }
  }

  const decode = (data: string): Buffer => Buffer.from(data, "base64");

  const bytesFor = (up: Pick<StagedUpload, "chunks">): Buffer =>
    Buffer.concat(up.chunks);

  /** Best effort: a file that is already gone is fine, a row is the source of truth. */
  const deleteFile = (id: AttachmentId): Promise<void> =>
    rm(join(bytesDir, id), { force: true }).catch(() => {});

  /**
   * Writes one finished upload's bytes and row for `userId`. At the per-user cap the oldest
   * row and its file go first, in the same claim, so a heavy user's newest images always fit
   * (U-23 review 2). Null only when the bytes are not the media type they declared.
   */
  async function store(
    userId: UserId,
    up: Pick<
      StagedUpload,
      "id" | "callId" | "mediaType" | "size" | "name" | "chunks"
    >,
  ): Promise<Attachment | null> {
    let bytes: Uint8Array = bytesFor(up);
    if (!MAGIC[up.mediaType](Buffer.from(bytes))) {
      log.warn("dropped an attachment whose bytes are not its media type", {
        userId,
        callId: up.callId,
      });
      return null;
    }
    let jpegResult: JpegNormalizeResult | undefined;
    if (up.mediaType === "image/jpeg") {
      jpegResult = await jpeg.normalize(bytes);
      switch (jpegResult.status) {
        case "valid":
        case "unverified":
          bytes = jpegResult.bytes;
          break;
        case "repaired": {
          const origSize = bytes.byteLength;
          bytes = jpegResult.bytes;
          log.info("repaired malformed jpeg attachment", {
            userId,
            callId: up.callId,
            method: jpegResult.method,
            origSize,
            repairedSize: bytes.byteLength,
          });
          break;
        }
        case "busy": {
          // Device/node claim path: never discard already-claimed staged bytes when
          // codec workers are saturated; fall back to structural check and let
          // `readForModel` repair lazily on first model turn.
          const fallback = await structuralJpegNormalizer.normalize(bytes);
          if (fallback.status === "unverified" || fallback.status === "valid") {
            bytes = fallback.bytes;
            log.warn(
              "jpeg normalizer busy during device claim; stored structurally",
              {
                userId,
                callId: up.callId,
              },
            );
            break;
          }
          log.warn("dropped an attachment whose bytes are not its media type", {
            userId,
            callId: up.callId,
            reason: fallback.status === "rejected" ? fallback.reason : "busy",
          });
          throw new RpcError(
            ErrorCode.InvalidParams,
            "the image is incomplete or corrupted",
          );
        }
        case "rejected":
          log.warn("dropped an attachment whose bytes are not its media type", {
            userId,
            callId: up.callId,
            reason: jpegResult.reason,
          });
          throw new RpcError(
            ErrorCode.InvalidParams,
            "the image is incomplete or corrupted",
          );
      }
    }
    const storedSize = bytes.byteLength;
    await mkdir(bytesDir, { recursive: true, mode: 0o700 });
    const file = join(bytesDir, up.id);
    await writeFile(file, bytes, { mode: 0o600 });
    // Evict and insert in one synchronous step. With no await between the count and the insert,
    // two claims finishing at once can't both see room and push the user past the cap (U-23
    // review 2). The victim's file is deleted after, once its row is already gone.
    const at = now();
    const evicted = makeRoom(userId, storedSize);
    const row = options.attachments.create(userId, {
      id: up.id,
      callId: up.callId,
      mediaType: up.mediaType,
      size: storedSize,
      name: up.name ?? null,
      createdAt: at,
      claimedAt: at,
    });
    if (
      jpegResult &&
      (jpegResult.status === "valid" || jpegResult.status === "repaired")
    ) {
      cacheSet(`${row.id}:${row.size}`, { kind: "valid" });
    }
    for (const old of evicted) {
      cacheDeleteId(old);
      await deleteFile(old);
      log.info("evicted the oldest attachment at the per-user cap", {
        userId,
        attachmentId: old,
      });
    }
    return {
      id: row.id,
      mediaType: row.mediaType,
      size: row.size,
      ...(row.name !== null ? { name: row.name } : {}),
    };
  }

  /**
   * Room for one more of `size` bytes: the oldest rows go, synchronously, until the user is
   * under both caps. Returns the evicted ids, whose files the caller deletes once the new row
   * is in.
   */
  function makeRoom(userId: UserId, size: number): AttachmentId[] {
    const gone: AttachmentId[] = [];
    while (
      options.attachments.count(userId) >= maxPerUser ||
      (options.attachments.count(userId) > 0 &&
        options.attachments.bytes(userId) + size > maxBytesPerUser)
    ) {
      const victim = options.attachments.oldest(userId);
      if (!victim) break;
      options.attachments.remove(userId, victim.id);
      gone.push(victim.id);
    }
    return gone;
  }

  return {
    async saveFile(userId, callId, file) {
      if (
        file.size <= 0 ||
        file.size > file.maxBytes ||
        file.size > LIMITS.fileBytes ||
        file.size > maxBytesPerUser
      )
        throw new RpcError(ErrorCode.InvalidParams, "the file is too large");
      await mkdir(bytesDir, { recursive: true, mode: 0o700 });
      const id = newId("attachment");
      const path = join(bytesDir, id);
      const partial = `${path}.part`;
      let head = new Uint8Array(0);
      let written = 0;
      const sink = Bun.file(partial).writer();
      try {
        const reader = file.source.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          written += value.byteLength;
          // A file that grew after it was checked is refused, not cut short.
          if (written > file.size) throw new Error("grew");
          if (head.length < SNIFF_BYTES)
            head = Buffer.concat([head, value.subarray(0, SNIFF_BYTES)]);
          sink.write(value);
        }
        await sink.end();
        if (written !== file.size) throw new Error("changed");
        await chmod(partial, 0o600);
        await rename(partial, path);
      } catch {
        await Promise.resolve(sink.end()).catch(() => {});
        await rm(partial, { force: true }).catch(() => {});
        throw new RpcError(
          ErrorCode.InvalidParams,
          "the file changed while it was being sent",
        );
      }
      // One synchronous step, as in `store`: evict, then insert.
      const at = now();
      const evicted = makeRoom(userId, file.size);
      const row = options.attachments.create(userId, {
        id,
        callId,
        mediaType: fileMediaType(head),
        size: file.size,
        name: file.name.slice(0, LIMITS.name),
        createdAt: at,
        claimedAt: at,
      });
      for (const old of evicted) await deleteFile(old);
      if (evicted.length)
        log.info("evicted the oldest attachments to fit a sent file", {
          userId,
          count: evicted.length,
        });
      return {
        id: row.id,
        mediaType: row.mediaType,
        size: row.size,
        ...(row.name !== null ? { name: row.name } : {}),
      };
    },
    async save(userId, callId, media) {
      if (
        !AttachmentMediaType.safeParse(media.mediaType).success ||
        media.bytes.byteLength === 0 ||
        media.bytes.byteLength > LIMITS.attachmentBytes
      ) {
        throw new RpcError(
          ErrorCode.InvalidParams,
          "unsupported or oversized attachment",
        );
      }
      const stored = await store(userId, {
        id: newId("attachment"),
        callId,
        mediaType: media.mediaType,
        size: media.bytes.byteLength,
        name: media.name?.slice(0, LIMITS.name),
        chunks: [Buffer.from(media.bytes)],
      });
      if (!stored)
        throw new RpcError(
          ErrorCode.InvalidParams,
          "attachment bytes do not match the media type",
        );
      return stored;
    },
    async put(conn, params, isPending) {
      let up: StagedUpload;
      if (params.chunk === 0) {
        if (params.mediaType === undefined || params.size === undefined) {
          // The schema refuses this too; a handler must not depend on that alone.
          throw new RpcError(
            ErrorCode.InvalidParams,
            "the first chunk names the media type and the size",
          );
        }
        // Re-check on the handler side too: the schema's enum and cap are the wire's, and a
        // unit caller must not be able to store an SVG or an oversized image either.
        // OB-31 widened the type list for files a bot sends from the Hub; a node's upload
        // stays an image, a sound or a video until RA-08 gives devices files of their own.
        if (
          !AttachmentMediaType.safeParse(params.mediaType).success ||
          !INLINE(params.mediaType)
        ) {
          throw new RpcError(ErrorCode.InvalidParams, "unsupported media type");
        }
        if (params.size <= 0 || params.size > LIMITS.attachmentBytes) {
          throw new RpcError(ErrorCode.InvalidParams, "the image is too large");
        }
        // Staging is tied to a live call on this device: the router drops the rest when the
        // call ends, so this is what keeps memory bounded (U-23 review 4).
        if (!isPending(conn.identity.deviceId, params.callId)) {
          throw new RpcError(ErrorCode.InvalidParams, "no such call");
        }
        const forCall = [...staged.values()].filter(
          (s) => s.callId === params.callId,
        ).length;
        if (forCall >= MAX_ATTACHMENTS) {
          throw new RpcError(
            ErrorCode.RateLimited,
            "too many images for one call",
          );
        }
        if (staged.size >= maxStaged) {
          throw new RpcError(
            ErrorCode.RateLimited,
            "too many uploads in flight",
          );
        }
        up = {
          id: newId("attachment"),
          conn,
          deviceId: conn.identity.deviceId,
          callId: params.callId,
          mediaType: params.mediaType,
          name: params.name,
          size: params.size,
          chunks: [],
          received: 0,
          complete: false,
        };
        staged.set(up.id, up);
      } else {
        const found =
          params.id === undefined ? undefined : staged.get(params.id);
        if (!found || found.conn !== conn) {
          throw new RpcError(ErrorCode.NotFound, "no such upload");
        }
        up = found;
      }
      if (up.complete) {
        throw new RpcError(
          ErrorCode.InvalidParams,
          "this upload is already complete",
        );
      }
      if (params.chunk !== up.chunks.length) {
        throw new RpcError(ErrorCode.InvalidParams, "chunks arrive in order");
      }
      const piece = decode(params.data);
      if (piece.length === 0) {
        // A chunk that carries no bytes can never be the last of a `size > 0` image.
        if (params.chunk === 0) staged.delete(up.id);
        throw new RpcError(ErrorCode.InvalidParams, "an empty chunk");
      }
      if (piece.length > CHUNK_BYTES) {
        throw new RpcError(ErrorCode.InvalidParams, "chunk too large");
      }
      if (up.received + piece.length > up.size) {
        throw new RpcError(
          ErrorCode.InvalidParams,
          "the upload is larger than the declared size",
        );
      }
      up.chunks.push(piece);
      up.received += piece.length;
      if (params.last) {
        // The whole image, or nothing: a node that promised 8 bytes and sent 7 gets no id back.
        if (up.received !== up.size) {
          staged.delete(up.id);
          throw new RpcError(
            ErrorCode.InvalidParams,
            "the upload does not add up to the declared size",
          );
        }
        up.complete = true;
      }
      return { id: up.id, received: up.received };
    },

    async claim(userId, deviceId, callId, declared) {
      if (!declared || declared.length === 0) return [];
      const out: Attachment[] = [];
      for (const one of declared.slice(0, MAX_ATTACHMENTS)) {
        const up = staged.get(one.id);
        // Every check fails the same way — the reference is dropped — so the reply a node gets
        // tells it nothing about uploads it does not own.
        if (
          !up?.complete ||
          up.deviceId !== deviceId ||
          up.callId !== callId ||
          up.mediaType !== one.mediaType ||
          up.size !== one.size
        ) {
          if (up && (up.deviceId !== deviceId || up.callId !== callId)) {
            log.warn("dropped an attachment claimed by the wrong call", {
              userId,
              callId,
            });
          }
          continue;
        }
        // Off the staging map before the await, so the call ending mid-claim and a second
        // claim of the same id both find nothing (U-23 review 5, 9).
        staged.delete(up.id);
        let stored: Attachment | null;
        try {
          stored = await store(userId, up);
        } catch (err) {
          if (err instanceof RpcError && err.code === ErrorCode.InvalidParams) {
            continue;
          }
          throw err;
        }
        if (stored) out.push(stored);
      }
      return out;
    },

    dropConnection(conn) {
      for (const [id, up] of staged) {
        if (up.conn === conn) staged.delete(id);
      }
    },

    dropCall(callId) {
      for (const [id, up] of staged) {
        if (up.callId === callId) staged.delete(id);
      }
    },

    async remove(userId, id) {
      const gone = options.attachments.remove(userId, id);
      if (gone) {
        cacheDeleteId(id);
        await deleteFile(id);
      }
      return gone;
    },

    async saveUpload(userId, upload) {
      const max = upload.maxBytes ?? maxUploadBytes;
      let bytes = upload.bytes;
      let size = bytes.byteLength;
      if (size === 0 || size > max || size > LIMITS.fileBytes) {
        throw new RpcError(ErrorCode.InvalidParams, "the file is too large");
      }
      const mediaType = uploadMediaType(bytes);
      if (mediaType.startsWith("image/") && size > LIMITS.attachmentBytes) {
        throw new RpcError(ErrorCode.InvalidParams, "the image is too large");
      }
      let jpegResult: JpegNormalizeResult | undefined;
      if (mediaType === "image/jpeg") {
        jpegResult = await jpeg.normalize(bytes);
        switch (jpegResult.status) {
          case "valid":
          case "unverified":
            bytes = jpegResult.bytes;
            size = bytes.byteLength;
            break;
          case "repaired": {
            const origSize = bytes.byteLength;
            bytes = jpegResult.bytes;
            size = bytes.byteLength;
            log.info("repaired malformed jpeg upload", {
              userId,
              method: jpegResult.method,
              origSize,
              repairedSize: size,
            });
            break;
          }
          case "busy":
            throw new RpcError(
              ErrorCode.RateLimited,
              "image processing is busy; please try again",
            );
          case "rejected":
            throw new RpcError(
              ErrorCode.InvalidParams,
              "the image is incomplete or corrupted",
            );
        }
      }
      const name = sanitizeUploadName(upload.name);
      await mkdir(bytesDir, { recursive: true, mode: 0o700 });
      const id = newId("attachment");
      await writeFile(join(bytesDir, id), bytes, { mode: 0o600 });
      // One synchronous step, as in `store`: evict, then insert. An upload waits unclaimed
      // for its message, so `claimedAt` stays null until `claimUploads`.
      const evicted = makeRoom(userId, size);
      const row = options.attachments.create(userId, {
        id,
        callId: "upload",
        mediaType,
        size,
        name,
        createdAt: now(),
        claimedAt: null,
      });
      if (
        jpegResult &&
        (jpegResult.status === "valid" || jpegResult.status === "repaired")
      ) {
        cacheSet(`${row.id}:${row.size}`, { kind: "valid" });
      }
      for (const old of evicted) {
        cacheDeleteId(old);
        await deleteFile(old);
      }
      return { id: row.id, mediaType: row.mediaType, size: row.size, name };
    },

    claimUploads(userId, ids) {
      const rows = options.attachments.claim(userId, ids, now());
      if (!rows) return null;
      return rows.map((row) => ({
        id: row.id,
        mediaType: row.mediaType,
        size: row.size,
        ...(row.name !== null ? { name: row.name } : {}),
      }));
    },

    async evictUnclaimed(before) {
      const cutoff = before ?? now() - UPLOAD_TTL_MS;
      let gone = 0;
      for (const row of options.attachments.unclaimedBefore(cutoff)) {
        if (!options.attachments.removeUnclaimed(row.id)) continue;
        cacheDeleteId(row.id);
        await deleteFile(row.id);
        gone++;
      }
      if (gone) log.info("evicted unclaimed uploads", { count: gone, cutoff });
      return gone;
    },

    async read(userId, id) {
      const row = options.attachments.get(userId, id);
      if (!row) return null;
      const file = Bun.file(join(bytesDir, id));
      if (!(await file.exists())) return null;
      const bytes = new Uint8Array(await file.arrayBuffer());
      // A file that does not match its row was written by something else: fail closed.
      if (bytes.byteLength !== row.size) return null;
      return { row, bytes };
    },

    async readForModel(userId, id) {
      const loaded = await this.read(userId, id);
      if (!loaded) return null;
      if (loaded.row.mediaType !== "image/jpeg") return loaded;
      const key = `${loaded.row.id}:${loaded.row.size}`;
      const cached = cacheGet(key);
      if (cached) {
        if (cached.kind === "repaired") {
          return { row: loaded.row, bytes: cached.bytes };
        }
        if (cached.kind === "rejected") {
          return { row: loaded.row, rejected: true, reason: cached.reason };
        }
        return loaded;
      }
      const result = await jpeg.normalize(loaded.bytes, {
        maxOutputBytes: Math.max(
          LIMITS.attachmentBytes,
          loaded.bytes.byteLength,
        ),
      });
      switch (result.status) {
        case "valid":
          cacheSet(key, { kind: "valid" });
          return loaded;
        case "unverified":
          if (result.bytes.byteLength !== loaded.bytes.byteLength) {
            cacheSet(key, { kind: "repaired", bytes: result.bytes });
            return { row: loaded.row, bytes: result.bytes };
          }
          cacheSet(key, { kind: "valid" });
          return loaded;
        case "rejected":
          log.warn("rejected unreadable stored jpeg attachment for model", {
            userId,
            attachmentId: loaded.row.id,
            reason: result.reason,
          });
          // Cache unrepairable rejections so history replays do not repeatedly
          // re-run failing codec subprocesses, while never forwarding corrupt bytes.
          cacheSet(key, { kind: "rejected", reason: result.reason });
          return { row: loaded.row, rejected: true, reason: result.reason };
        case "repaired":
          log.info("repaired stored jpeg attachment for model", {
            userId,
            attachmentId: loaded.row.id,
            method: result.method,
            origSize: loaded.bytes.byteLength,
            repairedSize: result.bytes.byteLength,
          });
          cacheSet(key, { kind: "repaired", bytes: result.bytes });
          return { row: loaded.row, bytes: result.bytes };
        case "busy":
          log.warn(
            "jpeg normalizer busy during model read; omitting image without caching",
            {
              userId,
              attachmentId: loaded.row.id,
              reason: result.reason,
            },
          );
          // Never cache a transient busy/timeout result and never forward raw unverified
          // JPEG bytes to any model; a subsequent turn can retry normalization cleanly.
          return {
            row: loaded.row,
            bytes: undefined,
            rejected: false,
            busy: true,
            reason: result.reason,
          };
      }
    },

    get(userId, id) {
      return options.attachments.get(userId, id);
    },

    fileFor(id) {
      return join(bytesDir, id);
    },
  };
}
