/**
 * `vault_fill_card` (SV-07): a bot fills a saved payment card into the checkout page its
 * browser has open.
 *
 * - **The values go only into the node call's args, at dispatch.** The card, the trace step
 *   and every audit row hold the handle, the device and the merchant's origin (H-62's rule,
 *   INV-07's carve-out). The node registers them with its redactor before it fills, so no
 *   log or result can carry one.
 * - **It always asks, in every mode.** Approvals can express `once`, `always_device` and a
 *   screen session — not "always for this card" — so every payment is one card and an
 *   "always" on it is refused (SV-05, SV-06). YOLO included: a bot that can pay can be
 *   tricked into paying. A tainted run asks too (INV-10); a routine can't ask, so an
 *   unattended run is refused.
 * - **Approving the card places the payment** (F3). The card reads "Pay on <origin> with
 *   <brand> •••• <last4>", so there is no separate "press Pay" step and no `submit`
 *   argument: a fill the node did not submit would vanish with the call's browser context.
 *   The bot must navigate to the final payment step first; if the site then shows a review
 *   page, the bot reports it and asks before clicking the final button.
 * - **The card shows the merchant's origin and the last four digits only.** `brand •••• 4242`
 *   is enough for a person to recognise the card and the shop; the expiry and the security
 *   code are never in a card, an event, a trace step or a log line.
 * - **The approved origin is the Hub's, not the node's.** It is built from the `url` the
 *   person approved, and the result and audit row report that origin, never the string the
 *   node answers with. A node that reports another origin (or one spelling a value in its
 *   host or port, the SV-06 bug) gets its answer thrown away.
 * - **The item must not change under the card.** The number a person approved is the number
 *   that may be filled: a re-read after the approval that shows another number refuses with
 *   `item_changed` (F2).
 * - **Payments in a cross-origin payment frame are not filled.** Stripe's and Adyen's hosted
 *   fields are another origin by design; the node says `fields_in_payment_frame` so the bot
 *   can ask the person to type them (SV-07's follow-up).
 * - **RD-06: the person may choose to type the card themselves.** The approval card offers
 *   "I'll type it myself": nothing is filled, no value leaves the Hub, and the tool answers
 *   with one fixed sentence telling the bot to hand the page over with `ask_person`. The
 *   audit row records the choice with the handle and the merchant origin only.
 */

import { browserTool, PROFILE_RE } from "@bokybot/node/tools";
import {
  type DeviceId,
  defineTool,
  hashArgs,
  type UserId,
} from "@bokybot/protocol";
import { z } from "zod";
import type { Authorization, CallToAuthorize } from "../agent/loop.ts";
import type { Logger } from "../log.ts";
import type { DeviceDirectory } from "../nodes/index.ts";
import { ToolRouteError, type ToolRouter } from "../nodes/router.ts";
import { scrubValues } from "../secrets/redact.ts";
import type { AuditRepo } from "../storage/index.ts";
import {
  type HubTool,
  type HubToolContext,
  type HubToolResult,
  toolError,
} from "../tools/types.ts";
import { inTheBox } from "./logins.ts";
import { VAULT_FILL_CARD_TOOL } from "./names.ts";
import type { VaultItems } from "./service.ts";

export { VAULT_FILL_CARD_TOOL };

/** The node `browser` tool's own call cap (`DEFAULT_BROWSER_TIMEOUT_MS` plus a step). */
const BROWSER_CALL_TIMEOUT_MS = 150_000;

/**
 * RD-06: what the tool answers when the person chose "I'll type it myself" on its card.
 * A fixed sentence on purpose: it tells the bot the one thing it may do next (hand the
 * page over with `ask_person` and wait), and nothing about the person's choice travels
 * anywhere else.
 */
export const CARD_SELF_ENTRY =
  "The person will type the card details themselves. Hand them the page with ask_person (reason: card details) and wait; don't fill the card.";

const Handle = z.string().regex(/^vlt_[0-9a-hjkmnp-tv-z]{26}$/);

const cardParams = z.object({
  /** The vault item, by its `vlt_…` handle. Never its value. */
  item: Handle,
  deviceName: z.string().min(1).max(128),
  profile: z.string().max(64).regex(PROFILE_RE).optional(),
  /**
   * The checkout page. Required, unlike a login's: the card is filled on this page and
   * nowhere else, and its origin is the one the approval names. https only, or http on
   * loopback for a local shop or a test.
   */
  url: z.url({ protocol: /^https?$/ }).max(2048),
  /** RD-04: pay in the desktop box's own browser; the device owner's runs only. */
  desktop: z
    .boolean()
    .optional()
    .describe(
      "Fill in the desktop box's browser (the one the person sees), as browser desktop: true.",
    ),
});

/** What the node's `fill_card` answers: never a value. */
const FILL_FIELDS = [
  "cardholderName",
  "number",
  "expMonth",
  "expYear",
  "code",
] as const;

const FillResult = z.object({
  filled: z.array(z.enum(FILL_FIELDS)).max(FILL_FIELDS.length),
  origin: z.url({ protocol: /^https?$/ }).max(2048),
});

/** A dotted IPv4 loopback, the only host `http:` may carry (the node's own rule). */
const IPV4_LOOPBACK = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** `localhost` and `127.0.0.0/8`: where a plain-http checkout may live. */
function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost") return true;
  const v4 = IPV4_LOOPBACK.exec(host);
  return v4?.slice(1).every((part) => Number(part) <= 255) ?? false;
}

/**
 * The origin the person approves for a checkout URL, or `null` when it is not https and
 * not http on loopback. Built here, once: this is the only origin the result may report.
 */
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

/** The digits of a card number, so a change of spacing is not a change of card. */
function digitsOnly(number: string): string {
  return number.replace(/[ -]/g, "");
}

/** The stored brand (`visa`, `mastercard`, …) as a person reads it on the card. */
function displayBrand(brand: string): string {
  return brand.length === 0
    ? "card"
    : `${brand.charAt(0).toUpperCase()}${brand.slice(1)}`;
}

export interface VaultCardsOptions {
  items: Pick<VaultItems, "resolveForBot">;
  /** The run user's devices, as every device-reaching tool resolves a name (H-61). */
  devices: (userId: UserId) => Pick<DeviceDirectory, "resolve">;
  /** Asks a person, whatever the mode (SEC-14); `approvals.alwaysAskFor`. */
  alwaysAsk: (call: CallToAuthorize) => Promise<Authorization>;
  router: Pick<ToolRouter, "call">;
  audit: Pick<AuditRepo, "open" | "close">;
  logger: Logger;
  now?: () => number;
}

export function createVaultCards(options: VaultCardsOptions) {
  const { items, logger } = options;
  const now = options.now ?? Date.now;

  const useCtx = (ctx: HubToolContext) => ({
    userId: ctx.userId,
    bot: { id: ctx.bot.id, userId: ctx.bot.userId },
  });

  const auditDenied = (
    ctx: HubToolContext,
    runId: NonNullable<HubToolContext["runId"]>,
    callId: NonNullable<HubToolContext["callId"]>,
    deviceId: DeviceId,
    argsHash: string,
    decision: Authorization,
  ): HubToolResult => {
    const at = now();
    const id = options.audit.open({
      userId: ctx.userId,
      botId: ctx.bot.id,
      runId,
      callId,
      deviceId,
      tool: VAULT_FILL_CARD_TOOL,
      argsHash,
      decision: "deny",
      ...(decision.approvalId ? { approvalId: decision.approvalId } : {}),
      ts: at,
      kind: "tool.denied",
    });
    options.audit.close(ctx.userId, id, { status: "denied", closedAt: at });
    return toolError(
      "denied",
      `${VAULT_FILL_CARD_TOOL}: ${decision.decision === "deny" ? decision.reason : "denied"}`,
    );
  };

  /** The error codes the node's card action may use; anything else becomes `fill_failed`. */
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

  /**
   * The node's answer, checked and rebuilt. Only `filled` may reach the model, and the
   * origin is the approved one — the node's own spelling is compared and then dropped, so a
   * hostile node cannot name a host or port that carries a card value (SV-06's bug).
   */
  const fillResult = (
    result: { status: string; output: string; error?: { code?: string } },
    approved: string,
    ...values: string[]
  ):
    | { ok: true; filled: string[]; origin: string }
    | {
        ok: false;
        error?: { code: string };
        partial?: { filled: string[]; origin: string };
      } => {
    const codeOf = (): { error?: { code: string } } => {
      const raw = result.error?.code;
      return raw !== undefined && NODE_CODES.has(raw)
        ? { error: { code: scrubValues(logger, raw, ...values) } }
        : {};
    };
    let parsed: z.infer<typeof FillResult>;
    try {
      parsed = FillResult.parse(JSON.parse(result.output));
    } catch {
      return { ok: false, ...codeOf() };
    }
    let reported: string;
    try {
      reported = new URL(parsed.origin).origin;
    } catch {
      return { ok: false, ...codeOf() };
    }
    // The person approved one origin. An answer from another is no answer: no origin and
    // no partial, so neither the model nor the audit row sees the node's word.
    if (reported !== approved) return { ok: false };
    if (result.status === "ok") {
      return { ok: true, filled: parsed.filled, origin: approved };
    }
    return {
      ok: false,
      ...codeOf(),
      partial: { filled: parsed.filled, origin: approved },
    };
  };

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
      // A card leaves the Hub for a node, into a page: the trace step and the audit row
      // say `exec`, and a tainted run's card says so (INV-10).
      risk: "exec",
      egress: true,
    }),
    source: "hub",
    // The result is `{filled, origin}` the Hub rebuilt from the node's answer: no page text.
    taints: false,
    async run(raw, ctx): Promise<HubToolResult> {
      const parsed = cardParams.safeParse(raw);
      if (!parsed.success) {
        return toolError(
          "invalid_args",
          `${VAULT_FILL_CARD_TOOL}: invalid arguments`,
        );
      }
      const { item: handle, deviceName, profile, url, desktop } = parsed.data;
      if (ctx.unattended) {
        return toolError(
          "refused_unattended",
          `${VAULT_FILL_CARD_TOOL}: a routine can't ask for approval; ask in a conversation`,
        );
      }
      if (!ctx.runId || !ctx.callId) {
        return toolError(
          "invalid_args",
          `${VAULT_FILL_CARD_TOOL}: invalid arguments`,
        );
      }
      const { runId, callId } = ctx;

      // The origin in the card is the one the node must see. It is checked before anything
      // is asked, so a person never approves a page the node would refuse.
      const origin = approvedCheckoutOrigin(url);
      if (origin === null) {
        return toolError(
          "invalid_url",
          `${VAULT_FILL_CARD_TOOL}: the checkout page must be https, or http on localhost`,
        );
      }

      const deviceId = options.devices(ctx.userId).resolve(deviceName);
      if (deviceId === null) {
        return toolError(
          "no_device",
          `${VAULT_FILL_CARD_TOOL}: no device by that name`,
        );
      }

      // Authorize without recording: a denied card or a refused draft leaves no `vault.used`
      // row and no `lastUsedAt`.
      const first = items.resolveForBot(useCtx(ctx), handle, {
        type: "card",
        tool: VAULT_FILL_CARD_TOOL,
        record: false,
      });
      if ("error" in first) {
        return toolError(
          "unknown_handle",
          `${VAULT_FILL_CARD_TOOL}: ${first.error}`,
        );
      }
      const digits = digitsOnly(first.values.number);
      const last4 = first.item.last4 ?? digits.slice(-4);
      const brand = displayBrand(first.item.brand ?? "card");

      // The card, the trace and the audit row carry these args: the handle, never a value.
      const args = {
        item: handle,
        deviceName,
        url,
        ...(profile === undefined ? {} : { profile }),
        ...(desktop === true ? { desktop } : {}),
      };
      const argsHash = await hashArgs(args);
      const decision = await options.alwaysAsk({
        userId: ctx.userId,
        bot: ctx.bot,
        runId,
        tool: fillCard.def.spec,
        args,
        deviceId,
        risk: "exec",
        tainted: ctx.tainted,
        ...(ctx.emailRun ? { emailRun: true } : {}),
        ...(ctx.externalApp ? { externalApp: true } : {}),
        callId,
        signal: ctx.signal,
        summary: `Pay on ${origin} with ${brand} •••• ${last4} on ${deviceName}${inTheBox(desktop)}`,
      });
      if (decision.decision === "deny") {
        return auditDenied(ctx, runId, callId, deviceId, argsHash, decision);
      }

      // RD-06: the person chose "I'll type it myself". Nothing is filled and no card
      // value leaves the Hub: there is no dispatch, and the row records the choice with
      // the handle and the merchant origin only — the same rule as every other row here
      // (H-62, INV-07). The fixed sentence tells the bot to hand the page over instead.
      if (decision.decision === "self_entry") {
        const at = now();
        const auditId = options.audit.open({
          userId: ctx.userId,
          botId: ctx.bot.id,
          runId,
          callId,
          deviceId,
          tool: VAULT_FILL_CARD_TOOL,
          argsHash,
          decision: "self_entry",
          ...(decision.approvalId ? { approvalId: decision.approvalId } : {}),
          ts: at,
          kind: "vault.fill_card",
          // The choice and the outcome are the row's own fields; the detail carries the
          // handle and the merchant origin only, never a card value (H-62, INV-07).
          detail: { handle, origin },
        });
        options.audit.close(ctx.userId, auditId, {
          status: "self_entry",
          closedAt: now(),
        });
        return {
          status: "ok",
          output: CARD_SELF_ENTRY,
          truncated: false,
        };
      }

      // The person said yes; re-read under the same rules in case the item was revoked,
      // expired or deleted while the card waited. This is the recorded use.
      const resolved = items.resolveForBot(useCtx(ctx), handle, {
        type: "card",
        tool: VAULT_FILL_CARD_TOOL,
      });
      if ("error" in resolved) {
        return toolError(
          "unknown_handle",
          `${VAULT_FILL_CARD_TOOL}: ${resolved.error}`,
        );
      }
      const values = resolved.values;
      // The card named one number; if it changed while the card waited, the person approved
      // a different card than the node would be given (F2).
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
      ].filter((value) => value !== "");

      const send = {
        action: "fill_card" as const,
        // The origin the person approved, never one the node or the model chose.
        origin,
        url,
        // F3: the approval reads "Pay on <origin> with <brand> •••• <last4>", so approving
        // it is approving the payment. A fill that does not submit is useless — this call's
        // context closes and the values go with it — so the node always places it.
        submit: true,
        number: values.number,
        expMonth: values.expMonth,
        expYear: values.expYear,
        ...(profile === undefined ? {} : { profile }),
        ...(desktop === true ? { desktop } : {}),
        ...(values.cardholderName === undefined
          ? {}
          : { cardholderName: values.cardholderName }),
        ...(values.code === undefined ? {} : { securityCode: values.code }),
      };
      const checked = browserTool.params.safeParse(send);
      if (!checked.success) {
        return toolError(
          "invalid_item",
          `${VAULT_FILL_CARD_TOOL}: that card can't be filled`,
        );
      }

      let result: Awaited<ReturnType<ToolRouter["call"]>>;
      try {
        result = await options.router.call({
          userId: ctx.userId,
          deviceId,
          // INV-12: the run's devices, never the bot's own set widened by a model.
          allowedDevices: ctx.allowedDevices ?? ctx.bot.allowedDevices,
          tool: "browser",
          args: checked.data,
          risk: "exec",
          botId: ctx.bot.id,
          timeoutMs: BROWSER_CALL_TIMEOUT_MS,
          signal: ctx.signal,
          callId,
        });
      } catch (e) {
        return e instanceof ToolRouteError
          ? toolError(e.code, `${VAULT_FILL_CARD_TOOL}: ${e.message}`)
          : toolError(
              "fill_failed",
              `${VAULT_FILL_CARD_TOOL}: the card could not be filled`,
            );
      }

      const filled = fillResult(result, origin, ...secrets);
      const completed = filled.ok ? filled : filled.partial;
      const at = now();
      const auditId = options.audit.open({
        userId: ctx.userId,
        botId: ctx.bot.id,
        runId,
        callId,
        deviceId,
        tool: VAULT_FILL_CARD_TOOL,
        argsHash,
        decision: "approved",
        ...(decision.approvalId ? { approvalId: decision.approvalId } : {}),
        ts: at,
        kind: "vault.fill_card",
        detail: {
          handle,
          name: resolved.item.name,
          ...(completed === undefined
            ? {}
            : { origin: completed.origin, filled: completed.filled }),
        },
      });
      options.audit.close(ctx.userId, auditId, {
        status: result.status,
        closedAt: now(),
      });

      if (!filled.ok) {
        return {
          status: "error",
          output:
            filled.partial === undefined
              ? ""
              : JSON.stringify({ item: handle, ...filled.partial }),
          truncated: false,
          error: {
            code: filled.error?.code ?? "fill_failed",
            message: scrubValues(
              logger,
              `${VAULT_FILL_CARD_TOOL}: the card could not be filled`,
              ...secrets,
            ),
          },
        };
      }
      return {
        status: "ok",
        output: JSON.stringify({
          item: handle,
          filled: filled.filled,
          origin: filled.origin,
        }),
        truncated: false,
      };
    },
  };

  return { tools: [fillCard] };
}

export type VaultCards = ReturnType<typeof createVaultCards>;
