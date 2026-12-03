/**
 * Bot passkeys (SV-08): a CDP virtual authenticator in the bot's own browser profile.
 *
 * The WebAuthn `WebAuthn` CDP domain is Chromium's test authenticator. It creates the
 * credential in the browser, hands the private key back over the devtools connection, and
 * forgets it when removed. The node uses it as a one-shot:
 *
 * - **register** attaches one authenticator, waits for the page to call
 *   `navigator.credentials.create()` for the requested `rpId`, reads the credential, and
 *   always removes the credential and the authenticator before it returns. The key leaves
 *   the device in the browser tool's result — the one result that may carry it (the Hub
 *   stores it in the vault and never passes it on) — and nowhere else.
 * - **sign in** attaches an authenticator, adds the one stored credential, waits for an
 *   assertion (the signature counter goes up), and removes both in a `finally`, on success,
 *   failure and timeout. Only `{signedIn, origin, signCount}` leaves the device.
 *
 * Chrome allows one `internal` virtual authenticator per browser environment, so the
 * authenticator is created inside this call's own context and removed before the context
 * closes.
 *
 * The live origin is checked against the item's `rpId` before registering or asserting:
 * https, or http on loopback (the tests, and a local dev server), and the host must be the
 * `rpId` itself or a subdomain of it on a label boundary. The `rpId` must be usable as a
 * site: loopback, or a name with a public suffix that is not the whole name (`co.uk` and
 * `github.io` are refused). WebAuthn itself binds the credential to its `rpId`; the checks
 * here keep the call from even trying somewhere else.
 *
 * **The top page never leaves the site while the authenticator is attached** (SV-08 review
 * 1). Rejecting a result afterwards is not enough: an approved page's button can take the
 * top page to another origin that frames the rpId's site with
 * `allow="publickey-credentials-get"`, and that frame's assertion reaches the foreign page
 * before any check runs. So, before the authenticator exists, the call installs a guard on
 * the page's own CDP session:
 *
 * - `Fetch` pauses every document request; a main-frame one (a click, a form, a script, a
 *   server redirect — each hop is paused again) whose URL is not on the rpId's site is
 *   aborted with `Aborted`, which commits nothing, so no foreign script ever runs there;
 * - service workers are bypassed, because one a site installed in this profile on an
 *   earlier call answers a navigation without the network, and `Fetch` would never see it;
 * - a popup is closed (Chromium gives it no virtual authenticator, but nothing in this call
 *   needs one);
 * - as a backstop, a main frame that commits off-site anyway loses the authenticator at
 *   once.
 *
 * A call whose page tried to leave ends as `site_mismatch`. The guard is removed only after
 * the authenticator, in the `finally`.
 *
 * **Done means the site has finished** (SV-08 review 2). A new credential or a moved
 * counter only means the authenticator answered; the site still posts it to its server,
 * which then sets its session cookie or saves the passkey. The call keeps the page open
 * until every request that started after the answer has finished and the page has been
 * quiet for `quietMs`, bounded by the action timeout. A site that does not settle in that
 * time is `unconfirmed`: the sign-in is not reported as done, and a registration's
 * credential is discarded rather than stored for a site that may not have saved it.
 *
 * A `click` names the control that starts the prompt. Most sites only call `create()` or
 * `get()` from "add a passkey" / "sign in with a passkey", and the press must happen inside
 * this call while the authenticator is attached — a separate `click` call is a page of its
 * own, so its prompt meets no authenticator at all.
 */
import type { CDPSession, Frame, Page, Request } from "playwright";
import { isLoopbackHost, isUsableSiteHost } from "./sites.ts";

/** A passkey as it travels between the browser, the node and the Hub: base64url, no PEM. */
export interface StoredPasskey {
  credentialId: string;
  /** The ECDSA P-256 private key in PKCS#8, base64url. */
  keyValue: string;
  rpId: string;
  userHandle?: string | undefined;
  userName?: string | undefined;
  /** The signature counter at the time the credential was read. */
  counter: number;
  discoverable: boolean;
}

export type PasskeyErrorCode =
  | "bad_url"
  | "insecure"
  | "bad_site"
  | "site_mismatch"
  | "no_credential"
  | "no_assertion"
  | "unconfirmed"
  | "cancelled"
  | "passkey_failed";

export interface PasskeyError {
  code: PasskeyErrorCode;
  /** Names the rule only: never a value, a host the item did not name, or page text. */
  message: string;
}

export interface RegisterPasskeyOptions {
  /** The page to open. A browser call starts on a fresh page, so this is how the site is reached. */
  url?: string | undefined;
  rpId: string;
  /** Navigation timeout. */
  timeoutMs: number;
  /**
   * The button that starts the prompt, pressed after the page loads (and after its origin
   * is checked) but before the wait. Bounded by `timeoutMs`, like any click.
   */
  click?: string | undefined;
  /** How long to wait for the page to create the credential. */
  waitMs: number;
  /**
   * How long the page must be quiet (no request in flight) after the credential appears
   * before the site is taken to have saved it. Default `QUIET_MS`; the bound is `timeoutMs`.
   */
  quietMs?: number | undefined;
  signal?: AbortSignal | undefined;
  /** Test hook: the authenticator's id, so a test can tell it was removed. */
  onAuthenticator?: ((authenticatorId: string) => void) | undefined;
}

export interface SignInPasskeyOptions {
  url?: string | undefined;
  rpId: string;
  credential: StoredPasskey;
  timeoutMs: number;
  /** The button that starts the prompt; see `RegisterPasskeyOptions.click`. */
  click?: string | undefined;
  /** How long to wait for one assertion. */
  waitMs: number;
  /** See `RegisterPasskeyOptions.quietMs`: the site's verification after the assertion. */
  quietMs?: number | undefined;
  signal?: AbortSignal | undefined;
  /** Test hook: the authenticator's id, so a test can tell it was removed. */
  onAuthenticator?: ((authenticatorId: string) => void) | undefined;
}

export type RegisterPasskeyOutcome =
  | { ok: true; result: StoredPasskey }
  | { ok: false; error: PasskeyError };

export interface SignInResult {
  signedIn: boolean;
  origin: string;
  signCount: number;
}

export type SignInPasskeyOutcome =
  | { ok: true; result: SignInResult }
  | { ok: false; error: PasskeyError; result?: SignInResult };

/** Chrome's one `internal` authenticator: resident keys, user verification always yes. */
const AUTHENTICATOR = {
  protocol: "ctap2",
  transport: "internal",
  hasResidentKey: true,
  hasUserVerification: true,
  isUserVerified: true,
  automaticPresenceSimulation: true,
} as const;

/** How often the authenticator is asked whether it has done the job yet. */
const POLL_MS = 50;

/**
 * How long a page must have no request in flight after the answer before the site is taken
 * to be done with it. Long enough to cover the gap between a resolved `get()` and the
 * `fetch` its `.then` starts, and between that response and a `location =` that follows.
 */
export const QUIET_MS = 500;

/** The host part of a `site`-style value, without a port. */
function hostnameOf(host: string): string | null {
  try {
    return new URL(`https://${host}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * A `rpId` WebAuthn will accept and that cannot widen past its own site: loopback, or a
 * name whose public suffix is not the whole name. A bare port is refused: an `rpId` is a
 * domain, not an origin.
 */
export function usableRpId(rpId: string): boolean {
  if (rpId.endsWith(".")) return false;
  const name = hostnameOf(rpId);
  if (name === null || name !== rpId.toLowerCase()) return false;
  return isLoopbackHost(name) || isUsableSiteHost(name);
}

/**
 * The live page's origin if it belongs to `rpId`, else the refusal. `localhost` and
 * `127.0.0.1` may use http: WebAuthn treats loopback as a secure context, and the fixture
 * pages (and a local dev server) are not behind TLS.
 */
export function checkPasskeyPage(
  rawUrl: string,
  rpId: string,
):
  | { ok: true; origin: string }
  | { ok: false; code: PasskeyErrorCode; message: string } {
  let page: URL;
  try {
    page = new URL(rawUrl);
  } catch {
    return {
      ok: false,
      code: "bad_url",
      message: "the page has no usable URL",
    };
  }
  if (page.protocol !== "https:" && page.protocol !== "http:") {
    return { ok: false, code: "bad_url", message: "the page is not http(s)" };
  }
  const host = page.hostname.toLowerCase();
  if (page.protocol === "http:" && !isLoopbackHost(host)) {
    return {
      ok: false,
      code: "insecure",
      message: "http is allowed only on localhost; this page needs https",
    };
  }
  if (!usableRpId(rpId)) {
    return {
      ok: false,
      code: "bad_site",
      message:
        "rpId: a passkey needs a domain, and not a public suffix or a bare port",
    };
  }
  const target = rpId.toLowerCase();
  if (host === target || host.endsWith(`.${target}`)) {
    return { ok: true, origin: page.origin };
  }
  return {
    ok: false,
    code: "site_mismatch",
    message: "the page is not on the passkey's rpId",
  };
}

/** CDP speaks standard base64; the protocol stores base64url (no `+`, `/` or padding). */
function fromBase64(value: string): string {
  return value.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function toBase64(value: string): string {
  const bare = value.replaceAll("-", "+").replaceAll("_", "/");
  return bare + "=".repeat((4 - (bare.length % 4)) % 4);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Waits for `poll` to return a value before the deadline. `null` on timeout or abort;
 * the caller tells those apart with its own signal check.
 */
async function waitFor<T>(
  waitMs: number,
  signal: AbortSignal | undefined,
  poll: () => Promise<T | null>,
): Promise<T | null> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (isAborted(signal)) return null;
    const found = await poll();
    if (found !== null) return found;
    await sleep(POLL_MS);
  }
  return null;
}

function failure(code: PasskeyErrorCode, message: string): PasskeyError {
  return { code, message };
}

function abortedOrFailed(
  e: unknown,
  signal: AbortSignal | undefined,
): PasskeyError {
  if (isAborted(signal)) {
    return failure("cancelled", "the call was cancelled");
  }
  // Never the CDP message: it can name an id or a protocol detail.
  void e;
  return failure("passkey_failed", "the authenticator could not be used");
}

/**
 * What the guard watches: whether the top page tried to leave the site, and which requests
 * are still in flight (numbered in the order they started, so a caller can ask only about
 * those that began after a given moment).
 */
interface PageGuard {
  readonly session: CDPSession;
  /** True once a main-frame navigation off the site was aborted or committed. */
  left(): boolean;
  /** The number the next request will get. */
  mark(): number;
  /** How many requests numbered `since` or later have not finished. */
  pending(since: number): number;
  /**
   * When a request numbered `since` or later last started or finished, or `undefined` if
   * none has. A request that starts and ends between two polls still counts (review 2).
   */
  lastActivity(since: number): number | undefined;
  /** Undoes the guard. Never throws; call it after the authenticator is gone. */
  remove(): Promise<void>;
}

/** The fields of CDP's `Fetch.requestPaused` the guard reads. */
interface PausedRequest {
  requestId: string;
  frameId: string;
  request: { url: string };
}

/**
 * Installs the guard described in the header on a fresh CDP session for `page`, before any
 * authenticator exists. `onLeave` runs once if the main frame commits off-site anyway.
 */
async function guardPage(
  page: Page,
  rpId: string,
  onLeave: () => void,
): Promise<PageGuard> {
  const session = await page.context().newCDPSession(page);
  let left = false;
  const leave = () => {
    if (left) return;
    left = true;
    onLeave();
  };
  const offSite = (url: string) => !checkPasskeyPage(url, rpId).ok;

  let next = 0;
  const inFlight = new Map<Request, number>();
  // `touched[n]`: when request `n` last started or finished.
  const touched: number[] = [];
  const onRequest = (request: Request) => {
    touched[next] = Date.now();
    inFlight.set(request, next++);
  };
  const onDone = (request: Request) => {
    const index = inFlight.get(request);
    if (index !== undefined) touched[index] = Date.now();
    inFlight.delete(request);
  };
  const onFrame = (frame: Frame) => {
    if (frame === page.mainFrame() && offSite(frame.url())) leave();
  };
  const onPopup = (opened: Page) => {
    if (opened !== page) void opened.close().catch(() => {});
  };
  let mainFrameId: string | undefined;
  const onPaused = (event: PausedRequest) => {
    const { requestId } = event;
    if (event.frameId === mainFrameId && offSite(event.request.url)) {
      // `Aborted` rather than a block: Chromium commits no error page for it, so the top
      // page stays where it was and nothing from the other origin is ever parsed.
      left = true;
      void session
        .send("Fetch.failRequest", { requestId, errorReason: "Aborted" })
        .catch(() => {});
      return;
    }
    void session.send("Fetch.continueRequest", { requestId }).catch(() => {});
  };

  const remove = async () => {
    page.off("request", onRequest);
    page.off("requestfinished", onDone);
    page.off("requestfailed", onDone);
    page.off("framenavigated", onFrame);
    page.context().off("page", onPopup);
    session.off("Fetch.requestPaused", onPaused);
    await session.send("Fetch.disable").catch(() => {});
    await session
      .send("Network.setBypassServiceWorker", { bypass: false })
      .catch(() => {});
    await session.send("Network.disable").catch(() => {});
  };

  try {
    page.on("request", onRequest);
    page.on("requestfinished", onDone);
    page.on("requestfailed", onDone);
    page.on("framenavigated", onFrame);
    page.context().on("page", onPopup);
    const { frameTree } = await session.send("Page.getFrameTree");
    mainFrameId = frameTree.frame.id;
    await session.send("Network.enable");
    await session.send("Network.setBypassServiceWorker", { bypass: true });
    session.on("Fetch.requestPaused", onPaused);
    await session.send("Fetch.enable", {
      patterns: [
        { urlPattern: "*", resourceType: "Document", requestStage: "Request" },
      ],
    });
  } catch (e) {
    await remove();
    throw e;
  }
  return {
    session,
    left: () => left,
    mark: () => next,
    pending: (since) => {
      let count = 0;
      for (const index of inFlight.values()) if (index >= since) count++;
      return count;
    },
    lastActivity: (since) => {
      let latest: number | undefined;
      for (let i = since; i < touched.length; i++) {
        const at = touched[i];
        if (at !== undefined && (latest === undefined || at > latest)) {
          latest = at;
        }
      }
      return latest;
    },
    remove,
  };
}

/** Enables the domain and adds one authenticator, after the guard is in place. */
async function attach(
  session: CDPSession,
  onAuthenticator: ((id: string) => void) | undefined,
): Promise<string> {
  await session.send("WebAuthn.enable", { enableUI: false });
  const { authenticatorId } = await session.send(
    "WebAuthn.addVirtualAuthenticator",
    { options: AUTHENTICATOR },
  );
  onAuthenticator?.(authenticatorId);
  return authenticatorId;
}

/** Removes what this call put in the browser, whatever happened. Never throws. */
async function detach(
  session: CDPSession,
  authenticatorId: string,
  credentialIds: readonly string[],
): Promise<void> {
  for (const credentialId of credentialIds) {
    await session
      .send("WebAuthn.removeCredential", { authenticatorId, credentialId })
      .catch(() => {});
  }
  await session
    .send("WebAuthn.removeVirtualAuthenticator", { authenticatorId })
    .catch(() => {});
  // The session itself is left to the context, which browser.ts closes right after the
  // call (and a test closes its browser). Detaching here would disable the WebAuthn domain
  // and take the authenticator with it, which would hide whether the removal above worked
  // from the test that watches it.
}

/** Runs `work` once, however many times it is asked for; every caller waits for it. */
function once(work: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | undefined;
  return () => {
    running ??= work();
    return running;
  };
}

type Settled = "settled" | "left" | "timeout" | "cancelled";

/**
 * Waits for the site to finish with the answer: no request that began at or after `since`
 * is in flight, and none has been for `quietMs`. Bounded by `boundMs`; the guard stays on
 * the whole time, so a site that tries to leave ends the wait as `left`.
 */
async function settle(
  guard: PageGuard,
  since: number,
  quietMs: number,
  boundMs: number,
  signal: AbortSignal | undefined,
): Promise<Settled> {
  const deadline = Date.now() + boundMs;
  let quietSince = Date.now();
  for (;;) {
    if (isAborted(signal)) return "cancelled";
    if (guard.left()) return "left";
    const now = Date.now();
    // Quiet is measured from the latest request activity, not from the last poll that
    // happened to see one in flight: a short request between polls must restart it.
    const active = guard.lastActivity(since);
    if (active !== undefined && active > quietSince) quietSince = active;
    if (guard.pending(since) > 0) quietSince = now;
    else if (now - quietSince >= quietMs) return "settled";
    if (now >= deadline) return "timeout";
    await sleep(Math.min(POLL_MS, quietMs));
  }
}

function leftSite(): PasskeyError {
  return failure(
    "site_mismatch",
    "the page tried to leave the passkey's site, so it was stopped",
  );
}

/**
 * Creates one credential for `rpId` on the page and returns it. The guard and then the
 * authenticator are attached before the page opens, so a page that starts registration on
 * load (or a site that offered "create a passkey" and is waiting) is answered; `click`
 * presses the control that starts it for the rest. The call waits for exactly one
 * credential for the requested `rpId`, then for the site to finish saving it, and refuses
 * if the page tried to leave the site at any point.
 */
export async function registerPasskey(
  page: Page,
  options: RegisterPasskeyOptions,
): Promise<RegisterPasskeyOutcome> {
  if (!usableRpId(options.rpId)) {
    return {
      ok: false,
      error: failure(
        "bad_site",
        "rpId: a passkey needs a domain, and not a public suffix or a bare port",
      ),
    };
  }
  // A page that is not the rpId is refused before anything is attached; the guard then
  // keeps a redirect or a press from taking the top page anywhere else.
  if (options.url !== undefined) {
    const requested = checkPasskeyPage(options.url, options.rpId);
    if (!requested.ok) {
      return { ok: false, error: failure(requested.code, requested.message) };
    }
  }
  let guard: PageGuard | undefined;
  let authenticatorId: string | undefined;
  const credentials: string[] = [];
  const cleanUp = once(async () => {
    if (guard !== undefined && authenticatorId !== undefined) {
      await detach(guard.session, authenticatorId, credentials);
    }
  });
  try {
    guard = await guardPage(page, options.rpId, () => void cleanUp());
    const watch = guard;
    authenticatorId = await attach(watch.session, options.onAuthenticator);
    const cdp = watch.session;
    const id = authenticatorId;
    if (options.url !== undefined) {
      try {
        await page.goto(options.url, { timeout: options.timeoutMs });
      } catch (e) {
        // An aborted off-site redirect surfaces as a failed navigation.
        if (watch.left()) return { ok: false, error: leftSite() };
        throw e;
      }
    }
    const live = checkPasskeyPage(page.url(), options.rpId);
    if (!live.ok) {
      return {
        ok: false,
        error: failure(live.code, live.message),
      };
    }
    if (options.click !== undefined) {
      // Inside the call, after the origin check and while the authenticator is attached:
      // any later click is a new page and a new call, so its prompt would meet nothing.
      await page.click(options.click, { timeout: options.timeoutMs });
    }
    // The list is read every poll, so the `finally` can remove whatever the page made even
    // when it made one for another rpId and the call then refuses it. The authenticator is
    // fresh and empty, so the first credential is the one this page created. `since` is
    // the request number before the last poll that found nothing: the site's follow-up
    // (posting the attestation) can only start after that.
    let since = 0;
    const found = await waitFor(options.waitMs, options.signal, async () => {
      if (watch.left()) return null;
      const before = watch.mark();
      const { credentials: stored } = await cdp.send(
        "WebAuthn.getCredentials",
        { authenticatorId: id },
      );
      for (const credential of stored) {
        if (
          !credentials.includes(credential.credentialId) &&
          !isAborted(options.signal)
        ) {
          credentials.push(credential.credentialId);
        }
      }
      if (stored[0] === undefined) since = before;
      return stored[0] ?? null;
    });
    if (watch.left()) return { ok: false, error: leftSite() };
    if (found === null) {
      return {
        ok: false,
        error: failure(
          isAborted(options.signal) ? "cancelled" : "no_credential",
          isAborted(options.signal)
            ? "the call was cancelled"
            : "no passkey was created for that site in time",
        ),
      };
    }
    // The page may have moved while the person clicked; the credential is only kept for
    // the rpId the card named.
    if (found.rpId !== options.rpId) {
      return {
        ok: false,
        error: failure(
          "site_mismatch",
          "the credential belongs to another site, so it was discarded",
        ),
      };
    }
    // The site still has to receive the new public key; a credential it never saved is
    // no registration, so it is not handed to the vault either.
    const done = await settle(
      watch,
      since,
      options.quietMs ?? QUIET_MS,
      options.timeoutMs,
      options.signal,
    );
    if (done === "left") return { ok: false, error: leftSite() };
    if (done === "cancelled") {
      return {
        ok: false,
        error: failure("cancelled", "the call was cancelled"),
      };
    }
    if (done === "timeout") {
      return {
        ok: false,
        error: failure(
          "unconfirmed",
          "the site did not finish saving the passkey in time, so it was discarded",
        ),
      };
    }
    // And the live rule still holds when the credential is read.
    const stillThere = checkPasskeyPage(page.url(), options.rpId);
    if (!stillThere.ok) {
      return {
        ok: false,
        error: failure(stillThere.code, stillThere.message),
      };
    }
    const result: StoredPasskey = {
      credentialId: fromBase64(found.credentialId),
      keyValue: fromBase64(found.privateKey),
      rpId: found.rpId,
      counter: Math.max(0, found.signCount),
      discoverable: found.isResidentCredential,
      ...(found.userHandle === undefined
        ? {}
        : { userHandle: fromBase64(found.userHandle) }),
      ...(found.userName === undefined ? {} : { userName: found.userName }),
    };
    return { ok: true, result };
  } catch (e) {
    if (guard?.left() === true) return { ok: false, error: leftSite() };
    return {
      ok: false,
      error: abortedOrFailed(e, options.signal),
    };
  } finally {
    // The authenticator goes first: the guard must outlive it.
    await cleanUp();
    await guard?.remove();
  }
}

/**
 * Signs in with one stored credential. The guard, then the authenticator and the credential
 * are in place before the page opens (the credential has to be there when the prompt runs)
 * and removed afterwards in a `finally`; only `{signedIn, origin, signCount}` comes back.
 * `click` presses the control that starts the prompt. `signedIn` is true only once the
 * site has finished with the assertion (see the header), and a page that tried to leave
 * the rpId's site is refused.
 */
export async function signInPasskey(
  page: Page,
  options: SignInPasskeyOptions,
): Promise<SignInPasskeyOutcome> {
  const { credential, rpId } = options;
  if (!usableRpId(rpId)) {
    return {
      ok: false,
      error: failure(
        "bad_site",
        "rpId: a passkey needs a domain, and not a public suffix or a bare port",
      ),
    };
  }
  if (credential.rpId !== rpId) {
    return {
      ok: false,
      error: failure(
        "site_mismatch",
        "the credential is for another site, so nothing was added",
      ),
    };
  }
  // The same early refusal as registration: a named page that is not the rpId never gets
  // the credential added; the guard covers everything after.
  if (options.url !== undefined) {
    const requested = checkPasskeyPage(options.url, options.rpId);
    if (!requested.ok) {
      return { ok: false, error: failure(requested.code, requested.message) };
    }
  }
  let guard: PageGuard | undefined;
  let authenticatorId: string | undefined;
  let credentialId: string | undefined;
  let origin = `https://${rpId}`;
  let signCount = credential.counter;
  const cleanUp = once(async () => {
    if (guard !== undefined && authenticatorId !== undefined) {
      await detach(
        guard.session,
        authenticatorId,
        credentialId === undefined ? [] : [credentialId],
      );
    }
  });
  const refused = (error: PasskeyError): SignInPasskeyOutcome => ({
    ok: false,
    error,
    result: { signedIn: false, origin, signCount },
  });
  try {
    guard = await guardPage(page, rpId, () => void cleanUp());
    const watch = guard;
    authenticatorId = await attach(watch.session, options.onAuthenticator);
    const cdp = watch.session;
    const id = authenticatorId;
    credentialId = toBase64(credential.credentialId);
    const added = credentialId;
    await cdp.send("WebAuthn.addCredential", {
      authenticatorId: id,
      credential: {
        credentialId: added,
        privateKey: toBase64(credential.keyValue),
        rpId,
        signCount: credential.counter,
        isResidentCredential: true,
        ...(credential.userHandle === undefined
          ? {}
          : { userHandle: toBase64(credential.userHandle) }),
      },
    });
    if (options.url !== undefined) {
      try {
        await page.goto(options.url, { timeout: options.timeoutMs });
      } catch (e) {
        if (watch.left()) return refused(leftSite());
        throw e;
      }
    }
    const live = checkPasskeyPage(page.url(), options.rpId);
    if (!live.ok) {
      return { ok: false, error: failure(live.code, live.message) };
    }
    origin = live.origin;
    if (options.click !== undefined) {
      // Same as registration: the press belongs to this call, while the credential is in
      // the authenticator and the page is still the rpId's.
      await page.click(options.click, { timeout: options.timeoutMs });
    }
    // `since`: see registration. The site's `/verify` starts after the assertion.
    let since = 0;
    const asserted = await waitFor(options.waitMs, options.signal, async () => {
      if (watch.left()) return null;
      const before = watch.mark();
      const { credentials } = await cdp.send("WebAuthn.getCredentials", {
        authenticatorId: id,
      });
      const stored = credentials.find(
        (candidate) => candidate.credentialId === added,
      );
      if (stored !== undefined)
        signCount = Math.max(signCount, stored.signCount);
      if (stored !== undefined && stored.signCount > credential.counter) {
        return stored;
      }
      since = before;
      return null;
    });
    if (watch.left()) return refused(leftSite());
    if (asserted === null) {
      return refused(
        failure(
          isAborted(options.signal) ? "cancelled" : "no_assertion",
          isAborted(options.signal)
            ? "the call was cancelled"
            : "the site did not sign in with the passkey in time",
        ),
      );
    }
    signCount = Math.max(signCount, asserted.signCount);
    // An assertion is only the authenticator's half: the site still verifies it and sets
    // its session. Closing the browser before that loses the session (review 2).
    const done = await settle(
      watch,
      since,
      options.quietMs ?? QUIET_MS,
      options.timeoutMs,
      options.signal,
    );
    if (done === "left") return refused(leftSite());
    if (done === "cancelled") {
      return refused(failure("cancelled", "the call was cancelled"));
    }
    if (done === "timeout") {
      return refused(
        failure(
          "unconfirmed",
          "the passkey was used, but the site did not finish signing in in time",
        ),
      );
    }
    // Nothing is reported as signed in from a page that is no longer the rpId's.
    const stillThere = checkPasskeyPage(page.url(), options.rpId);
    if (!stillThere.ok) {
      return refused(failure(stillThere.code, stillThere.message));
    }
    return { ok: true, result: { signedIn: true, origin, signCount } };
  } catch (e) {
    if (guard?.left() === true) return refused(leftSite());
    return refused(abortedOrFailed(e, options.signal));
  } finally {
    // The authenticator goes first: the guard must outlive it.
    await cleanUp();
    await guard?.remove();
  }
}
