/**
 * `vault_fill_card` (SV-07): fill a saved payment card into the checkout page and submit it.
 *
 * Always asks in every mode (including tainted/YOLO; unattended refused). The card shows
 * only the merchant's origin and last four digits; approving places the payment (`submit: true`).
 * The reported origin is the Hub's approved origin, never the node's spelling. Post-approval
 * re-read rejects changed card numbers (F2), and RD-06 offers `self_entry`.
 */
import { PROFILE_RE } from "@bokybot/node/tools";
import { defineTool } from "@bokybot/protocol";
import { z } from "zod";
import { type HubTool, type HubToolResult, toolError } from "../tools/types.ts";
import {
  auditOutcome,
  authorizeBrowserCall,
  type BrowserFillOptions,
  DesktopOption,
  dispatchBrowserCall,
  fillToolResult,
  Handle,
  inTheBox,
  isLoopback,
  isToolError,
  PageUrl,
  parseFillResult,
  preflightBrowserCall,
  resolveVaultItem,
} from "./browser-fill.ts";
import { VAULT_FILL_CARD_TOOL } from "./names.ts";

export { VAULT_FILL_CARD_TOOL };

/** RD-06: fixed response when the person chooses "I'll type it myself". */
export const CARD_SELF_ENTRY =
  "The person will type the card details themselves. Hand them the page with ask_person (reason: card details) and wait; don't fill the card.";

const cardParams = z.object({
  item: Handle,
  deviceName: z.string().min(1).max(128),
  profile: z.string().max(64).regex(PROFILE_RE).optional(),
  url: PageUrl,
  desktop: DesktopOption,
});

const FILL_FIELDS = [
  "cardholderName",
  "number",
  "expMonth",
  "expYear",
  "code",
] as const;

const FillResult = z.object({
  filled: z.array(z.enum(FILL_FIELDS)).max(FILL_FIELDS.length),
  origin: PageUrl,
});

const NODE_CODES: ReadonlySet<string> = new Set([
  "bad_url",
  "insecure",
  "origin_mismatch",
  "no_fields",
  "fields_in_payment_frame",
  "origin_changed",
  "bad_expiry",
  "not_submitted",
  "missing_origin",
  "missing_card",
  "cancelled",
]);

/** Approved checkout origin (https, or http on loopback), or null. */
export function approvedCheckoutOrigin(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.protocol === "http:" && !isLoopback(url.hostname)) return null;
  return url.origin;
}

const digitsOnly = (number: string): string => number.replace(/[ -]/g, "");
const displayBrand = (brand: string): string =>
  brand.length === 0
    ? "card"
    : `${brand.charAt(0).toUpperCase()}${brand.slice(1)}`;

export type VaultCardsOptions = BrowserFillOptions;

export function createVaultCards(options: VaultCardsOptions) {
  const { items, logger } = options;
  const now = options.now ?? Date.now;

  const fillCard: HubTool = {
    def: defineTool({
      name: VAULT_FILL_CARD_TOOL,
      description: [
        "Fill a saved payment card into a checkout page and place the payment.",
        "First call `vault_list` to find the card's `vlt_…` handle. Navigate the browser",
        "to the final payment step yourself — the page that shows the card fields — then",
        "call this with that page's `url` (https, or http on localhost): it fills the",
        "card and submits that form in one call. In the desktop box's browser, pass",
        "`desktop: true` so the fill lands in the window the person sees.",
        "The person is asked before every payment, in every mode, and must approve the",
        "merchant origin and the card's last four digits; approving the card is approving",
        "the payment, so this places it. The person may instead choose to type the card",
        "themselves: this then answers with a sentence telling you to hand them the page",
        "with ask_person and wait, and you must not fill or submit anything.",
        "If the site then shows a review or confirm page,",
        "report it and ask the person before clicking the final button.",
        "Payment fields inside another site's frame (Stripe and the like) are not filled:",
        "say so and ask the person to type them.",
      ].join(" "),
      params: cardParams,
      targetable: false,
      risk: "exec",
      egress: true,
    }),
    source: "hub",
    taints: false,
    async run(raw, ctx): Promise<HubToolResult> {
      let origin = "";
      const pre = preflightBrowserCall(
        options,
        VAULT_FILL_CARD_TOOL,
        cardParams,
        raw,
        ctx,
        {
          beforeDevice: (d) => {
            const approved = approvedCheckoutOrigin(d.url);
            if (approved === null) {
              return toolError(
                "invalid_url",
                `${VAULT_FILL_CARD_TOOL}: the checkout page must be https, or http on localhost`,
              );
            }
            origin = approved;
            return null;
          },
        },
      );
      if (isToolError(pre)) return pre;
      const { data, runId, callId, deviceId } = pre;
      const { item: handle, deviceName, profile, url, desktop } = data;

      const first = resolveVaultItem(
        items,
        VAULT_FILL_CARD_TOOL,
        ctx,
        handle,
        "card",
        false,
      );
      if (isToolError(first)) return first;
      if ("error" in first) {
        return toolError(
          "unknown_handle",
          `${VAULT_FILL_CARD_TOOL}: ${first.error}`,
        );
      }
      const digits = digitsOnly(first.values.number);
      const last4 = first.item.last4 ?? digits.slice(-4);
      const brand = displayBrand(first.item.brand ?? "card");
      const optFields = {
        ...(profile === undefined ? {} : { profile }),
        ...(desktop === true ? { desktop } : {}),
      };
      const auth = await authorizeBrowserCall(
        options,
        now,
        fillCard,
        ctx,
        runId,
        callId,
        deviceId,
        { item: handle, deviceName, url, ...optFields },
        `Pay on ${origin} with ${brand} •••• ${last4} on ${deviceName}${inTheBox(desktop)}`,
      );
      if (isToolError(auth)) return auth;

      // RD-06: person chose to type card details themselves.
      if (auth.decision.decision === "self_entry") {
        auditOutcome(
          options,
          now,
          ctx,
          runId,
          callId,
          deviceId,
          VAULT_FILL_CARD_TOOL,
          auth.argsHash,
          auth.decision,
          "vault.fill_card",
          { handle, origin },
          "self_entry",
        );
        return { status: "ok", output: CARD_SELF_ENTRY, truncated: false };
      }

      // TOCTOU re-read after approval: this is the recorded use.
      const resolved = resolveVaultItem(
        items,
        VAULT_FILL_CARD_TOOL,
        ctx,
        handle,
        "card",
        true,
      );
      if (isToolError(resolved)) return resolved;
      if ("error" in resolved) {
        return toolError(
          "unknown_handle",
          `${VAULT_FILL_CARD_TOOL}: ${resolved.error}`,
        );
      }
      const values = resolved.values;
      if (digitsOnly(values.number) !== digits) {
        return toolError(
          "item_changed",
          `${VAULT_FILL_CARD_TOOL}: the card changed while waiting; ask again`,
        );
      }
      const secrets = [
        values.number,
        values.expMonth,
        values.expYear,
        values.code ?? "",
        values.cardholderName ?? "",
      ].filter((v) => v !== "");

      const send = {
        action: "fill_card" as const,
        origin,
        url,
        submit: true,
        number: values.number,
        expMonth: values.expMonth,
        expYear: values.expYear,
        ...optFields,
        ...(values.cardholderName === undefined
          ? {}
          : { cardholderName: values.cardholderName }),
        ...(values.code === undefined ? {} : { securityCode: values.code }),
      };
      const dispatched = await dispatchBrowserCall(
        options,
        VAULT_FILL_CARD_TOOL,
        ctx,
        deviceId,
        callId,
        send,
        {
          invalidCode: "invalid_item",
          invalid: "that card can't be filled",
          failCode: "fill_failed",
          fail: "the card could not be filled",
        },
      );
      if (!dispatched.ok) return dispatched.error;
      const result = dispatched.result;

      const filled = parseFillResult(
        logger,
        FillResult,
        NODE_CODES,
        result,
        (reported) => (reported === origin ? origin : null),
        secrets,
      );
      const completed = filled.ok ? filled : filled.partial;
      auditOutcome(
        options,
        now,
        ctx,
        runId,
        callId,
        deviceId,
        VAULT_FILL_CARD_TOOL,
        auth.argsHash,
        auth.decision,
        "vault.fill_card",
        {
          handle,
          name: resolved.item.name,
          ...(completed === undefined
            ? {}
            : { origin: completed.origin, filled: completed.filled }),
        },
        result.status,
      );
      return fillToolResult(
        logger,
        VAULT_FILL_CARD_TOOL,
        handle,
        filled,
        "the card could not be filled",
        secrets,
      );
    },
  };

  return { tools: [fillCard] };
}

export type VaultCards = ReturnType<typeof createVaultCards>;
