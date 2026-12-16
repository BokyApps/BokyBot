/**
 * Using a secret (H-62): the Hub-side tools that take a handle (`vlt_…`) and dereference it
 * on the Hub. A handle opens nothing by itself: each tool is held to the one use the card
 * showed (H-61), and the value never reaches the model, the trace, an event or a log.
 *
 * - `secret_add_provider` adds an LLM provider from the handle, down the same path as
 *   `provider.add`. It is refused unless the provider's base URL host is the destination
 *   bound to the handle (P-08 review M1).
 * - `secret_http_request` calls the host bound to the handle through `net/egress.ts`
 *   (INV-19): https only, private/loopback only when the operator allow-listed the range,
 *   link-local and metadata never, and a redirect is refused rather than followed. Since
 *   SV-05 it also takes a Secret Vault `api_key` (a `vlt_…` handle from the items store),
 *   held to the hosts its item lists instead of one bound host.
 * - `secret_write_file` is the one way a secret leaves the Hub for a node (INV-07 carve-out,
 *   decisions.md 2026-10-11). It always asks a person, in every mode, naming the device and
 *   the path; the value is read from the vault only after the approval, and enters only the
 *   args of the node call to that device. That card never offers "always on this device":
 *   it would set every write on the device to auto (H-13 review L4).
 */
import { createHash } from "node:crypto";
import {
  type DeviceId,
  defineTool,
  hashArgs,
  RpcError,
  SECRET_WRITE_FILE_TOOL,
  SecretHost,
  type UserId,
  type VaultItem,
  vaultService,
} from "@bokybot/protocol";
import { z } from "zod";
import type { Authorization, CallToAuthorize } from "../agent/loop.ts";
import {
  insideFolder,
  resolveSandboxMode,
  type SandboxMode,
} from "../agent/sandbox.ts";
import type { Logger } from "../log.ts";
import { egressPolicy, type PinnedFetch, pinnedFetch } from "../net/egress.ts";
import { ToolRouteError, type ToolRouter } from "../nodes/router.ts";
import { defaultLookup, type Lookup, resolveHost } from "../providers/hosts.ts";
import type { Storage } from "../storage/index.ts";
import {
  clipOutput,
  type HubTool,
  type HubToolResult,
  stripControls,
  toolError,
} from "../tools/types.ts";
import { readUpTo, withAbort } from "../tools/web/fetch.ts";
import type { VaultItems } from "../vault-items/index.ts";
import { scrubError, scrubValues } from "./redact.ts";
import type { Secrets } from "./service.ts";

export const SECRET_ADD_PROVIDER_TOOL = "secret_add_provider";
export const SECRET_HTTP_REQUEST_TOOL = "secret_http_request";
// The name is the contract's (the UI needs it to know the card is approved one at a time).
export { SECRET_WRITE_FILE_TOOL };

/** A provider `provider.add` accepts, built from a handle and the model's fields. */
export interface ProviderFromSecret {
  name: string;
  kind: "openai-compatible" | "anthropic";
  baseUrl: string;
  apiKey: string;
}

export interface SecretUsesOptions {
  secrets: Pick<Secrets, "boundUse" | "reveal">;
  /**
   * SV-05: the Secret Vault's items, so `secret_http_request` takes a vault `api_key` as
   * well as an H-61 handle. An H-61 handle keeps its own binding; a vault handle is bound
   * to its item's hosts and its bots.
   */
  vaultItems: Pick<VaultItems, "resolveForBot" | "bindHost">;
  /** Adds a provider down the `provider.add` path. Throws an RpcError to refuse. */
  addProvider(
    userId: UserId,
    input: ProviderFromSecret,
  ): Promise<{ name: string }>;
  /** Asks a person, whatever the mode (`approvals.alwaysAskFor`). */
  alwaysAsk(call: CallToAuthorize): Promise<Authorization>;
  router: Pick<ToolRouter, "call">;
  audit: Pick<Storage["audit"], "open" | "close">;
  /**
   * The node's own `maxSandboxMode` (SB-04, OQ-09), the ceiling a call on that device
   * cannot go above. Absent: the node said nothing, so there is no ceiling (SB-03b).
   */
  sandboxCeiling?: (deviceId: DeviceId) => SandboxMode | undefined;
  /** Connects to the checked addresses only. Default `pinnedFetch`; tests inject theirs. */
  fetch?: PinnedFetch;
  lookup?: Lookup;
  /** Private ranges the operator lets `secret_http_request` reach (`BOKY_HTTP_REQUEST_ALLOW`). */
  allow?: readonly string[];
  maxBytes?: number;
  maxChars?: number;
  timeoutMs?: number;
  now?: () => number;
  logger: Logger;
}

const Handle = z.string().regex(/^vlt_[0-9a-hjkmnp-tv-z]{26}$/);
/** Header names that frame the request: the value must not decide where it goes or ends. */
const FRAMING_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "upgrade",
]);

/** SV-11: how a key is sent when the bot leaves `header`/`prefix` out. */
type VaultAuth = { header: string; prefix?: string } | { query: string };
const BEARER: VaultAuth = { header: "Authorization", prefix: "Bearer " };

/** The service's own convention, or `Authorization: Bearer ` when the key is unknown. */
function authOf(service: string | undefined): VaultAuth {
  return (
    (service === undefined ? undefined : vaultService(service)?.auth) ?? BEARER
  );
}

/**
 * The key and item state a first-use approval was given for (SV-11 review). The digest is
 * of the value, kept in memory only and never logged, so a concurrent edit that replaces
 * the credential is noticed before anything is bound or sent.
 */
interface KeySnapshot {
  id: string;
  digest: string;
  /** `JSON.stringify`ed bots, so "all" and a list compare exactly as approved. */
  bots: string;
  status: string;
}

const digestOf = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

function matchesSnapshot(
  item: VaultItem,
  key: string,
  snapshot: KeySnapshot,
): boolean {
  return (
    item.id === snapshot.id &&
    item.status === snapshot.status &&
    JSON.stringify(item.bots) === snapshot.bots &&
    digestOf(key) === snapshot.digest
  );
}

export function createSecretUses(options: SecretUsesOptions) {
  const { secrets, logger } = options;
  const fetchFn = options.fetch ?? pinnedFetch;
  const lookup = options.lookup ?? defaultLookup;
  const policy = egressPolicy(options.allow);
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
  const maxChars = options.maxChars ?? 60_000;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const now = options.now ?? Date.now;

  /**
   * `text` with every value (and every encoded spelling of it) replaced. See
   * {@link scrubValues}: `values` also carries any encoded form the request actually put
   * in a body.
   */
  const scrubbed = (text: string, ...values: string[]) =>
    scrubValues(logger, text, ...values);

  const addProviderParams = z.object({
    handle: Handle,
    name: z.string().min(1).max(100),
    kind: z.enum(["openai-compatible", "anthropic"]),
    baseUrl: z.url({ protocol: /^https$/ }).max(2048),
  });

  const addProvider: HubTool = {
    def: defineTool({
      name: SECRET_ADD_PROVIDER_TOOL,
      description: [
        "Add an LLM provider using an API key the user stored (a `vlt_…` handle).",
        "`baseUrl` must be https on the host the handle was made for; any other host is refused.",
        "Only the Hub owner can add providers.",
      ].join(" "),
      params: addProviderParams,
      targetable: false,
      risk: "write",
      egress: true,
    }),
    source: "hub",
    // The result is the Hub's own text: a name the model chose, or a refusal the Hub wrote.
    taints: false,
    async run(raw, ctx) {
      const parsed = addProviderParams.safeParse(raw);
      if (!parsed.success) return invalidArgs(SECRET_ADD_PROVIDER_TOOL);
      const { handle, name, kind, baseUrl } = parsed.data;
      if (secrets.boundUse(ctx.userId, handle)?.kind !== "provider") {
        return toolError(
          "unknown_handle",
          `${SECRET_ADD_PROVIDER_TOOL}: no provider key by that handle`,
        );
      }
      // The handle opens only for the host the card named (P-08 review M1).
      const host = new URL(baseUrl).host;
      const value = secrets.reveal(ctx.userId, handle, {
        kind: "provider",
        host,
      });
      if (value === null) {
        return toolError(
          "bound_elsewhere",
          `${SECRET_ADD_PROVIDER_TOOL}: that handle is for another host`,
        );
      }
      try {
        const created = await options.addProvider(ctx.userId, {
          name,
          kind,
          baseUrl,
          apiKey: value,
        });
        return {
          status: "ok",
          output: `Added the provider "${created.name}" with the stored key.`,
          truncated: false,
        };
      } catch (e) {
        // An RpcError's message is the Hub's own and names fields, never values.
        const why =
          e instanceof RpcError
            ? scrubbed(e.message, value)
            : "the provider could not be added";
        return toolError("add_failed", `${SECRET_ADD_PROVIDER_TOOL}: ${why}`);
      }
    },
  };

  const httpParams = z.object({
    handle: Handle,
    method: z.enum(["GET", "POST"]),
    /**
     * Path and query only. The host is the one bound to an H-61 handle, or one of a vault
     * item's hosts (SV-05): required then when the item names more than one.
     */
    path: z.string().startsWith("/").max(2048),
    /** SV-05: one of a vault item's hosts. Not taken for an H-61 handle (it has one). */
    host: SecretHost.optional(),
    /**
     * Put the value in this header (`Authorization`, `X-Api-Key`). SV-11: leave it out and
     * the Hub uses the service's own convention (`x-api-key`, `Authorization: Bearer …`).
     */
    header: z
      .string()
      .regex(/^[A-Za-z0-9-]{1,64}$/)
      .optional(),
    /** Goes before the value in the header: `Bearer `. Only with an explicit `header`. */
    prefix: z
      .string()
      .regex(/^[A-Za-z0-9 _-]{1,32}$/)
      .optional(),
    /** A body; `{{secret}}` marks where the value goes. */
    body: z.string().max(65_536).optional(),
    contentType: z
      .enum([
        "application/json",
        "application/x-www-form-urlencoded",
        "text/plain",
      ])
      .optional(),
  });

  const httpRequest: HubTool = {
    def: defineTool({
      name: SECRET_HTTP_REQUEST_TOOL,
      description: [
        "Send an https request that carries the secret behind a `vlt_…` handle, to the host the",
        "handle was made for: in a header (`header`, with an optional `prefix` such as",
        '"Bearer "), or in the body (write `{{secret}}` where the value goes). `header` and',
        "`prefix` may be left out: the Hub then sends the key the way its service expects",
        "(for an unknown key, `Authorization: Bearer `). `path` is the path and query only.",
        "A Secret Vault API key has no sites until one is approved: name the site with `host`,",
        "and the user is asked to let that key go there the first time, and only that site is",
        "remembered. A key from before the vault may only be sent to its one bound host.",
        "Redirects are refused; the response is scrubbed of the secret.",
      ].join(" "),
      params: httpParams,
      targetable: false,
      // It acts with the user's credential: a tainted run asks first (INV-10).
      risk: "write",
      egress: true,
    }),
    source: "web",
    async run(raw, ctx) {
      const parsed = httpParams.safeParse(raw);
      if (!parsed.success) return invalidArgs(SECRET_HTTP_REQUEST_TOOL);
      const {
        handle,
        method,
        path,
        host: askedHost,
        header,
        prefix,
        body,
        contentType,
      } = parsed.data;
      const legacy = secrets.boundUse(ctx.userId, handle);
      // An H-61 handle keeps its own binding: a provider or file handle opens nothing here.
      if (legacy !== null && legacy.kind !== "http") {
        return toolError(
          "unknown_handle",
          `${SECRET_HTTP_REQUEST_TOOL}: no http secret by that handle`,
        );
      }
      if (method === "GET" && body !== undefined) {
        // `fetch` refuses a GET with a body (H-62 review): refuse it as bad arguments,
        // before the host is resolved or anything is sent.
        return toolError(
          "invalid_args",
          `${SECRET_HTTP_REQUEST_TOOL}: a GET request takes no body`,
        );
      }
      if (header !== undefined && FRAMING_HEADERS.has(header.toLowerCase())) {
        return toolError(
          "invalid_args",
          `${SECRET_HTTP_REQUEST_TOOL}: header: not one the request is framed by`,
        );
      }
      // The destination, and (for a vault item) the value, or the rule that refuses it. A
      // legacy handle is bound to one host, as it always was; a vault item names a host,
      // and a person may bind a new one on first use (SV-11).
      const legacyUse = legacy?.kind === "http" ? legacy : null;
      if (
        legacyUse !== null &&
        header === undefined &&
        !body?.includes("{{secret}}")
      ) {
        // An H-61 handle keeps its old contract: its card did not know a service, so the
        // model still says where the value goes.
        return toolError(
          "invalid_args",
          `${SECRET_HTTP_REQUEST_TOOL}: give a header, or a body with {{secret}}`,
        );
      }
      let host: string;
      let vaultValue: string | undefined;
      let vaultServiceId: string | undefined;
      if (legacyUse !== null) {
        host = normalizeHost(legacyUse.host);
      } else {
        // Authorize without recording: a denied binding leaves no `vault.used` row and no
        // `lastUsedAt`, as `vault_run` does.
        const first = options.vaultItems.resolveForBot(
          {
            userId: ctx.userId,
            bot: { id: ctx.bot.id, userId: ctx.bot.userId },
          },
          handle,
          {
            type: "api_key",
            tool: SECRET_HTTP_REQUEST_TOOL,
            record: false,
          },
        );
        if ("error" in first) {
          return toolError(
            "unknown_handle",
            `${SECRET_HTTP_REQUEST_TOOL}: ${first.error}`,
          );
        }
        const allowed = (first.item.hosts ?? []).map(normalizeHost);
        const asked =
          askedHost === undefined ? undefined : normalizeHost(askedHost);
        const chosen = asked ?? (allowed.length === 1 ? allowed[0] : undefined);
        if (chosen === undefined) {
          return toolError(
            "invalid_args",
            `${SECRET_HTTP_REQUEST_TOOL}: host: name the site this key should be sent to`,
          );
        }
        /** The digest the person's yes applies to; only a first-use card sets one. */
        let approvedDigest: string | undefined;
        if (!allowed.includes(chosen)) {
          // SV-11: a site this item has not been bound to yet. A person answers, in every
          // mode; a routine, and a call with no card to answer, cannot ask, so the bot is
          // told to ask in a conversation first.
          if (ctx.unattended) {
            return toolError(
              "refused_unattended",
              `${SECRET_HTTP_REQUEST_TOOL}: a routine can't ask for approval; ask the user in a conversation first`,
            );
          }
          if (!ctx.runId || !ctx.callId) {
            return toolError(
              "needs_person",
              `${SECRET_HTTP_REQUEST_TOOL}: there is no one to ask here; ask the user in a conversation whether the key may go to that site`,
            );
          }
          const { runId, callId } = ctx;
          const args = { handle, host: chosen, path };
          const argsHash = await hashArgs(args);
          // The card approves this key, for this item, for one site (SV-11 review).
          const snapshot: KeySnapshot = {
            id: first.item.id,
            digest: digestOf(first.values.key),
            bots: JSON.stringify(first.item.bots),
            status: first.item.status,
          };
          const decision = await options.alwaysAsk({
            userId: ctx.userId,
            bot: ctx.bot,
            runId,
            tool: httpRequest.def.spec,
            args,
            deviceId: undefined,
            risk: "write",
            tainted: ctx.tainted,
            ...(ctx.emailRun ? { emailRun: true } : {}),
            ...(ctx.externalApp ? { externalApp: true } : {}),
            callId,
            signal: ctx.signal,
            summary: `Let "${first.item.name}" be sent to ${chosen}? BokyBot will remember this site for this key.`,
          });
          if (decision.decision === "deny") {
            // INV-20: a denied call is audited with the decision and its approval.
            const at = now();
            const refusedId = options.audit.open({
              userId: ctx.userId,
              botId: ctx.bot.id,
              runId,
              callId,
              tool: SECRET_HTTP_REQUEST_TOOL,
              argsHash,
              decision: "deny",
              ...(decision.approvalId
                ? { approvalId: decision.approvalId }
                : {}),
              ts: at,
              kind: "tool.denied",
            });
            options.audit.close(ctx.userId, refusedId, {
              status: "denied",
              closedAt: at,
            });
            return toolError(
              "denied",
              `${SECRET_HTTP_REQUEST_TOOL}: the user did not approve sending this key to that site`,
            );
          }
          // The person approved the key named on the card, not whatever a concurrent edit
          // put in its place. Re-resolve first: a replaced key, a changed bot list or a
          // revoked item binds nothing and sends nothing (SV-11 review).
          const after = options.vaultItems.resolveForBot(
            {
              userId: ctx.userId,
              bot: { id: ctx.bot.id, userId: ctx.bot.userId },
            },
            handle,
            {
              type: "api_key",
              tool: SECRET_HTTP_REQUEST_TOOL,
              record: false,
            },
          );
          if (
            "error" in after ||
            !matchesSnapshot(after.item, after.values.key, snapshot)
          ) {
            return toolError(
              "unknown_handle",
              `${SECRET_HTTP_REQUEST_TOOL}: the key changed while the card was waiting; ask again`,
            );
          }
          approvedDigest = snapshot.digest;
          if (!options.vaultItems.bindHost(ctx.userId, handle, chosen, now())) {
            return toolError(
              "unknown_handle",
              `${SECRET_HTTP_REQUEST_TOOL}: the item changed while you were asking`,
            );
          }
        }
        // Record the use now that the site is settled: its `vault.used` row and
        // `lastUsedAt` hold the handle, never a value.
        const resolved = options.vaultItems.resolveForBot(
          {
            userId: ctx.userId,
            bot: { id: ctx.bot.id, userId: ctx.bot.userId },
          },
          handle,
          { type: "api_key", tool: SECRET_HTTP_REQUEST_TOOL },
        );
        if ("error" in resolved) {
          return toolError(
            "unknown_handle",
            `${SECRET_HTTP_REQUEST_TOOL}: ${resolved.error}`,
          );
        }
        if (
          approvedDigest !== undefined &&
          digestOf(resolved.values.key) !== approvedDigest
        ) {
          // A replacement landed between the bind and this read: the host is bound, but
          // the new key is not the one a person approved, so nothing is sent.
          return toolError(
            "unknown_handle",
            `${SECRET_HTTP_REQUEST_TOOL}: the key changed while the card was waiting; ask again`,
          );
        }
        host = chosen;
        vaultValue = resolved.values.key;
        vaultServiceId = resolved.item.service;
      }
      if (
        askedHost !== undefined &&
        legacyUse !== null &&
        normalizeHost(askedHost) !== host
      ) {
        return toolError(
          "bound_elsewhere",
          `${SECRET_HTTP_REQUEST_TOOL}: that handle is for another host`,
        );
      }
      // A control character could smuggle a header or a second request, and the URL must
      // still name exactly the bound host, whatever the path holds.
      // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point.
      const smuggled = /[\0-\x1f\x7f]/.test(path);
      let url: URL | null = null;
      try {
        url = new URL(`https://${host}${path}`);
      } catch {
        // Refused below.
      }
      if (smuggled || url?.host !== host) {
        return toolError(
          "invalid_args",
          `${SECRET_HTTP_REQUEST_TOOL}: path: must be a path on the bound host`,
        );
      }
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      ctx.signal.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        let addresses: string[] | null;
        try {
          addresses = await withAbort(
            resolveHost(url.hostname, lookup),
            controller.signal,
          );
        } catch {
          addresses = null;
        }
        if (addresses === null || policy.check(addresses) !== "ok") {
          return toolError(
            "blocked_address",
            `${SECRET_HTTP_REQUEST_TOOL}: that host is private, reserved or doesn't resolve`,
          );
        }
        // Read only now, past every check, and dropped when the call returns. A vault
        // item's value was opened by `resolveForBot`.
        let value: string;
        if (legacyUse !== null) {
          const revealed = secrets.reveal(ctx.userId, handle, legacyUse);
          if (revealed === null) {
            return toolError(
              "unknown_handle",
              `${SECRET_HTTP_REQUEST_TOOL}: no http secret by that handle`,
            );
          }
          value = revealed;
        } else if (vaultValue !== undefined) {
          value = vaultValue;
        } else {
          return toolError(
            "unknown_handle",
            `${SECRET_HTTP_REQUEST_TOOL}: no http secret by that handle`,
          );
        }
        const headers: Record<string, string> = {
          "user-agent": "BokyBot/0.1 (secret_http_request)",
        };
        // SV-11: an explicit header always wins; otherwise the service's own convention
        // carries the key (a legacy handle never reaches here without one).
        if (header !== undefined) {
          headers[header] = `${prefix ?? ""}${value}`;
        } else if (!body?.includes("{{secret}}")) {
          const auth = authOf(vaultServiceId);
          if ("query" in auth) {
            url.searchParams.set(auth.query, value);
          } else {
            headers[auth.header] = `${auth.prefix ?? ""}${value}`;
          }
        }
        // Escape the value for the declared body type (H-62 review): a token with `"`, `\`
        // or `+` would otherwise break a JSON body or be read as a space by a form parser.
        const inBody = encodeBodyValue(value, contentType);
        const sendBody = body?.replaceAll("{{secret}}", inBody);
        if (sendBody !== undefined) {
          headers["content-type"] =
            `${contentType ?? "text/plain"}; charset=utf-8`;
        }
        let response: Response;
        try {
          response = await fetchFn(
            url.href,
            {
              method,
              headers,
              ...(sendBody !== undefined ? { body: sendBody } : {}),
              redirect: "manual",
              signal: controller.signal,
            },
            addresses,
          );
        } catch {
          return controller.signal.aborted
            ? toolError(
                ctx.signal.aborted ? "cancelled" : "timeout",
                `${SECRET_HTTP_REQUEST_TOOL}: no answer in time`,
              )
            : toolError(
                "unreachable",
                `${SECRET_HTTP_REQUEST_TOOL}: the host could not be reached`,
              );
        }
        // A redirect may point at another host: refused, never followed.
        if (response.status >= 300 && response.status < 400) {
          void response.body?.cancel().catch(() => {});
          return toolError(
            "redirect",
            `${SECRET_HTTP_REQUEST_TOOL}: the host answered with a redirect, which is refused`,
          );
        }
        const read = await readUpTo(response, maxBytes, controller.signal);
        const text = stripControls(new TextDecoder().decode(read.bytes));
        // The host's answer may echo the value back (SEC-23), raw or as the exact encoded
        // spelling the request sent in its body.
        const clipped = clipOutput(
          `HTTP ${response.status}\n\n${scrubbed(text, value, ...(body !== undefined ? [inBody] : []))}`,
          maxChars,
        );
        return {
          status: "ok",
          output: clipped.output,
          truncated: clipped.truncated || read.cut,
        };
      } catch {
        return toolError(
          ctx.signal.aborted ? "cancelled" : "unreachable",
          `${SECRET_HTTP_REQUEST_TOOL}: the response could not be read`,
        );
      } finally {
        clearTimeout(timer);
        ctx.signal.removeEventListener("abort", onAbort);
      }
    },
  };

  const fileParams = z.object({ handle: Handle, path: z.string().max(4096) });

  const writeFile: HubTool = {
    def: defineTool({
      name: SECRET_WRITE_FILE_TOOL,
      description: [
        "Write a secret the user stored (a `vlt_…` handle) into the file on the device the",
        "handle was made for. `path` must be that path. The user is always asked first.",
      ].join(" "),
      params: fileParams,
      targetable: false,
      // It writes a device file with a credential in it, so the trace step and the audit
      // row say `write`. The loop's own policy check is passed over rather than asking a
      // second time (`ALWAYS_ASKS_ITSELF` in approvals/service.ts): the tool asks a person
      // itself, on the device the handle names, which a Hub tool's check cannot do (SEC-14).
      risk: "write",
      egress: true,
    }),
    source: "file",
    async run(raw, ctx) {
      const parsed = fileParams.safeParse(raw);
      if (!parsed.success) return invalidArgs(SECRET_WRITE_FILE_TOOL);
      const { handle, path } = parsed.data;
      const use = secrets.boundUse(ctx.userId, handle);
      if (use?.kind !== "file") {
        return toolError(
          "unknown_handle",
          `${SECRET_WRITE_FILE_TOOL}: no file secret by that handle`,
        );
      }
      if (path !== use.path) {
        return toolError(
          "bound_elsewhere",
          `${SECRET_WRITE_FILE_TOOL}: that handle is for another path`,
        );
      }
      if (ctx.unattended) {
        return toolError(
          "refused_unattended",
          `${SECRET_WRITE_FILE_TOOL}: a routine can't ask for approval; ask in a conversation`,
        );
      }
      if (!ctx.runId || !ctx.callId) return invalidArgs(SECRET_WRITE_FILE_TOOL);
      const { runId, callId } = ctx;
      const deviceId: DeviceId = use.deviceId;
      // The card, the trace and the audit row carry these args: the handle, never the value.
      const args = { handle, path };
      const argsHash = await hashArgs(args);
      const decision = await options.alwaysAsk({
        userId: ctx.userId,
        bot: ctx.bot,
        runId,
        tool: writeFile.def.spec,
        args,
        deviceId,
        risk: "write",
        tainted: ctx.tainted,
        ...(ctx.emailRun ? { emailRun: true } : {}),
        ...(ctx.externalApp ? { externalApp: true } : {}),
        callId,
        signal: ctx.signal,
      });
      if (decision.decision === "deny") {
        // INV-20 (H-62 review): a denied call is audited too, with the decision and the
        // approval that made it. The loop's own row can't say this — it passes the call
        // through (`ALWAYS_ASKS_ITSELF`), so the tool writes the `tool.denied` row itself.
        const at = now();
        const refusedId = options.audit.open({
          userId: ctx.userId,
          botId: ctx.bot.id,
          runId,
          callId,
          deviceId,
          tool: SECRET_WRITE_FILE_TOOL,
          argsHash,
          decision: "deny",
          ...(decision.approvalId ? { approvalId: decision.approvalId } : {}),
          ts: at,
          kind: "tool.denied",
        });
        options.audit.close(ctx.userId, refusedId, {
          status: "denied",
          closedAt: at,
        });
        return toolError(
          "denied",
          `${SECRET_WRITE_FILE_TOOL}: ${decision.reason}`,
        );
      }
      const value = secrets.reveal(ctx.userId, handle, use);
      if (value === null) {
        return toolError(
          "unknown_handle",
          `${SECRET_WRITE_FILE_TOOL}: the secret was deleted`,
        );
      }
      let auditId: number | undefined;
      try {
        const result = await options.router.call({
          userId: ctx.userId,
          deviceId,
          // INV-12: the bot's devices, as they are now.
          allowedDevices: ctx.bot.allowedDevices,
          tool: "files_write",
          args: { path, content: value },
          risk: "write",
          signal: ctx.signal,
          callId,
          beforeDispatch: (info) => {
            // SB-03b: the confinement judges the write, like any other call. The mode is
            // resolved beside the router's own access read, as in the loop (INV-26).
            const sandbox = resolveSandboxMode({
              bot: ctx.bot,
              userId: ctx.userId,
              deviceOwnerId: info.ownerId,
              ceiling: options.sandboxCeiling?.(info.deviceId),
            });
            // Its own kind (H-62 review): the loop already opened a `tool.call` row for
            // this callId under the Hub tool, so a second one would read as a duplicate.
            auditId = options.audit.open({
              userId: ctx.userId,
              botId: ctx.bot.id,
              runId,
              callId: info.callId,
              tool: SECRET_WRITE_FILE_TOOL,
              deviceId: info.deviceId,
              argsHash,
              decision: "approved",
              ...(decision.approvalId
                ? { approvalId: decision.approvalId }
                : {}),
              ts: now(),
              kind: "secret.write",
              detail: { sandboxMode: sandbox.mode },
            });
            if (sandbox.mode === "host") return undefined;
            // A confined run writes only inside a folder of the bot's own that it may
            // write in: the confinement is the boundary, the approval is not (SB-03b).
            const roots =
              sandbox.mode === "scoped" && ctx.bot.sandbox.mode === "scoped"
                ? ctx.bot.sandbox.paths
                    .filter((p) => p.device === info.deviceId)
                    .map(({ path: p, ro }) => ({ path: p, ro }))
                : [];
            if (!roots.some((r) => !r.ro && insideFolder(r.path, path))) {
              throw new ToolRouteError(
                "sandbox_confined",
                undefined,
                "this bot runs in a sandbox, and that path is not in one of the folders it may write in",
              );
            }
            // The call carries the confinement, so the node keeps the write inside it.
            return {
              tool: "files_write",
              args: { path, content: value },
              sandbox: { bot: ctx.bot.id, roots },
            };
          },
        });
        if (auditId !== undefined) {
          options.audit.close(ctx.userId, auditId, {
            status: result.status,
            closedAt: now(),
          });
        }
        return {
          status: result.status === "ok" ? "ok" : "error",
          output: scrubbed(result.output, value),
          truncated: result.truncated,
          ...(result.error
            ? {
                error: scrubError(logger, result.error, value),
              }
            : {}),
        };
      } catch (e) {
        if (auditId !== undefined) {
          options.audit.close(ctx.userId, auditId, {
            status: e instanceof ToolRouteError ? e.code : "error",
            closedAt: now(),
          });
        }
        return e instanceof ToolRouteError
          ? toolError(e.code, `${SECRET_WRITE_FILE_TOOL}: ${e.message}`)
          : toolError(
              "write_failed",
              `${SECRET_WRITE_FILE_TOOL}: the device write failed`,
            );
      }
    },
  };

  return { tools: [addProvider, httpRequest, writeFile] };
}

export type SecretUses = ReturnType<typeof createSecretUses>;

function invalidArgs(tool: string): HubToolResult {
  return toolError("invalid_args", `${tool}: invalid arguments`);
}

/**
 * A host as a URL parser writes it, with the default https port stripped (SV-05): an item
 * whose host is `api.example.com:443` and a request that writes `api.example.com` are the
 * same destination, as they were for an H-61 binding.
 */
function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/:443$/, "");
}

/**
 * The value as the declared body type needs it: JSON-escaped inside a JSON string,
 * percent-encoded in a form body, raw otherwise (H-62 review).
 */
function encodeBodyValue(
  value: string,
  contentType: string | undefined,
): string {
  if (contentType === "application/json") {
    return JSON.stringify(value).slice(1, -1);
  }
  if (contentType === "application/x-www-form-urlencoded") {
    return encodeURIComponent(value);
  }
  return value;
}
