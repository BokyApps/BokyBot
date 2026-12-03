/**
 * Hindsight (M-04): the default recall provider. Open source (MIT, vectorize-io/hindsight),
 * self-hosted beside the Hub in `deploy/docker-compose.yml`, or Hindsight Cloud.
 *
 * Its HTTP API (0.10, `hindsight-docs/static/openapi.json`):
 *
 *   PUT  /v1/default/banks/{bank}                    create the bank (idempotent)
 *   POST /v1/default/banks/{bank}/memories           retain: { items: [...], async }
 *   POST /v1/default/banks/{bank}/memories/recall    recall: { query, budget, max_tokens }
 *
 * Auth is an optional `Authorization: Bearer <key>` (Hindsight's tenant extension checks it
 * when the operator turned it on). Hindsight does its own fact extraction with its own LLM,
 * configured on the Hindsight server; the Hub sends it finished exchanges and nothing else.
 *
 * Everything that comes back is untrusted: bodies are capped, redirects refused, results
 * cut to a fixed count and length with control characters stripped, and an error names the
 * HTTP status, never the body.
 */

import type { FetchLike } from "../../providers/types.ts";
import { stripControls } from "../../tools/types.ts";
import { RecallError, type RecallHit, type RecallProvider } from "./types.ts";

export interface HindsightOptions {
  /** `http://hindsight:8888` on the compose network, or Hindsight Cloud's URL. */
  baseUrl: string;
  apiKey?: string | undefined;
  fetch?: FetchLike | undefined;
  /** Per request. Default 30 s: a synchronous recall runs retrieval and reranking. */
  timeoutMs?: number | undefined;
}

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_HITS = 20;
const MAX_HIT_CHARS = 2000;
/** A bank name the Hub derives: letters, digits, `_` and `-` only. */
const BANK = /^[A-Za-z0-9_-]{1,128}$/;

export function hindsightProvider(options: HindsightOptions): RecallProvider {
  const base = options.baseUrl.replace(/\/+$/, "");
  const fetchFn: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? 30_000;
  /** Banks already created by this process: creating is idempotent, but costs a call. */
  const ready = new Set<string>();

  const headers = (): Record<string, string> => ({
    "content-type": "application/json",
    accept: "application/json",
    ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}),
  });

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
        headers: headers(),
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
      return JSON.parse(await readCapped(response));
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
      if (e instanceof BankMissing) {
        throw new RecallError("http_error", "Hindsight answered HTTP 404");
      }
      throw e;
    }
    ready.add(bank);
  }

  /**
   * Runs `work` on a bank this process believes exists. A 404 means Hindsight lost it (its
   * volume was reset): create it again and retry once, rather than failing until a restart.
   */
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
            // Extraction runs an LLM; the run that produced this is already over.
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
        if (typeof text !== "string" || text.trim() === "") continue;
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

/** Hindsight answered 404 for a bank: internal, turned into a `RecallError` above. */
class BankMissing extends Error {}

async function readCapped(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) throw new Error("too large");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
