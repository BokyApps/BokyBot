/** `web_search` backed by Secret Vault API keys (SV-05); scrubs key from output. */
import type { Logger } from "../../log.ts";
import type { FetchLike } from "../../providers/types.ts";
import { scrubValues } from "../../secrets/redact.ts";
import type { VaultItems } from "../../vault-items/index.ts";
import { type HubTool, toolError } from "../types.ts";
import {
  type SearchBackend,
  vaultSearchBackend,
  webSearchDef,
  webSearchTool,
} from "./search.ts";

export const NO_SEARCH_BACKEND =
  "no search backend: add a Tavily, Brave or Exa key to the Secret Vault and turn on Use for web search";

export interface VaultWebSearchOptions {
  items: Pick<VaultItems, "resolveForBot" | "webSearchItems">;
  logger: Logger;
  fetch?: FetchLike;
  /** Optional keyless fallback backend used when the bot has no usable vault search key. */
  fallbackBackend?: SearchBackend;
  timeoutMs?: number;
  maxChars?: number;
}

export function vaultWebSearchTool(options: VaultWebSearchOptions): HubTool {
  const runOpts = {
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
    ...(options.maxChars === undefined ? {} : { maxChars: options.maxChars }),
  };
  return {
    def: webSearchDef,
    source: "web",
    async run(args, ctx) {
      let firstError: string | undefined;
      for (const item of options.items.webSearchItems(ctx.userId)) {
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
        const key = resolved.values.key;
        const backend = vaultSearchBackend(
          resolved.item.service,
          key,
          options.fetch,
        );
        if (!backend) {
          firstError ??= "that key's service can't search the web";
          continue;
        }
        const result = await webSearchTool(backend, runOpts).run(args, ctx);
        return {
          ...result,
          output: scrubValues(options.logger, result.output, key),
          ...(result.error
            ? {
                error: {
                  ...result.error,
                  message: scrubValues(
                    options.logger,
                    result.error.message,
                    key,
                  ),
                },
              }
            : {}),
        };
      }
      if (options.fallbackBackend) {
        return webSearchTool(options.fallbackBackend, runOpts).run(args, ctx);
      }
      return firstError !== undefined
        ? toolError("no_search_key", `web_search: ${firstError}`)
        : toolError("no_backend", `web_search: ${NO_SEARCH_BACKEND}`);
    },
  };
}
