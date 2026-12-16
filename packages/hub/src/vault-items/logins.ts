/**
 * `vault_sign_in` and `vault_fill_totp` (SV-06): a bot signs in to a website with a saved
 * login, and answers the site's MFA prompt with a fresh code the Hub computes.
 *
 * - **The values go only into the node call's args, at dispatch.** The card, the trace step
 *   and every audit row hold the handle, the device and the origin (H-62's rule for
 *   `secret_write_file`, INV-07's carve-out). The node registers them with its redactor
 *   before it fills, so no log or result can carry one.
 * - **It always asks.** Approvals can express only `once`, `always_device` and a screen
 *   session — not "always for this login on this device" — so every sign-in is one card and
 *   an "always" on it is refused, exactly as SV-05's `vault_run`. A tainted run asks too
 *   (INV-10); the card says why. A routine can't ask, so an unattended run is refused.
 * - **The TOTP seed never leaves the Hub.** The node gets the six-digit code for this
 *   moment, computed after the approval (a code frozen before a card waits minutes would be
 *   stale). A run that already had `vault_sign_in` approved for this item and device skips
 *   the second card: it is the same login, in the same run.
 * - **The origin is the node's word, and only the origin.** The node refuses a page that is
 *   not one of the item's sites, and refuses to fill more after a mid-flow change of origin.
 *   The Hub checks the origin it reports back the same way, and refuses one that carries any
 *   form of the value it just sent (a hostile node can put a code in a host); the page's
 *   text is never passed on.
 * - **The item must not change under the card.** The sites a person approved are the sites
 *   the call may use: if the login's sites differ when it is re-read after the approval, the
 *   card's summary and the node's call would disagree, so nothing is sent (F2).
 */

import { browserTool, PROFILE_RE } from "@bokybot/node/tools";
import {
  type DeviceId,
  defineTool,
  hashArgs,
  type UserId,
  type VaultSite,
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
import { VAULT_FILL_TOTP_TOOL, VAULT_SIGN_IN_TOOL } from "./names.ts";
import type { VaultItems } from "./service.ts";
import { totpAt } from "./totp.ts";

export { VAULT_FILL_TOTP_TOOL, VAULT_SIGN_IN_TOOL };

/** The node `browser` tool's own call cap (`DEFAULT_BROWSER_TIMEOUT_MS` plus a step). */
const BROWSER_CALL_TIMEOUT_MS = 150_000;
/**
 * How long a sign-in approval covers a TOTP fill in the same run and device. Long enough
 * for a person to be asked and a page to load, short enough that a later run is asked again.
 */
const TOTP_APPROVAL_MS = 10 * 60_000;
/** Cards remembered for the TOTP shortcut; past this the oldest are forgotten (asked again). */
const MAX_REMEMBERED = 512;

const Handle = z.string().regex(/^vlt_[0-9a-hjkmnp-tv-z]{26}$/);

const loginParams = z.object({
  /** The vault item, by its `vlt_…` handle. Never its value. */
  item: Handle,
  deviceName: z.string().min(1).max(128),
  profile: z.string().max(64).regex(PROFILE_RE).optional(),
  submit: z.boolean().default(false),
  /**
   * The login page to open first. A browser call opens a fresh page, so the page an earlier
   * `browser navigate` opened is gone by the time this call runs; the model names the page
   * here, and the node checks the live origin after opening it.
   */
  url: z
    .url({ protocol: /^https?$/ })
    .max(2048)
    .optional(),
  /**
   * RD-04: fill in the desktop box's own browser (the window the person sees) instead of
   * the bot's node-side one. The device owner's runs only; the router refuses the rest.
   */
  desktop: z
    .boolean()
    .optional()
    .describe(
      "Fill in the desktop box's browser (the one the person sees), as browser desktop: true.",
    ),
});

/** RD-04: where a fill lands, for the approval card. */
export function inTheBox(desktop: boolean | undefined): string {
  return desktop === true ? " in the desktop box" : "";
}

/** What the node's `fill_login`/`fill_totp` answers: never a value. */
const FillResult = z.object({
  filled: z.array(z.enum(["username", "password", "totp"])).max(3),
  origin: z.url({ protocol: /^https?$/ }).max(2048),
});

/** The host part of a site's `host`; a port is not part of the host rule (SV-06). */
function siteHostname(host: string): string | null {
  try {
    return new URL(`https://${host}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * True when the origin's host is one of `sites`: `host` matches the host alone, `domain`
 * matches it and its subdomains on a label boundary (SV-06). The node checks the live page
 * before it fills; the Hub checks the origin it reports back, because a hostile node's word
 * must not name a site the item never had.
 */
export function originMatchesSites(
  origin: string,
  sites: readonly VaultSite[],
): boolean {
  return siteOriginFor(origin, sites) !== null;
}

/**
 * The origin to report for a fill the node says happened on `origin`: the matching site's
 * own host, never the node's (Sol, #464). A subdomain label or a port is the node's choice,
 * and a hostile node can spell a fresh code in one (`https://nzi3mtaz.bank.example`, in any
 * encoding), so none of it is passed on; only the scheme is, and it carries one bit.
 */
export function siteOriginFor(
  origin: string,
  sites: readonly VaultSite[],
): string | null {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  const hostname = url.hostname.toLowerCase();
  for (const site of sites) {
    const target = siteHostname(site.host);
    if (target === null) continue;
    if (
      hostname === target ||
      ((site.match ?? "domain") === "domain" && hostname.endsWith(`.${target}`))
    ) {
      return `${url.protocol}//${site.host.toLowerCase()}`;
    }
  }
  return null;
}

/** Two site lists carry the same host+match pairs, in any order (F2). */
function sameSites(a: readonly VaultSite[], b: readonly VaultSite[]): boolean {
  const key = (site: VaultSite) =>
    `${siteHostname(site.host) ?? site.host}\u0000${site.match ?? "domain"}`;
  if (a.length !== b.length) return false;
  const left = a.map(key).sort();
  const right = b.map(key).sort();
  return left.every((value, index) => value === right[index]);
}

export interface VaultLoginsOptions {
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

export function createVaultLogins(options: VaultLoginsOptions) {
  const { items, logger } = options;
  const now = options.now ?? Date.now;

  /**
   * `runId + item + device (+ desktop box)` -> when the sign-in approval stops covering a
   * TOTP fill. The box is its own place (RD-04): the card named it.
   */
  const approvedSignIns = new Map<string, number>();

  const rememberSignIn = (
    runId: string,
    handle: string,
    deviceId: DeviceId,
    desktop: boolean,
  ): void => {
    const at = now();
    for (const [key, expires] of approvedSignIns) {
      if (expires <= at) approvedSignIns.delete(key);
    }
    while (approvedSignIns.size >= MAX_REMEMBERED) {
      const oldest = approvedSignIns.keys().next().value;
      if (oldest === undefined) break;
      approvedSignIns.delete(oldest);
    }
    approvedSignIns.set(
      `${runId}\u0000${handle}\u0000${deviceId}\u0000${desktop ? "box" : "node"}`,
      at + TOTP_APPROVAL_MS,
    );
  };

  const signInApproved = (
    runId: string,
    handle: string,
    deviceId: DeviceId,
    desktop: boolean,
  ): boolean => {
    const key = `${runId}\u0000${handle}\u0000${deviceId}\u0000${desktop ? "box" : "node"}`;
    const expires = approvedSignIns.get(key);
    if (expires === undefined) return false;
    if (expires <= now()) {
      approvedSignIns.delete(key);
      return false;
    }
    return true;
  };

  const useCtx = (ctx: HubToolContext) => ({
    userId: ctx.userId,
    bot: { id: ctx.bot.id, userId: ctx.bot.userId },
  });

  const auditDenied = (
    ctx: HubToolContext,
    runId: NonNullable<HubToolContext["runId"]>,
    callId: NonNullable<HubToolContext["callId"]>,
    deviceId: DeviceId,
    tool: string,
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
      tool,
      argsHash,
      decision: "deny",
      ...(decision.approvalId ? { approvalId: decision.approvalId } : {}),
      ts: at,
      kind: "tool.denied",
    });
    options.audit.close(ctx.userId, id, { status: "denied", closedAt: at });
    return toolError(
      "denied",
      `${tool}: ${decision.decision === "deny" ? decision.reason : "denied"}`,
    );
  };

  /** The error codes the node's login actions use; anything else becomes `fill_failed`. */
  const NODE_CODES: ReadonlySet<string> = new Set([
    "bad_url",
    "insecure",
    "bad_site",
    "site_mismatch",
    "no_fields",
    "origin_changed",
    "cancelled",
    "unsupported",
    "missing_sites",
    "missing_login",
    "missing_code",
  ]);

  /**
   * Whether the origin a node reports may reach the model and the audit log (SV-06): it
   * must be one of the item's current sites, and it must not carry any form of a value the
   * call just used. A node chooses the host, so `https://<code>.attacker.example` would
   * otherwise hand out a fresh MFA code or a short password. `scrubValues` knows every
   * encoding; a host is lowercased, so each 4+ character value is also compared without case.
   */
  const originAllowed = (
    origin: string,
    sites: readonly VaultSite[],
    values: readonly string[],
  ): boolean => {
    if (!originMatchesSites(origin, sites)) return false;
    if (scrubValues(logger, origin, ...values) !== origin) return false;
    const lower = origin.toLowerCase();
    for (const value of values) {
      if (value.length >= 4 && lower.includes(value.toLowerCase()))
        return false;
    }
    return true;
  };

  /**
   * The node's answer, checked and rebuilt: only `filled` and `origin` ever come back. The
   * raw output is never passed on — a node that echoes the values in an extra field loses
   * them here, and a node that answers something else gets no text through at all.
   */
  const fillResult = (
    result: { status: string; output: string; error?: { code?: string } },
    sites: readonly VaultSite[],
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
    let origin: string;
    try {
      origin = new URL(parsed.origin).origin;
    } catch {
      return { ok: false, ...codeOf() };
    }
    // An origin the item never had, or one that spells out a value, is no result at all:
    // no origin and no partial, so neither the model nor the audit row sees it (F5).
    if (!originAllowed(origin, sites, values)) return { ok: false };
    const reported = siteOriginFor(origin, sites);
    if (reported === null) return { ok: false };
    origin = reported;
    if (result.status === "ok") {
      return { ok: true, filled: parsed.filled, origin };
    }
    return {
      ok: false,
      ...codeOf(),
      partial: { filled: parsed.filled, origin },
    };
  };

  const signIn: HubTool = {
    def: defineTool({
      name: VAULT_SIGN_IN_TOOL,
      description: [
        "Sign in to a website with a login from the user's Secret Vault. First call",
        "`vault_list` to find the login's `vlt_…` handle and its site, then call this with",
        "`url` set to the site's login page. In the desktop box's browser, pass",
        "`desktop: true` so the fill lands in the window the person sees. The page must be",
        "one of the item's sites; the node checks the live origin before it fills and",
        "returns only which fields it filled. The user is always asked first. If the site",
        "then asks for an MFA code, call `vault_fill_totp` for the same item.",
      ].join(" "),
      params: loginParams,
      targetable: false,
      // A credential leaves the Hub for a node, into a page: the trace step and the audit
      // row say `exec`, and a tainted run's card says so (INV-10).
      risk: "exec",
      egress: true,
    }),
    source: "hub",
    // The result is `{filled, origin}` the Hub rebuilt from the node's answer: no page text.
    taints: false,
    async run(raw, ctx): Promise<HubToolResult> {
      const parsed = loginParams.safeParse(raw);
      if (!parsed.success) {
        return toolError(
          "invalid_args",
          `${VAULT_SIGN_IN_TOOL}: invalid arguments`,
        );
      }
      const {
        item: handle,
        deviceName,
        profile,
        submit,
        url,
        desktop,
      } = parsed.data;
      if (ctx.unattended) {
        return toolError(
          "refused_unattended",
          `${VAULT_SIGN_IN_TOOL}: a routine can't ask for approval; ask in a conversation`,
        );
      }
      if (!ctx.runId || !ctx.callId) {
        return toolError(
          "invalid_args",
          `${VAULT_SIGN_IN_TOOL}: invalid arguments`,
        );
      }
      const { runId, callId } = ctx;

      const deviceId = options.devices(ctx.userId).resolve(deviceName);
      if (deviceId === null) {
        return toolError(
          "no_device",
          `${VAULT_SIGN_IN_TOOL}: no device by that name`,
        );
      }

      // Authorize without recording: a denied card or a refused draft leaves no `vault.used`
      // row and no `lastUsedAt`.
      const first = items.resolveForBot(useCtx(ctx), handle, {
        type: "login",
        tool: VAULT_SIGN_IN_TOOL,
        record: false,
      });
      if ("error" in first) {
        return toolError(
          "unknown_handle",
          `${VAULT_SIGN_IN_TOOL}: ${first.error}`,
        );
      }
      const sites = first.item.sites;
      if (sites === undefined || sites.length === 0) {
        return toolError(
          "invalid_item",
          `${VAULT_SIGN_IN_TOOL}: that login has no site to fill`,
        );
      }

      // The card, the trace and the audit row carry these args: the handle, never a value.
      const args = {
        item: handle,
        deviceName,
        submit,
        ...(profile === undefined ? {} : { profile }),
        ...(url === undefined ? {} : { url }),
        ...(desktop === true ? { desktop } : {}),
      };
      const argsHash = await hashArgs(args);
      const decision = await options.alwaysAsk({
        userId: ctx.userId,
        bot: ctx.bot,
        runId,
        tool: signIn.def.spec,
        args,
        deviceId,
        risk: "exec",
        tainted: ctx.tainted,
        ...(ctx.emailRun ? { emailRun: true } : {}),
        ...(ctx.externalApp ? { externalApp: true } : {}),
        callId,
        signal: ctx.signal,
        summary: `Sign in to "${first.item.name}" (${sites.map((s) => s.host).join(", ")}) on ${deviceName}${inTheBox(desktop)}`,
      });
      if (decision.decision === "deny") {
        return auditDenied(
          ctx,
          runId,
          callId,
          deviceId,
          VAULT_SIGN_IN_TOOL,
          argsHash,
          decision,
        );
      }

      // The person said yes; re-read under the same rules in case the item was revoked,
      // expired or deleted while the card waited. This is the recorded use.
      const resolved = items.resolveForBot(useCtx(ctx), handle, {
        type: "login",
        tool: VAULT_SIGN_IN_TOOL,
      });
      if ("error" in resolved) {
        return toolError(
          "unknown_handle",
          `${VAULT_SIGN_IN_TOOL}: ${resolved.error}`,
        );
      }
      // The card named `sites`; if the item's sites changed while it waited, the person
      // approved a different set of places than the node would be given (F2).
      const currentSites = resolved.item.sites ?? [];
      if (!sameSites(sites, currentSites)) {
        return toolError(
          "item_changed",
          `${VAULT_SIGN_IN_TOOL}: the login changed while waiting; ask again`,
        );
      }
      const values = resolved.values;
      if (values.username === undefined && values.password === undefined) {
        return toolError(
          "invalid_item",
          `${VAULT_SIGN_IN_TOOL}: that login has no user name or password`,
        );
      }
      const secrets = [values.username ?? "", values.password ?? ""].filter(
        (value) => value !== "",
      );

      const send = {
        action: "fill_login" as const,
        sites: currentSites,
        submit,
        ...(profile === undefined ? {} : { profile }),
        ...(url === undefined ? {} : { url }),
        ...(desktop === true ? { desktop } : {}),
        ...(values.username === undefined ? {} : { username: values.username }),
        ...(values.password === undefined ? {} : { password: values.password }),
      };
      const checked = browserTool.params.safeParse(send);
      if (!checked.success) {
        return toolError(
          "invalid_item",
          `${VAULT_SIGN_IN_TOOL}: that login can't be filled`,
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
          ? toolError(e.code, `${VAULT_SIGN_IN_TOOL}: ${e.message}`)
          : toolError(
              "fill_failed",
              `${VAULT_SIGN_IN_TOOL}: the login could not be filled`,
            );
      }

      const filled = fillResult(result, currentSites, ...secrets);
      const completed = filled.ok ? filled : filled.partial;
      const at = now();
      const auditId = options.audit.open({
        userId: ctx.userId,
        botId: ctx.bot.id,
        runId,
        callId,
        deviceId,
        tool: VAULT_SIGN_IN_TOOL,
        argsHash,
        decision: "approved",
        ...(decision.approvalId ? { approvalId: decision.approvalId } : {}),
        ts: at,
        kind: "vault.sign_in",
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
              `${VAULT_SIGN_IN_TOOL}: the login could not be filled`,
            ),
          },
        };
      }
      // The run may now answer this login's MFA prompt without a second card.
      rememberSignIn(runId, handle, deviceId, desktop === true);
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

  const fillTotp: HubTool = {
    def: defineTool({
      name: VAULT_FILL_TOTP_TOOL,
      description: [
        "Fill the MFA code for a login in the user's Secret Vault. Call it after",
        "`vault_sign_in` when the site asks for a code; it computes a fresh one on the Hub",
        "and the seed never leaves. The page must still be one of the item's sites. The",
        "user is asked unless the same run already approved signing in to this item on this",
        "device.",
      ].join(" "),
      params: loginParams,
      targetable: false,
      risk: "exec",
      egress: true,
    }),
    source: "hub",
    taints: false,
    async run(raw, ctx): Promise<HubToolResult> {
      const parsed = loginParams.safeParse(raw);
      if (!parsed.success) {
        return toolError(
          "invalid_args",
          `${VAULT_FILL_TOTP_TOOL}: invalid arguments`,
        );
      }
      const {
        item: handle,
        deviceName,
        profile,
        submit,
        url,
        desktop,
      } = parsed.data;
      if (ctx.unattended) {
        return toolError(
          "refused_unattended",
          `${VAULT_FILL_TOTP_TOOL}: a routine can't ask for approval; ask in a conversation`,
        );
      }
      if (!ctx.runId || !ctx.callId) {
        return toolError(
          "invalid_args",
          `${VAULT_FILL_TOTP_TOOL}: invalid arguments`,
        );
      }
      const { runId, callId } = ctx;

      const deviceId = options.devices(ctx.userId).resolve(deviceName);
      if (deviceId === null) {
        return toolError(
          "no_device",
          `${VAULT_FILL_TOTP_TOOL}: no device by that name`,
        );
      }

      const first = items.resolveForBot(useCtx(ctx), handle, {
        type: "login",
        tool: VAULT_FILL_TOTP_TOOL,
        record: false,
      });
      if ("error" in first) {
        return toolError(
          "unknown_handle",
          `${VAULT_FILL_TOTP_TOOL}: ${first.error}`,
        );
      }
      const sites = first.item.sites;
      if (sites === undefined || sites.length === 0) {
        return toolError(
          "invalid_item",
          `${VAULT_FILL_TOTP_TOOL}: that login has no site to fill`,
        );
      }
      const seed = first.values.totp;
      if (seed === undefined || totpAt(seed, now()) === null) {
        return toolError(
          "invalid_item",
          `${VAULT_FILL_TOTP_TOOL}: that login has no MFA code`,
        );
      }

      const args = {
        item: handle,
        deviceName,
        submit,
        ...(profile === undefined ? {} : { profile }),
        ...(url === undefined ? {} : { url }),
        ...(desktop === true ? { desktop } : {}),
      };
      const argsHash = await hashArgs(args);
      const approvedBecauseSignIn =
        !ctx.tainted &&
        signInApproved(runId, handle, deviceId, desktop === true);
      const decision: Authorization = approvedBecauseSignIn
        ? { decision: "allow" }
        : await options.alwaysAsk({
            userId: ctx.userId,
            bot: ctx.bot,
            runId,
            tool: fillTotp.def.spec,
            args,
            deviceId,
            risk: "exec",
            tainted: ctx.tainted,
            ...(ctx.emailRun ? { emailRun: true } : {}),
            ...(ctx.externalApp ? { externalApp: true } : {}),
            callId,
            signal: ctx.signal,
            summary: `Fill the MFA code for "${first.item.name}" (${sites.map((s) => s.host).join(", ")}) on ${deviceName}${inTheBox(desktop)}`,
          });
      if (decision.decision === "deny") {
        return auditDenied(
          ctx,
          runId,
          callId,
          deviceId,
          VAULT_FILL_TOTP_TOOL,
          argsHash,
          decision,
        );
      }

      const resolved = items.resolveForBot(useCtx(ctx), handle, {
        type: "login",
        tool: VAULT_FILL_TOTP_TOOL,
      });
      if ("error" in resolved) {
        return toolError(
          "unknown_handle",
          `${VAULT_FILL_TOTP_TOOL}: ${resolved.error}`,
        );
      }
      // Same rule as the sign-in: the approved sites are the ones that may be filled (F2).
      const currentSites = resolved.item.sites ?? [];
      if (!sameSites(sites, currentSites)) {
        return toolError(
          "item_changed",
          `${VAULT_FILL_TOTP_TOOL}: the login changed while waiting; ask again`,
        );
      }
      const totpSeed = resolved.values.totp;
      const totp = totpSeed === undefined ? null : totpAt(totpSeed, now());
      if (totp === null) {
        return toolError(
          "invalid_item",
          `${VAULT_FILL_TOTP_TOOL}: that login's MFA seed can't be read`,
        );
      }

      const send = {
        action: "fill_totp" as const,
        sites: currentSites,
        code: totp.code,
        submit,
        ...(profile === undefined ? {} : { profile }),
        ...(url === undefined ? {} : { url }),
        ...(desktop === true ? { desktop } : {}),
      };
      const checked = browserTool.params.safeParse(send);
      if (!checked.success) {
        return toolError(
          "invalid_item",
          `${VAULT_FILL_TOTP_TOOL}: that login's MFA code can't be filled`,
        );
      }

      let result: Awaited<ReturnType<ToolRouter["call"]>>;
      try {
        result = await options.router.call({
          userId: ctx.userId,
          deviceId,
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
          ? toolError(e.code, `${VAULT_FILL_TOTP_TOOL}: ${e.message}`)
          : toolError(
              "fill_failed",
              `${VAULT_FILL_TOTP_TOOL}: the code could not be filled`,
            );
      }

      const filled = fillResult(result, currentSites, totp.code);
      const completed = filled.ok ? filled : filled.partial;
      const at = now();
      const auditId = options.audit.open({
        userId: ctx.userId,
        botId: ctx.bot.id,
        runId,
        callId,
        deviceId,
        tool: VAULT_FILL_TOTP_TOOL,
        argsHash,
        decision: "approved",
        ...(decision.approvalId ? { approvalId: decision.approvalId } : {}),
        ts: at,
        kind: "vault.fill_totp",
        detail: {
          handle,
          name: resolved.item.name,
          viaSignIn: approvedBecauseSignIn,
          ...(completed === undefined ? {} : { origin: completed.origin }),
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
              `${VAULT_FILL_TOTP_TOOL}: the code could not be filled`,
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

  return { tools: [signIn, fillTotp] };
}

export type VaultLogins = ReturnType<typeof createVaultLogins>;
