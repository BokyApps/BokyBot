/**
 * Filling a saved login and its MFA code into the page the bot's browser has open (SV-06).
 *
 * The values come from the Hub, in the args of one `browser` call, and never leave this
 * module except into the page's fields: the result is only which fields were filled and
 * the origin they were filled on. The origin is checked against the item's sites before
 * every fill, so a page that redirects to another site between the username and the
 * password gets nothing more.
 *
 * Form-field detection uses standard WHATWG HTML `autocomplete` tokens (`username`, `email`,
 * `current-password`, `one-time-code`) alongside straightforward visible input, form
 * proximity, and label heuristics.
 *
 * Everything is in the top frame or a same-origin frame: a cross-origin iframe is never
 * touched, even when it holds the password field.
 *
 * Every field is held as a Playwright element handle from the scan, so the fill is bound to
 * the exact document that was scanned, not to a frame or a selector: a frame (or the top
 * page) that navigates after the scan leaves a dead handle, and the fill fails closed. The
 * scan reports its document's own origin in the same evaluation that finds the fields, and
 * the value is set inside that document by one evaluation that first re-checks that the
 * field is still attached and that both its document and the top page are still on the
 * item's origin. Nothing on the node side (a frame URL, a selector) can be swapped in
 * between, which is the race Sol's review of SV-06 reproduced.
 */
import type { VaultSite } from "@bokybot/protocol";
import type { ElementHandle, Frame, JSHandle, Page } from "playwright";
import { matchPageSite, type SiteCheck } from "./sites.ts";

/** The fields one call filled, in the order it filled them. */
export type FilledField = "username" | "password" | "totp";

export interface Filled {
  filled: FilledField[];
  /** The origin the fills happened on (`scheme://host:port`), never a path or query. */
  origin: string;
}

export interface FillError {
  code:
    | "bad_url"
    | "insecure"
    | "bad_site"
    | "site_mismatch"
    | "no_fields"
    | "origin_changed"
    | "cancelled";
  /** Names the rule only: never a value, a selector or page text. */
  message: string;
}

export type FillOutcome =
  | { ok: true; result: Filled }
  | { ok: false; error: FillError; result?: Filled };

export interface FillLoginOptions {
  sites: readonly VaultSite[];
  username?: string | undefined;
  password?: string | undefined;
  submit: boolean;
  /** Playwright's per-action timeout. */
  timeoutMs: number;
  /** How long a submitted username page gets to show its password page. */
  stepTimeoutMs?: number;
  signal?: AbortSignal | undefined;
}

export interface FillTotpOptions {
  sites: readonly VaultSite[];
  code: string;
  submit: boolean;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
}

/** A field found in a frame: a handle to the element in the document that was scanned. */
interface MarkedField {
  frame: Frame;
  element: ElementHandle;
}

interface LoginMarks {
  username: MarkedField | null;
  password: MarkedField | null;
}

interface TotpMarks {
  totp: MarkedField | null;
}

/**
 * A fresh token per scan for the field marker. The fill targets the element handle, not the
 * marker; the marker only tells a page (and a test) which field a scan chose.
 */
function scanToken(): string {
  return crypto.randomUUID();
}

/** The frame's origin if it has one; `about:blank` and opaque frames have none. */
function httpOrigin(raw: string): string | null {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

/**
 * The main frame plus the frames on the call's matched origin. A same-origin iframe is
 * usable; a cross-origin one is not read at all, so a password field in it is never filled.
 * This is only a first filter: a frame can navigate after it is listed, so the scan checks
 * the origin of the document it actually ran in (`scanFrame`).
 */
function eligibleFrames(page: Page, origin: string): Frame[] {
  const main = page.mainFrame();
  return [
    main,
    ...page
      .frames()
      .filter((frame) => frame !== main && httpOrigin(frame.url()) === origin),
  ];
}

/**
 * Classifies and marks visible login fields in the current frame using WHATWG HTML
 * `autocomplete` tokens (`username`, `email`, `current-password`) and form-order/label
 * heuristics. Runs inside the page via `evaluateHandle` and returns live element
 * references alongside the document origin so a page script cannot redirect fills by
 * moving attributes.
 */
function markLoginFields(args: { token: string }): {
  origin: string;
  username: HTMLInputElement | null;
  password: HTMLInputElement | null;
} {
  const attribute = "data-boky-login-fill";
  const stamp = (element: HTMLInputElement, kind: string): HTMLInputElement => {
    element.setAttribute(attribute, `${args.token}-${kind}`);
    return element;
  };
  const isVisibleInput = (element: Element): element is HTMLInputElement => {
    if (!(element instanceof HTMLInputElement)) return false;
    const inputType = (element.getAttribute("type") ?? "text").toLowerCase();
    if (
      inputType === "hidden" ||
      element.hidden ||
      element.disabled ||
      element.readOnly
    ) {
      return false;
    }
    const style = window.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") {
      return false;
    }
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const inputTypeOf = (element: HTMLInputElement): string =>
    (element.getAttribute("type") ?? "text").toLowerCase();
  const autocompleteTokens = (element: HTMLInputElement): string[] =>
    (element.getAttribute("autocomplete") ?? "")
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t !== "");
  const isTextEntry = (element: HTMLInputElement): boolean => {
    const type = inputTypeOf(element);
    return type === "text" || type === "email" || type === "tel";
  };
  const fieldHints = (element: HTMLInputElement): string => {
    const labelText =
      element.labels instanceof NodeList
        ? Array.from(element.labels, (label) => label.textContent ?? "").join(
            " ",
          )
        : "";
    return [
      element.name,
      element.id,
      element.placeholder,
      element.getAttribute("aria-label") ?? "",
      labelText,
    ]
      .join(" ")
      .toLowerCase();
  };

  const visibleInputs = Array.from(document.querySelectorAll("input")).filter(
    isVisibleInput,
  );
  const passwordInputs = visibleInputs.filter(
    (element) => inputTypeOf(element) === "password",
  );
  const password =
    passwordInputs.find((element) =>
      autocompleteTokens(element).includes("current-password"),
    ) ??
    passwordInputs[0] ??
    null;

  const textEntries = visibleInputs.filter(isTextEntry);
  const byToken = (
    candidates: readonly HTMLInputElement[],
    token: string,
  ): HTMLInputElement | null =>
    candidates.find((element) => autocompleteTokens(element).includes(token)) ??
    null;

  let username: HTMLInputElement | null = null;
  if (password !== null) {
    const scoped =
      password.form !== null
        ? textEntries.filter((element) => element.form === password.form)
        : textEntries;
    const preceding = scoped.filter(
      (element) =>
        (password.compareDocumentPosition(element) &
          Node.DOCUMENT_POSITION_PRECEDING) !==
        0,
    );
    username =
      byToken(preceding, "username") ??
      byToken(preceding, "email") ??
      preceding.at(-1) ??
      (password.form !== null
        ? (byToken(scoped, "username") ?? byToken(scoped, "email"))
        : null);
  } else {
    username =
      byToken(textEntries, "username") ??
      byToken(textEntries, "email") ??
      textEntries.find((element) =>
        /user|email|login|account|identifier/.test(fieldHints(element)),
      ) ??
      null;
  }

  return {
    origin: window.location.origin,
    username: username === null ? null : stamp(username, "username"),
    password: password === null ? null : stamp(password, "password"),
  };
}

/**
 * Classifies and marks a visible one-time-code field using WHATWG `autocomplete="one-time-code"`,
 * numeric 6-8 digit constraints, or standard OTP/2FA label heuristics.
 */
function markTotpField(args: { token: string }): {
  origin: string;
  totp: HTMLInputElement | null;
} {
  const attribute = "data-boky-login-fill";
  const isVisibleInput = (element: Element): element is HTMLInputElement => {
    if (!(element instanceof HTMLInputElement)) return false;
    const inputType = (element.getAttribute("type") ?? "text").toLowerCase();
    if (
      inputType === "hidden" ||
      element.hidden ||
      element.disabled ||
      element.readOnly
    ) {
      return false;
    }
    const style = window.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") {
      return false;
    }
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const inputTypeOf = (element: HTMLInputElement): string =>
    (element.getAttribute("type") ?? "text").toLowerCase();
  const isOtpCandidate = (element: HTMLInputElement): boolean => {
    const type = inputTypeOf(element);
    return type === "text" || type === "tel" || type === "number";
  };

  const candidates = Array.from(document.querySelectorAll("input"))
    .filter(isVisibleInput)
    .filter(isOtpCandidate);

  const byAutocomplete = candidates.find((element) =>
    (element.getAttribute("autocomplete") ?? "")
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .includes("one-time-code"),
  );
  const byNumericLength = candidates.find((element) => {
    const type = inputTypeOf(element);
    const max = Number(element.getAttribute("maxlength") ?? "0");
    const numeric =
      element.inputMode === "numeric" || type === "number" || type === "tel";
    return numeric && max >= 6 && max <= 8;
  });
  const byHints = candidates.find((element) => {
    const labelText =
      element.labels instanceof NodeList
        ? Array.from(element.labels, (label) => label.textContent ?? "").join(
            " ",
          )
        : "";
    const hints = [
      element.name,
      element.id,
      element.placeholder,
      element.getAttribute("aria-label") ?? "",
      element.getAttribute("autocomplete") ?? "",
      labelText,
    ]
      .join(" ")
      .toLowerCase();
    return /(otp|totp|one[-_ ]?time|2fa|mfa|verification|auth[a-z]*[-_ ]?code|security[-_ ]?code)/.test(
      hints,
    );
  });

  const matched = byAutocomplete ?? byNumericLength ?? byHints ?? null;
  const origin = window.location.origin;
  if (matched === null) return { origin, totp: null };
  matched.setAttribute(attribute, `${args.token}-totp`);
  return { origin, totp: matched };
}

/**
 * Runs one scan in `frame` and returns its fields as handles, or `null` when the document
 * it ran in is not on `origin` (the frame navigated after it was listed) or went away
 * mid-scan. The origin comes from the same evaluation that found the fields, so it is the
 * scanned document's, not whatever the frame shows by the time the node asks.
 */
async function scanFrame<K extends string>(
  frame: Frame,
  origin: string,
  scan: (frame: Frame) => Promise<JSHandle>,
  keys: readonly K[],
): Promise<Record<K, MarkedField | null> | null> {
  let handle: JSHandle | undefined;
  try {
    handle = await scan(frame);
    const scanned: unknown = await (
      await handle.getProperty("origin")
    ).jsonValue();
    if (scanned !== origin) return null;
    const fields = {} as Record<K, MarkedField | null>;
    for (const key of keys) {
      const element = (await handle.getProperty(key)).asElement();
      fields[key] = element === null ? null : { frame, element };
    }
    return fields;
  } catch {
    // A detached frame or a destroyed context: that document is gone, so nothing of it.
    return null;
  } finally {
    await handle?.dispose().catch(() => {});
  }
}

function readLoginMarks(
  frame: Frame,
  origin: string,
): Promise<LoginMarks | null> {
  return scanFrame(
    frame,
    origin,
    (f) => f.evaluateHandle(markLoginFields, { token: scanToken() }),
    ["username", "password"] as const,
  );
}

function readTotpMark(frame: Frame, origin: string): Promise<TotpMarks | null> {
  return scanFrame(
    frame,
    origin,
    (f) => f.evaluateHandle(markTotpField, { token: scanToken() }),
    ["totp"] as const,
  );
}

/**
 * Sets one value inside the scanned document, or refuses. Runs in the page as a single
 * synchronous evaluation, so nothing can navigate between the checks and the write: the
 * field must still be attached, its document must still be on `origin`, and so must the
 * top page (a cross-origin top makes `top.location` throw, which also refuses). The native
 * value setter plus `input`/`change` is what a framework-controlled field needs to see the
 * value, so controlled framework inputs observe the change.
 */
function setFieldValue(
  element: Node,
  args: { origin: string; value: string },
): boolean {
  try {
    if (!(element instanceof HTMLInputElement) || !element.isConnected) {
      return false;
    }
    const view = element.ownerDocument.defaultView;
    const sameOrigin = (): boolean =>
      view !== null &&
      view.location.origin === args.origin &&
      view.top !== null &&
      view.top.location.origin === args.origin;
    if (!sameOrigin()) return false;
    element.focus();
    // A focus handler runs synchronously and may have moved or detached the field.
    if (!element.isConnected || !sameOrigin()) return false;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;
    if (setter === undefined) return false;
    setter.call(element, args.value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  } catch {
    return false;
  }
}

/**
 * The first form with a password, its username, and — when there is no password yet — the
 * first username. Preferring the password's own frame keeps a page's search box from being
 * mistaken for the login's user name.
 */
async function findLoginFields(
  page: Page,
  origin: string,
): Promise<LoginMarks> {
  let username: MarkedField | null = null;
  for (const frame of eligibleFrames(page, origin)) {
    const marks = await readLoginMarks(frame, origin);
    if (marks === null) continue;
    if (marks.password !== null) {
      return { username: marks.username ?? username, password: marks.password };
    }
    if (username === null && marks.username !== null) username = marks.username;
  }
  return { username, password: null };
}

async function findTotpField(
  page: Page,
  origin: string,
): Promise<MarkedField | null> {
  for (const frame of eligibleFrames(page, origin)) {
    const marks = await readTotpMark(frame, origin);
    if (marks?.totp != null) return marks.totp;
  }
  return null;
}

/**
 * Fills one field, or returns `false` with nothing typed. Checked right before the value
 * goes in: the top page and the field's frame must both still match the item's sites on
 * the call's origin, and then `setFieldValue` re-checks inside the scanned document itself.
 * A handle whose document navigated away throws, which is also a refusal.
 */
async function fillField(
  page: Page,
  field: MarkedField,
  value: string,
  sites: readonly VaultSite[],
  origin: string,
): Promise<boolean> {
  const top = matchPageSite(page.url(), sites);
  if (!top.ok || top.origin !== origin) return false;
  if (field.frame.isDetached()) return false;
  const frame = matchPageSite(field.frame.url(), sites);
  if (!frame.ok || frame.origin !== origin) return false;
  try {
    return await field.element.evaluate(setFieldValue, { origin, value });
  } catch {
    return false;
  }
}

function refuse(
  check: Extract<SiteCheck, { ok: false }>,
  result?: Filled,
): FillOutcome {
  return {
    ok: false,
    error: { code: check.code, message: check.message },
    ...(result === undefined ? {} : { result }),
  };
}

function unchanged(result: Filled): FillOutcome {
  return { ok: true, result };
}

function changed(result: Filled): FillOutcome {
  return {
    ok: false,
    error: {
      code: "origin_changed",
      message:
        "the page changed to another origin while signing in, so nothing more was filled",
    },
    result,
  };
}

/** Presses Enter in a field, tolerating the navigation the submit itself causes. */
async function submitField(
  field: MarkedField,
  timeoutMs: number,
): Promise<void> {
  try {
    // Bound to the element too: a field whose document is gone throws instead of pressing
    // Enter into whatever the frame shows now.
    await field.element.press("Enter", { timeout: timeoutMs });
  } catch {
    // A submit that navigates usually destroys the execution context before Playwright
    // hears back; the page moved, which is the point. A submit that truly failed leaves
    // the login page showing, and the model can call again.
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Waits for the password page a submitted username produced, or the origin change. */
async function waitForPassword(
  page: Page,
  options: FillLoginOptions,
  origin: string,
): Promise<{ password: MarkedField | null; changed: boolean }> {
  const deadline = Date.now() + (options.stepTimeoutMs ?? 5_000);
  while (Date.now() < deadline) {
    if (options.signal?.aborted === true)
      return { password: null, changed: false };
    const check = matchPageSite(page.url(), options.sites);
    if (!check.ok || check.origin !== origin) {
      return { password: null, changed: true };
    }
    const fields = await findLoginFields(page, origin);
    if (fields.password !== null) {
      return { password: fields.password, changed: false };
    }
    await sleep(100);
  }
  return { password: null, changed: false };
}

/**
 * Fills a login on the current page, in one call: the username and password if both are
 * present, or the username and then — when `submit` is set — the password page it opens.
 * Returns only which fields were filled and where.
 */
export async function fillLogin(
  page: Page,
  options: FillLoginOptions,
): Promise<FillOutcome> {
  const first = matchPageSite(page.url(), options.sites);
  if (!first.ok) return refuse(first);
  const origin = first.origin;

  const fields = await findLoginFields(page, origin);
  const filled: FilledField[] = [];

  if (fields.username !== null && options.username !== undefined) {
    if (
      !(await fillField(
        page,
        fields.username,
        options.username,
        options.sites,
        origin,
      ))
    ) {
      return changed({ filled, origin });
    }
    filled.push("username");
  }

  if (fields.password !== null && options.password !== undefined) {
    if (
      !(await fillField(
        page,
        fields.password,
        options.password,
        options.sites,
        origin,
      ))
    ) {
      return changed({ filled, origin });
    }
    filled.push("password");
    if (options.submit) {
      await submitField(fields.password, options.timeoutMs);
    }
    return unchanged({ filled, origin });
  }

  // A two-step login: the page has only the username. Submit it, then fill the password
  // page only if it is still on one of the item's origins.
  if (
    options.submit &&
    filled.includes("username") &&
    options.password !== undefined &&
    fields.username !== null
  ) {
    await submitField(fields.username, options.timeoutMs);
    const next = await waitForPassword(page, options, origin);
    if (next.changed) return changed({ filled, origin });
    if (next.password !== null) {
      if (
        !(await fillField(
          page,
          next.password,
          options.password,
          options.sites,
          origin,
        ))
      ) {
        return changed({ filled, origin });
      }
      filled.push("password");
      if (options.submit) {
        await submitField(next.password, options.timeoutMs);
      }
    }
    return unchanged({ filled, origin });
  }

  if (
    options.submit &&
    filled.includes("username") &&
    fields.username !== null
  ) {
    await submitField(fields.username, options.timeoutMs);
  }

  if (filled.length === 0) {
    return {
      ok: false,
      error: {
        code: "no_fields",
        message: "no username or password field was found on the page",
      },
    };
  }
  return unchanged({ filled, origin });
}

/** Fills a fresh one-time code on the current page and, when asked, submits it. */
export async function fillTotp(
  page: Page,
  options: FillTotpOptions,
): Promise<FillOutcome> {
  const first = matchPageSite(page.url(), options.sites);
  if (!first.ok) return refuse(first);
  const field = await findTotpField(page, first.origin);
  if (field === null) {
    return {
      ok: false,
      error: {
        code: "no_fields",
        message: "no one-time-code field was found on the page",
      },
    };
  }
  if (
    !(await fillField(page, field, options.code, options.sites, first.origin))
  ) {
    return changed({ filled: [], origin: first.origin });
  }
  if (options.submit) await submitField(field, options.timeoutMs);
  return unchanged({ filled: ["totp"], origin: first.origin });
}
