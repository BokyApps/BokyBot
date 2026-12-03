/**
 * `web_search` from the Secret Vault (SV-05): when the operator set no backend, the run
 * user's own API key powers it. The key comes from the vault on every call, through
 * `resolveForBot`, so the item's bots, its status and its expiry all apply; the model only
 * ever sends a query.
 *
 * The item's service decides the endpoint (`vaultSearchBackend`), never the model. Results
 * go through the same cleaning as every other backend, and the key is scrubbed from the
 * output in case the far end echoes it.
 */
import type { Logger } from "../../log.ts";
import type { FetchLike } from "../../providers/types.ts";
import { scrubValues } from "../../secrets/redact.ts";
import type { VaultItems } from "../../vault-items/index.ts";
import type { HubTool } from "../types.ts";
import { toolError } from "../types.ts";
import { vaultSearchBackend, webSearchDef, webSearchTool } from "./search.ts";

/** What the model reads when neither the operator nor the Vault has a key (SV-05). */
export const NO_SEARCH_BACKEND =
  "no search backend: add a Tavily, Brave or Exa key to the Secret Vault and turn on Use for web search";

export interface VaultWebSearchOptions {
  items: Pick<VaultItems, "resolveForBot" | "webSearchItems">;
  logger: Logger;
  /** Tests inject theirs. */
  fetch?: FetchLike;
  timeoutMs?: number;
  maxChars?: number;
}

export function vaultWebSearchTool(options: VaultWebSearchOptions): HubTool {
  return {
    def: webSearchDef,
    source: "web",
    async run(args, ctx) {
      // The user's own keys, newest first; `resolveForBot` decides which this bot may use.
      const candidates = options.items.webSearchItems(ctx.userId);
      let firstError: string | undefined;
      for (const item of candidates) {
        const resolved = options.items.resolveForBot(
          {
            userId: ctx.userId,
            bot: { id: ctx.bot.id, userId: ctx.bot.userId },
          },
          item.id,
          { type: "api_key", tool: "web_search" },
        );
        if ("error" in resolved) {
          firstError ??= resolved.error;
          continue;
        }
        const backend = vaultSearchBackend(
          resolved.item.service,
          resolved.values.key,
          options.fetch,
        );
        if (backend === null) {
          firstError ??= "that key's service can't search the web";
          continue;
        }
        const result = await webSearchTool(backend, {
          ...(options.timeoutMs === undefined
            ? {}
            : { timeoutMs: options.timeoutMs }),
          ...(options.maxChars === undefined
            ? {}
            : { maxChars: options.maxChars }),
        }).run(args, ctx);
        // A far end that stores the key and hands it back (raw or encoded) shows the
        // model neither form (H-62's rule, applied to the search backend).
        return {
          ...result,
          output: scrubValues(
            options.logger,
            result.output,
            resolved.values.key,
          ),
          ...(result.error
            ? {
                error: {
                  ...result.error,
                  message: scrubValues(
                    options.logger,
                    result.error.message,
                    resolved.values.key,
                  ),
                },
              }
            : {}),
        };
      }
      if (firstError !== undefined) {
        return toolError("no_search_key", `web_search: ${firstError}`);
      }
      return toolError("no_backend", `web_search: ${NO_SEARCH_BACKEND}`);
    },
  };
}
