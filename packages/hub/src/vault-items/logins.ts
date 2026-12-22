/**
 * `vault_sign_in` and `vault_fill_totp` (SV-06): sign in to a website with a saved login
 * and answer its MFA prompt with a fresh TOTP code computed on the Hub.
 *
 * Values enter only the node call's args at dispatch; cards, trace steps, and audit rows
 * hold the handle, device, and Hub-verified site origin (INV-07, Sol #464). TOTP seeds
 * never leave the Hub, and post-approval re-reads reject changed sites (TOCTOU / F2).
 */
import { PROFILE_RE } from "@bokybot/node/tools";
import { type DeviceId, defineTool, type VaultSite } from "@bokybot/protocol";
import { z } from "zod";
import { scrubValues } from "../secrets/redact.ts";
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
  isToolError,
  originMatchesSites,
  PageUrl,
  parseFillResult,
  preflightBrowserCall,
  resolveVaultItem,
  sameSites,
  siteOriginFor,
} from "./browser-fill.ts";
import { VAULT_FILL_TOTP_TOOL, VAULT_SIGN_IN_TOOL } from "./names.ts";
import { totpAt } from "./totp.ts";

export {
  inTheBox,
  originMatchesSites,
  siteOriginFor,
  VAULT_FILL_TOTP_TOOL,
  VAULT_SIGN_IN_TOOL,
};

/** How long an approved sign-in covers a TOTP fill in the same run and device. */
const TOTP_APPROVAL_MS = 10 * 60_000;
const MAX_REMEMBERED = 512;

const loginParams = z.object({
  item: Handle,
  deviceName: z.string().min(1).max(128),
  profile: z.string().max(64).regex(PROFILE_RE).optional(),
  submit: z.boolean().default(false),
  url: PageUrl.optional(),
  desktop: DesktopOption,
});

const FillResult = z.object({
  filled: z.array(z.enum(["username", "password", "totp"])).max(3),
  origin: PageUrl,
});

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

export type VaultLoginsOptions = BrowserFillOptions;

export function createVaultLogins(options: VaultLoginsOptions) {
  const { items, logger } = options;
  const now = options.now ?? Date.now;

  // `runId + handle + deviceId + box/node` -> expiry timestamp for the TOTP shortcut.
  const approvedSignIns = new Map<string, number>();
  const signInKey = (
    runId: string,
    handle: string,
    deviceId: DeviceId,
    desktop: boolean,
  ) =>
    `${runId}\u0000${handle}\u0000${deviceId}\u0000${desktop ? "box" : "node"}`;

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
      signInKey(runId, handle, deviceId, desktop),
      at + TOTP_APPROVAL_MS,
    );
  };

  const signInApproved = (
    runId: string,
    handle: string,
    deviceId: DeviceId,
    desktop: boolean,
  ): boolean => {
    const key = signInKey(runId, handle, deviceId, desktop);
    const expires = approvedSignIns.get(key);
    if (expires === undefined) return false;
    if (expires <= now()) {
      approvedSignIns.delete(key);
      return false;
    }
    return true;
  };

  /** Reject node-reported origins off `sites` or echoing any secret value (Sol #464). */
  const verifySiteOrigin = (
    origin: string,
    sites: readonly VaultSite[],
    values: readonly string[],
  ): string | null => {
    if (!originMatchesSites(origin, sites)) return null;
    if (scrubValues(logger, origin, ...values) !== origin) return null;
    const lower = origin.toLowerCase();
    for (const value of values) {
      if (value.length >= 4 && lower.includes(value.toLowerCase())) return null;
    }
    return siteOriginFor(origin, sites);
  };

  const runLoginFlow = async (
    tool: HubTool,
    toolName: string,
    auditKind: string,
    mode: "sign_in" | "totp",
    raw: unknown,
    ctx: Parameters<HubTool["run"]>[1],
  ): Promise<HubToolResult> => {
    const pre = preflightBrowserCall(options, toolName, loginParams, raw, ctx);
    if (isToolError(pre)) return pre;
    const { data, runId, callId, deviceId } = pre;
    const { item: handle, deviceName, profile, submit, url, desktop } = data;

    const first = resolveVaultItem(
      items,
      toolName,
      ctx,
      handle,
      "login",
      false,
    );
    if (isToolError(first)) return first;
    if ("error" in first) {
      return toolError("unknown_handle", `${toolName}: ${first.error}`);
    }
    const sites = first.item.sites;
    if (sites === undefined || sites.length === 0) {
      return toolError(
        "invalid_item",
        `${toolName}: that login has no site to fill`,
      );
    }
    if (
      mode === "totp" &&
      (first.values.totp === undefined ||
        totpAt(first.values.totp, now()) === null)
    ) {
      return toolError(
        "invalid_item",
        `${toolName}: that login has no MFA code`,
      );
    }

    const optFields = {
      ...(profile === undefined ? {} : { profile }),
      ...(url === undefined ? {} : { url }),
      ...(desktop === true ? { desktop } : {}),
    };
    const args = { item: handle, deviceName, submit, ...optFields };
    const hostList = sites.map((s) => s.host).join(", ");
    const summary =
      mode === "sign_in"
        ? `Sign in to "${first.item.name}" (${hostList}) on ${deviceName}${inTheBox(desktop)}`
        : `Fill the MFA code for "${first.item.name}" (${hostList}) on ${deviceName}${inTheBox(desktop)}`;
    const skipAsk =
      mode === "totp" &&
      !(ctx.outsideTaint ?? ctx.tainted) &&
      signInApproved(runId, handle, deviceId, desktop === true);

    const auth = await authorizeBrowserCall(
      options,
      now,
      tool,
      ctx,
      runId,
      callId,
      deviceId,
      args,
      summary,
      skipAsk,
    );
    if (isToolError(auth)) return auth;

    // TOCTOU re-read after approval: this is the recorded use.
    const resolved = resolveVaultItem(
      items,
      toolName,
      ctx,
      handle,
      "login",
      true,
    );
    if (isToolError(resolved)) return resolved;
    if ("error" in resolved) {
      return toolError("unknown_handle", `${toolName}: ${resolved.error}`);
    }
    const currentSites = resolved.item.sites ?? [];
    if (!sameSites(sites, currentSites)) {
      return toolError(
        "item_changed",
        `${toolName}: the login changed while waiting; ask again`,
      );
    }

    let send: Record<string, unknown>;
    let secrets: string[];
    let invalidMsg: string;
    let failMsg: string;
    if (mode === "sign_in") {
      const { username, password } = resolved.values;
      if (username === undefined && password === undefined) {
        return toolError(
          "invalid_item",
          `${toolName}: that login has no user name or password`,
        );
      }
      secrets = [username ?? "", password ?? ""].filter((v) => v !== "");
      send = {
        action: "fill_login" as const,
        sites: currentSites,
        submit,
        ...optFields,
        ...(username === undefined ? {} : { username }),
        ...(password === undefined ? {} : { password }),
      };
      invalidMsg = "that login can't be filled";
      failMsg = "the login could not be filled";
    } else {
      const seed = resolved.values.totp;
      const totp = seed === undefined ? null : totpAt(seed, now());
      if (totp === null) {
        return toolError(
          "invalid_item",
          `${toolName}: that login's MFA seed can't be read`,
        );
      }
      secrets = [totp.code];
      send = {
        action: "fill_totp" as const,
        sites: currentSites,
        code: totp.code,
        submit,
        ...optFields,
      };
      invalidMsg = "that login's MFA code can't be filled";
      failMsg = "the code could not be filled";
    }

    const dispatched = await dispatchBrowserCall(
      options,
      toolName,
      ctx,
      deviceId,
      callId,
      send,
      {
        invalidCode: "invalid_item",
        invalid: invalidMsg,
        failCode: "fill_failed",
        fail: failMsg,
      },
    );
    if (!dispatched.ok) return dispatched.error;
    const result = dispatched.result;

    const filled = parseFillResult(
      logger,
      FillResult,
      NODE_CODES,
      result,
      (origin) => verifySiteOrigin(origin, currentSites, secrets),
      secrets,
    );
    const completed = filled.ok ? filled : filled.partial;
    const detail: Record<string, unknown> =
      mode === "sign_in"
        ? {
            handle,
            name: resolved.item.name,
            ...(completed === undefined
              ? {}
              : { origin: completed.origin, filled: completed.filled }),
          }
        : {
            handle,
            name: resolved.item.name,
            viaSignIn: skipAsk,
            ...(completed === undefined ? {} : { origin: completed.origin }),
          };
    auditOutcome(
      options,
      now,
      ctx,
      runId,
      callId,
      deviceId,
      toolName,
      auth.argsHash,
      auth.decision,
      auditKind,
      detail,
      result.status,
    );
    if (mode === "sign_in" && filled.ok) {
      rememberSignIn(runId, handle, deviceId, desktop === true);
    }
    return fillToolResult(logger, toolName, handle, filled, failMsg);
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
      risk: "exec",
      egress: true,
    }),
    source: "hub",
    taints: false,
    run: (raw, ctx) =>
      runLoginFlow(
        signIn,
        VAULT_SIGN_IN_TOOL,
        "vault.sign_in",
        "sign_in",
        raw,
        ctx,
      ),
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
    run: (raw, ctx) =>
      runLoginFlow(
        fillTotp,
        VAULT_FILL_TOTP_TOOL,
        "vault.fill_totp",
        "totp",
        raw,
        ctx,
      ),
  };

  return { tools: [signIn, fillTotp] };
}

export type VaultLogins = ReturnType<typeof createVaultLogins>;
