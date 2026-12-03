import { Window } from "happy-dom";

/**
 * Installs a happy-dom window as the DOM globals React Testing Library needs, and returns a
 * function that puts the previous globals back. Only what React needs is replaced: `Event`,
 * `WebSocket`, `fetch` and friends stay the runtime's own, and nothing leaks into other
 * test files because the caller restores in `afterAll`.
 */
const KEYS = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLIFrameElement",
  "Node",
  "Element",
  "Text",
  "MutationObserver",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
] as const;

export function registerDom(): () => void {
  const win = new Window({ url: "http://localhost/" });
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = new Map<string, { had: boolean; value: unknown }>();
  for (const key of KEYS) {
    saved.set(key, { had: key in g, value: g[key] });
    const value =
      key === "window" ? win : (win as unknown as Record<string, unknown>)[key];
    Object.defineProperty(g, key, {
      value:
        typeof value === "function" && key === "getComputedStyle"
          ? win.getComputedStyle.bind(win)
          : value,
      configurable: true,
      writable: true,
    });
  }
  return () => {
    for (const [key, { had, value }] of saved) {
      if (had) {
        Object.defineProperty(g, key, {
          value,
          configurable: true,
          writable: true,
        });
      } else {
        delete g[key];
      }
    }
    win.happyDOM.close().catch(() => {});
  };
}
