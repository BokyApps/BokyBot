/**
 * `vault_passkey_register` and `vault_passkey_sign_in` (SV-08): a bot's own passkey for a
 * site, made and used in the bot's browser.
 *
 * Always asks a person; private keys stay sealed in the vault; sign-in re-reads the item
 * after approval (TOCTOU) and reports the Hub-derived origin (`rpId` + call scheme), never
 * the node's own string. Passkeys are scoped to the registering bot (`bots: [ctx.bot.id]`).
 */
import { MAX_SELECTOR_CHARS, PROFILE_RE } from "@bokybot/node/tools";
import { defineTool, modelTextLine, SecretHost } from "@bokybot/protocol";
import { z } from "zod";
import { scrubValues } from "../secrets/redact.ts";
import { type HubTool, type HubToolResult, toolError } from "../tools/types.ts";
import {
  auditOutcome,
  authorizeBrowserCall,
  type BrowserFillOptions,
  DesktopOption,
  dispatchBrowserCall,
  Handle,
  inTheBox,
  isLoopback,
  isToolError,
  PageUrl,
  preflightBrowserCall,
  resolveVaultItem,
} from "./browser-fill.ts";
import {
  VAULT_PASSKEY_REGISTER_TOOL,
  VAULT_PASSKEY_SIGN_IN_TOOL,
} from "./names.ts";
import type { VaultItems } from "./service.ts";

export { VAULT_PASSKEY_REGISTER_TOOL, VAULT_PASSKEY_SIGN_IN_TOOL };

const ClickSelector = z.string().min(1).max(MAX_SELECTOR_CHARS);

function pressHint(click: string | undefined): string {
  if (click === undefined) return "";
  const flat = click.replace(/\p{Cc}+/gu, " ").trim();
  if (flat.length === 0) return ", after pressing a button on the page";
  return `, after pressing "${flat.length <= 80 ? flat : `${flat.slice(0, 79)}…`}"`;
}

const registerParams = z.object({
  deviceName: z.string().min(1).max(128),
  profile: z.string().max(64).regex(PROFILE_RE).optional(),
  url: PageUrl,
  click: ClickSelector.optional(),
  name: modelTextLine(128).optional(),
  rpId: SecretHost.optional(),
  desktop: DesktopOption,
});

const signInParams = z.object({
  item: Handle,
  deviceName: z.string().min(1).max(128),
  profile: z.string().max(64).regex(PROFILE_RE).optional(),
  url: PageUrl.optional(),
  click: ClickSelector.optional(),
  desktop: DesktopOption,
});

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

const SignInResult = z.object({
  signedIn: z.boolean(),
  origin: z.string().max(2048),
  signCount: z.number().int().min(0).max(0xffffffff),
});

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

/** rpId to register against: URL host or a label-boundary ancestor domain. */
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

/** Hub-computed origin from the item's `rpId` and the call's scheme (never the node's). */
export function passkeyOrigin(rpId: string, url?: string): string {
  let scheme = "https";
  if (url !== undefined) {
    try {
      if (new URL(url).protocol === "http:") scheme = "http";
    } catch {
      // Safe default.
    }
  }
  return `${scheme}://${rpId}`;
}

export interface VaultPasskeysOptions extends BrowserFillOptions {
  items: Pick<VaultItems, "resolveForBot" | "add" | "recordPasskeyCounter">;
}

export function createVaultPasskeys(options: VaultPasskeysOptions) {
  const { items, logger } = options;
  const now = options.now ?? Date.now;

  const knownErrorCode = (
    rawCode: string | undefined,
    fallback: string,
    ...values: string[]
  ): string =>
    rawCode !== undefined && NODE_CODES.has(rawCode)
      ? scrubValues(logger, rawCode, ...values)
      : fallback;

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
      risk: "exec",
      egress: true,
    }),
    source: "hub",
    taints: false,
    async run(raw, ctx): Promise<HubToolResult> {
      let rpId = "";
      let itemName = "";
      const pre = preflightBrowserCall(
        options,
        VAULT_PASSKEY_REGISTER_TOOL,
        registerParams,
        raw,
        ctx,
        {
          beforeDevice: (d) => {
            if (ctx.bot.userId !== ctx.userId) {
              return toolError(
                "denied",
                `${VAULT_PASSKEY_REGISTER_TOOL}: this bot belongs to another user, so it can't create one of your passkeys`,
              );
            }
            const resolvedRp = passkeyRpId(d.url, d.rpId);
            if (resolvedRp === null) {
              return toolError(
                "invalid_args",
                `${VAULT_PASSKEY_REGISTER_TOOL}: rpId must be the page's host or a parent domain of it`,
              );
            }
            const parsedUrl = new URL(d.url);
            if (
              parsedUrl.protocol === "http:" &&
              !isLoopback(parsedUrl.hostname)
            ) {
              return toolError(
                "invalid_args",
                `${VAULT_PASSKEY_REGISTER_TOOL}: http is allowed only on localhost; the page needs https`,
              );
            }
            const candidate =
              d.name ?? `Passkey for ${resolvedRp}`.slice(0, 128);
            if (!modelTextLine(128).safeParse(candidate).success) {
              return toolError(
                "invalid_args",
                `${VAULT_PASSKEY_REGISTER_TOOL}: name: use plain text without control characters`,
              );
            }
            rpId = resolvedRp;
            itemName = candidate;
            return null;
          },
        },
      );
      if (isToolError(pre)) return pre;
      const { data, runId, callId, deviceId } = pre;
      const { deviceName, profile, url: pageUrl, name, click, desktop } = data;
      const optFields = {
        ...(profile === undefined ? {} : { profile }),
        ...(click === undefined ? {} : { click }),
        ...(desktop === true ? { desktop } : {}),
      };
      const auth = await authorizeBrowserCall(
        options,
        now,
        register,
        ctx,
        runId,
        callId,
        deviceId,
        {
          deviceName,
          url: pageUrl,
          rpId,
          ...optFields,
          ...(name === undefined ? {} : { name }),
        },
        `Create a passkey for "${rpId}" in ${desktop === true ? "the desktop box's browser" : "the bot's browser"} on ${deviceName}${pressHint(click)}`,
      );
      if (isToolError(auth)) return auth;

      const dispatched = await dispatchBrowserCall(
        options,
        VAULT_PASSKEY_REGISTER_TOOL,
        ctx,
        deviceId,
        callId,
        {
          action: "passkey_register" as const,
          url: pageUrl,
          rpId,
          ...optFields,
        },
        {
          invalidCode: "invalid_args",
          invalid: "those arguments can't start a registration",
          failCode: "passkey_failed",
          fail: "the passkey could not be created",
        },
      );
      if (!dispatched.ok) return dispatched.error;
      const result = dispatched.result;

      if (result.status !== "ok") {
        if (result.error?.code === "unconfirmed") {
          return toolError(
            "unconfirmed",
            `${VAULT_PASSKEY_REGISTER_TOOL}: the site did not finish saving the passkey in time, so it was discarded`,
          );
        }
        return toolError(
          knownErrorCode(result.error?.code, "passkey_failed"),
          `${VAULT_PASSKEY_REGISTER_TOOL}: the passkey could not be used`,
        );
      }

      let credential: z.infer<typeof CredentialResult>;
      try {
        const checked = CredentialResult.safeParse(JSON.parse(result.output));
        if (!checked.success) throw new Error("bad credential");
        credential = checked.data;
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
          source: "chat",
          botId: ctx.bot.id,
        });
      } catch {
        return toolError(
          "invalid_item",
          `${VAULT_PASSKEY_REGISTER_TOOL}: the credential could not be stored`,
        );
      }

      auditOutcome(
        options,
        now,
        ctx,
        runId,
        callId,
        deviceId,
        VAULT_PASSKEY_REGISTER_TOOL,
        auth.argsHash,
        auth.decision,
        "vault.passkey_registered",
        { handle: created.id, name: created.name, rpId },
        "done",
      );
      return {
        status: "ok",
        output: JSON.stringify({ item: created.id, name: created.name, rpId }),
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
      const pre = preflightBrowserCall(
        options,
        VAULT_PASSKEY_SIGN_IN_TOOL,
        signInParams,
        raw,
        ctx,
      );
      if (isToolError(pre)) return pre;
      const { data, runId, callId, deviceId } = pre;
      const { item: handle, deviceName, profile, url, click, desktop } = data;

      const first = resolveVaultItem(
        items,
        VAULT_PASSKEY_SIGN_IN_TOOL,
        ctx,
        handle,
        "passkey",
        false,
      );
      if (isToolError(first)) return first;
      if ("error" in first) {
        return toolError(
          "unknown_handle",
          `${VAULT_PASSKEY_SIGN_IN_TOOL}: ${first.error}`,
        );
      }
      const rpId = first.values.rpId;
      if (url !== undefined) {
        const requested = passkeyRpId(url);
        if (requested === null) {
          return toolError(
            "invalid_args",
            `${VAULT_PASSKEY_SIGN_IN_TOOL}: url: use a plain http(s) page`,
          );
        }
        if (requested !== rpId && !requested.endsWith(`.${rpId}`)) {
          return toolError(
            "invalid_args",
            `${VAULT_PASSKEY_SIGN_IN_TOOL}: the page is not on the passkey's site`,
          );
        }
      }

      const optFields = {
        ...(profile === undefined ? {} : { profile }),
        ...(url === undefined ? {} : { url }),
        ...(click === undefined ? {} : { click }),
        ...(desktop === true ? { desktop } : {}),
      };
      const auth = await authorizeBrowserCall(
        options,
        now,
        signIn,
        ctx,
        runId,
        callId,
        deviceId,
        { item: handle, deviceName, ...optFields },
        `Sign in with the passkey "${first.item.name}" on ${rpId}, on ${deviceName}${inTheBox(desktop)}${pressHint(click)}`,
      );
      if (isToolError(auth)) return auth;

      // TOCTOU re-read after approval: this is the recorded use.
      const resolved = resolveVaultItem(
        items,
        VAULT_PASSKEY_SIGN_IN_TOOL,
        ctx,
        handle,
        "passkey",
        true,
      );
      if (isToolError(resolved)) return resolved;
      if ("error" in resolved) {
        return toolError(
          "unknown_handle",
          `${VAULT_PASSKEY_SIGN_IN_TOOL}: ${resolved.error}`,
        );
      }
      const values = resolved.values;
      if (
        values.rpId !== rpId ||
        values.credentialId !== first.values.credentialId
      ) {
        return toolError(
          "item_changed",
          `${VAULT_PASSKEY_SIGN_IN_TOOL}: the passkey changed while waiting; ask again`,
        );
      }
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
        ...optFields,
      };
      const dispatched = await dispatchBrowserCall(
        options,
        VAULT_PASSKEY_SIGN_IN_TOOL,
        ctx,
        deviceId,
        callId,
        send,
        {
          invalidCode: "invalid_item",
          invalid: "that passkey can't be used",
          failCode: "passkey_failed",
          fail: "the passkey could not be used",
        },
      );
      if (!dispatched.ok) return dispatched.error;
      const result = dispatched.result;

      let signedIn = false;
      let signCount: number | undefined;
      try {
        const checked = SignInResult.safeParse(JSON.parse(result.output));
        if (checked.success) {
          signedIn = result.status === "ok" && checked.data.signedIn;
          signCount = checked.data.signCount;
        }
      } catch {
        signedIn = false;
      }
      // Keep the incremented signature counter even on `unconfirmed` so replay stays blocked.
      if (signCount !== undefined && signCount > values.counter) {
        items.recordPasskeyCounter(ctx.userId, handle, signCount);
      }

      auditOutcome(
        options,
        now,
        ctx,
        runId,
        callId,
        deviceId,
        VAULT_PASSKEY_SIGN_IN_TOOL,
        auth.argsHash,
        auth.decision,
        "vault.passkey_sign_in",
        { handle, name: resolved.item.name, signedIn, origin },
        result.status,
      );

      if (!signedIn) {
        const code = knownErrorCode(
          result.error?.code,
          "sign_in_failed",
          values.keyValue,
        );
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
