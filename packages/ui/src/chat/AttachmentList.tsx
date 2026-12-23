/**
 * U-23/DF-28: the media a message or trace step references, rendered inline.
 *
 * An image is a typed attachment, never bytes lifted out of text: the id points at the Hub's
 * `GET /api/attachments/<id>`, which serves the bytes only to the session that owns them. Tool
 * output stays text, so a `data:image/...` URL a page injected is characters, not an image
 * (INV-06).
 */
import { attachmentPath } from "@bokybot/client";
import type { Attachment } from "@bokybot/protocol";

/** Where the browser fetches one attachment's bytes: same-origin, session cookie and all. */
export function attachmentUrl(id: Attachment["id"]): string {
  return attachmentPath(id);
}

/** OB-31: the same bytes, always as a download (the Hub sends `content-disposition`). */
export function downloadUrl(id: Attachment["id"]): string {
  return `${attachmentPath(id)}?download=1`;
}

/** Whether the chat shows it inline; anything else is a file to download (OB-31). */
export const isMedia = (a: Pick<Attachment, "mediaType">) =>
  /^(image|audio|video)\//.test(a.mediaType);

/** "12 KB", "3.4 MB". */
export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let n = bytes / 1024;
  let unit = 0;
  while (n >= 1024 && unit < units.length - 1) {
    n /= 1024;
    unit++;
  }
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${units[unit]}`;
}

const FILE_ICON: Partial<Record<Attachment["mediaType"], string>> = {
  "application/pdf": "📕",
  "application/zip": "🗜️",
};

/**
 * OB-31: a file a bot sent. Never opened in the page: the link downloads it (the Hub serves
 * it as an attachment), and the name is the file's own, shown as text.
 *
 * Live-testing fix 2: the card paints with tokens only (`bg-surface-2`, `text-fg`,
 * `border-border`, a filled `bg-surface` Download control), so it stays crisp both inside a
 * white `.pixel-bubble` — which pins every token to its light value — and outside one, where
 * the dark theme's tokens hold (a file in the trace panel).
 */
function FileCard({ attachment }: { attachment: Attachment }) {
  const name = attachment.name ?? "file";
  return (
    <div className="flex min-w-0 max-w-full items-center gap-3 rounded-card border border-border bg-surface-2 px-3 py-2 text-fg">
      <span aria-hidden="true" className="text-2xl">
        {FILE_ICON[attachment.mediaType] ?? "📄"}
      </span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium" title={name} dir="auto">
          {name}
        </div>
        <div className="text-xs text-muted">{fileSize(attachment.size)}</div>
      </div>
      <a
        href={downloadUrl(attachment.id)}
        download={name}
        aria-label={`Download ${name}`}
        className="flex min-h-11 shrink-0 items-center rounded-card border border-border bg-surface px-3 text-sm font-medium text-accent"
      >
        Download
      </a>
    </div>
  );
}

export function AttachmentList({
  attachments,
  onOpenImage,
}: {
  attachments: readonly Attachment[];
  /**
   * OB-48: open an image full size in a lightbox. Absent: the image stays a link to its
   * bytes, as U-23 shipped it (and as a standalone list in tests still shows).
   */
  onOpenImage?: ((attachment: Attachment) => void) | undefined;
}) {
  if (attachments.length === 0) return null;
  return (
    <ul aria-label="Attachments" className="flex max-w-full flex-wrap gap-2">
      {attachments.map((attachment) => {
        const name = attachment.name ?? "Attachment";
        const image = (
          // The name is the node's own file name and stays an escaped attribute.
          <img
            src={attachmentUrl(attachment.id)}
            alt={attachment.name ?? "Tool image"}
            loading="lazy"
            className="max-h-80 max-w-full rounded-card border border-border bg-bg object-contain"
          />
        );
        const isAudio = attachment.mediaType.startsWith("audio/");
        return (
          <li
            key={attachment.id}
            className={`min-w-0 max-w-full ${isAudio ? "w-full sm:w-auto" : ""}`}
          >
            {!isMedia(attachment) ? (
              <FileCard attachment={attachment} />
            ) : isAudio ? (
              // biome-ignore lint/a11y/useMediaCaption: The attachment contract has no caption track; retain native controls and the file link.
              <audio
                controls
                preload="metadata"
                src={attachmentUrl(attachment.id)}
                aria-label={attachment.name ?? "Audio attachment"}
                className="block w-full min-w-[13rem] max-w-full sm:min-w-[16rem]"
              />
            ) : attachment.mediaType.startsWith("video/") ? (
              // biome-ignore lint/a11y/useMediaCaption: Generated attachments supply no caption track; do not invent captions.
              <video
                controls
                playsInline
                preload="metadata"
                src={attachmentUrl(attachment.id)}
                aria-label={attachment.name ?? "Generated video"}
                className="max-h-80 max-w-full rounded-card border border-border bg-bg"
              />
            ) : onOpenImage ? (
              <button
                type="button"
                onClick={() => onOpenImage(attachment)}
                aria-label={`Open ${name} full size`}
                className="block"
              >
                {image}
              </button>
            ) : (
              <a
                href={attachmentUrl(attachment.id)}
                target="_blank"
                rel="noreferrer"
                className="block"
              >
                {image}
              </a>
            )}
            {isMedia(attachment) ? (
              <div className="flex flex-wrap items-center gap-x-3">
                <a
                  href={downloadUrl(attachment.id)}
                  download={attachment.name ?? true}
                  className="inline-flex min-h-11 items-center py-2 text-sm text-accent underline"
                >
                  Download
                </a>
                {!attachment.mediaType.startsWith("image/") ? (
                  <a
                    href={attachmentUrl(attachment.id)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex min-h-11 items-center py-2 text-sm text-accent underline"
                  >
                    Open {attachment.name ?? (isAudio ? "audio" : "video")}
                  </a>
                ) : null}
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
