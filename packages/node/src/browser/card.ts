/**
 * Filling a saved payment card into the checkout page the bot's browser has open (SV-07).
 *
 * The values come from the Hub, in the args of one `browser` call, and never leave this
 * module except into the page's fields: the result is only which fields were filled and the
 * approved merchant origin. That origin is a parameter here, not something the page names:
 * the top-level page must be exactly it before the first fill, and again before every value,
 * so a page that redirects mid-checkout gets nothing more.
 *
 * Form-field detection uses standard WHATWG HTML `autocomplete` tokens (`cc-name`,
 * `cc-number`, `cc-exp`, `cc-exp-month`, `cc-exp-year`, `cc-csc`) followed by visible
 * input/select name, id, placeholder, and label heuristics, matching either a combined
 * expiry input or separate month and year fields.
 *
 * Everything is in the top frame or a same-origin frame: a cross-origin iframe is never
 * touched. That is also how a hosted payment form (Stripe, Adyen, …) is recognised — its
 * fields are on another origin by design — so this module says `fields_in_payment_frame`
 * instead of pretending the page has none (SV-07's follow-up).
 *
 * Every field is held as a Playwright element handle from the scan, so the fill is bound to
 * the exact document that was scanned, not to a frame or a selector: a frame (or the top
 * page) that navigates after the scan leaves a dead handle, and the fill fails closed. The
 * value is set inside that document by one evaluation that first re-checks that the field is
 * still attached and that both its document and the top page are still on the approved
 * origin, the same binding `login.ts` uses (SV-06's review).
 */
import type { ElementHandle, Frame, JSHandle, Page } from "playwright";
import { isLoopbackHost } from "./sites.ts";

/** The card fields one call may fill, in the order it fills them. */
export type FilledCardField =
  | "cardholderName"
  | "number"
  | "expMonth"
  | "expYear"
  | "code";

export interface FilledCard {
  filled: FilledCardField[];
  /** The approved origin the fills happened on (`scheme://host:port`), never the page's. */
  origin: string;
}

export interface FillCardError {
  code:
    | "bad_url"
    | "insecure"
    | "origin_mismatch"
    | "no_fields"
    | "fields_in_payment_frame"
    | "origin_changed"
    | "bad_expiry"
    | "not_submitted"
    | "cancelled";
  /** Names the rule only: never a value, a selector or page text. */
  message: string;
}

export type CardFillOutcome =
  | { ok: true; result: FilledCard }
  | { ok: false; error: FillCardError; result?: FilledCard };

export interface FillCardOptions {
  /** The merchant origin the Hub approved (`https://shop.example`), exactly. */
  origin: string;
  number: string;
  expMonth: string;
  expYear: string;
  cardholderName?: string | undefined;
  securityCode?: string | undefined;
  /** Submit the checkout's form after filling. False unless the person approved it. */
  submit: boolean;
  /** Playwright's per-action timeout. */
  timeoutMs: number;
  signal?: AbortSignal | undefined;
}

/** A field found in a frame: a handle to the element in the document that was scanned. */
interface MarkedField {
  frame: Frame;
  element: ElementHandle;
}

interface CardMarks {
  cardholderName: MarkedField | null;
  number: MarkedField | null;
  /** A single `MM/YY` expiry field (`autocomplete="cc-exp"`). */
  exp: MarkedField | null;
  expMonth: MarkedField | null;
  expYear: MarkedField | null;
  code: MarkedField | null;
}

const CARD_KEYS = [
  "cardholderName",
  "number",
  "exp",
  "expMonth",
  "expYear",
  "code",
] as const;

/** A fresh token per scan for the field marker, as in `login.ts`. */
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

/** Why a page is not a fillable checkout page, or its origin when it is. */
function pageOrigin(
  raw: string,
  approved?: string,
):
  | { ok: true; origin: string }
  | {
      ok: false;
      code: "bad_url" | "insecure" | "origin_mismatch";
      message: string;
    } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return {
      ok: false,
      code: "bad_url",
      message: "the page has no usable URL",
    };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { ok: false, code: "bad_url", message: "the page is not http(s)" };
  }
  if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) {
    return {
      ok: false,
      code: "insecure",
      message: "http is allowed only on localhost; this page needs https",
    };
  }
  if (approved !== undefined && url.origin !== approved) {
    return {
      ok: false,
      code: "origin_mismatch",
      message: "the page is not the approved merchant origin",
    };
  }
  return { ok: true, origin: url.origin };
}

/**
 * The main frame plus the frames on the approved origin. A same-origin iframe is usable; a
 * cross-origin one (a payment provider's hosted fields) is not read at all.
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

/** Whether the page carries a frame from another origin (a hosted payment form). */
function hasCrossOriginFrame(page: Page, origin: string): boolean {
  return page.frames().some((frame) => {
    if (frame === page.mainFrame()) return false;
    const at = httpOrigin(frame.url());
    return at !== null && at !== origin;
  });
}

/**
 * Classifies and marks visible payment card fields in the current frame using WHATWG HTML
 * `autocomplete` tokens (`cc-name`, `cc-number`, `cc-exp`, `cc-exp-month`, `cc-exp-year`,
 * `cc-csc`) and straightforward attribute/label heuristics. Runs inside the page via
 * `evaluateHandle` and returns live element references alongside the document origin so a
 * page script cannot redirect fills by moving attributes.
 */
function markCardFields(args: { token: string }): {
  origin: string;
  cardholderName: HTMLInputElement | null;
  number: HTMLInputElement | null;
  exp: HTMLInputElement | null;
  expMonth: HTMLInputElement | HTMLSelectElement | null;
  expYear: HTMLInputElement | HTMLSelectElement | null;
  code: HTMLInputElement | null;
} {
  const attribute = "data-boky-card-fill";
  const stamp = <T extends Element>(element: T, kind: string): T => {
    element.setAttribute(attribute, `${args.token}-${kind}`);
    return element;
  };
  const isFormControl = (
    element: Element,
  ): element is HTMLInputElement | HTMLSelectElement =>
    element instanceof HTMLInputElement || element instanceof HTMLSelectElement;
  const isVisibleControl = (element: Element): boolean => {
    if (element instanceof HTMLInputElement) {
      const inputType = (element.getAttribute("type") ?? "text").toLowerCase();
      if (
        inputType === "hidden" ||
        element.hidden ||
        element.disabled ||
        element.readOnly
      ) {
        return false;
      }
    } else if (element instanceof HTMLSelectElement) {
      if (element.hidden || element.disabled) return false;
    } else {
      return false;
    }
    const style = window.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") {
      return false;
    }
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const autocompleteTokens = (element: Element): string[] =>
    (element.getAttribute("autocomplete") ?? "")
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t !== "");
  const fieldHints = (element: Element): string => {
    const labelText =
      "labels" in element && element.labels instanceof NodeList
        ? Array.from(element.labels, (label) => label.textContent ?? "").join(
            " ",
          )
        : "";
    return [
      element.getAttribute("name") ?? "",
      element.id,
      element.getAttribute("placeholder") ?? "",
      element.getAttribute("aria-label") ?? "",
      labelText,
    ]
      .join(" ")
      .toLowerCase();
  };

  const controls = Array.from(
    document.querySelectorAll("input, select"),
  ).filter(
    (element): element is HTMLInputElement | HTMLSelectElement =>
      isFormControl(element) && isVisibleControl(element),
  );
  const claimed = new Set<Element>();

  const claimControl = (
    predicate: (element: HTMLInputElement | HTMLSelectElement) => boolean,
  ): HTMLInputElement | HTMLSelectElement | null => {
    for (const element of controls) {
      if (claimed.has(element) || !predicate(element)) continue;
      claimed.add(element);
      return element;
    }
    return null;
  };
  const claimInput = (
    predicate: (element: HTMLInputElement) => boolean,
  ): HTMLInputElement | null => {
    const match = claimControl(
      (element) => element instanceof HTMLInputElement && predicate(element),
    );
    return match instanceof HTMLInputElement ? match : null;
  };
  const matchInput = (
    token: string,
    fallbackPattern: RegExp,
    guard: (element: HTMLInputElement) => boolean = () => true,
  ): HTMLInputElement | null =>
    claimInput(
      (element) =>
        autocompleteTokens(element).includes(token) && guard(element),
    ) ??
    claimInput(
      (element) => guard(element) && fallbackPattern.test(fieldHints(element)),
    );

  const number = matchInput(
    "cc-number",
    /card[ _-]?(number|no|num)|cc[ _-]?(number|num)|cardnumber|\bpan\b/,
  );
  const cardholderName = matchInput(
    "cc-name",
    /card[ _-]?holder|holder[ _-]?name|name[ _-]?on[ _-]?card|card[ _-]?name|cc[ _-]?name/,
  );
  const code = matchInput(
    "cc-csc",
    /cvc|cvv|csc|cvn|card[ _-]?(code|verification)|security[ _-]?code/,
  );

  const hasMonthHint = (element: HTMLInputElement | HTMLSelectElement) =>
    /exp[a-z_-]*month|month[a-z_-]*exp|exp[ _-]?mm|card[ _-]?exp[ _-]?month/.test(
      fieldHints(element),
    );
  const hasYearHint = (element: HTMLInputElement | HTMLSelectElement) =>
    /exp[a-z_-]*year|year[a-z_-]*exp|exp[ _-]?(yy|yyyy)|card[ _-]?exp[ _-]?year/.test(
      fieldHints(element),
    );

  // Claim a combined `cc-exp` input before split month/year controls so a single-field
  // expiry is never treated as month-only.
  const exp = matchInput(
    "cc-exp",
    /exp(?:iry|iration)?(?:[ _-]?date)?|mm[ _/-]*yy|cc[ _-]?exp/,
    (element) => {
      const tokens = autocompleteTokens(element);
      return (
        !tokens.includes("cc-exp-month") &&
        !tokens.includes("cc-exp-year") &&
        !hasMonthHint(element) &&
        !hasYearHint(element)
      );
    },
  );

  const expMonth =
    exp !== null
      ? null
      : (claimControl((element) =>
          autocompleteTokens(element).includes("cc-exp-month"),
        ) ??
        claimControl(
          (element) =>
            hasMonthHint(element) ||
            (element instanceof HTMLSelectElement &&
              /\bmonth\b/.test(fieldHints(element))),
        ));

  const expYear =
    exp !== null
      ? null
      : (claimControl((element) =>
          autocompleteTokens(element).includes("cc-exp-year"),
        ) ??
        claimControl(
          (element) =>
            hasYearHint(element) ||
            (element instanceof HTMLSelectElement &&
              /\byear\b/.test(fieldHints(element))),
        ));

  return {
    origin: window.location.origin,
    cardholderName:
      cardholderName === null ? null : stamp(cardholderName, "cardholderName"),
    number: number === null ? null : stamp(number, "number"),
    exp: exp === null ? null : stamp(exp, "exp"),
    expMonth: expMonth === null ? null : stamp(expMonth, "expMonth"),
    expYear: expYear === null ? null : stamp(expYear, "expYear"),
    code: code === null ? null : stamp(code, "code"),
  };
}

/**
 * Runs one scan in `frame` and returns its fields as handles, or `null` when the document
 * it ran in is not on `origin` (the frame navigated after it was listed) or went away
 * mid-scan. The origin comes from the same evaluation that found the fields.
 */
async function scanFrame(
  frame: Frame,
  origin: string,
  scan: (frame: Frame) => Promise<JSHandle>,
  keys: readonly (keyof CardMarks)[],
): Promise<CardMarks | null> {
  let handle: JSHandle | undefined;
  try {
    handle = await scan(frame);
    const scanned: unknown = await (
      await handle.getProperty("origin")
    ).jsonValue();
    if (scanned !== origin) return null;
    const fields: CardMarks = {
      cardholderName: null,
      number: null,
      exp: null,
      expMonth: null,
      expYear: null,
      code: null,
    };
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

function readCardMarks(
  frame: Frame,
  origin: string,
): Promise<CardMarks | null> {
  return scanFrame(
    frame,
    origin,
    (f) => f.evaluateHandle(markCardFields, { token: scanToken() }),
    CARD_KEYS,
  );
}

/**
 * The first field of each kind across the main frame and the same-origin frames. The main
 * frame wins, so a page's own form is not overridden by a frame's lookalike.
 */
async function findCardFields(page: Page, origin: string): Promise<CardMarks> {
  const found: CardMarks = {
    cardholderName: null,
    number: null,
    exp: null,
    expMonth: null,
    expYear: null,
    code: null,
  };
  for (const frame of eligibleFrames(page, origin)) {
    const marks = await readCardMarks(frame, origin);
    if (marks === null) continue;
    for (const key of CARD_KEYS) {
      if (found[key] === null) found[key] = marks[key];
    }
  }
  return found;
}

/**
 * Sets one value inside the scanned document, or refuses: one synchronous evaluation, so
 * nothing can navigate between the checks and the write. The field must still be attached,
 * its document must still be on `origin`, and so must the top page (a cross-origin top makes
 * `top.location` throw, which also refuses). An input gets the native value setter plus
 * `input`/`change` events so controlled frameworks observe the change; a select gets the
 * option whose value or label matches one of `values`.
 * label matches one of `values`.
 */
function setCardField(
  element: Element,
  args: { origin: string; values: string[] },
): "ok" | "refused" | "no_option" {
  try {
    if (!element.isConnected) return "refused";
    const view = element.ownerDocument.defaultView;
    const sameOrigin = (): boolean =>
      view !== null &&
      view.location.origin === args.origin &&
      view.top !== null &&
      view.top.location.origin === args.origin;
    if (!sameOrigin()) return "refused";
    if (element instanceof HTMLInputElement) {
      element.focus();
      // A focus handler runs synchronously and may have moved or detached the field.
      if (!element.isConnected || !sameOrigin()) return "refused";
      const max = Number(element.getAttribute("maxlength") ?? "0");
      const fit =
        max > 0 ? args.values.find((value) => value.length <= max) : undefined;
      const value = fit ?? args.values[0] ?? "";
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      if (setter === undefined) return "refused";
      setter.call(element, value);
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return "ok";
    }
    if (element instanceof HTMLSelectElement) {
      element.focus();
      if (!element.isConnected || !sameOrigin()) return "refused";
      const wanted = args.values.map((value) => value.toLowerCase());
      const option = Array.from(element.options).find((candidate) => {
        const value = candidate.value.trim().toLowerCase();
        const label = (candidate.label || candidate.textContent || "")
          .trim()
          .toLowerCase();
        return wanted.includes(value) || wanted.includes(label);
      });
      if (option === undefined) return "no_option";
      element.value = option.value;
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return "ok";
    }
    return "refused";
  } catch {
    return "refused";
  }
}

/**
 * Fills one field, or returns why it could not. Checked right before the value goes in: the
 * top page and the field's frame must both still be the approved origin, and then
 * `setCardField` re-checks inside the scanned document itself.
 */
async function fillField(
  page: Page,
  field: MarkedField,
  values: string[],
  origin: string,
): Promise<"ok" | "refused" | "no_option"> {
  const top = pageOrigin(page.url(), origin);
  if (!top.ok) return "refused";
  if (field.frame.isDetached()) return "refused";
  if (httpOrigin(field.frame.url()) !== origin) return "refused";
  try {
    return await field.element.evaluate(setCardField, { origin, values });
  } catch {
    return "refused";
  }
}

function refuse(
  code: FillCardError["code"],
  message: string,
  result?: FilledCard,
): CardFillOutcome {
  return {
    ok: false,
    error: { code, message },
    ...(result === undefined ? {} : { result }),
  };
}

function changed(filled: FilledCardField[], origin: string): CardFillOutcome {
  return refuse(
    "origin_changed",
    "the page changed to another origin while filling the card, so nothing more was filled",
    { filled, origin },
  );
}

/**
 * Submits the filled field's form inside the scanned document, after the same synchronous
 * origin check as `setCardField`. Implicit submission clicks the form's default button, so
 * that is tried first (a checkout's own click handler runs), then `requestSubmit()`.
 * Pressing Enter is not enough: on a select, the last field when a card has no security
 * code, Enter submits nothing and the payment would silently not happen (SV-07 review 2).
 */
function submitCardForm(
  element: Element,
  args: { origin: string },
): "submitted" | "no_form" | "disabled" | "refused" {
  try {
    if (!element.isConnected) return "refused";
    const view = element.ownerDocument.defaultView;
    if (
      view === null ||
      view.location.origin !== args.origin ||
      view.top === null ||
      view.top.location.origin !== args.origin
    ) {
      return "refused";
    }
    const form =
      element instanceof HTMLInputElement ||
      element instanceof HTMLSelectElement
        ? element.form
        : null;
    if (form === null) return "no_form";
    const button = Array.from(form.elements).find(
      (candidate): candidate is HTMLButtonElement | HTMLInputElement =>
        (candidate instanceof HTMLButtonElement &&
          candidate.type === "submit") ||
        (candidate instanceof HTMLInputElement &&
          (candidate.type === "submit" || candidate.type === "image")),
    );
    if (button !== undefined) {
      if (button.disabled) return "disabled";
      button.click();
    } else {
      form.requestSubmit();
    }
    return "submitted";
  } catch {
    return "refused";
  }
}

/**
 * Pays: submits the field's form in the page, or presses Enter in the field when it has no
 * form (a script-driven checkout). Tolerates the navigation the submit itself causes.
 */
async function submitField(
  field: MarkedField,
  origin: string,
  timeoutMs: number,
): Promise<"submitted" | "disabled" | "refused"> {
  let outcome: "submitted" | "no_form" | "disabled" | "refused";
  try {
    outcome = await field.element.evaluate(submitCardForm, { origin });
  } catch {
    // A submit that navigates usually destroys the execution context before Playwright
    // hears back; the page moved, which is the point.
    return "submitted";
  }
  if (outcome !== "no_form") return outcome;
  try {
    await field.element.press("Enter", { timeout: timeoutMs });
  } catch {
    // As above: the press may navigate away before Playwright hears back.
  }
  return "submitted";
}

/** `1`…`12` as an input or a select spells it, plus English month names for a select. */
const MONTH_NAMES = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
] as const;

function monthValues(expMonth: string): string[] {
  const month = Number(expMonth);
  const short = MONTH_NAMES[month - 1] ?? "";
  return [
    String(month).padStart(2, "0"),
    String(month),
    short,
    short.slice(0, 3),
  ].filter((value) => value !== "");
}

function yearValues(expYear: string): string[] {
  const four = expYear.length === 2 ? `20${expYear}` : expYear;
  return [four, four.slice(-2)];
}

/**
 * The short card values a page may echo, for `ctx.registerDigits` (SV-07 review): the
 * security code, plus the expiry in every spelling a checkout prints — `12/29`,
 * `12/2029`, `12-29`, `1229`, `12 / 29`, `2/29` under ten — and the four-digit year on
 * its own, as a separate year field shows it. They are registered on digit boundaries, so
 * `739` goes in `CVC 739` and stays out of `17390` and `$7.39`; in a date like
 * `2029-12-01` only the year itself matches.
 */
export function shortCardValues(args: {
  securityCode?: string | undefined;
  expMonth: string;
  expYear: string;
}): string[] {
  const month = Number(args.expMonth);
  const mm = String(month).padStart(2, "0");
  const four = args.expYear.length === 2 ? `20${args.expYear}` : args.expYear;
  const yy = four.slice(-2);
  return [
    ...(args.securityCode === undefined ? [] : [args.securityCode]),
    `${mm}/${yy}`,
    `${mm}/${four}`,
    `${mm}-${yy}`,
    `${mm}${yy}`,
    `${mm} / ${yy}`,
    // Under ten the month is often printed unpadded (`2/29`).
    ...(month < 10 ? [`${month}/${yy}`] : []),
    four,
  ];
}

/**
 * The groupings a merchant renders a card number in — `4242 4242 4242 4242`,
 * `4242-4242-4242-4242`, Amex's `4-6-5` and the two long ones — so a page that echoes the
 * number goes out redacted as surely as the bare digits do (SV-07 review, F2). A length
 * with no usual grouping gets none: the bare digits are already registered.
 */
export function cardNumberGroupings(number: string): string[] {
  const digits = number.replace(/[ -]/g, "");
  const sizes =
    digits.length === 16
      ? [4, 4, 4, 4]
      : digits.length === 15
        ? [4, 6, 5]
        : digits.length === 19
          ? [4, 4, 4, 4, 3]
          : digits.length === 14
            ? [4, 4, 4, 2]
            : undefined;
  if (sizes === undefined) return [];
  const groups: string[] = [];
  let at = 0;
  for (const size of sizes) {
    groups.push(digits.slice(at, at + size));
    at += size;
  }
  return [groups.join(" "), groups.join("-")];
}

/**
 * Fills the card on the current page: the holder, number, expiry (one field or two) and the
 * security code, then — when `submit` is set, which the Hub's card tool always does because
 * approving the card is approving the payment — presses Enter in the last one. The origin is
 * checked once more before the press: a page that navigated after the last value gets no
 * payment. Returns only which fields were filled and the approved origin.
 */
export async function fillCard(
  page: Page,
  options: FillCardOptions,
): Promise<CardFillOutcome> {
  let approved: URL;
  try {
    approved = new URL(options.origin);
  } catch {
    return refuse("bad_url", "the approved origin is not a URL");
  }
  if (approved.origin !== options.origin) {
    return refuse("bad_url", "the approved origin is not an origin");
  }
  const origin = pageOrigin(options.origin);
  if (!origin.ok) return refuse(origin.code, origin.message);

  const first = pageOrigin(page.url(), options.origin);
  if (!first.ok) return refuse(first.code, first.message);
  if (options.signal?.aborted === true) {
    return refuse("cancelled", "the call was cancelled");
  }

  const fields = await findCardFields(page, first.origin);
  const found = CARD_KEYS.some((key) => fields[key] !== null);
  if (!found) {
    return hasCrossOriginFrame(page, first.origin)
      ? refuse(
          "fields_in_payment_frame",
          "the card fields are in another site's payment frame, which this bot cannot fill; ask the person to type them",
        )
      : refuse("no_fields", "no card fields were found on the page");
  }

  const month2 = String(Number(options.expMonth)).padStart(2, "0");
  const year = yearValues(options.expYear);
  const year2 = year.at(-1) ?? options.expYear;

  const steps: {
    field: MarkedField | null;
    values: string[];
    names: FilledCardField[];
  }[] = [];
  if (options.cardholderName !== undefined) {
    steps.push({
      field: fields.cardholderName,
      values: [options.cardholderName],
      names: ["cardholderName"],
    });
  }
  steps.push({
    field: fields.number,
    values: [options.number],
    names: ["number"],
  });
  if (fields.exp !== null) {
    steps.push({
      field: fields.exp,
      values: [`${month2}/${year2}`],
      names: ["expMonth", "expYear"],
    });
  } else {
    if (fields.expMonth !== null) {
      steps.push({
        field: fields.expMonth,
        values: monthValues(options.expMonth),
        names: ["expMonth"],
      });
    }
    if (fields.expYear !== null) {
      steps.push({
        field: fields.expYear,
        values: year,
        names: ["expYear"],
      });
    }
  }
  if (options.securityCode !== undefined) {
    steps.push({
      field: fields.code,
      values: [options.securityCode],
      names: ["code"],
    });
  }

  const filled: FilledCardField[] = [];
  let last: MarkedField | null = null;
  for (const step of steps) {
    if (step.field === null) continue;
    const outcome = await fillField(
      page,
      step.field,
      step.values,
      first.origin,
    );
    if (outcome === "refused") return changed(filled, first.origin);
    if (outcome === "no_option") {
      return refuse(
        "bad_expiry",
        "the expiry field does not offer this card's month or year",
        { filled, origin: first.origin },
      );
    }
    for (const name of step.names) filled.push(name);
    last = step.field;
  }

  if (filled.length === 0) {
    return refuse("no_fields", "no card fields were found on the page");
  }
  if (options.submit && last !== null) {
    // The card is filled and about to be paid: the page and the field's document must
    // still be the approved origin, checked here as before every value (SV-07 review, F3).
    const beforePress = pageOrigin(page.url(), first.origin);
    if (!beforePress.ok) return changed(filled, first.origin);
    if (last.frame.isDetached()) return changed(filled, first.origin);
    if (httpOrigin(last.frame.url()) !== first.origin) {
      return changed(filled, first.origin);
    }
    const submitted = await submitField(last, first.origin, options.timeoutMs);
    if (submitted === "refused") return changed(filled, first.origin);
    if (submitted === "disabled") {
      return refuse(
        "not_submitted",
        "the card is filled but the checkout's pay button is disabled, so nothing was paid; ask the person to finish the checkout",
        { filled, origin: first.origin },
      );
    }
  }
  return { ok: true, result: { filled, origin: first.origin } };
}
