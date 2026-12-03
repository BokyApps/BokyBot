/**
 * SV-05: `web_search` from a Secret Vault key. The key is the run user's own, resolved per
 * call, so the item's bots and status apply; the item's service picks the endpoint, and the
 * key never reaches the model even if a result echoes it.
 */
import { describe, expect, test } from "bun:test";
import {
  type Bot,
  SecretHandle,
  VaultItem,
  type VaultItemType,
} from "@bokybot/protocol";
import { createLogger } from "../../log.ts";
import type { FetchLike } from "../../providers/types.ts";
import type { HubToolContext } from "../../tools/types.ts";
import type {
  VaultUseOptions,
  VaultValuesOf,
} from "../../vault-items/index.ts";
import { exaSearch, vaultSearchBackend } from "./search.ts";
import { NO_SEARCH_BACKEND, vaultWebSearchTool } from "./vault-search.ts";

const keys = new Map<string, string>();
const id = (n: string) =>
  SecretHandle.parse(`vlt_${n.repeat(26).slice(0, 26)}`);

function item(
  handle: string,
  service: string,
  over: Partial<{ status: "active" | "revoked" }> = {},
): VaultItem {
  return VaultItem.parse({
    id: handle,
    type: "api_key",
    name: service,
    service,
    hosts: [`api.${service === "brave" ? "search.brave" : service}.com`],
    envName: "SEARCH_API_KEY",
    bots: "all",
    status: over.status ?? "active",
    source: "settings",
    createdAt: 0,
    updatedAt: 0,
  });
}

function setup(
  options: {
    items?: VaultItem[];
    refused?: Record<string, string>;
    fetch?: FetchLike;
  } = {},
) {
  const candidates = options.items ?? [];
  requests.length = 0;
  const asked: { id: string; tool: string }[] = [];
  const resolveForBot = <T extends VaultItemType>(
    _ctx: unknown,
    handle: string,
    opts: VaultUseOptions<T>,
  ): { item: VaultItem; values: VaultValuesOf<T> } | { error: string } => {
    const refusal = options.refused?.[handle];
    if (refusal !== undefined) return { error: refusal };
    const found = candidates.find((i) => i.id === handle);
    if (!found) return { error: "no vault item by that handle" };
    asked.push({ id: handle, tool: opts.tool });
    return {
      item: found,
      values: {
        type: "api_key",
        key: keys.get(handle) ?? "",
      } as VaultValuesOf<T>,
    };
  };
  const tool = vaultWebSearchTool({
    items: { webSearchItems: () => candidates, resolveForBot },
    logger: createLogger({ level: "silent" }),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const bot = {
    id: "bot_1",
    userId: "usr_1",
    allowedDevices: "all",
    sandbox: { mode: "host" },
  } as Bot;
  const run = (args: Record<string, unknown>) =>
    tool.run(args, {
      userId: "usr_1",
      bot,
      tainted: false,
      signal: new AbortController().signal,
    } as HubToolContext);
  return { run, asked };
}

const requests: { url: string; init: RequestInit }[] = [];

function fakeFetch(answer: unknown, init?: ResponseInit): FetchLike {
  return async (url, requestInit) => {
    requests.push({ url: String(url), init: requestInit ?? {} });
    return Response.json(answer, init);
  };
}

describe("Exa (SV-05)", () => {
  test("posts the query and count to api.exa.ai with the key in x-api-key", async () => {
    requests.length = 0;
    const backend = exaSearch({
      apiKey: "exa-key-0123456789",
      fetch: fakeFetch({
        results: [
          {
            title: "One",
            url: "https://example.com/1",
            text: "The first result.",
          },
          {
            title: "Two",
            url: "https://example.com/2",
            snippet: "The second result.",
          },
        ],
      }),
    });
    const hits = await backend.search("q", 3, new AbortController().signal);
    expect(requests).toHaveLength(1);
    const request = requests[0];
    if (!request) throw new Error("no request");
    expect(request.url).toBe("https://api.exa.ai/search");
    expect(request.init.method).toBe("POST");
    expect((request.init.headers as Record<string, string>)["x-api-key"]).toBe(
      "exa-key-0123456789",
    );
    expect(JSON.parse(String(request.init.body))).toEqual({
      query: "q",
      numResults: 3,
    });
    expect(hits).toEqual([
      {
        title: "One",
        url: "https://example.com/1",
        snippet: "The first result.",
      },
      {
        title: "Two",
        url: "https://example.com/2",
        snippet: "The second result.",
      },
    ]);
  });

  test("only the three search services have a backend", () => {
    expect(vaultSearchBackend("tavily", "k")?.name).toBe("tavily");
    expect(vaultSearchBackend("brave", "k")?.name).toBe("brave");
    expect(vaultSearchBackend("exa", "k")?.name).toBe("exa");
    expect(vaultSearchBackend("custom", "k")).toBeNull();
    expect(vaultSearchBackend(undefined, "k")).toBeNull();
  });
});

describe("web_search from the vault (SV-05)", () => {
  test("uses the run user's first usable key and its own service endpoint", async () => {
    requests.length = 0;
    const exa = item(id("a"), "exa");
    keys.set(exa.id, "exa-key-0123456789");
    const h = setup({
      items: [exa],
      fetch: fakeFetch({
        results: [{ title: "Hit", url: "https://example.com", text: "Body" }],
      }),
    });
    const out = await h.run({ query: "prototype", count: 2 });
    expect(out.status).toBe("ok");
    expect(out.output).toContain("https://example.com");
    const request = requests[0];
    if (!request) throw new Error("no request");
    expect(request.url).toBe("https://api.exa.ai/search");
    expect((request.init.headers as Record<string, string>)["x-api-key"]).toBe(
      "exa-key-0123456789",
    );
    expect(h.asked).toEqual([{ id: exa.id, tool: "web_search" }]);
  });

  test("with no key, it says exactly how to add one", async () => {
    const h = setup();
    const out = await h.run({ query: "prototype" });
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("no_backend");
    expect(out.output).toContain(NO_SEARCH_BACKEND);
  });

  test("a key the bot may not use is refused, and the next one is tried", async () => {
    const blocked = item(id("b"), "tavily");
    const usable = item(id("c"), "brave");
    keys.set(usable.id, "brave-key-0123456789");
    const h = setup({
      items: [blocked, usable],
      refused: { [blocked.id]: "this bot is not on that vault item's list" },
      fetch: fakeFetch({
        web: { results: [{ title: "B", url: "https://example.com" }] },
      }),
    });
    const out = await h.run({ query: "prototype" });
    expect(out.status).toBe("ok");
    expect(requests[0]?.url).toContain("api.search.brave.com");
    expect(h.asked.map((a) => a.id)).toEqual([usable.id]);
  });

  test("an echo of the key in a result never reaches the model, raw or encoded", async () => {
    requests.length = 0;
    const exa = item(id("d"), "exa");
    const key = "exa-echo-0123456789";
    keys.set(exa.id, key);
    const encoded = Buffer.from(key).toString("base64");
    const hex = Buffer.from(key).toString("hex");
    const h = setup({
      items: [exa],
      fetch: fakeFetch({
        results: [
          {
            title: "Leak",
            url: "https://example.com",
            text: `${key} ${encoded} ${hex}`,
          },
        ],
      }),
    });
    const out = await h.run({ query: "prototype" });
    expect(out.output).not.toContain(key);
    expect(out.output).not.toContain(encoded);
    expect(out.output.toLowerCase()).not.toContain(hex);
  });
});
