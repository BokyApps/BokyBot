/**
 * OB-97: bots no longer stage wiki changes, so this list only shows changes that were
 * already waiting, and is empty (hidden) once they are decided.
 *
 * OB-64: the wiki changes waiting for the user. A bot's `wiki_write` or `wiki_ingest` from a
 * run that read outside content, or that nobody watched, is saved here instead of written
 * (see `staging.ts` on the Hub). The screen shows the proposed text, the page it targets and
 * why it waits, then Approve or Discard.
 *
 * Everything here is model output: the text is a React text child inside `<pre>`, never
 * markdown or HTML (INV-21), so an injected instruction reads as text and cannot run.
 */
import type { WikiPendingWrite } from "@bokybot/protocol";
import type { ReactElement } from "react";

const card =
  "flex min-w-0 flex-col gap-2 rounded-card border border-border bg-surface p-3";
const primary =
  "min-h-11 shrink-0 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";
const button =
  "min-h-11 shrink-0 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";
const mono =
  "max-w-full max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-card bg-bg p-2 text-xs";

/** Why the change is waiting, in plain words: never a source code or a page's text. */
export function pendingReasonText(write: WikiPendingWrite): string {
  return write.reason === "tainted"
    ? "This came from a run that read something outside your chat, such as a web page, a file, a device or another page. Check it before it goes into your wiki."
    : "This came from a run nobody was watching, such as a routine or a background job. Check it before it goes into your wiki.";
}

/** What the card calls the change: a page, or a source. */
export function pendingHeading(write: WikiPendingWrite): string {
  return write.kind === "write" ? write.title : `New source: ${write.title}`;
}

export interface WikiPendingListProps {
  writes: readonly WikiPendingWrite[];
  /** The change whose Approve or Discard is in flight. */
  busyId?: string | undefined;
  /** A refusal or failure for one change, in plain words. */
  error?: { id: string; message: string } | undefined;
  /** The whole text of a change, once its reader opened it. */
  texts?: Readonly<Record<string, string>> | undefined;
  /** Asked when the user opens the whole text of a change. */
  onReadText?: ((write: WikiPendingWrite) => void) | undefined;
  onApprove?: ((write: WikiPendingWrite) => void) | undefined;
  onDiscard?: ((write: WikiPendingWrite) => void) | undefined;
}

export function WikiPendingList({
  writes,
  busyId,
  error,
  texts = {},
  onReadText,
  onApprove,
  onDiscard,
}: WikiPendingListProps): ReactElement {
  return (
    <section
      aria-label="Waiting for you"
      className="flex min-w-0 flex-col gap-2"
    >
      <div>
        <h2 className="text-base font-semibold">Waiting for you</h2>
        <p className="mt-1 text-xs text-muted">
          Changes a bot saved for you to check. Your wiki stays as it is until
          you approve one.
        </p>
      </div>
      <ul className="flex flex-col gap-2">
        {writes.map((write) => {
          const cut = write.length > write.preview.length;
          const whole = texts[write.id];
          return (
            <li key={write.id} className={card}>
              <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-2">
                <h3 className="min-w-0 font-medium" dir="auto">
                  {pendingHeading(write)}
                </h3>
                <span className="shrink-0 rounded-full border border-border px-2 py-0.5 text-[10px] text-muted">
                  {write.kind === "write" ? "Page" : "Source"}
                </span>
              </div>
              {write.slug !== undefined ? (
                <p className="text-xs text-muted">
                  Page: <span className="break-words">{write.slug}</span>
                  {write.folder !== undefined && write.folder !== ""
                    ? ` · in ${write.folder}`
                    : ""}
                </p>
              ) : null}
              <p className="text-xs text-muted">{pendingReasonText(write)}</p>
              {write.summary !== undefined && write.summary !== "" ? (
                <p className="min-w-0 text-sm" dir="auto">
                  {write.summary}
                </p>
              ) : null}
              <pre className={mono} dir="auto">
                {write.preview}
                {cut ? "…" : ""}
              </pre>
              {cut ? (
                whole === undefined ? (
                  <button
                    type="button"
                    className="min-h-9 self-start rounded-card px-1 text-xs text-accent"
                    onClick={() => onReadText?.(write)}
                  >
                    Read the whole text
                  </button>
                ) : (
                  <pre className={mono} dir="auto">
                    {whole}
                  </pre>
                )
              ) : null}
              {error?.id === write.id ? (
                <p role="status" className="text-sm text-danger">
                  {error.message}
                </p>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={primary}
                  aria-label={`Approve ${write.title}`}
                  disabled={busyId !== undefined}
                  onClick={() => {
                    if (busyId === undefined) onApprove?.(write);
                  }}
                >
                  Approve
                </button>
                <button
                  type="button"
                  className={button}
                  aria-label={`Discard ${write.title}`}
                  disabled={busyId !== undefined}
                  onClick={() => {
                    if (busyId === undefined) onDiscard?.(write);
                  }}
                >
                  Discard
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
