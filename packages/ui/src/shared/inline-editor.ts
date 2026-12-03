/**
 * DF-18: the one list/editor pattern. A list's Add or Edit opens its editor where the button
 * is (the caller renders it inside the clicked row, or under the Add button), never at the end
 * of the list. One key at a time, so only one editor is ever open. Opening scrolls the editor
 * into view inside the app's scroll pane (DF-14) and moves focus into it; Cancel or Save hands
 * focus back to the button that opened it.
 */
import { useCallback, useEffect, useRef, useState } from "react";

export interface InlineEditor<K> {
  /** The open editor's key, or undefined when none is open. */
  editing: K | undefined;
  /** Opens `key`'s editor; `opener` is the button that asked, and gets focus back on close. */
  open: (key: K, opener?: HTMLElement) => void;
  close: () => void;
  /**
   * For the editor's root element. Give it `tabIndex={-1}` so it can hold focus without
   * joining the tab order.
   */
  ref: (element: HTMLElement | null) => void;
}

export function useInlineEditor<K>(initial?: K): InlineEditor<K> {
  const [editing, setEditing] = useState<K | undefined>(initial);
  const opener = useRef<HTMLElement | null>(null);
  const returning = useRef(false);

  const open = useCallback((key: K, from?: HTMLElement) => {
    opener.current = from ?? null;
    returning.current = false;
    setEditing(key);
  }, []);
  const close = useCallback(() => {
    returning.current = true;
    setEditing(undefined);
  }, []);
  const ref = useCallback((element: HTMLElement | null) => {
    if (!element) return;
    // `nearest`: an editor already on screen stays put; one below the fold comes up just far
    // enough, without jumping the row it belongs to off the top.
    element.scrollIntoView({ block: "nearest" });
    element.focus({ preventScroll: true });
  }, []);

  // Every render, not only the one that closed the editor: a Save keeps the row's buttons
  // disabled until the write settles, and a disabled button can't take focus yet.
  useEffect(() => {
    if (!returning.current) return;
    const target = opener.current;
    if (!target?.isConnected) {
      returning.current = false;
      return;
    }
    if ((target as HTMLButtonElement).disabled) return;
    target.focus();
    returning.current = false;
  });

  return { editing, open, close, ref };
}
