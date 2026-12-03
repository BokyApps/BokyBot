/**
 * OB-81 (Sol's review of #499): a full-size image that is a history entry. The entry
 * carries an opaque key for the image, and this hook remembers which image each of its
 * keys opened, so Back closes it and Forward reopens the same image. Two lightboxes on one
 * screen (a sent message's, the composer's draft) use different prefixes, so an entry only
 * reopens the lightbox that pushed it.
 *
 * Without history (a test renderer, the proof), it is plain local state, as before.
 */
import { useCallback, useRef, useState } from "react";
import { MAX_IMAGE_KEY, useNav } from "../shell/nav-history.ts";

export interface LightboxImage {
  src: string;
  name: string;
}

/** How many images one lightbox remembers for Forward; the oldest are forgotten first. */
const REMEMBERED = 50;

export function useHistoryLightbox(prefix: string): {
  shown: LightboxImage | undefined;
  open: (key: string, image: LightboxImage) => void;
  close: () => void;
} {
  const nav = useNav();
  const navRef = useRef(nav);
  navRef.current = nav;
  const images = useRef(new Map<string, LightboxImage>());
  const [local, setLocal] = useState<LightboxImage | undefined>(undefined);

  const open = useCallback(
    (key: string, image: LightboxImage) => {
      const id = `${prefix}:${key}`.slice(0, MAX_IMAGE_KEY);
      const remembered = images.current;
      remembered.delete(id);
      remembered.set(id, image);
      while (remembered.size > REMEMBERED) {
        const oldest = remembered.keys().next().value;
        if (oldest === undefined) break;
        remembered.delete(oldest);
      }
      const controller = navRef.current;
      if (controller) controller.push({ overlay: "lightbox", image: id });
      else setLocal(image);
    },
    [prefix],
  );

  const close = useCallback(() => {
    const controller = navRef.current;
    if (controller) controller.closeOverlay();
    else setLocal(undefined);
  }, []);

  const key = nav?.state.image;
  const shown = nav
    ? nav.state.overlay === "lightbox" &&
      key !== undefined &&
      key.startsWith(`${prefix}:`)
      ? images.current.get(key)
      : undefined
    : local;
  return { shown, open, close };
}
