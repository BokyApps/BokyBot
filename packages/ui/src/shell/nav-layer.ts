/**
 * Hooks bridging transient overlays and leaf dialogs onto the `nav-history.ts` layer stack.
 *
 * Modeled on `packages/ui/src/chat/history-lightbox.ts`:
 * - `useNavLayer(kind)` lets a component read/open/close a layer on `NavContext`, falling
 *   back to local `useState` when rendered outside `App` (e.g. standalone unit tests).
 * - `useBackDismiss(open, onDismiss, key)` lets a leaf dialog whose parent owns `open` push
 *   a `{ kind: "dialog", key }` layer when opened and dismiss cleanly on browser/Android Back,
 *   while avoiding double-closes on ×/Cancel/Escape/unmount or React StrictMode re-runs.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  MAX_LAYER_KEY,
  type NavLayer,
  type NavLayerKind,
  retainDialogLayer,
  useNav,
} from "./nav-history.ts";

const useIsomorphicLayoutEffect =
  typeof window === "undefined" ? useEffect : useLayoutEffect;

function findLayer(
  layers: readonly NavLayer[] | undefined,
  kind: NavLayerKind,
): NavLayer | undefined {
  if (!layers) return undefined;
  for (let i = layers.length - 1; i >= 0; i -= 1) {
    const entry = layers[i];
    if (entry?.kind === kind) return entry;
  }
  return undefined;
}

export function useNavLayer(kind: NavLayerKind): {
  open: boolean;
  key: string | undefined;
  show: (key?: string) => void;
  close: (key?: string) => void;
} {
  const nav = useNav();
  const navRef = useRef(nav);
  navRef.current = nav;
  const [local, setLocal] = useState<{ open: boolean; key?: string }>({
    open: false,
  });

  const show = useCallback(
    (key?: string) => {
      const controller = navRef.current;
      if (controller) {
        controller.openLayer(key !== undefined ? { kind, key } : { kind });
      } else {
        setLocal(key !== undefined ? { open: true, key } : { open: true });
      }
    },
    [kind],
  );

  const close = useCallback(
    (key?: string) => {
      const controller = navRef.current;
      if (controller) {
        controller.closeLayer(kind, key);
      } else {
        setLocal((curr) =>
          key === undefined || curr.key === key ? { open: false } : curr,
        );
      }
    },
    [kind],
  );

  if (nav) {
    const match = findLayer(nav.state.layers, kind);
    return {
      open: match !== undefined,
      key: match?.key,
      show,
      close,
    };
  }

  return {
    open: local.open,
    key: local.key,
    show,
    close,
  };
}

/**
 * Registers a leaf modal dialog on the nav layer stack while `open` is true.
 *
 * - Pushing happens in `useLayoutEffect` so it runs in the same user-activation turn as the
 *   click that opened the dialog.
 * - If Back (`popstate`) or a navigation `push` removes the dialog layer while `open` is
 *   still true, `onDismiss` is called once.
 * - If the dialog closes locally (`open` -> `false` or unmount) while its layer is still on
 *   the stack, `closeLayer("dialog", key)` pops/removes it without leaving a dead Back entry.
 * - Outside `NavContext`, this hook is a complete no-op.
 */
export function useBackDismiss(
  open: boolean,
  onDismiss: () => void,
  key: string,
): void {
  const nav = useNav();
  const navRef = useRef(nav);
  navRef.current = nav;

  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  const normalizedKey = key.slice(0, MAX_LAYER_KEY);
  const present =
    nav?.state.layers?.some(
      (entry) => entry.kind === "dialog" && entry.key === normalizedKey,
    ) ?? false;

  // "idle": no layer owned by this hook.
  // "pushing": openLayer() was called; waiting to observe `present === true`.
  // "active": layer observed in nav state; disappearance means Back/navigation dismissed us.
  const phaseRef = useRef<"idle" | "pushing" | "active">("idle");
  // Deferred cleanup token so React StrictMode's synchronous unmount+remount cancels the
  // scheduled close/release instead of popping the entry or pushing a duplicate.
  const pendingCloseRef = useRef<{
    key: string;
    cancelled: boolean;
    release: () => void;
  } | null>(null);

  useIsomorphicLayoutEffect(() => {
    if (!open) return;
    const controller = navRef.current;
    if (!controller) return;
    let release: () => void;
    if (
      pendingCloseRef.current !== null &&
      pendingCloseRef.current.key === normalizedKey
    ) {
      pendingCloseRef.current.cancelled = true;
      release = pendingCloseRef.current.release;
      pendingCloseRef.current = null;
    } else {
      release = retainDialogLayer(controller, normalizedKey);
    }
    if (phaseRef.current === "idle") {
      phaseRef.current = "pushing";
      controller.openLayer({ kind: "dialog", key: normalizedKey });
    }
    return () => {
      const token = { key: normalizedKey, cancelled: false, release };
      pendingCloseRef.current = token;
      queueMicrotask(() => {
        if (token.cancelled) return;
        if (pendingCloseRef.current === token) {
          pendingCloseRef.current = null;
        }
        token.release();
        if (phaseRef.current === "idle") return;
        phaseRef.current = "idle";
        navRef.current?.closeLayer("dialog", normalizedKey);
      });
    };
  }, [open, normalizedKey]);

  useIsomorphicLayoutEffect(() => {
    if (!open || !navRef.current) return;
    if (present) {
      if (phaseRef.current === "pushing") {
        phaseRef.current = "active";
      }
      return;
    }
    if (phaseRef.current === "active") {
      phaseRef.current = "idle";
      onDismissRef.current();
    }
  }, [open, present]);
}
