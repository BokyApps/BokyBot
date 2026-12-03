/**
 * AA-02: a share handed over by the Android shell becomes composer content.
 *
 * The bridge validates the JSON shape; this module is the second half: base64
 * becomes a `File`, names and media types are cleaned for display, and the
 * composer's own limits apply. Nothing here sends anything: the person still
 * presses Send.
 *
 * The chat protocol has no user-file upload yet (AA-06's file half depends on
 * one), so the composer holds the files in a tray and says they are not sent.
 * The text half works exactly as it does when typed.
 */
import { LIMITS, MAX_ATTACHMENTS } from "@bokybot/protocol";
import type { AndroidShare } from "./android-bridge.ts";

/** The composer takes the same number of files as one message's attachments. */
export const SHARE_MAX_FILES = MAX_ATTACHMENTS;
/**
 * No user upload exists, so the only existing cap to respect is the attachment
 * size the protocol already carries. The composer says when a file is over it.
 */
export const SHARE_MAX_FILE_BYTES = LIMITS.attachmentBytes;
export const SHARE_FILES_ERROR =
  "Some files weren't added: a chat takes up to 8 files of 5 MB each.";

export interface DecodedShare {
  text?: string;
  files: File[];
  /** A sentence for the tray when a file was too large or over the count. */
  error?: string;
}

export interface PendingChatShare extends DecodedShare {
  /** Distinguishes a new share from the last one the composer applied. */
  nonce: number;
}

const MAX_NAME = 255;
const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

function controlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    )
      return true;
  }
  return false;
}

/** A file name native sent is untrusted text, but it is only ever shown as text. */
export function shareFileName(value: string): string {
  let out = "";
  for (const char of value) {
    if (controlChars(char)) continue;
    if (out.length + char.length > MAX_NAME) break;
    out += char;
  }
  const trimmed = out.trim();
  return trimmed === "" ? "file" : trimmed;
}

/** A media type, or the safe generic one when native sent something else. */
export function shareMimeType(value: string): string {
  const lower = value.trim().toLowerCase();
  return MIME.test(lower) ? lower : "application/octet-stream";
}

function decodeBase64(value: string): Uint8Array<ArrayBuffer> | null {
  const padding = (4 - (value.length % 4)) % 4;
  const padded =
    padding === 0 ? value : value.padEnd(value.length + padding, "=");
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/**
 * A bridge share as composer content. Up to 8 files of 5 MB each get through;
 * anything over says so once, in the tray's own sentence, and is never sent.
 */
export function decodeAndroidShare(
  share: AndroidShare,
  FileCtor: typeof File | undefined = typeof File === "undefined"
    ? undefined
    : File,
): DecodedShare | undefined {
  const text =
    share.text !== undefined && share.text.trim() !== ""
      ? share.text
      : undefined;
  if (FileCtor === undefined) {
    if (text === undefined) return undefined;
    return {
      text,
      files: [],
      error: "Files can't be opened here; only the text was added.",
    };
  }

  let rejected = share.files.length > SHARE_MAX_FILES;
  const files: File[] = [];
  for (const entry of share.files.slice(0, SHARE_MAX_FILES)) {
    const bytes = decodeBase64(entry.dataBase64);
    if (bytes === null || bytes.length > SHARE_MAX_FILE_BYTES) {
      rejected = true;
      continue;
    }
    files.push(
      new FileCtor([bytes], shareFileName(entry.name), {
        type: shareMimeType(entry.mime),
      }),
    );
  }

  if (text === undefined && files.length === 0 && !rejected) return undefined;
  return {
    ...(text === undefined ? {} : { text }),
    files,
    ...(rejected ? { error: SHARE_FILES_ERROR } : {}),
  };
}
