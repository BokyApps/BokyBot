/**
 * A fake Hindsight for tests (M-04): banks, retain and a word-overlap recall, behind one
 * `FetchLike`, speaking the same paths and shapes as the real API. It records every request
 * so a test can assert where a conversation went.
 *
 * Exported through `@bokybot/hub/testing`; nothing here ships in the Hub's runtime path.
 */
import type { FetchLike } from "../../../src/providers/types.ts";

export interface FakeHindsightMemory {
  content: string;
  timestamp: string;
  tags: string[];
  documentId: string;
}

export interface FakeHindsightRequest {
  method: string;
  path: string;
  authorization: string | undefined;
  body: unknown;
}

export function fakeHindsight(
  options: { apiKey?: string; down?: boolean; results?: unknown } = {},
) {
  const banks = new Map<string, FakeHindsightMemory[]>();
  const requests: FakeHindsightRequest[] = [];
  const state = { down: options.down ?? false };
  const BASE = "http://hindsight:8888";

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  const fetch: FetchLike = async (url, init) => {
    if (state.down) throw new Error("ECONNREFUSED");
    const headers = (init.headers ?? {}) as Record<string, string>;
    const path = url.startsWith(BASE) ? url.slice(BASE.length) : url;
    const body =
      typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({
      method: init.method ?? "GET",
      path,
      authorization: headers.authorization,
      body,
    });
    if (
      options.apiKey &&
      headers.authorization !== `Bearer ${options.apiKey}`
    ) {
      return json(401, { detail: "unauthorized" });
    }
    const m = /^\/v1\/default\/banks\/([^/]+)(\/memories(\/recall)?)?$/.exec(
      path,
    );
    if (!m) return json(404, {});
    const bank = decodeURIComponent(m[1] as string);
    if (init.method === "PUT" && !m[2]) {
      if (!banks.has(bank)) banks.set(bank, []);
      return json(200, { bank_id: bank });
    }
    const memories = banks.get(bank);
    if (!memories) return json(404, { detail: "bank not found" });
    if (init.method === "POST" && m[2] && !m[3]) {
      const items = (body as { items: Record<string, unknown>[] }).items;
      for (const item of items) {
        const documentId = String(item.document_id ?? "");
        const existing = memories.findIndex((x) => x.documentId === documentId);
        const entry = {
          content: String(item.content),
          timestamp: String(item.timestamp),
          tags: (item.tags as string[]) ?? [],
          documentId,
        };
        if (existing >= 0) memories[existing] = entry;
        else memories.push(entry);
      }
      return json(200, {
        success: true,
        bank_id: bank,
        items_count: items.length,
        async: true,
      });
    }
    if (init.method === "POST" && m[3]) {
      if (options.results !== undefined) return json(200, options.results);
      const words = String((body as { query: string }).query)
        .toLowerCase()
        .split(/\W+/)
        .filter((w) => w.length > 2);
      const results = memories
        .filter((x) => words.some((w) => x.content.toLowerCase().includes(w)))
        .map((x, i) => ({
          id: `fact-${i}`,
          text: x.content,
          occurred_start: x.timestamp,
          tags: x.tags,
        }));
      return json(200, { results });
    }
    return json(405, {});
  };

  return { fetch, banks, requests, state, baseUrl: BASE };
}

export type FakeHindsight = ReturnType<typeof fakeHindsight>;
