/**
 * `@bokybot/desktop`: the pieces of the Tauri desktop shell (U-20) that live in TypeScript.
 *
 * The native side (window, tray, autostart, updater, sidecar) is Rust under `src-tauri/`;
 * this module holds the auto-pairing glue the Hub page runs (`packages/ui`'s boot), because
 * the signed-in session that approves the bundled node lives there.
 */

export {
  describeJoinPrompt,
  type JoinPrompt,
  parseJoinPrompt,
} from "./join-output.ts";
export {
  NODE_OUTPUT_EVENT,
  NODE_OUTPUT_GLOBAL,
  watchLocalJoinPrompt,
} from "./node-output.ts";
export { autoPair, type PairingClient, PairingError } from "./pairing.ts";
