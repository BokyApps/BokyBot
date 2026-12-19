/** Hindsight recall provider (M-04): HTTP API with capped responses and bank recovery. */
import type { FetchLike } from "../../providers/types.ts";
import { stripControls } from "../../tools/types.ts";
import {
  RecallError,
  type RecallHit,
  type RecallProvider,
  readCapped,
} from "./types.ts";

export interface HindsightOptions {
  baseUrl: string;
  apiKey?: string | undefined;
  fetch?: FetchLike | undefined;
  timeoutMs?: number | undefined;
}

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_HITS = 20;
const MAX_HIT_CHARS = 2000;
const BANK = /^[A-Za-z0-9_-]{1,128}$/;

class BankMissing extends Error {}

export function hindsightProvider(options: HindsightOptions): RecallProvider {
  const base = options.baseUrl.replace(/\/+$/, "");
  const fetchFn: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? 30_000;
  const ready = new Set<string>();

  async function call(
    method: "PUT" | "POST",
    path: string,
    body: unknown,
    signal: AbortSignal | undefined,
  ): Promise<unknown> {
    const timeout = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await fetchFn(`${base}${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          ...(options.apiKey
            ? { authorization: `Bearer ${options.apiKey}` }
            : {}),
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch {
      throw new RecallError("unreachable", "Hindsight could not be reached");
    }
    if (response.status === 401 || response.status === 403) {
      void response.body?.cancel().catch(() => {});
      throw new RecallError(
        "denied",
        `Hindsight refused the Hub (HTTP ${response.status}); check BOKY_HINDSIGHT_API_KEY`,
      );
    }
    if (response.status === 404) {
      void response.body?.cancel().catch(() => {});
      throw new BankMissing();
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new RecallError(
        "http_error",
        `Hindsight answered HTTP ${response.status}`,
      );
    }
    try {
      return JSON.parse(await readCapped(response, MAX_BODY_BYTES));
    } catch {
      throw new RecallError(
        "bad_response",
        "Hindsight sent an unreadable answer",
      );
    }
  }

  const bankPath = (bank: string) => {
    if (!BANK.test(bank))
      throw new RecallError("bad_response", "bad bank name");
    return `/v1/default/banks/${bank}`;
  };

  async function ensureBank(bank: string, signal?: AbortSignal): Promise<void> {
    if (ready.has(bank)) return;
    try {
      await call("PUT", bankPath(bank), {}, signal);
    } catch (e) {
      if (e instanceof BankMissing)
        throw new RecallError("http_error", "Hindsight answered HTTP 404");
      throw e;
    }
    ready.add(bank);
  }

  async function onBank<T>(
    bank: string,
    signal: AbortSignal | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    await ensureBank(bank, signal);
    try {
      return await work();
    } catch (e) {
      if (!(e instanceof BankMissing)) throw e;
      ready.delete(bank);
      await ensureBank(bank, signal);
      try {
        return await work();
      } catch (again) {
        if (again instanceof BankMissing) {
          throw new RecallError("http_error", "Hindsight answered HTTP 404");
        }
        throw again;
      }
    }
  }

  return {
    name: "hindsight",

    async retain(bank, item, signal) {
      await onBank(bank, signal, () =>
        call(
          "POST",
          `${bankPath(bank)}/memories`,
          {
            items: [
              {
                content: item.content,
                timestamp: new Date(item.at).toISOString(),
                context: item.context,
                document_id: item.documentId,
                tags: [...item.tags],
              },
            ],
            async: true,
          },
          signal,
        ),
      );
    },

    async recall(bank, query, { maxTokens, signal }) {
      const body = await onBank(bank, signal, () =>
        call(
          "POST",
          `${bankPath(bank)}/memories/recall`,
          { query, budget: "mid", max_tokens: maxTokens },
          signal,
        ),
      );
      const results = (body as { results?: unknown })?.results;
      if (!Array.isArray(results)) {
        throw new RecallError(
          "bad_response",
          "Hindsight's answer had no results",
        );
      }
      const hits: RecallHit[] = [];
      for (const r of results.slice(0, MAX_HITS)) {
        const text = (r as { text?: unknown })?.text;
        if (typeof text !== "string" || !text.trim()) continue;
        const when =
          (r as { occurred_start?: unknown; mentioned_at?: unknown })
            .occurred_start ?? (r as { mentioned_at?: unknown }).mentioned_at;
        hits.push({
          text: stripControls(text).slice(0, MAX_HIT_CHARS),
          ...(typeof when === "string" && /^\d{4}-\d{2}-\d{2}/.test(when)
            ? { when: when.slice(0, 32) }
            : {}),
        });
      }
      return hits;
    },
  };
}
