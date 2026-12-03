import { useRef, useState } from "react";
import { type LivePhase, type ReloadPage, signOutNow } from "./sign-out.ts";

export interface UseSignOutOptions<S extends LivePhase> {
  /** Current boot phase; updated on every render without recreating the coordinator. */
  readonly phase: S;
  /** Leaves `"app"` in the same click: the exit phase unmounts the authenticated app. */
  readonly leave: (next: S) => void;
  /** The screen while the reload lands: the sign-in page. */
  readonly exit: S;
  /** Called when sign-out fails or is refused, with a single-shot retry callback. */
  readonly failed: (retry: (() => void) | undefined) => void;
  /** Called once the session is confirmed gone before reloading. */
  readonly cleared?: (() => void) | undefined;
  /** Injectable reload callback for tests; defaults to `windowReload`. */
  readonly reload?: ReloadPage | undefined;
}

/**
 * Instantiates a single `signOutNow` coordinator per component mount so its
 * `inFlight`, `runId`, and `done` guards survive React re-renders, while always
 * reading the latest `phase` and callbacks through a ref.
 */
export function useSignOutCoordinator<S extends LivePhase>(
  options: UseSignOutOptions<S>,
) {
  const latestRef = useRef(options);
  latestRef.current = options;

  const [onSignedOut] = useState(() =>
    signOutNow<S>({
      now: () => latestRef.current.phase,
      leave: (next) => latestRef.current.leave(next),
      exit: latestRef.current.exit,
      failed: (retry) => latestRef.current.failed(retry),
      cleared: () => latestRef.current.cleared?.(),
      reload: options.reload ? () => latestRef.current.reload?.() : undefined,
    }),
  );

  return onSignedOut;
}
