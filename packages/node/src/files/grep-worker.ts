/**
 * The worker `files_grep` runs in (N-03). See `grep-core.ts` for why.
 *
 * A compiled node binary must list this file as an extra entrypoint
 * (`bun build --compile src/cli.ts src/files/grep-worker.ts`), or the worker cannot start
 * and `files_grep` answers with an error rather than searching on the main thread.
 */
import { type GrepJob, type GrepMessage, runGrep } from "./grep-core.ts";

declare const self: Worker;

self.onmessage = (event: MessageEvent<GrepJob>) => {
  const post = (message: GrepMessage) => self.postMessage(message);
  runGrep(event.data, post).catch(() =>
    post({
      type: "error",
      code: "grep_failed",
      message: "the search failed unexpectedly",
    }),
  );
};
