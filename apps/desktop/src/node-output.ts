/**
 * U-20 auto-pairing: how the Hub page in the desktop window receives its sidecar's login
 * output.
 *
 * The window shows the Hub's own page (same origin as its session and passkeys), and that page
 * gets no Tauri IPC at all (SEC-30, T3.06). So the shell pushes instead: while the bundled node
 * runs `login`, `src-tauri/src/lib.rs` evaluates `sidecar::node_output_script` in the page — but
 * only when the page's origin is the configured Hub's, because the output carries the check
 * code. The script stores the whole output so far in `NODE_OUTPUT_GLOBAL` (a page that loads
 * later still finds it) and dispatches `NODE_OUTPUT_EVENT` with the same text.
 *
 * In a plain browser nothing ever sets either, so this stays silent.
 */
import { type JoinPrompt, parseJoinPrompt } from "./join-output.ts";

/** Keep in step with `NODE_OUTPUT_EVENT` in `src-tauri/src/sidecar.rs`. */
export const NODE_OUTPUT_EVENT = "bokybot:node-output";
/** Keep in step with `NODE_OUTPUT_GLOBAL` in `src-tauri/src/sidecar.rs`. */
export const NODE_OUTPUT_GLOBAL = "__BOKY_NODE_OUTPUT__";

/**
 * Calls `handler` with the join prompt the shell already delivered, if any, then again for each
 * later delivery that parses. Each delivery is the whole output so far, not a chunk. Returns the
 * unsubscribe.
 */
export function watchLocalJoinPrompt(
  target: EventTarget,
  handler: (prompt: JoinPrompt) => void,
): () => void {
  const deliver = (text: unknown) => {
    // `parseJoinPrompt` refuses non-strings and oversized text (INV-23).
    const prompt = parseJoinPrompt(text as string);
    if (prompt) handler(prompt);
  };
  const onEvent = (event: Event) =>
    deliver((event as CustomEvent<unknown>).detail);
  target.addEventListener(NODE_OUTPUT_EVENT, onEvent);
  deliver((target as unknown as Record<string, unknown>)[NODE_OUTPUT_GLOBAL]);
  return () => target.removeEventListener(NODE_OUTPUT_EVENT, onEvent);
}
