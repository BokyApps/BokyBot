/**
 * `vault_passkey_register` and `vault_passkey_sign_in` (SV-08): a bot's own passkey for a
 * site, made and used in the bot's browser.
 *
 * - **Registering asks a person every time.** A bot creating a credential for itself on a
 *   site is the person's decision, not the bot's. A routine can't ask and is refused; a
 *   tainted run's card says why (INV-10).
 * - **The private key is the node's output, and the Hub's only.** The node's raw result is
 *   parsed here and never reaches the model, a trace step, an event, an audit row or a log
 *   line: the tool returns `{item, name, rpId}`. The item's values are sealed by the vault
 *   and the audit rows name the handle, the name and the site only.
 * - **Sign-in asks every time too**, re-reads the item after the card (an item revoked or
 *   edited while the card waited sends nothing), sends only the one credential, and returns
 *   `{item, signedIn, origin}`. `origin` is built from the item's `rpId` and the call's
 *   scheme, never from the node's own string: a hostile node can spell a secret in a host
 *   (the SV-06 review's finding).
 * - **The item is this bot's alone**: `bots: [ctx.bot.id]`. Another bot of the person can't
 *   use a credential made for this one.
 * - **A `click` presses the control that starts the prompt.** Most sites only call
 *   `create()` or `get()` from "add a passkey" / "sign in with a passkey", and the press has
 *   to land inside the node's own call: the next call is a new page with no authenticator.
 *   The node checks the live origin again when it reads the credential or assertion, so a
 *   press that takes the top page elsewhere is refused rather than reported as a sign-in.
 */

import {
  browserTool,
  MAX_SELECTOR_CHARS,
  PROFILE_RE,
} from "@bokybot/node/tools";
import {
  type DeviceId,
  defineTool,
  hashArgs,
  modelTextLine,
  SecretHost,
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
import {
  VAULT_PASSKEY_REGISTER_TOOL,
  VAULT_PASSKEY_SIGN_IN_TOOL,
} from "./names.ts";
import type { VaultItems } from "./service.ts";

export { VAULT_PASSKEY_REGISTER_TOOL, VAULT_PASSKEY_SIGN_IN_TOOL };

/** The node `browser` tool's own call cap (`DEFAULT_BROWSER_TIMEOUT_MS` plus a step). */
const BROWSER_CALL_TIMEOUT_MS = 150_000;

const Handle = z.string().regex(/^vlt_[0-9a-hjkmnp-tv-z]{26}$/);

const PageUrl = z.url({ protocol: /^https?$/ }).max(2048);

/**
 * SV-08: the control that starts a site's passkey prompt. Playwright's selector syntax and
 * cap, exactly as the browser tool's own `click`; the node re-checks the live origin after
 * the press, so this cannot move the call off the item's site.
 */
const ClickSelector = z.string().min(1).max(MAX_SELECTOR_CHARS);

/**
 * The press as the card's one-line summary can hold it. A selector is a code fragment, not
 * a sentence, and Playwright's syntax can be a long chain: the headline names it only when
 * it fits in 80 characters. The full value is still in the card's arguments (`args`), which
 * the person can read in full and which the node receives.
 */
function pressHint(click: string | undefined): string {
  if (click === undefined) return "";
  // Control characters would break the headline into lines (AGENTS: strip them; the page
  // never needs one in a selector).
  const flat = click.replace(/\p{Cc}+/gu, " ").trim();
  if (flat.length === 0) return ", after pressing a button on the page";
  return `, after pressing "${flat.length <= 80 ? flat : `${flat.slice(0, 79)}…`}"`;
}

const registerParams = z.object({
  deviceName: z.string().min(1).max(128),
  profile: z.string().max(64).regex(PROFILE_RE).optional(),
  /** The page that offers "create a passkey"; the call opens it itself. */
  url: PageUrl,
  /**
   * The "add a passkey" control, when the page starts the prompt from one. The press has to
   * happen inside the browser call: the authenticator lives only for that call.
   */
  click: ClickSelector.optional(),
  /** What the item is called in the list. Defaults to "Passkey for <site>". */
  name: modelTextLine(128).optional(),
  /**
   * The relying party. Defaults to the URL's host; a person may register on an account
   * page of a parent domain (`login.example.com` on `example.com`), and then this is it.
   */
  rpId: SecretHost.optional(),
  /** RD-04: in the desktop box's own browser; the device owner's runs only. */
  desktop: z
    .boolean()
    .optional()
    .describe(
      "Use the desktop box's browser (the one the person sees), as browser desktop: true.",
    ),
});

const signInParams = z.object({
  /** The vault item, by its `vlt_…` handle. Never its value. */
  item: Handle,
  deviceName: z.string().min(1).max(128),
  profile: z.string().max(64).regex(PROFILE_RE).optional(),
  /** The page to open. A browser call starts on a fresh page, so the site is named here. */
  url: PageUrl.optional(),
  /** The "sign in with a passkey" control; see `registerParams.click`. */
  click: ClickSelector.optional(),
  /** RD-04: in the desktop box's own browser; the device owner's runs only. */
  desktop: z
    .boolean()
    .optional()
    .describe(
      "Use the desktop box's browser (the one the person sees), as browser desktop: true.",
    ),
});

/** What a node's `passkey_register` answers: the one result that carries the key. */
const CredentialResult = z.object({
  credentialId: z
    .string()
    .min(1)
    .max(1366)
    .regex(/^[A-Za-z0-9_-]+$/),
  keyValue: z
    .string()
    .min(1)
    .max(1024)
    .regex(/^[A-Za-z0-9_-]+$/),
  rpId: SecretHost,
  userHandle: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
  userName: z.string().min(1).max(256).optional(),
  counter: z.number().int().min(0).max(0xffffffff),
  discoverable: z.boolean(),
});

/** What a node's `passkey_sign_in` answers: never a key, and its origin is ignored. */
const SignInResult = z.object({
  signedIn: z.boolean(),
  origin: z.string().max(2048),
  signCount: z.number().int().min(0).max(0xffffffff),
});

/** The error codes the node's passkey actions use; anything else is `passkey_failed`. */
const NODE_CODES: ReadonlySet<string> = new Set([
  "bad_url",
  "insecure",
  "bad_site",
  "site_mismatch",
  "no_credential",
  "no_assertion",
  "unconfirmed",
  "cancelled",
  "passkey_failed",
]);

/** `localhost` and `127.0.0.0/8`: the only hosts http is allowed for (SV-06's rule). */
function isLoopback(host: string): boolean {
  if (host === "localhost") return true;
  return /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host);
}

/**
 * The rpId to register against: the URL's host, or a parent of it on a label boundary when
 * the bot names one (`example.com` for `login.example.com`). A single-label or public-suffix
 * rpId is refused by the node (which has the Public Suffix List); the Hub refuses anything
 * that is not the host or an ancestor of it, so a model can't point registration elsewhere.
 */
export function passkeyRpId(url: string, named?: string): string | null {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  const target = (named ?? host).toLowerCase();
  if (target !== host && !host.endsWith(`.${target}`)) return null;
  if (target.includes(":") || target.endsWith(".")) return null;
  if (!target.includes(".") && !isLoopback(target)) return null;
  return target;
}

/** The origin a person approved: the item's rpId and the call's scheme, never the node's. */
export function passkeyOrigin(rpId: string, url?: string): string {
  let scheme = "https";
  if (url !== undefined) {
    try {
      if (new URL(url).protocol === "http:") scheme = "http";
    } catch {
      // A bad URL was refused before the call; https is the safe default.
    }
  }
  return `${scheme}://${rpId}`;
}

export interface VaultPasskeysOptions {
  /** `resolveForBot`, the bot-only add path and the counter update (SV-08's service methods). */
  items: Pick<VaultItems, "resolveForBot" | "add" | "recordPasskeyCounter">;
  /** The run user's devices, as every device-reaching tool resolves a name (H-61). */
  devices: (userId: UserId) => Pick<DeviceDirectory, "resolve">;
  /** Asks a person, whatever the mode (SEC-14); `approvals.alwaysAskFor`. */
  alwaysAsk: (call: CallToAuthorize) => Promise<Authorization>;
  router: Pick<ToolRouter, "call">;
  audit: Pick<AuditRepo, "open" | "close">;
  logger: Logger;
  now?: () => number;
}

export function createVaultPasskeys(options: VaultPasskeysOptions) {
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

  const nodeError = (
    tool: string,
    result: { status: string; output: string; error?: { code?: string } },
    fallback: string,
    ...values: string[]
  ): HubToolResult => {
    const raw = result.error?.code;
    const code =
      raw !== undefined && NODE_CODES.has(raw)
        ? scrubValues(logger, raw, ...values)
        : fallback;
    return toolError(code, `${tool}: the passkey could not be used`);
  };

  const register: HubTool = {
    def: defineTool({
      name: VAULT_PASSKEY_REGISTER_TOOL,
      description: [
        "Create a passkey for the user's website in your own browser and save it in the",
        "Secret Vault as a `passkey` item. Open the site's page that starts creating a",
        "passkey (it must call `navigator.credentials.create()` when it loads or has a",
        "visible 'create a passkey' control the page itself activates); the node attaches a",
        "virtual authenticator first and waits. If the site needs a button press to start",
        "the prompt (an 'Add a passkey' or similar control), find that control first with an",
        "ordinary `browser` call on the same page (`extract` renders its text) and pass its",
        "selector as `click`: a press in a later call is a new page, so the prompt there",
        "meets no authenticator. The passkey belongs to this bot alone. The user is asked",
        "first, every time; a routine can't. You get only the item handle, its name and the",
        "site back. Use `vault_passkey_sign_in` to sign in with it later.",
      ].join(" "),
      params: registerParams,
      targetable: false,
      // A credential is created in a browser and kept in the vault: exec and egress.
      risk: "exec",
      egress: true,
    }),
    source: "hub",
    // The result is `{item, name, rpId}` the Hub built: no node text.
    taints: false,
    async run(raw, ctx): Promise<HubToolResult> {
      const parsed = registerParams.safeParse(raw);
      if (!parsed.success) {
        return toolError(
          "invalid_args",
          `${VAULT_PASSKEY_REGISTER_TOOL}: invalid arguments`,
        );
      }
      const {
        deviceName,
        profile,
        url: pageUrl,
        name,
        click,
        desktop,
      } = parsed.data;
      if (ctx.unattended) {
        return toolError(
          "refused_unattended",
          `${VAULT_PASSKEY_REGISTER_TOOL}: a routine can't ask for approval; ask in a conversation`,
        );
      }
      if (!ctx.runId || !ctx.callId) {
        return toolError(
          "invalid_args",
          `${VAULT_PASSKEY_REGISTER_TOOL}: invalid arguments`,
        );
      }
      if (ctx.bot.userId !== ctx.userId) {
        return toolError(
          "denied",
          `${VAULT_PASSKEY_REGISTER_TOOL}: this bot belongs to another user, so it can't create one of your passkeys`,
        );
      }
      const { runId, callId } = ctx;
      const rpId = passkeyRpId(pageUrl, parsed.data.rpId);
      if (rpId === null) {
        return toolError(
          "invalid_args",
          `${VAULT_PASSKEY_REGISTER_TOOL}: rpId must be the page's host or a parent domain of it`,
        );
      }
      if (
        new URL(pageUrl).protocol === "http:" &&
        !isLoopback(new URL(pageUrl).hostname)
      ) {
        return toolError(
          "invalid_args",
          `${VAULT_PASSKEY_REGISTER_TOOL}: http is allowed only on localhost; the page needs https`,
        );
      }
      const itemName = name ?? `Passkey for ${rpId}`.slice(0, 128);
      if (!modelTextLine(128).safeParse(itemName).success) {
        return toolError(
          "invalid_args",
          `${VAULT_PASSKEY_REGISTER_TOOL}: name: use plain text without control characters`,
        );
      }
      const deviceId = options.devices(ctx.userId).resolve(deviceName);
      if (deviceId === null) {
        return toolError(
          "no_device",
          `${VAULT_PASSKEY_REGISTER_TOOL}: no device by that name`,
        );
      }

      // The card, the trace step and the audit row carry these args: never a value, and no
      // credential exists yet anyway. The selector is a code fragment, not a secret, and it
      // is what the node will press: the card shows it in full (H-13), while the headline
      // below names it only when it fits.
      const args = {
        deviceName,
        url: pageUrl,
        rpId,
        ...(profile === undefined ? {} : { profile }),
        ...(name === undefined ? {} : { name }),
        ...(click === undefined ? {} : { click }),
        ...(desktop === true ? { desktop } : {}),
      };
      const argsHash = await hashArgs(args);
      const decision = await options.alwaysAsk({
        userId: ctx.userId,
        bot: ctx.bot,
        runId,
        tool: register.def.spec,
        args,
        deviceId,
        risk: "exec",
        tainted: ctx.tainted,
        ...(ctx.emailRun ? { emailRun: true } : {}),
        ...(ctx.externalApp ? { externalApp: true } : {}),
        callId,
        signal: ctx.signal,
        summary: `Create a passkey for "${rpId}" in ${desktop === true ? "the desktop box's browser" : "the bot's browser"} on ${deviceName}${pressHint(click)}`,
      });
      if (decision.decision === "deny") {
        return auditDenied(
          ctx,
          runId,
          callId,
          deviceId,
          VAULT_PASSKEY_REGISTER_TOOL,
          argsHash,
          decision,
        );
      }

      const send = {
        action: "passkey_register" as const,
        url: pageUrl,
        rpId,
        ...(profile === undefined ? {} : { profile }),
        ...(click === undefined ? {} : { click }),
        ...(desktop === true ? { desktop } : {}),
      };
      const checked = browserTool.params.safeParse(send);
      if (!checked.success) {
        return toolError(
          "invalid_args",
          `${VAULT_PASSKEY_REGISTER_TOOL}: those arguments can't start a registration`,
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
          ? toolError(e.code, `${VAULT_PASSKEY_REGISTER_TOOL}: ${e.message}`)
          : toolError(
              "passkey_failed",
              `${VAULT_PASSKEY_REGISTER_TOOL}: the passkey could not be created`,
            );
      }

      // The node's answer is parsed here and goes no further: a node that echoes anything
      // in an extra field loses it, and a malformed answer is no registration at all.
      let credential: z.infer<typeof CredentialResult>;
      if (result.status !== "ok") {
        if (result.error?.code === "unconfirmed") {
          return toolError(
            "unconfirmed",
            `${VAULT_PASSKEY_REGISTER_TOOL}: the site did not finish saving the passkey in time, so it was discarded`,
          );
        }
        return nodeError(VAULT_PASSKEY_REGISTER_TOOL, result, "passkey_failed");
      }
      try {
        const parsedResult: unknown = JSON.parse(result.output);
        const checkedResult = CredentialResult.safeParse(parsedResult);
        if (!checkedResult.success) throw new Error("bad credential");
        credential = checkedResult.data;
      } catch {
        return toolError(
          "passkey_failed",
          `${VAULT_PASSKEY_REGISTER_TOOL}: the browser returned no usable credential`,
        );
      }
      if (credential.rpId !== rpId) {
        return toolError(
          "site_mismatch",
          `${VAULT_PASSKEY_REGISTER_TOOL}: the credential was made for another site, so it was discarded`,
        );
      }

      let created: ReturnType<VaultItems["add"]>;
      try {
        created = items.add(ctx.userId, {
          type: "passkey",
          fields: {
            name: itemName,
            // The bot that made it, and no other bot of the person: a credential is the
            // bot's own identity on the site.
            bots: [ctx.bot.id],
            sites: [{ host: rpId, match: "domain" }],
          },
          values: {
            type: "passkey",
            credentialId: credential.credentialId,
            keyValue: credential.keyValue,
            rpId: credential.rpId,
            counter: credential.counter,
            discoverable: credential.discoverable,
            ...(credential.userHandle === undefined
              ? {}
              : { userHandle: credential.userHandle }),
            ...(credential.userName === undefined
              ? {}
              : { userName: credential.userName }),
          },
          // `chat` is the closest source the schema has for an item a bot added; `botId`
          // names which one (SV-01's `source` is settings/chat/quarantine/import/legacy).
          source: "chat",
          botId: ctx.bot.id,
        });
      } catch {
        // The vault's own error names the field, never the value; the model gets a rule.
        return toolError(
          "invalid_item",
          `${VAULT_PASSKEY_REGISTER_TOOL}: the credential could not be stored`,
        );
      }

      const at = now();
      const auditId = options.audit.open({
        userId: ctx.userId,
        botId: ctx.bot.id,
        runId,
        callId,
        deviceId,
        tool: VAULT_PASSKEY_REGISTER_TOOL,
        argsHash,
        decision: "approved",
        ...(decision.approvalId ? { approvalId: decision.approvalId } : {}),
        ts: at,
        kind: "vault.passkey_registered",
        detail: { handle: created.id, name: created.name, rpId },
      });
      options.audit.close(ctx.userId, auditId, {
        status: "done",
        closedAt: now(),
      });

      return {
        status: "ok",
        output: JSON.stringify({
          item: created.id,
          name: created.name,
          rpId,
        }),
        truncated: false,
      };
    },
  };

  const signIn: HubTool = {
    def: defineTool({
      name: VAULT_PASSKEY_SIGN_IN_TOOL,
      description: [
        "Sign in to a website with the bot's own passkey from the user's Secret Vault.",
        "First call `vault_list` with `type: passkey` to find the credential's `vlt_…`",
        "handle and its site, then call this with `url` set to the site's sign-in page.",
        "If the site needs a button press to start the prompt ('Sign in with a passkey'),",
        "find that control first with an ordinary `browser` call on the same page (`extract`",
        "renders its text) and pass its selector as `click`: a press in a later call is a new",
        "page, so the prompt there meets no authenticator. The user is asked first, every",
        "time. The item's site is checked on the node, and you get back only whether it",
        "signed in and the site.",
      ].join(" "),
      params: signInParams,
      targetable: false,
      risk: "exec",
      egress: true,
    }),
    source: "hub",
    taints: false,
    async run(raw, ctx): Promise<HubToolResult> {
      const parsed = signInParams.safeParse(raw);
      if (!parsed.success) {
        return toolError(
          "invalid_args",
          `${VAULT_PASSKEY_SIGN_IN_TOOL}: invalid arguments`,
        );
      }
      const {
        item: handle,
        deviceName,
        profile,
        url,
        click,
        desktop,
      } = parsed.data;
      if (ctx.unattended) {
        return toolError(
          "refused_unattended",
          `${VAULT_PASSKEY_SIGN_IN_TOOL}: a routine can't ask for approval; ask in a conversation`,
        );
      }
      if (!ctx.runId || !ctx.callId) {
        return toolError(
          "invalid_args",
          `${VAULT_PASSKEY_SIGN_IN_TOOL}: invalid arguments`,
        );
      }
      const { runId, callId } = ctx;

      const deviceId = options.devices(ctx.userId).resolve(deviceName);
      if (deviceId === null) {
        return toolError(
          "no_device",
          `${VAULT_PASSKEY_SIGN_IN_TOOL}: no device by that name`,
        );
      }

      // Authorize without recording: a denied card leaves no `vault.used` row.
      const first = items.resolveForBot(useCtx(ctx), handle, {
        type: "passkey",
        tool: VAULT_PASSKEY_SIGN_IN_TOOL,
        record: false,
      });
      if ("error" in first) {
        return toolError(
          "unknown_handle",
          `${VAULT_PASSKEY_SIGN_IN_TOOL}: ${first.error}`,
        );
      }
      const rpId = first.values.rpId;
      if (parsed.data.url !== undefined) {
        const requested = passkeyRpId(parsed.data.url);
        if (requested === null) {
          return toolError(
            "invalid_args",
            `${VAULT_PASSKEY_SIGN_IN_TOOL}: url: use a plain http(s) page`,
          );
        }
        // A sign-in page must be the credential's own site (or a subdomain of it).
        if (requested !== rpId && !requested.endsWith(`.${rpId}`)) {
          return toolError(
            "invalid_args",
            `${VAULT_PASSKEY_SIGN_IN_TOOL}: the page is not on the passkey's site`,
          );
        }
      }

      const args = {
        item: handle,
        deviceName,
        ...(profile === undefined ? {} : { profile }),
        ...(url === undefined ? {} : { url }),
        ...(click === undefined ? {} : { click }),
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
        summary: `Sign in with the passkey "${first.item.name}" on ${rpId}, on ${deviceName}${desktop === true ? " in the desktop box" : ""}${pressHint(click)}`,
      });
      if (decision.decision === "deny") {
        return auditDenied(
          ctx,
          runId,
          callId,
          deviceId,
          VAULT_PASSKEY_SIGN_IN_TOOL,
          argsHash,
          decision,
        );
      }

      // The person said yes; re-read under the same rules in case the item was revoked,
      // expired, deleted or edited while the card waited.
      const resolved = items.resolveForBot(useCtx(ctx), handle, {
        type: "passkey",
        tool: VAULT_PASSKEY_SIGN_IN_TOOL,
      });
      if ("error" in resolved) {
        return toolError(
          "unknown_handle",
          `${VAULT_PASSKEY_SIGN_IN_TOOL}: ${resolved.error}`,
        );
      }
      if (
        resolved.values.rpId !== rpId ||
        resolved.values.credentialId !== first.values.credentialId
      ) {
        return toolError(
          "item_changed",
          `${VAULT_PASSKEY_SIGN_IN_TOOL}: the passkey changed while waiting; ask again`,
        );
      }
      const values = resolved.values;
      const origin = passkeyOrigin(values.rpId, url);

      const send = {
        action: "passkey_sign_in" as const,
        rpId: values.rpId,
        credential: {
          credentialId: values.credentialId,
          keyValue: values.keyValue,
          rpId: values.rpId,
          counter: values.counter,
          discoverable: values.discoverable,
          ...(values.userHandle === undefined
            ? {}
            : { userHandle: values.userHandle }),
          ...(values.userName === undefined
            ? {}
            : { userName: values.userName }),
        },
        ...(profile === undefined ? {} : { profile }),
        ...(url === undefined ? {} : { url }),
        ...(click === undefined ? {} : { click }),
        ...(desktop === true ? { desktop } : {}),
      };
      const checked = browserTool.params.safeParse(send);
      if (!checked.success) {
        return toolError(
          "invalid_item",
          `${VAULT_PASSKEY_SIGN_IN_TOOL}: that passkey can't be used`,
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
          ? toolError(e.code, `${VAULT_PASSKEY_SIGN_IN_TOOL}: ${e.message}`)
          : toolError(
              "passkey_failed",
              `${VAULT_PASSKEY_SIGN_IN_TOOL}: the passkey could not be used`,
            );
      }

      // Only `signedIn` and `signCount` are read: the origin is built by the Hub, above.
      let signedIn = false;
      let signCount: number | undefined;
      try {
        const parsedResult: unknown = JSON.parse(result.output);
        const checkedResult = SignInResult.safeParse(parsedResult);
        if (checkedResult.success) {
          signedIn = result.status === "ok" && checkedResult.data.signedIn;
          signCount = checkedResult.data.signCount;
        }
      } catch {
        signedIn = false;
      }
      // The counter is kept whenever the authenticator really signed, not only on a
      // confirmed sign-in: an `unconfirmed` call (the site did not finish in time) still
      // used the key, and a site that saw that count may refuse a later, lower one. Best
      // effort: a counter the vault refuses to rewind still means the assertion happened.
      if (signCount !== undefined && signCount > values.counter) {
        items.recordPasskeyCounter(ctx.userId, handle, signCount);
      }

      const at = now();
      const auditId = options.audit.open({
        userId: ctx.userId,
        botId: ctx.bot.id,
        runId,
        callId,
        deviceId,
        tool: VAULT_PASSKEY_SIGN_IN_TOOL,
        argsHash,
        decision: "approved",
        ...(decision.approvalId ? { approvalId: decision.approvalId } : {}),
        ts: at,
        kind: "vault.passkey_sign_in",
        detail: {
          handle,
          name: resolved.item.name,
          signedIn,
          origin,
        },
      });
      options.audit.close(ctx.userId, auditId, {
        status: result.status,
        closedAt: now(),
      });

      if (!signedIn) {
        const raw = result.error?.code;
        const code =
          raw !== undefined && NODE_CODES.has(raw)
            ? scrubValues(logger, raw, values.keyValue)
            : "sign_in_failed";
        return {
          status: "error",
          output: JSON.stringify({ item: handle, signedIn, origin }),
          truncated: false,
          error: {
            code,
            message:
              code === "unconfirmed"
                ? `${VAULT_PASSKEY_SIGN_IN_TOOL}: the passkey was used, but the site did not finish signing in in time`
                : `${VAULT_PASSKEY_SIGN_IN_TOOL}: the site did not sign in with the passkey`,
          },
        };
      }
      return {
        status: "ok",
        output: JSON.stringify({ item: handle, signedIn, origin }),
        truncated: false,
      };
    },
  };

  return { tools: [register, signIn] };
}

export type VaultPasskeys = ReturnType<typeof createVaultPasskeys>;
