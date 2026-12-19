/** OB-47: render uploaded attachments for models (images as bytes, small text fenced, others named). */
import type { UserId } from "@bokybot/protocol";
import { type Attachment, MAX_ATTACHMENTS } from "@bokybot/protocol";
import {
  type AttachmentStore,
  UPLOAD_TEXT_MAX_BYTES,
  uploadKind,
} from "../attachments/store.ts";
import { cleanUntrusted, fenceUntrusted } from "./untrusted.ts";

export interface LoadedAttachment {
  meta: Attachment;
  kind: "image" | "text" | "file";
  bytes?: Uint8Array;
  text?: string;
  unreadableReason?: string;
  temporarilyUnavailable?: boolean;
}

const IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
const LABEL_WS_RE = /[\r\n\t]+/g;

function labelName(attachment: Attachment): string {
  const raw = attachment.name ?? attachment.id.slice(0, 12);
  const clean = cleanUntrusted(raw)
    .replaceAll('"', "'")
    .replace(LABEL_WS_RE, " ");
  let out = "";
  for (const ch of clean) {
    if (out.length + ch.length > 128) break;
    out += ch;
  }
  return out;
}

export async function loadAttachments(
  store:
    | (Pick<AttachmentStore, "read"> &
        Partial<Pick<AttachmentStore, "readForModel">>)
    | undefined,
  userId: UserId,
  attachments: readonly Attachment[] | undefined,
): Promise<LoadedAttachment[]> {
  const out: LoadedAttachment[] = [];
  for (const meta of (attachments ?? []).slice(0, MAX_ATTACHMENTS)) {
    if (IMAGE_TYPES.has(meta.mediaType)) {
      const read = store
        ? store.readForModel
          ? await store.readForModel(userId, meta.id)
          : await store.read(userId, meta.id)
        : null;
      if (read && "rejected" in read && read.rejected) {
        out.push({ meta, kind: "image", unreadableReason: read.reason });
      } else if (read && "busy" in read && read.busy) {
        out.push({ meta, kind: "image", temporarilyUnavailable: true });
      } else {
        out.push({
          meta,
          kind: "image",
          ...(read?.bytes ? { bytes: read.bytes } : {}),
        });
      }
      continue;
    }
    const maybeText =
      meta.mediaType === "application/octet-stream" &&
      meta.size <= UPLOAD_TEXT_MAX_BYTES;
    const read = store && maybeText ? await store.read(userId, meta.id) : null;
    if (maybeText && read) {
      const kind = uploadKind(read.bytes);
      if (kind === "text/plain" || kind === "application/json") {
        try {
          out.push({
            meta,
            kind: "text",
            text: new TextDecoder("utf-8", { fatal: true }).decode(read.bytes),
          });
          continue;
        } catch {
          // Invalid UTF-8 falls back to plain named file.
        }
      }
    }
    out.push({ meta, kind: "file" });
  }
  return out;
}

export function attachmentSection(
  loaded: readonly LoadedAttachment[],
  options: { full: boolean },
): string {
  const lines: string[] = [];
  for (const one of loaded) {
    const name = labelName(one.meta);
    if (one.kind === "image") {
      if (one.unreadableReason) {
        lines.push(
          options.full
            ? `[An attached image "${name}" could not be decoded because the file appears malformed or corrupted. Let the user know so they can re-save or re-send it as PNG.]`
            : `Attached image "${name}" (could not be decoded; file appears malformed or corrupted).`,
        );
      } else if (one.temporarilyUnavailable) {
        lines.push(
          options.full
            ? `[An attached image "${name}" is temporarily unavailable while image processing is busy. Let the user know they can retry shortly.]`
            : `Attached image "${name}" (temporarily unavailable).`,
        );
      } else {
        lines.push(
          options.full
            ? `Attached image "${name}":`
            : `Attached image "${name}".`,
        );
      }
      continue;
    }
    if (one.kind === "text") {
      if (options.full) {
        lines.push(
          `Attached file "${name}":`,
          fenceUntrusted("file", cleanUntrusted(one.text ?? "")),
        );
      } else {
        lines.push(
          `Attached file "${name}" (a text file; its contents were shown when it was sent).`,
        );
      }
      continue;
    }
    lines.push(
      `Attached file "${name}" (${one.meta.mediaType}, ${one.meta.size} bytes): this bot can't open this kind of file yet.`,
    );
  }
  return lines.join("\n");
}
