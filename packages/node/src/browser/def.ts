/**
 * The `browser` tool's spec (N-10), apart from its implementation: the Hub shows it to the
 * model and validates calls against it, and must not load Playwright to do so (I-01).
 */
import {
  defineTool,
  MAX_BROWSER_HELP_REASON,
  SecretHost,
  VaultSite,
} from "@bokybot/protocol";
import { z } from "zod";

export const BROWSER_ACTIONS = [
  "navigate",
  "click",
  "type",
  "extract",
  "screenshot",
  // SV-06: the Hub's login tools dispatch these with the item's values; a model calling
  // them itself has none, so they are only a slower `type`.
  "fill_login",
  "fill_totp",
  // SV-08: the Hub's passkey tools dispatch these; a model can call them too, but the
  // virtual authenticator itself is the node's, not the model's.
  "passkey_register",
  "passkey_sign_in",
  // SV-07: the Hub's card tool dispatches this with the card's values and the approved
  // merchant origin; a model has no card value to put here.
  "fill_card",
  // RD-01: the run pauses and the bot's owner takes over the page (a CAPTCHA, a 2FA code,
  // a login). Needs no approval of its own: the person is already being asked.
  "ask_person",
] as const;
export type BrowserAction = (typeof BROWSER_ACTIONS)[number];

export const BROWSER_CHOICES = ["auto", "chrome", "edge", "chromium"] as const;
export type BrowserChoice = (typeof BROWSER_CHOICES)[number];

export const MAX_URL_CHARS = 8_192;
export const MAX_SELECTOR_CHARS = 1_024;
export const MAX_TYPE_CHARS = 32_768;
/** RD-01: one line on the help card. */
export const MAX_REASON_CHARS = MAX_BROWSER_HELP_REASON;
export const MAX_PROFILE_CHARS = 64;
export const MAX_EXTRACT_CHARS = 50_000;
export const DEFAULT_ACTION_TIMEOUT_MS = 30_000;
export const DEFAULT_BROWSER_TIMEOUT_MS = 120_000;
/** SV-08: how long a passkey page gets to create a credential or an assertion. */
export const DEFAULT_PASSKEY_WAIT_MS = 60_000;
/** Caller-chosen profile names: slugs, so they are safe directory names. */
export const PROFILE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Base64url, as the vault stores a passkey's id and private key (SV-01). */
const Base64Url = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[A-Za-z0-9_-]+$/);

/**
 * One stored passkey, as the Hub sends it for a sign-in and the node returns it after a
 * registration. The fields are Bitwarden's `fido2Credential` names (`keyValue` is the
 * PKCS#8 key, `counter` the signature counter), so nothing here is in PEM armour.
 */
export const BrowserPasskey = z.object({
  credentialId: Base64Url(1366),
  keyValue: Base64Url(1024),
  rpId: SecretHost,
  userHandle: Base64Url(128).optional(),
  userName: z.string().min(1).max(256).optional(),
  counter: z.number().int().min(0).max(0xffffffff).default(0),
  discoverable: z.boolean().default(true),
});
export type BrowserPasskey = z.infer<typeof BrowserPasskey>;

export const browserTool = defineTool({
  name: "browser",
  description:
    "Drive a web browser on the device (installed Chrome/Edge, headless by default): open pages, click, type, read rendered text, and screenshot. Each profile keeps its own logins and cookies, and every bot has its own profiles. When a page needs a person (a CAPTCHA, a 2FA code, a login), ask_person hands it to your owner for a few minutes and returns the page afterwards; it needs no approval of its own. With desktop: true it works in the desktop box's own browser instead, where the person can see and join in, your tab stays open between calls, and ask_person hands the desktop over (an Open desktop card) and returns when the person is done. That is the browser for an errand like finding and ordering something on a shop site.",
  params: z.object({
    action: z.enum(BROWSER_ACTIONS).describe("What to do in the page."),
    url: z
      .string()
      .min(1)
      .max(MAX_URL_CHARS)
      .optional()
      .describe("Page to open (navigate) or assert on. http(s) only."),
    selector: z
      .string()
      .min(1)
      .max(MAX_SELECTOR_CHARS)
      .optional()
      .describe("CSS selector for click, type and extract."),
    text: z
      .string()
      .min(1)
      .max(MAX_TYPE_CHARS)
      .optional()
      .describe("Text to type."),
    /**
     * SV-06: the item's sites and values, sent by the Hub's login tools. A model has no
     * vault value to put here; the node still checks the live origin before every fill.
     */
    sites: z
      .array(VaultSite)
      .min(1)
      .max(16)
      .optional()
      .describe(
        "A login's sites, set by the Hub: the page must be one of them, https only.",
      ),
    username: z
      .string()
      .min(1)
      .max(1024)
      .optional()
      .describe("A login's user name, set by the Hub."),
    password: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe("A login's password, set by the Hub."),
    code: z
      .string()
      .regex(/^[0-9]{6,8}$/)
      .optional()
      .describe("A fresh one-time code, set by the Hub."),
    /**
     * SV-08: the relying party a passkey belongs to, sent by the Hub's passkey tools. The
     * node checks the live page against it before it registers or asserts.
     */
    rpId: SecretHost.optional().describe(
      "A passkey's rpId, set by the Hub: the page must be it or a subdomain.",
    ),
    /** SV-08: the one stored credential a sign-in adds, sent by the Hub. */
    credential: BrowserPasskey.optional().describe(
      "A stored passkey, set by the Hub for a sign-in.",
    ),
    /**
     * SV-08: the button that starts the prompt. Most sites only call `create()`/`get()`
     * once a "create a passkey" or "sign in with a passkey" control is pressed, and the
     * press has to land inside this call: the virtual authenticator is attached for the
     * call and removed at its end. Same Playwright selector syntax as `selector`.
     */
    click: z
      .string()
      .min(1)
      .max(MAX_SELECTOR_CHARS)
      .optional()
      .describe(
        "Button to press after the page loads, before waiting for the passkey (passkey_register, passkey_sign_in). Playwright selector syntax, like selector.",
      ),
    /**
     * SV-07: a card's values and the merchant origin, sent by the Hub's card tool. A model
     * has none of these; the node still checks the live origin against `origin`.
     */
    origin: z
      .url({ protocol: /^https?$/ })
      .max(2048)
      .optional()
      .describe(
        "The approved merchant origin, set by the Hub: the live page must be exactly it.",
      ),
    cardholderName: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe("A card's holder name, set by the Hub."),
    number: z
      .string()
      .regex(/^[0-9][0-9 -]{10,24}[0-9]$/)
      .optional()
      .describe("A card's number, set by the Hub."),
    expMonth: z
      .string()
      .regex(/^(0?[1-9]|1[0-2])$/)
      .optional()
      .describe("A card's expiry month, set by the Hub."),
    expYear: z
      .string()
      .regex(/^(20)?[0-9]{2}$/)
      .optional()
      .describe("A card's expiry year, set by the Hub."),
    securityCode: z
      .string()
      .regex(/^[0-9]{3,4}$/)
      .optional()
      .describe("A card's security code, set by the Hub."),
    /**
     * RD-01: why the bot needs a person, in one line, for the card ("a CAPTCHA", "the 2FA
     * code"). The page it opens is `url`; the person sees exactly that page.
     */
    reason: z
      .string()
      .min(1)
      .max(MAX_REASON_CHARS)
      .optional()
      .describe("ask_person: one line on why a person is needed."),
    submit: z.boolean().default(false).describe("Press Enter after typing."),
    profile: z
      .string()
      .min(1)
      .max(MAX_PROFILE_CHARS)
      .optional()
      .describe(
        "Profile name for logins and cookies, within this bot's own profiles. Default default.",
      ),
    headless: z.boolean().default(true).describe("Run without a window."),
    browser: z
      .enum(BROWSER_CHOICES)
      .default("auto")
      .describe(
        "Which browser: installed Chrome/Edge, or downloaded Chromium.",
      ),
    /**
     * RD-04: drive the desktop box's own browser instead of the node's: the window the
     * person sees when they open the desktop, with the box's logins. The device owner's
     * runs only (the Hub refuses anyone else's); `profile`, `headless` and `browser` don't
     * apply there.
     */
    desktop: z
      .boolean()
      .optional()
      .describe(
        "Use the desktop box's browser, the one the person sees when they open the desktop (starts the box if it is stopped). Your owner's runs only.",
      ),
    timeoutMs: z.number().int().positive().max(3_600_000).optional(),
  }),
  targetable: true,
  risk: "exec",
});
