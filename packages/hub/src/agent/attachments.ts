/**
 * OB-47: what a person's uploaded files look like to a model.
 *
 * A message's attachments reach the model in the order they were attached, each with a Hub
 * label naming it:
 *
 * - **Images** travel as image inputs, not text (H-44). An API brain gets them on
 *   `LlmMessage.images`; a runtime gets `TurnInput.images`. The label line stays so the
 *   model can refer to "image-1.png" by name.
 * - **Small text and JSON** (≤ 100 KB) is decoded and fenced as untrusted content (INV-10,
 *   INV-15): the file's bytes are a document the user chose, not instructions, and a
 *   prompt-injection line inside it must not pass for the user's own words. The text gets
 *   the same credential hold as a typed message (H-64, SEC-23) before it is built into the
 *   model's input.
 * - **Everything else** (a PDF, a zip, a binary) is named in a note and nothing more. The
 *   Hub never copies an upload into the bot's workspace: a shared bot's members all read
 *   that folder, the workspace can be a link the Hub does not control, and a copy would
 *   spend the same disk the upload budget already counts (OB-47 fix round). A follow-up
 *   card will let a model open PDFs and the like.
 *
 * Paths are never computed from an upload. The name is a label only, cleaned of separators
 * and controls by `sanitizeUploadName` when it is stored, and the bytes stay below
 * `attachments/<id>`.
 */
import type { UserId } from "@bokybot/protocol";
import { type Attachment, MAX_ATTACHMENTS } from "@bokybot/protocol";
import {
  type AttachmentStore,
  UPLOAD_TEXT_MAX_BYTES,
  uploadKind,
} from "../attachments/store.ts";
import { cleanUntrusted, fenceUntrusted } from "./untrusted.ts";

/** One attachment, read as far as the model needs it. */
export interface LoadedAttachment {
  meta: Attachment;
  kind: "image" | "text" | "file";
  /** Only for an image: the bytes as stored (omitted if unreadable, busy, or rejected). */
  bytes?: Uint8Array;
  /** Only for text or JSON: the decoded, cleaned text. */
  text?: string;
  /** Set when an attached image was rejected as corrupt/unrepairable before reaching the model. */
  unreadableReason?: string;
  /** Set when an attached image could not be verified this turn because image processing was busy. */
  temporarilyUnavailable?: boolean;
}

/** The name a label may show: cleaned, quoted and newline characters replaced, bounded. */
function labelName(attachment: Attachment): string {
  const raw = attachment.name ?? `${attachment.id.slice(0, 12)}`;
  const clean = cleanUntrusted(raw)
    .replaceAll('"', "'")
    .replace(/[\r\n\t]+/g, " ");
  let out = "";
  for (const ch of clean) {
    if (out.length + ch.length > 128) break;
    out += ch;
  }
  return out;
}

const isImage = (type: string) =>
  ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(type);

/**
 * Reads a message's attachments, skipping any whose bytes are gone: a label still reaches
 * the model, but an unreadable file never invents content. Only the protocol's first
 * `MAX_ATTACHMENTS` are read, as a message can't carry more.
 *
 * A person's text upload is `application/octet-stream` on the wire (the protocol enum has no
 * text type), so its kind is the Hub's own sniff of the stored bytes, the same call that
 * labelled and capped it at upload time.
 */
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
    const image = isImage(meta.mediaType);
    // Text is only ever an upload's `application/octet-stream` (OB-47); magic-number types
    // never need the whole file read here.
    const maybeText =
      meta.mediaType === "application/octet-stream" &&
      meta.size <= UPLOAD_TEXT_MAX_BYTES;
    if (image) {
      const read = store
        ? store.readForModel
          ? await store.readForModel(userId, meta.id)
          : await store.read(userId, meta.id)
        : null;
      if (read && "rejected" in read && read.rejected) {
        out.push({
          meta,
          kind: "image",
          unreadableReason: read.reason,
        });
      } else if (read && "busy" in read && read.busy) {
        out.push({
          meta,
          kind: "image",
          temporarilyUnavailable: true,
        });
      } else {
        out.push({
          meta,
          kind: "image",
          ...(read?.bytes ? { bytes: read.bytes } : {}),
        });
      }
      continue;
    }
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
          // Not valid UTF-8 after all: a plain file, named but not shown.
        }
      }
    }
    out.push({ meta, kind: "file" });
  }
  return out;
}

/**
 * The Hub's words about a message's attachments, in order. `full` renders the content the
 * model should read now (text inline); `names` is what a later turn or a DF-39 handoff says
 * about the same message, so its content is named without being re-sent. A file the model
 * can't open is only ever named: its bytes were never copied anywhere for it to read.
 */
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
        continue;
      }
      if (one.temporarilyUnavailable) {
        lines.push(
          options.full
            ? `[An attached image "${name}" is temporarily unavailable while image processing is busy. Let the user know they can retry shortly.]`
            : `Attached image "${name}" (temporarily unavailable).`,
        );
        continue;
      }
      lines.push(
        options.full
          ? `Attached image "${name}":`
          : `Attached image "${name}".`,
      );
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
