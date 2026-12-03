/**
 * What the account panel's "Sign out" does to the page that showed it (live-testing
 * fix 1, Sarel 2026-11-23; Sol round 1 for the failure path).
 *
 * The old handler bumped the boot generation and waited, so the authenticated app stayed
 * mounted and clickable for the second or two that `logout` and `auth/state` took, and a
 * hasty second click landed on a page that was no longer signed in. The handler built
 * here acts on the first click: the live `HubClient` is closed and the phase leaves
 * `"app"` at once (nothing of the authenticated app can be clicked again).
 *
 * The reload is the part that waits. The session cookie is HttpOnly, so only a *finished*
 * `logout` proves the reload comes back signed out — reloading on a failed one boots
 * straight back into the authenticated app (Sol round 1, P2), and "Sign out everywhere"
 * would silently leave every other session active. So the reload happens when the call is
 * omitted (the session is already gone), or answers `{ ok: true }` — or refuses with
 * `signed_out`, which means the session was revoked elsewhere while the call was in
 * flight. Anything else keeps the exited screen, says the sign-out may not have finished,
 * and offers the same call again; a retry that succeeds reloads.
 *
 * `boot.tsx` wires this into `AccountPanel`'s `onSignedOut`; a *sign-in* keeps the
 * generation bump it always had.
 */

/** How the page reloads itself. Injectable, so a test watches a call instead of reloading. */
export type ReloadPage = () => void;

/** The page's own reload. Guarded: a window without one stays on the exit screen. */
export const windowReload: ReloadPage = () => {
  const location = (globalThis as { location?: { reload?: () => void } })
    .location;
  try {
    location?.reload?.();
  } catch {
    // An opaque origin, or a test window: the exit screen is what shows either way.
  }
};

/**
 * The part of boot's phase that a sign-out touches. Generic so boot's own `Phase` union
 * passes through unchanged; `close()` is all this needs of a `HubClient`.
 */
export interface LivePhase {
  readonly kind: string;
  /** The live connection, present only in the `"app"` phase. */
  readonly client?: { close(): unknown } | undefined;
}

/**
 * What a sign-out call answers, as much as this reads: the Hub's own `AuthResult`
 * (`{ ok: true }`, or `{ ok: false, code }`) or anything a test hands over.
 */
export interface SignOutAnswer {
  ok?: boolean;
  code?: string;
}

/** What boot gives the handler, read as they are at the moment of the click. */
export interface SignOutDeps<S extends LivePhase> {
  /** The phase right now; boot's render keeps this current. */
  readonly now: () => S;
  /** Leaves `"app"` in the same click: the exit phase unmounts the authenticated app. */
  readonly leave: (next: S) => void;
  /** The screen while the reload lands: the sign-in page. */
  readonly exit: S;
  /**
   * The sign-out could not finish — the call failed, or the Hub refused it — so the
   * HttpOnly session may still be valid and the page must NOT reload into the
   * authenticated app. Given the retry that runs the same call again (absent when no
   * call was handed over): the page shows it as a Try again.
   */
  readonly failed: (retry: (() => void) | undefined) => void;
  /** The session is gone for good: nothing is left to warn about. */
  readonly cleared?: (() => void) | undefined;
  /** The reload itself. Defaults to the page's own; tests inject one to watch. */
  readonly reload?: ReloadPage | undefined;
}

/**
 * True when the Hub has finished the sign-out: a reload lands on a page that is signed
 * out for sure. An answer that says nothing shaped (`undefined`) counts as finished, as
 * does a `signed_out` refusal — that one means the session was revoked elsewhere.
 */
function finishedSignOut(answer: unknown): boolean {
  if (answer == null) return true;
  const result = answer as SignOutAnswer;
  if (result.ok === true) return true;
  return result.code === "signed_out";
}

/**
 * The `onSignedOut` boot hands the account panel. Call it with the `logout` call in
 * flight (and the same call again, as the retry a failure offers) to hold the reload
 * until the Hub has cleared the session; call it without one where the session is
 * already gone (a refused change, a state refresh that finds the session dead, a
 * password change that signed out every session).
 */
export function signOutNow<S extends LivePhase>({
  now,
  leave,
  exit,
  failed,
  cleared,
  reload = windowReload,
}: SignOutDeps<S>): (
  pending?: PromiseLike<unknown>,
  retry?: () => PromiseLike<unknown>,
) => void {
  let runId = 0;
  let inFlight = false;
  let done = false;

  const finish = (): void => {
    if (done) return;
    done = true;
    inFlight = false;
    cleared?.();
    reload();
  };

  /** The retry a failure offers: single-shot, so a double click never races two calls. */
  const offer = (
    forRun: number,
    retry?: (() => PromiseLike<unknown>) | undefined,
  ): void => {
    if (done || forRun !== runId) return;
    inFlight = false;
    if (retry === undefined) {
      failed(undefined);
      return;
    }
    let started = false;
    failed(() => {
      if (started || done || forRun !== runId) return;
      started = true;
      settle(
        Promise.resolve().then(() => retry()),
        retry,
      );
    });
  };

  /** One call to its answer, then the reload — or the warning and its retry. */
  const settle = (
    call: PromiseLike<unknown>,
    retry?: (() => PromiseLike<unknown>) | undefined,
  ): void => {
    const id = ++runId;
    inFlight = true;
    void Promise.resolve(call)
      .then((answer) => {
        if (done || id !== runId) return;
        if (finishedSignOut(answer)) {
          finish();
        } else {
          offer(id, retry);
        }
      })
      .catch(() => offer(id, retry));
  };

  return (pending, retry) => {
    const phase = now();
    // Close first: no message or click can use the signed-in socket after this.
    if (phase.kind === "app") {
      try {
        void phase.client?.close();
      } catch {
        // A broken socket must never stop leaving the authenticated app.
      }
    }
    // The app is gone from the screen in this same click, before any Hub answer.
    leave(exit);
    if (done) return;
    if (pending === undefined) {
      // Do not reload prematurely while an explicit logout/logout-everywhere call is still
      // in flight; aborting that request mid-flight could leave other sessions active.
      if (inFlight) return;
      finish();
      return;
    }
    settle(pending, retry);
  };
}
