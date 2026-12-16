/**
 * OB-48: the files waiting in the chat box.
 *
 * A file is uploaded as soon as it is added (`uploadFile`, OB-47), so Send only has to name
 * ids the Hub already holds. Until then the strip shows a thumbnail for an image (an object
 * URL of the local bytes — never base64 in text) or a chip with its name and size, a progress
 * bar while it uploads, and "Couldn't upload" with Retry when it fails. A failed file blocks
 * Send rather than letting the message go out without it.
 *
 * A pasted screenshot has no useful name (`image.png` at best), so it becomes `image-1.png`,
 * `image-2.png`, … and the composer writes `[image-1.png]` into the text at the cursor: the
 * message keeps saying which picture it means (Sarel 2026-11-11).
 */
import { UploadError, type UploadFileOptions } from "@bokybot/client";
import { type Attachment, MAX_ATTACHMENTS } from "@bokybot/protocol";
import { useEffect, useState } from "react";
import { fileSize } from "./AttachmentList.tsx";

/** OB-47's `uploadFile`, narrowed so tests can answer without a Hub. */
export type Upload = (
  file: Blob,
  name: string,
  options?: UploadFileOptions,
) => Promise<Attachment>;

/** One file in the composer's draft, before (or instead of) a sent message's attachment. */
export interface DraftAttachment {
  /** A local key: the Hub's id only exists once the upload finishes. */
  key: string;
  /** What the strip and the `[name]` token call it. */
  name: string;
  file: Blob;
  mediaType: string;
  status: "uploading" | "done" | "failed";
  /** Bytes sent so far and the file's size, for the progress bar. */
  sent: number;
  total: number;
  /** Human-readable reason when `status === "failed"`. */
  error?: string | undefined;
  /** The Hub's id, once the upload succeeded. */
  attachmentId?: Attachment["id"] | undefined;
  /** A still page's thumbnail source (the visual proof); a real draft makes an object URL. */
  previewUrl?: string | undefined;
  /**
   * The `[name]` the composer wrote into the text when this file was pasted. A picked or
   * dropped file has none: nothing in the text names it, so removing it leaves the words
   * alone (Sol, #461).
   */
  token?: string | undefined;
  /**
   * Where `token` landed. Edits before it move it; if it is deleted or moved some other way,
   * removal takes the occurrence nearest this spot, so a copy the person typed elsewhere is
   * kept.
   */
  tokenAt?: number | undefined;
}

/**
 * OB-48: a screenshot or a copied image reaches the clipboard as `image.png` (or with no
 * name at all). That is not a name the person chose, so the draft gives it `image-N.png`.
 */
export function pastedImageNeedsName(file: {
  name: string;
  type: string;
}): boolean {
  const name = file.name.trim();
  return (
    file.type.startsWith("image/") &&
    (name === "" || /^image\.(png|jpe?g|gif|webp)$/i.test(name))
  );
}

/**
 * OB-48: `image-1.png`, `image-2.png`, … `from` is the draft's next number, so a number is
 * never reused after its preview was removed; a name already in the draft is skipped. The
 * returned `next` is what the draft keeps for the following paste.
 */
export function nextPastedImageName(
  used: Iterable<string>,
  from = 1,
): { name: string; next: number } {
  const names = new Set(used);
  let n = Number.isFinite(from) ? Math.max(1, Math.floor(from)) : 1;
  while (names.has(`image-${n}.png`)) n++;
  return { name: `image-${n}.png`, next: n + 1 };
}

/**
 * OB-48: a picked or dropped file keeps its own name. A second `notes.txt` becomes
 * `notes (2).txt`, a third `notes (3).txt`: the draft never holds two files with one label
 * and the `[name]` token stays unambiguous.
 */
export function uniqueName(name: string, used: Iterable<string>): string {
  const names = new Set(used);
  if (!names.has(name)) return name;
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  for (let n = 2; ; n++) {
    const candidate = `${base} (${n})${extension}`;
    if (!names.has(candidate)) return candidate;
  }
}

/**
 * OB-48: writes `[name]` into the text at the cursor, with a space on either side where the
 * surrounding text would otherwise run into the token. The cursor stays right after the
 * last token, ready for the sentence that refers to it.
 */
export function insertTokensAt(
  text: string,
  cursor: number,
  names: readonly string[],
): { text: string; cursor: number } {
  if (names.length === 0) return { text, cursor };
  const at = Number.isFinite(cursor)
    ? Math.max(0, Math.min(Math.floor(cursor), text.length))
    : text.length;
  const before = text.slice(0, at);
  const after = text.slice(at);
  const lead = before !== "" && !/\s$/.test(before) ? " " : "";
  const trail = after !== "" && !/^\s/.test(after) ? " " : "";
  const tokens = names.map((name) => `[${name}]`).join(" ");
  return {
    text: `${before}${lead}${tokens}${trail}${after}`,
    cursor: at + lead.length + tokens.length,
  };
}

/**
 * OB-48: the index each token lands on when `insertTokensAt` writes it into the text from
 * `from` on, or -1 if it somehow is not there (removal then falls back to the nearest
 * occurrence).
 */
export function insertedTokenPositions(
  text: string,
  from: number,
  tokens: readonly string[],
): number[] {
  let at = from;
  return tokens.map((token) => {
    const found = text.indexOf(token, at);
    if (found >= 0) at = found + token.length;
    return found;
  });
}

/**
 * OB-48: where a token moved to after the draft changed from `from` to `to`. A position
 * before the edit stays, one after it shifts with the text, and one inside the replaced
 * stretch is gone. `undefined` in, `undefined` out: a file with no token has no position.
 */
export function movedTokenPosition(
  at: number | undefined,
  from: string,
  to: string,
): number | undefined {
  if (at === undefined) return undefined;
  if (from === to) return at;
  const max = Math.min(from.length, to.length);
  let prefix = 0;
  while (prefix < max && from[prefix] === to[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < max - prefix &&
    from[from.length - 1 - suffix] === to[to.length - 1 - suffix]
  )
    suffix++;
  const replacedFrom = prefix;
  const replacedTo = from.length - suffix;
  if (at < replacedFrom) return at;
  if (at >= replacedTo) return at + (to.length - from.length);
  return undefined;
}

/**
 * OB-48: takes ONE occurrence of a token out of the text, and the space it leaves double, so
 * removing a preview reads as if that reference was never written (Sol, #461). `at` is where
 * the composer inserted it; when the text has moved, the occurrence nearest that spot is
 * taken, so a copy the person typed themselves stays. A picked or dropped file has no token,
 * and its removal never calls this.
 */
export function removeToken(text: string, token: string, at?: number): string {
  let index = -1;
  if (at === undefined || at < 0) {
    index = text.indexOf(token);
  } else if (text.startsWith(token, at)) {
    index = at;
  } else {
    let nearest = Number.POSITIVE_INFINITY;
    for (let i = text.indexOf(token); i >= 0; i = text.indexOf(token, i + 1)) {
      const distance = Math.abs(i - at);
      if (distance < nearest) {
        nearest = distance;
        index = i;
      }
    }
  }
  if (index < 0) return text;
  const before = text.slice(0, index);
  const after = text.slice(index + token.length);
  if (before.endsWith(" ") && after.startsWith(" "))
    return before.slice(0, -1) + after;
  if (before.endsWith(" ")) return before.slice(0, -1) + after;
  if (after.startsWith(" ")) return before + after.slice(1);
  return before + after;
}

/** Maps a failed upload error to a short, actionable sentence for the draft tile. */
export function uploadErrorText(error: unknown, isImage: boolean): string {
  if (error instanceof UploadError) {
    if (error.code === "too_large" || error.status === 413) {
      return isImage ? "Image is too large (max 5 MB)" : "File is too large";
    }
    if (error.code === "signed_out" || error.status === 401) {
      return "Sign in again to upload";
    }
    if (error.code === "origin" || error.status === 403) {
      return "Upload blocked — reload and try again";
    }
    if (error.code === "invalid" || error.status === 400) {
      return "File was empty or unreadable";
    }
    if (error.code === "unreadable") {
      return "Couldn't read file — try selecting it again";
    }
    if (error.code === "disconnected") {
      return "Upload failed — check connection";
    }
    if (error.status >= 500) {
      return "Server error while uploading — try again";
    }
  }
  return "Couldn't upload";
}

/** The most files one draft holds, the Hub's own per-message limit (OB-47). */
export const DRAFT_LIMIT = MAX_ATTACHMENTS;

/**
 * OB-48: the preview strip above the textarea. Each tile opens the lightbox with its full-size
 * bytes, and its ✕ removes the file from the draft — and, for a pasted file, the one `[name]`
 * token the composer wrote (a picked or dropped file was never named in the text).
 */
export function ComposerAttachments({
  items,
  onRemove,
  onRetry,
  onPreview,
}: {
  items: readonly DraftAttachment[];
  onRemove: (item: DraftAttachment) => void;
  onRetry: (item: DraftAttachment) => void;
  onPreview: (item: DraftAttachment, src: string) => void;
}) {
  if (items.length === 0) return null;
  return (
    <ul
      aria-label="Files to send"
      className="mb-2 flex max-h-[27dvh] flex-wrap items-start gap-3 overflow-y-auto overscroll-contain pt-2 pr-2 md:max-h-none md:overflow-visible"
    >
      {items.map((item) => (
        <DraftTile
          key={item.key}
          item={item}
          onRemove={onRemove}
          onRetry={onRetry}
          onPreview={onPreview}
        />
      ))}
    </ul>
  );
}

function DraftTile({
  item,
  onRemove,
  onRetry,
  onPreview,
}: {
  item: DraftAttachment;
  onRemove: (item: DraftAttachment) => void;
  onRetry: (item: DraftAttachment) => void;
  onPreview: (item: DraftAttachment, src: string) => void;
}) {
  const [url, setUrl] = useState<string | undefined>(item.previewUrl);
  // The object URL belongs to this draft item: removing it, sending it or leaving the chat
  // unmounts the tile and revokes it. Made in the effect, not at add time, so StrictMode's
  // mount/unmount pass makes a fresh one instead of revoking the only copy.
  useEffect(() => {
    if (item.previewUrl !== undefined) {
      setUrl(item.previewUrl);
      return;
    }
    if (typeof URL.createObjectURL !== "function") return;
    const next = URL.createObjectURL(item.file);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [item.file, item.previewUrl]);
  const image = item.mediaType.startsWith("image/");
  return (
    <li className="flex max-w-full min-w-0 flex-col items-start gap-1">
      <div className="relative inline-flex max-w-full min-w-0 items-center gap-1">
        {image ? (
          <button
            type="button"
            onClick={() => {
              if (url !== undefined) onPreview(item, url);
            }}
            aria-label={`Preview ${item.name}`}
            className="size-14 shrink-0 overflow-hidden rounded-card border border-border bg-bg"
          >
            {url !== undefined ? (
              <img
                src={url}
                alt={item.name}
                className="size-full object-cover"
              />
            ) : (
              <span
                aria-hidden="true"
                className="grid size-full place-items-center"
              >
                <span className="icon-mask icon-image size-6 text-muted" />
              </span>
            )}
          </button>
        ) : (
          <span className="flex min-h-14 max-w-56 min-w-0 items-center gap-2 rounded-card border border-border bg-bg py-2 pr-6 pl-2">
            <span
              aria-hidden="true"
              className="icon-mask icon-file size-5 shrink-0 text-muted"
            />
            <span className="min-w-0">
              <span
                className="block truncate text-xs font-medium"
                title={item.name}
                dir="auto"
              >
                {item.name}
              </span>
              <span className="block text-xs text-muted">
                {fileSize(item.total)}
              </span>
            </span>
          </span>
        )}
        <button
          type="button"
          onClick={() => onRemove(item)}
          aria-label={`Remove ${item.name}`}
          // OB-48: on the preview's top-right corner, as chat apps place it, overlapping the
          // thumbnail instead of floating beside it.
          className="flex size-11 shrink-0 md:absolute md:-top-2 md:-right-2 md:size-7 items-center justify-center rounded-full border border-border bg-surface text-xs text-muted shadow-sm hover:text-fg"
        >
          ✕
        </button>
      </div>
      <div className="flex min-w-0 flex-col">
        {item.status === "uploading" ? (
          <>
            <progress
              aria-label={`Uploading ${item.name}`}
              max={item.total > 0 ? item.total : 1}
              value={item.sent}
              className="mt-1 h-1 w-16"
            />
            <span className="text-xs text-muted">Uploading…</span>
          </>
        ) : item.status === "failed" ? (
          <div
            role="alert"
            className="flex max-w-[16rem] min-w-0 flex-col items-start gap-1 text-xs text-danger"
          >
            <span className="break-words">
              {item.error ?? "Couldn't upload"}
            </span>
            <button
              type="button"
              onClick={() => onRetry(item)}
              className="min-h-9 rounded-card border border-danger/40 px-2.5 text-xs font-medium text-danger underline"
            >
              Retry
            </button>
          </div>
        ) : null}
      </div>
    </li>
  );
}
