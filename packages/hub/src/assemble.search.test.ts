import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId } from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { testConfig } from "../testing/testing.ts";
import { ensureDefaultBot } from "./agent/prompt.ts";
import { assembleHub } from "./assemble.ts";
import { BOOTSTRAP_USER_ID } from "./auth.ts";
import { silentLogger } from "./log.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), "assemble-search-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const queries: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      queries.push(new URL(request.url).searchParams.get("q") ?? "");
      return Response.json({
        results: [
          {
            title: "Legacy search result",
            url: "https://example.com/result",
            content: "Found by the configured backend.",
          },
        ],
      });
    },
  });
  cleanups.push(() => server.stop(true));
  const llm = new mockLlm.MockLlm([
    mockLlm.reply({
      toolCalls: [{ name: "web_search", args: { query: "prototype search" } }],
    }),
    mockLlm.reply({ text: "done" }),
  ]);
  const adapterInputs: Record<string, unknown>[] = [];
  const hub = await assembleHub(
    testConfig({
      dataDir,
      webSearch: { provider: "searxng", url: server.url.href },
    }),
    {
      logger: silentLogger,
      model: { llm, model: "scripted" },
      capabilityAdapters: [
        {
          slot: "web_search",
          providerMatch: () => true,
          models: () => ["search-model"],
          async run(input) {
            adapterInputs.push(input);
            return {
              status: "ok",
              output: "Selected capability result",
              truncated: false,
            };
          },
        },
      ],
    },
  );
  cleanups.push(() => hub.close());
  const bot = ensureDefaultBot(hub.storage, BOOTSTRAP_USER_ID);
  if (!bot) throw new Error("no default bot");
  hub.storage.bots.update(BOOTSTRAP_USER_ID, bot.id, { tools: ["web_search"] });
  const run = async () => {
    const sent = await hub.agent.send(BOOTSTRAP_USER_ID, {
      botId: bot.id,
      text: "Search the web",
    });
    await sent.done;
    return llm.requests
      .flatMap((r) => r.messages)
      .find((m) => m.role === "tool")?.content;
  };
  return { hub, bot, llm, queries, adapterInputs, run };
}

test("an unselected web search slot preserves the configured backend and its query schema", async () => {
  const h = await setup();
  expect(await h.run()).toContain("Legacy search result");
  expect(h.queries).toEqual(["prototype search"]);
  expect(h.adapterInputs).toEqual([]);
  expect(
    h.llm.requests[0]?.tools?.filter((t) => t.name === "web_search"),
  ).toHaveLength(1);
});

test("a selected web search capability takes precedence over the configured backend", async () => {
  const h = await setup();
  const provider = h.hub.storage.providers.create(BOOTSTRAP_USER_ID, {
    id: newId("provider"),
    scope: "user",
    kind: "openai-compatible",
    name: "Search provider",
    baseUrl: "https://example.com/v1",
    auth: "api_key",
    secretRef: "vault:search",
    models: ["search-model"],
    enabled: true,
    createdAt: 1000,
  });
  h.hub.storage.db
    .query(
      "INSERT INTO capability_settings (user_id, selections) VALUES (?, ?)",
    )
    .run(
      BOOTSTRAP_USER_ID,
      JSON.stringify({
        web_search: { providerId: provider.id, model: "search-model" },
      }),
    );
  expect(await h.run()).toContain("Selected capability result");
  expect(h.adapterInputs).toEqual([{ text: "prototype search" }]);
  expect(h.queries).toEqual([]);
});

test("a removed selected provider does not silently fall back to the legacy backend", async () => {
  const h = await setup();
  h.hub.storage.bots.update(BOOTSTRAP_USER_ID, h.bot.id, {
    capabilities: {
      web_search: { providerId: newId("provider"), model: "removed" },
    },
  });
  await h.run();
  expect(h.llm.requests[0]?.tools?.map((t) => t.name)).not.toContain(
    "web_search",
  );
  expect(h.queries).toEqual([]);
  expect(h.adapterInputs).toEqual([]);
});

test("with no operator backend or vault key, API bots get web_search backed by the built-in free keyless default", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "assemble-search-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const freeQueries: string[] = [];
  const llm = new mockLlm.MockLlm([
    mockLlm.reply({
      toolCalls: [{ name: "web_search", args: { query: "prototype search" } }],
    }),
    mockLlm.reply({ text: "done" }),
  ]);
  const hub = await assembleHub(testConfig({ dataDir }), {
    logger: silentLogger,
    model: { llm, model: "scripted" },
    freeWebSearchBackend: {
      name: "free",
      async search(query) {
        freeQueries.push(query);
        return [
          {
            title: "Free keyless result",
            url: "https://example.com/free",
            snippet: "Found with zero API keys.",
          },
        ];
      },
    },
  });
  cleanups.push(() => hub.close());
  const bot = ensureDefaultBot(hub.storage, BOOTSTRAP_USER_ID);
  if (!bot) throw new Error("no default bot");
  hub.storage.bots.update(BOOTSTRAP_USER_ID, bot.id, { tools: [] });
  const sent = await hub.agent.send(BOOTSTRAP_USER_ID, {
    botId: bot.id,
    text: "Search the web",
  });
  await sent.done;
  expect(llm.requests[0]?.tools?.map((t) => t.name)).toContain("web_search");
  expect(freeQueries).toEqual(["prototype search"]);
  const answer = llm.requests
    .flatMap((r) => r.messages)
    .find((m) => m.role === "tool")?.content;
  expect(answer).toContain("Free keyless result");
  expect(answer).toContain("https://example.com/free");
});
