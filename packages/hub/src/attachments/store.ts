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

const CHUNK_BYTES = LIMITS.attachmentChunkBytes;
const MAX_PER_USER = 256;
const MAX_BYTES_PER_USER = 4 * 1024 * 1024 * 1024;
const MAX_STAGED = 64;
export const UPLOAD_TEXT_MAX_BYTES = 100 * 1024;
export const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
export const SNIFF_BYTES = 64;
const UPLOAD_NAME_MAX = 128;

const ISO_BMFF_IMAGE = new Set([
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
const ISO_BMFF_AUDIO = new Set(["M4A ", "M4B ", "M4P ", "f4a ", "f4b "]);
const webm = (b: Buffer) =>
  b.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
const ftyp = (b: Buffer) =>
  b.length >= 12 && b.subarray(4, 8).toString("latin1") === "ftyp";
const brand = (b: Uint8Array) =>
  String.fromCharCode(b[8] ?? 0, b[9] ?? 0, b[10] ?? 0, b[11] ?? 0);

const isMpegAudioFrameSync = (b: Buffer): boolean => {
  if (b.length < 4) return false;
  const b0 = b[0] ?? 0;
  const b1 = b[1] ?? 0;
  const b2 = b[2] ?? 0;
  // 11-bit frame sync (0xFFE0), MPEG version != 01 (reserved),
  // layer 01 (MP3) or 10 (MP2) — rejects reserved/ADTS AAC (00) and Layer I / UTF-16LE BOM 0xFF 0xFE (11),
  // bitrate index != 1111 (bad), sample rate != 11 (reserved).
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return false;
  const version = (b1 >> 3) & 0x03;
  const layer = (b1 >> 1) & 0x03;
  const bitrate = (b2 >> 4) & 0x0f;
  const sampleRate = (b2 >> 2) & 0x03;
  return (
    version !== 1 &&
    (layer === 1 || layer === 2) &&
    bitrate !== 0x0f &&
    sampleRate !== 3
  );
};

const MAGIC: Record<AttachmentMediaType, (b: Buffer) => boolean> = {
  "audio/mpeg": (b) =>
    b.subarray(0, 3).toString("latin1") === "ID3" || isMpegAudioFrameSync(b),
  "audio/aac": (b) => isAdtsAacBytes(b),
  "audio/wav": (b) =>
    b.subarray(0, 4).toString("latin1") === "RIFF" &&
    b.subarray(8, 12).toString("latin1") === "WAVE",
  "audio/ogg": (b) => b.subarray(0, 4).toString("latin1") === "OggS",
  "audio/webm": webm,
  "video/webm": webm,
  "video/mp4": (b) =>
    ftyp(b) && !ISO_BMFF_IMAGE.has(brand(b)) && !ISO_BMFF_AUDIO.has(brand(b)),
  "audio/mp4": (b) => ftyp(b) && !ISO_BMFF_IMAGE.has(brand(b)),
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
  "application/pdf": (b) => b.subarray(0, 5).toString("latin1") === "%PDF-",
  "application/zip": (b) =>
    b.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) ||
    b.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x05, 0x06])),
  "application/octet-stream": () => true,
};

const INLINE = (t: AttachmentMediaType) =>
  t.startsWith("image/") || t.startsWith("audio/") || t.startsWith("video/");

export const isIsoBmffMediaContainer = (bytes: Uint8Array) =>
  bytes.byteLength >= 12 &&
  String.fromCharCode(
    bytes[4] ?? 0,
    bytes[5] ?? 0,
    bytes[6] ?? 0,
    bytes[7] ?? 0,
  ) === "ftyp" &&
  !ISO_BMFF_IMAGE.has(brand(bytes));

export const isAdtsAacBytes = (bytes: Uint8Array) =>
  bytes.byteLength >= 2 &&
  bytes[0] === 0xff &&
  ((bytes[1] ?? 0) & 0xf6) === 0xf0;

export type VoiceAudioMime =
  | "audio/webm"
  | "audio/ogg"
  | "audio/mpeg"
  | "audio/wav"
  | "audio/mp4"
  | "audio/aac";

const VOICE_MIME_MAP: Record<string, VoiceAudioMime> = {
  "audio/webm": "audio/webm",
  "audio/ogg": "audio/ogg",
  "audio/mpeg": "audio/mpeg",
  "audio/mp3": "audio/mpeg",
  "audio/wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/x-wav": "audio/wav",
  "audio/mp4": "audio/mp4",
  "audio/x-m4a": "audio/mp4",
  "audio/m4a": "audio/mp4",
  "audio/aac": "audio/aac",
  "audio/x-aac": "audio/aac",
};

const AUDIO_EXT: Record<VoiceAudioMime, string> = {
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/webm": "webm",
};

export function validateVoiceAudioBytes(
  declaredContentType: string | undefined,
  bytes: Uint8Array,
): VoiceAudioMime | undefined {
  if (!bytes.byteLength || !declaredContentType) return undefined;
  const canonical =
    VOICE_MIME_MAP[
      declaredContentType.split(";")[0]?.trim().toLowerCase() ?? ""
    ];
  if (!canonical) return undefined;
  if (canonical === "audio/mp4")
    return isIsoBmffMediaContainer(bytes) ? "audio/mp4" : undefined;
  if (canonical === "audio/aac")
    return isAdtsAacBytes(bytes)
      ? "audio/aac"
      : isIsoBmffMediaContainer(bytes)
        ? "audio/mp4"
        : undefined;
  return MAGIC[canonical](Buffer.from(bytes)) ? canonical : undefined;
}

export function audioFilenameForMime(
  mimeType: string | undefined,
  stem = "audio",
): string {
  const canonical =
    VOICE_MIME_MAP[mimeType?.split(";")[0]?.trim().toLowerCase() ?? ""];
  return `${stem}.${canonical ? AUDIO_EXT[canonical] : "webm"}`;
}

export function attachmentMediaType(
  bytes: Uint8Array,
): AttachmentMediaType | undefined {
  const buffer = Buffer.from(bytes);
  return (Object.keys(MAGIC) as AttachmentMediaType[]).find(
    (t) => t !== "application/octet-stream" && MAGIC[t](buffer),
  );
}

export const fileMediaType = (head: Uint8Array): AttachmentMediaType =>
  attachmentMediaType(head) ?? "application/octet-stream";

export type UploadKind =
  | AttachmentMediaType
  | "text/plain"
  | "application/json";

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
    } catch {}
  }
  return "text/plain";
}

const ISO_BMFF_AUDIO_EXT_RE = /\.(?:m4a|m4b|m4p|aac)$/i;

export function uploadMediaType(
  bytes: Uint8Array,
  name?: string,
): AttachmentMediaType {
  const kind = uploadKind(bytes);
  if (kind === "text/plain" || kind === "application/json") {
    return "application/octet-stream";
  }
  // Safari/iOS MediaRecorder writes `audio/mp4` recordings in ISO BMFF containers whose `ftyp`
  // brand is often `mp42` or `isom` rather than `M4A `. Preserve magic-byte verification (only
  // already-verified non-image ISO BMFF containers qualify) while classifying `.m4a`/`.aac`
  // uploads as `audio/mp4` so they render as audio players and flow through native audio routing.
  if (kind === "video/mp4" && name && ISO_BMFF_AUDIO_EXT_RE.test(name.trim())) {
    return "audio/mp4";
  }
  return kind;
}

function isUnsafeUploadCp(cp: number): boolean {
  return (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x2f ||
    cp === 0x5c ||
    cp === 0xad ||
    cp === 0x61c ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x2028 && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x2069) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0xfeff ||
    (cp >= 0xe0000 && cp <= 0xe007f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

export function sanitizeUploadName(raw: string | undefined): string {
  const clean = Array.from(raw ?? "")
    .filter((ch) => !isUnsafeUploadCp(ch.codePointAt(0) ?? 0))
    .join("")
    .trim()
    .replace(/\s+/g, " ");
  if (clean === "" || clean === "." || clean === "..") return "file";
  let out = "";
  for (const ch of clean) {
    if (out.length + ch.length > UPLOAD_NAME_MAX) break;
    out += ch;
  }
  return out;
}

export type PendingCallCheck = (
  deviceId: DeviceId,
  callId: ToolCallId,
) => boolean;

interface StagedUpload {
  id: AttachmentId;
  conn: NodeConnection;
  deviceId: DeviceId;
  callId: ToolCallId;
  mediaType: AttachmentMediaType;
  name?: string | undefined;
  size: number;
  chunks: Buffer[];
  received: number;
  complete: boolean;
}

export interface AttachmentStoreOptions {
  dir: string;
  attachments: AttachmentsRepo;
  logger?: Logger;
  now?: () => number;
  maxPerUser?: number;
  maxStaged?: number;
  maxBytesPerUser?: number;
  maxUploadBytes?: number;
  jpeg?: JpegNormalizer;
}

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
  save(
    userId: UserId,
    callId: ToolCallId,
    media: { bytes: Uint8Array; mediaType: AttachmentMediaType; name?: string },
  ): Promise<Attachment>;
  put(
    conn: NodeConnection,
    params: AttachmentPutParams,
    isPending: PendingCallCheck,
  ): Promise<AttachmentPutResult>;
  claim(
    userId: UserId,
    deviceId: DeviceId,
    callId: ToolCallId,
    declared: readonly Attachment[] | undefined,
  ): Promise<Attachment[]>;
  dropConnection(conn: NodeConnection): void;
  dropCall(callId: ToolCallId): void;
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
  remove(userId: UserId, id: AttachmentId): Promise<boolean>;
  get(userId: UserId, id: AttachmentId): AttachmentRow | null;
  fileFor(id: AttachmentId): string;
  saveUpload(
    userId: UserId,
    upload: { bytes: Uint8Array; name: string; maxBytes?: number },
  ): Promise<Attachment>;
  claimUploads(
    userId: UserId,
    ids: readonly AttachmentId[],
  ): Attachment[] | null;
  evictUnclaimed(before?: number): Promise<number>;
  read(
    userId: UserId,
    id: AttachmentId,
  ): Promise<{ row: AttachmentRow; bytes: Uint8Array } | null>;
  readForModel(
    userId: UserId,
    id: AttachmentId,
  ): Promise<ModelAttachmentRead | null>;
}

const toAttachment = (r: AttachmentRow): Attachment => ({
  id: r.id,
  mediaType: r.mediaType,
  size: r.size,
  ...(r.name !== null ? { name: r.name } : {}),
});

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

  type CacheEntry =
    | { kind: "valid" }
    | { kind: "repaired"; bytes: Uint8Array }
    | { kind: "rejected"; reason: string };
  const cache = new Map<string, CacheEntry>();
  let cacheBytes = 0;
  const entryBytes = (e: CacheEntry) =>
    e.kind === "repaired" ? e.bytes.byteLength : 0;

  function cacheGet(key: string): CacheEntry | undefined {
    const hit = cache.get(key);
    if (!hit) return undefined;
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }

  function cacheSet(key: string, entry: CacheEntry) {
    const added = entryBytes(entry);
    if (added > 32 * 1024 * 1024) return;
    const prev = cache.get(key);
    if (prev) {
      cacheBytes -= entryBytes(prev);
      cache.delete(key);
    }
    while (cache.size >= 128 || cacheBytes + added > 32 * 1024 * 1024) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = cache.get(oldestKey);
      cache.delete(oldestKey);
      if (oldest) cacheBytes -= entryBytes(oldest);
    }
    cache.set(key, entry);
    cacheBytes += added;
  }

  function cacheDeleteId(id: AttachmentId) {
    for (const [k, v] of cache) {
      if (k.startsWith(`${id}:`)) {
        cacheBytes -= entryBytes(v);
        cache.delete(k);
      }
    }
  }

  const deleteFile = (id: AttachmentId) =>
    rm(join(bytesDir, id), { force: true }).catch(() => {});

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

  async function normalizeIncomingJpeg(
    bytes: Uint8Array,
    userId: UserId,
    mode: "upload" | "claim",
    callId?: ToolCallId,
  ) {
    const result = await jpeg.normalize(bytes);
    if (result.status === "valid" || result.status === "unverified")
      return { bytes: result.bytes, result };
    if (result.status === "repaired") {
      log.info(
        mode === "upload"
          ? "repaired malformed jpeg upload"
          : "repaired malformed jpeg attachment",
        {
          userId,
          ...(callId ? { callId } : {}),
          method: result.method,
          origSize: bytes.byteLength,
          repairedSize: result.bytes.byteLength,
        },
      );
      return { bytes: result.bytes, result };
    }
    if (result.status === "busy") {
      if (mode === "upload")
        throw new RpcError(
          ErrorCode.RateLimited,
          "image processing is busy; please try again",
        );
      const fallback = await structuralJpegNormalizer.normalize(bytes);
      if (fallback.status === "unverified" || fallback.status === "valid") {
        log.warn(
          "jpeg normalizer busy during device claim; stored structurally",
          { userId, callId },
        );
        return { bytes: fallback.bytes, result: fallback };
      }
    }
    log.warn("dropped an attachment whose bytes are not its media type", {
      userId,
      ...(callId ? { callId } : {}),
      reason: result.reason,
    });
    throw new RpcError(
      ErrorCode.InvalidParams,
      "the image is incomplete or corrupted",
    );
  }

  async function persistAndEvict(
    userId: UserId,
    id: AttachmentId,
    bytes: Uint8Array,
    meta: {
      callId: ToolCallId | "upload";
      mediaType: AttachmentMediaType;
      name: string | null;
      claimedAt: number | null;
      jpegResult?: JpegNormalizeResult;
    },
  ): Promise<Attachment> {
    await mkdir(bytesDir, { recursive: true, mode: 0o700 });
    await writeFile(join(bytesDir, id), bytes, { mode: 0o600 });
    const evicted = makeRoom(userId, bytes.byteLength);
    const row = options.attachments.create(userId, {
      id,
      callId: meta.callId,
      mediaType: meta.mediaType,
      size: bytes.byteLength,
      name: meta.name,
      createdAt: now(),
      claimedAt: meta.claimedAt,
    });
    if (
      meta.jpegResult &&
      (meta.jpegResult.status === "valid" ||
        meta.jpegResult.status === "repaired")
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
    return toAttachment(row);
  }

  async function store(
    userId: UserId,
    up: Pick<StagedUpload, "id" | "callId" | "mediaType" | "name" | "chunks">,
  ): Promise<Attachment | null> {
    let bytes: Uint8Array = Buffer.concat(up.chunks);
    if (!MAGIC[up.mediaType](Buffer.from(bytes))) {
      log.warn("dropped an attachment whose bytes are not its media type", {
        userId,
        callId: up.callId,
      });
      return null;
    }
    let jpegResult: JpegNormalizeResult | undefined;
    if (up.mediaType === "image/jpeg") {
      const normalized = await normalizeIncomingJpeg(
        bytes,
        userId,
        "claim",
        up.callId,
      );
      bytes = normalized.bytes;
      jpegResult = normalized.result;
    }
    return persistAndEvict(userId, up.id, bytes, {
      callId: up.callId,
      mediaType: up.mediaType,
      name: up.name ?? null,
      claimedAt: now(),
      ...(jpegResult !== undefined ? { jpegResult } : {}),
    });
  }

  return {
    async saveFile(userId, callId, file) {
      if (
        file.size <= 0 ||
        file.size > file.maxBytes ||
        file.size > LIMITS.fileBytes ||
        file.size > maxBytesPerUser
      ) {
        throw new RpcError(ErrorCode.InvalidParams, "the file is too large");
      }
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
      return toAttachment(row);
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
        if (params.mediaType === undefined || params.size === undefined)
          throw new RpcError(
            ErrorCode.InvalidParams,
            "the first chunk names the media type and the size",
          );
        if (
          !AttachmentMediaType.safeParse(params.mediaType).success ||
          !INLINE(params.mediaType)
        )
          throw new RpcError(ErrorCode.InvalidParams, "unsupported media type");
        if (params.size <= 0 || params.size > LIMITS.attachmentBytes)
          throw new RpcError(ErrorCode.InvalidParams, "the image is too large");
        if (!isPending(conn.identity.deviceId, params.callId))
          throw new RpcError(ErrorCode.InvalidParams, "no such call");
        if (
          [...staged.values()].filter((s) => s.callId === params.callId)
            .length >= MAX_ATTACHMENTS
        )
          throw new RpcError(
            ErrorCode.RateLimited,
            "too many images for one call",
          );
        if (staged.size >= maxStaged)
          throw new RpcError(
            ErrorCode.RateLimited,
            "too many uploads in flight",
          );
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
        if (!found || found.conn !== conn)
          throw new RpcError(ErrorCode.NotFound, "no such upload");
        up = found;
      }
      if (up.complete)
        throw new RpcError(
          ErrorCode.InvalidParams,
          "this upload is already complete",
        );
      if (params.chunk !== up.chunks.length)
        throw new RpcError(ErrorCode.InvalidParams, "chunks arrive in order");
      const piece = Buffer.from(params.data, "base64");
      if (!piece.length) {
        if (params.chunk === 0) staged.delete(up.id);
        throw new RpcError(ErrorCode.InvalidParams, "an empty chunk");
      }
      if (piece.length > CHUNK_BYTES)
        throw new RpcError(ErrorCode.InvalidParams, "chunk too large");
      if (up.received + piece.length > up.size)
        throw new RpcError(
          ErrorCode.InvalidParams,
          "the upload is larger than the declared size",
        );
      up.chunks.push(piece);
      up.received += piece.length;
      if (params.last) {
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
      if (!declared?.length) return [];
      const out: Attachment[] = [];
      for (const one of declared.slice(0, MAX_ATTACHMENTS)) {
        const up = staged.get(one.id);
        if (
          !up?.complete ||
          up.deviceId !== deviceId ||
          up.callId !== callId ||
          up.mediaType !== one.mediaType ||
          up.size !== one.size
        ) {
          if (up && (up.deviceId !== deviceId || up.callId !== callId))
            log.warn("dropped an attachment claimed by the wrong call", {
              userId,
              callId,
            });
          continue;
        }
        staged.delete(up.id);
        try {
          const stored = await store(userId, up);
          if (stored) out.push(stored);
        } catch (err) {
          if (err instanceof RpcError && err.code === ErrorCode.InvalidParams)
            continue;
          throw err;
        }
      }
      return out;
    },

    dropConnection: (conn) => {
      for (const [id, up] of staged) if (up.conn === conn) staged.delete(id);
    },
    dropCall: (callId) => {
      for (const [id, up] of staged)
        if (up.callId === callId) staged.delete(id);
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
      const size = bytes.byteLength;
      if (size === 0 || size > max || size > LIMITS.fileBytes)
        throw new RpcError(ErrorCode.InvalidParams, "the file is too large");
      const cleanName = sanitizeUploadName(upload.name);
      const mediaType = uploadMediaType(bytes, cleanName);
      if (mediaType.startsWith("image/") && size > LIMITS.attachmentBytes)
        throw new RpcError(ErrorCode.InvalidParams, "the image is too large");
      let jpegResult: JpegNormalizeResult | undefined;
      if (mediaType === "image/jpeg") {
        const normalized = await normalizeIncomingJpeg(bytes, userId, "upload");
        bytes = normalized.bytes;
        jpegResult = normalized.result;
      }
      return persistAndEvict(userId, newId("attachment"), bytes, {
        callId: "upload",
        mediaType,
        name: cleanName,
        claimedAt: null,
        ...(jpegResult !== undefined ? { jpegResult } : {}),
      });
    },

    claimUploads: (userId, ids) =>
      options.attachments.claim(userId, ids, now())?.map(toAttachment) ?? null,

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
      return bytes.byteLength === row.size ? { row, bytes } : null;
    },

    async readForModel(userId, id) {
      const loaded = await this.read(userId, id);
      if (!loaded) return null;
      if (loaded.row.mediaType !== "image/jpeg") return loaded;
      const key = `${loaded.row.id}:${loaded.row.size}`;
      const hit = cacheGet(key);
      if (hit) {
        return hit.kind === "repaired"
          ? { row: loaded.row, bytes: hit.bytes }
          : hit.kind === "rejected"
            ? { row: loaded.row, rejected: true, reason: hit.reason }
            : loaded;
      }
      const res = await jpeg.normalize(loaded.bytes, {
        maxOutputBytes: Math.max(
          LIMITS.attachmentBytes,
          loaded.bytes.byteLength,
        ),
      });
      switch (res.status) {
        case "valid":
          cacheSet(key, { kind: "valid" });
          return loaded;
        case "unverified":
          if (res.bytes.byteLength !== loaded.bytes.byteLength) {
            cacheSet(key, { kind: "repaired", bytes: res.bytes });
            return { row: loaded.row, bytes: res.bytes };
          }
          cacheSet(key, { kind: "valid" });
          return loaded;
        case "rejected":
          log.warn("rejected unreadable stored jpeg attachment for model", {
            userId,
            attachmentId: loaded.row.id,
            reason: res.reason,
          });
          cacheSet(key, { kind: "rejected", reason: res.reason });
          return { row: loaded.row, rejected: true, reason: res.reason };
        case "repaired":
          log.info("repaired stored jpeg attachment for model", {
            userId,
            attachmentId: loaded.row.id,
            method: res.method,
            origSize: loaded.bytes.byteLength,
            repairedSize: res.bytes.byteLength,
          });
          cacheSet(key, { kind: "repaired", bytes: res.bytes });
          return { row: loaded.row, bytes: res.bytes };
        case "busy":
          log.warn(
            "jpeg normalizer busy during model read; omitting image without caching",
            { userId, attachmentId: loaded.row.id, reason: res.reason },
          );
          return {
            row: loaded.row,
            bytes: undefined,
            rejected: false,
            busy: true,
            reason: res.reason,
          };
      }
    },

    get: (userId, id) => options.attachments.get(userId, id),
    fileFor: (id) => join(bytesDir, id),
  };
}
