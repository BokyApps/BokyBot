/**
 * OB-48: one image, big enough to read (Sarel 2026-11-11: "clicking on it makes a popout
 * with a higher res image in case user wants to inspect it").
 *
 * The same dialog serves a preview waiting in the chat box and an image on a sent message.
 * It is a modal for everyone: `role="dialog"`, `aria-modal`, and the file's own name as its
 * label. The name is untrusted text (INV-21) and renders as text, never as markup.
 *
 * Esc, the Close button and a click on the backdrop all close it, and focus goes back to
 * whatever opened it — in the composer, the thumbnail the person clicked. Tab stays inside
 * the dialog: from the last control it wraps to the first (Sol, #461).
 */
import { useEffect, useId, useRef } from "react";

/** The controls a Tab press may land on inside the dialog, in document order. */
function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  );
}

export interface ImageLightboxProps {
  /** Where the browser reads the bytes: an object URL for a draft, the Hub's route for a sent image. */
  src: string;
  /** The file name, shown as the title and used as the image's alt text. */
  name: string;
  onClose: () => void;
}

export function ImageLightbox({ src, name, onClose }: ImageLightboxProps) {
  const title = useId();
  const closeButton = useRef<HTMLButtonElement | null>(null);
  const dialog = useRef<HTMLDivElement | null>(null);
  // A fresh arrow each render is normal (`setOpen(undefined)`); keep the latest without
  // re-running the mount effect, which would steal focus back and re-register the listener.
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const active = document.activeElement;
    const opener = active instanceof HTMLElement ? active : undefined;
    closeButton.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close.current();
        return;
      }
      if (event.key !== "Tab") return;
      const root = dialog.current;
      if (!root) return;
      const focusable = focusableIn(root);
      const first = focusable[0];
      const last = focusable.at(-1);
      if (!first || !last) {
        event.preventDefault();
        return;
      }
      const current = document.activeElement;
      const inside = current instanceof HTMLElement && root.contains(current);
      if (event.shiftKey && (!inside || current === first)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (!inside || current === last)) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      opener?.focus();
    };
  }, []);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      {/* A sibling button, as TracePanel's backdrop: a click outside closes, without a click
          handler on a static element and without swallowing the dialog's own clicks. */}
      <button
        type="button"
        tabIndex={-1}
        aria-label="Close image preview"
        onClick={() => close.current()}
        className="absolute inset-0 bg-black/70"
      />
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title}
        className="relative flex max-h-[calc(100dvh-2rem)] overflow-y-auto max-w-[95vw] flex-col items-center gap-2"
      >
        <h2
          id={title}
          dir="auto"
          className="max-w-full truncate rounded-card bg-surface px-3 py-1 text-sm font-medium text-fg"
        >
          {name}
        </h2>
        <img
          src={src}
          alt={name}
          className="max-h-[calc(100dvh-6rem)] max-w-[90vw] rounded-card border border-border bg-bg object-contain"
        />
        <button
          ref={closeButton}
          type="button"
          onClick={() => close.current()}
          className="min-h-11 rounded-card border border-border bg-surface px-4 text-sm text-fg"
        >
          Close
        </button>
      </div>
    </div>
  );
}
