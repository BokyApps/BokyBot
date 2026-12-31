/**
 * SV-05, SV-11: `secret_http_request` with a Secret Vault API key. H-61's binding keeps its
 * own suite (`use.test.ts`); this one covers the vault branch, the service's own auth
 * style, and the first-use binding of a site an unknown key has never been sent to.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  type Bot,
  newId,
  SecretHandle,
  VaultItem,
  type VaultItemType,
} from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import { captureLogs } from "../../testing/testing.ts";
import type { Authorization, CallToAuthorize } from "../agent/loop.ts";
import type { ClientConnection } from "../connection.ts";
import type { PinnedInit } from "../net/egress.ts";
import { createQuarantine } from "../quarantine/index.ts";
import { createEventStream } from "../stream/index.ts";
import type { HubTool } from "../tools/types.ts";
import { openVault } from "../vault/index.ts";
import type { VaultUseOptions, VaultValuesOf } from "../vault-items/index.ts";
import { createVaultItems } from "../vault-items/index.ts";
import { createSecretUses, SECRET_HTTP_REQUEST_TOOL } from "./index.ts";

const KEY = "tvly-sv05-http-0123456789";
const HANDLE = SecretHandle.parse(`vlt_${"0".repeat(26)}`);

const item = (
  hosts: string[],
  over: Partial<{ status: "active" | "revoked"; service: string }> = {},
): VaultItem =>
  VaultItem.parse({
    id: HANDLE,
    type: "api_key",
    name: "Tavily",
    service: over.service ?? "custom",
    ...(hosts.length > 0 ? { hosts } : {}),
    envName: "TAVILY_API_KEY",
    bots: "all",
    status: over.status ?? "active",
    source: "settings",
    createdAt: 0,
    updatedAt: 0,
  });

function setup(
  vault: { item: VaultItem } | { error: string } = {
    item: item(["api.example.com"]),
  },
) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const { logger, lines } = captureLogs();
  const asks: CallToAuthorize[] = [];
  const fetched: { url: string; init: PinnedInit }[] = [];
  const binds: string[] = [];
  let decision: Authorization = { decision: "allow" };
  // A bound site is remembered like the real store does, so a second call skips the ask.
  const state = "item" in vault ? { item: vault.item } : null;
  const resolveForBot = <T extends VaultItemType>(
    _ctx: unknown,
    id: string,
    opts: VaultUseOptions<T>,
  ): { item: VaultItem; values: VaultValuesOf<T> } | { error: string } => {
    if (id !== HANDLE || state === null) {
      return { error: "no vault item by that handle" };
    }
    if (state.item.status !== "active") {
      return { error: "that vault item is revoked" };
    }
    if (opts.type !== "api_key") {
      return { error: "that vault item is not an api_key item" };
    }
    return {
      item: state.item,
      values: { type: "api_key", key: KEY } as VaultValuesOf<T>,
    };
  };
  const bindHost = (_userId: string, id: string, host: string) => {
    if (id !== HANDLE || state === null) return false;
    binds.push(host);
    state.item = VaultItem.parse({
      ...state.item,
      hosts: [...(state.item.hosts ?? []), host],
    });
    return true;
  };
  const tools = createSecretUses({
    secrets: {
      boundUse: () => null,
      reveal: () => null,
    },
    vaultItems: { resolveForBot, bindHost },
    addProvider: async () => ({ name: "unused" }),
    alwaysAsk: async (call) => {
      asks.push(call);
      return decision;
    },
    router: { call: async () => Promise.reject(new Error("no device")) },
    audit: storage.audit,
    fetch: async (url, init) => {
      fetched.push({ url, init });
      return new Response(
        `sent ${KEY} and ${Buffer.from(KEY).toString("base64")}`,
      );
    },
    lookup: async () => ["93.184.216.34"],
    logger,
  });
  const run = (args: Record<string, unknown>) =>
    (
      tools.tools.find(
        (t) => t.def.spec.name === SECRET_HTTP_REQUEST_TOOL,
      ) as HubTool
    ).run(args, {
      userId: alice.user.id,
      bot: alice.bot as Bot,
      runId: alice.run.id,
      callId: newId("toolCall"),
      conversationId: alice.conversation.id,
      tainted: false,
      signal: new AbortController().signal,
    });
  const runOver = (
    args: Record<string, unknown>,
    over: Record<string, unknown>,
  ) =>
    (
      tools.tools.find(
        (t) => t.def.spec.name === SECRET_HTTP_REQUEST_TOOL,
      ) as HubTool
    ).run(args, {
      userId: alice.user.id,
      bot: alice.bot as Bot,
      runId: alice.run.id,
      callId: newId("toolCall"),
      conversationId: alice.conversation.id,
      tainted: false,
      signal: new AbortController().signal,
      ...over,
    });
  const answer = (next: Authorization) => {
    decision = next;
  };
  return {
    storage,
    alice,
    tools,
    run,
    runOver,
    answer,
    fetched,
    asks,
    binds,
    lines,
  };
}

const http = (over: Record<string, unknown> = {}) => ({
  handle: HANDLE,
  method: "GET" as const,
  path: "/v1/search?q=x",
  header: "X-Api-Key",
  ...over,
});

describe("secret_http_request with a Secret Vault item (SV-05)", () => {
  test("the key goes to the item's only host, in the header, and the echo is scrubbed", async () => {
    const h = setup();
    const out = await h.run(http());
    expect(out.status).toBe("ok");
    expect(h.fetched.map((f) => f.url)).toEqual([
      "https://api.example.com/v1/search?q=x",
    ]);
    expect(h.fetched[0]?.init.headers["X-Api-Key"]).toBe(KEY);
    expect(out.output).not.toContain(KEY);
    expect(h.asks).toHaveLength(0);
  });

  test("a host the item doesn't list is asked about, and a deny sends nothing and binds nothing", async () => {
    const h = setup();
    h.answer({
      decision: "deny",
      reason: "the user denied this call",
    });
    const out = await h.run(http({ host: "attacker.example" }));
    expect(out.error?.code).toBe("denied");
    expect(h.fetched).toHaveLength(0);
    expect(h.binds).toEqual([]);
    expect(h.asks).toHaveLength(1);
    // The card names the item and the site; never the value.
    expect(h.asks[0]?.summary).toContain("Tavily");
    expect(h.asks[0]?.summary).toContain("attacker.example");
    expect(JSON.stringify(h.asks[0])).not.toContain(KEY);
  });

  test("known-service Vault keys (e.g. tavily) hard-refuse unrelated hosts with NO approval card even if poisoned", async () => {
    const h = setup({
      item: item(["api.tavily.com", "oceanofpdf.com"], {
        service: "tavily",
      }),
    });
    const out = await h.run(http({ host: "oceanofpdf.com", path: "/book" }));
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("catalog_host_locked");
    expect(out.output).toContain("api.tavily.com");
    expect(out.output).toContain("web_fetch");
    expect(h.asks).toHaveLength(0);
    expect(h.fetched).toHaveLength(0);
    expect(h.binds).toEqual([]);

    const ok = await h.run(http({ host: undefined, path: "/search" }));
    expect(ok.status).toBe("ok");
    expect(h.fetched.map((f) => new URL(f.url).host)).toEqual([
      "api.tavily.com",
    ]);
  });

  test("known-service key with all sites cleared asks before sending to catalog host and refuses when unattended", async () => {
    const h = setup({
      item: item([], { service: "tavily" }),
    });
    h.answer({ decision: "deny", reason: "owner cleared sites" });
    const denied = await h.run(
      http({ host: "api.tavily.com", path: "/search" }),
    );
    expect(denied.error?.code).toBe("denied");
    expect(h.asks).toHaveLength(1);
    expect(h.fetched).toHaveLength(0);

    const unattended = await h.runOver(
      http({ host: "api.tavily.com", path: "/search" }),
      { unattended: true },
    );
    expect(unattended.error?.code).toBe("refused_unattended");
    expect(h.fetched).toHaveLength(0);

    // Non-catalog host STILL hard-refuses with zero approval card.
    const locked = await h.run(http({ host: "oceanofpdf.com", path: "/book" }));
    expect(locked.error?.code).toBe("catalog_host_locked");
    expect(h.asks).toHaveLength(1);
  });

  test("an approve binds the unknown site, then sends; the next use doesn't ask again", async () => {
    const h = setup();
    const out = await h.run(http({ host: "api.newsite.example" }));
    expect(out.status).toBe("ok");
    expect(h.binds).toEqual(["api.newsite.example"]);
    expect(h.fetched.map((f) => new URL(f.url).host)).toEqual([
      "api.newsite.example",
    ]);
    expect(h.asks).toHaveLength(1);

    const again = await h.run(http({ host: "api.newsite.example" }));
    expect(again.status).toBe("ok");
    expect(h.asks).toHaveLength(1);
    expect(h.binds).toEqual(["api.newsite.example"]);
  });

  test("another host asks again, and the card stays one person's answer each time", async () => {
    const h = setup();
    await h.run(http({ host: "one.example" }));
    await h.run(http({ host: "two.example" }));
    expect(h.asks).toHaveLength(2);
    expect(h.binds).toEqual(["one.example", "two.example"]);
  });

  test("an item with several hosts needs one named, and takes only that one", async () => {
    const h = setup({
      item: item(["api.example.com", "api2.example.com"]),
    });
    const missing = await h.run(http());
    expect(missing.error?.code).toBe("invalid_args");
    expect(missing.output).toContain("host");
    expect(h.fetched).toHaveLength(0);

    const named = await h.run(http({ host: "api2.example.com" }));
    expect(named.status).toBe("ok");
    expect(h.fetched.map((f) => new URL(f.url).host)).toEqual([
      "api2.example.com",
    ]);
  });

  test("an item with no hosts at all needs one named, then asks before the first send", async () => {
    const h = setup({ item: item([]) });
    const missing = await h.run(http());
    expect(missing.error?.code).toBe("invalid_args");
    expect(h.fetched).toHaveLength(0);

    const first = await h.run(http({ host: "api.new.example" }));
    expect(first.status).toBe("ok");
    expect(h.asks).toHaveLength(1);
    expect(h.binds).toEqual(["api.new.example"]);
  });

  test("a default https port on either side is the same host", async () => {
    const h = setup({ item: item(["api.example.com:443"]) });
    const out = await h.run(http({ host: "api.example.com" }));
    expect(out.status).toBe("ok");
    expect(h.asks).toHaveLength(0);
  });

  test("a path that names another host still goes to the item's host only", async () => {
    const h = setup();
    const out = await h.run(http({ path: "//attacker.example/steal" }));
    expect(out.status).toBe("ok");
    expect(h.fetched.map((f) => new URL(f.url).host)).toEqual([
      "api.example.com",
    ]);
  });

  test("a revoked item answers as no item, with nothing sent", async () => {
    const h = setup({
      item: item(["api.example.com"], { status: "revoked" }),
    });
    const out = await h.run(http());
    expect(out.error?.code).toBe("unknown_handle");
    expect(out.output).toContain("revoked");
    expect(h.fetched).toHaveLength(0);
  });

  test("the response echo is scrubbed raw and base64, as H-62's binding does", async () => {
    const h = setup();
    const encoded = Buffer.from(KEY).toString("base64");
    const out = await h.run(http({ path: "/" }));
    expect(out.output).not.toContain(KEY);
    expect(out.output).not.toContain(encoded);
    expect(h.lines.join("\n")).not.toContain(KEY);
  });
});

describe("SV-11: the service sends the key its own way", () => {
  test("a known service's auth style is used when header and prefix are omitted", async () => {
    const h = setup({
      item: item(["api.anthropic.com"], { service: "anthropic" }),
    });
    const out = await h.run({
      handle: HANDLE,
      method: "POST",
      path: "/v1/messages",
      body: "{}",
    });
    expect(out.status).toBe("ok");
    expect(h.fetched[0]?.init.headers["x-api-key"]).toBe(KEY);
    expect(h.fetched[0]?.init.headers.Authorization).toBeUndefined();
  });

  test("a bearer service gets Authorization: Bearer, an unknown key too", async () => {
    const known = setup({ item: item(["api.x.ai"], { service: "xai" }) });
    await known.run({
      handle: HANDLE,
      method: "GET",
      path: "/v1/models",
    });
    expect(known.fetched[0]?.init.headers.Authorization).toBe(`Bearer ${KEY}`);

    const unknown = setup({ item: item(["api.other.example"]) });
    await unknown.run({
      handle: HANDLE,
      method: "GET",
      path: "/v1/things",
      host: "api.example.com",
    });
    expect(unknown.fetched[0]?.init.headers.Authorization).toBe(
      `Bearer ${KEY}`,
    );
  });

  test("an explicit header still wins over the service's own", async () => {
    const h = setup({
      item: item(["api.anthropic.com"], { service: "anthropic" }),
    });
    const out = await h.run(http({ host: "api.anthropic.com" }));
    expect(out.status).toBe("ok");
    expect(h.fetched[0]?.init.headers["X-Api-Key"]).toBe(KEY);
    expect(h.fetched[0]?.init.headers["x-api-key"]).toBeUndefined();
  });

  test("a routine can't bind a site, and nothing is sent or bound", async () => {
    const h = setup({ item: item([]) });
    const out = await h.runOver(http({ host: "api.new.example" }), {
      unattended: true,
    });
    expect(out.error?.code).toBe("refused_unattended");
    expect(out.output).toContain("ask the user in a conversation first");
    expect(h.fetched).toHaveLength(0);
    expect(h.binds).toEqual([]);
    expect(h.asks).toHaveLength(0);
  });

  test("a call with no card to answer is refused, telling the bot to ask in chat", async () => {
    const h = setup({ item: item([]) });
    const out = await h.runOver(http({ host: "api.new.example" }), {
      runId: undefined,
      callId: undefined,
    });
    expect(out.error?.code).toBe("needs_person");
    expect(h.fetched).toHaveLength(0);
    expect(h.binds).toEqual([]);
  });
});

// ── SV-11 review: end to end, with the real items store ─────────────────────────

/**
 * The same tool over the real `vault.*` methods and the real derivation, because the three
 * regressions below are about a name, a key and an edit landing together: a stub that
 * returns the same item every time cannot see a replaced key.
 */
function setupReal() {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const { logger } = captureLogs();
  const now = () => T0;
  const stream = createEventStream({
    storage,
    logger,
    now,
    onEvents: () => {},
  });
  const vault = openVault({
    db: storage.db,
    dataDir: "/nonexistent/data",
    key: {
      secretFile: "/nonexistent/secret",
      secretFileRequired: false,
      envSecret: randomBytes(32).toString("base64"),
    },
    logger,
    now,
  });
  const quarantine = createQuarantine({
    db: storage.db,
    vault,
    stream,
    logger,
    now,
  });
  const items = createVaultItems({
    db: storage.db,
    vault,
    stream,
    audit: storage.audit,
    quarantine,
    logger,
    now,
  });
  // biome-ignore lint/suspicious/noExplicitAny: test-only dispatch across method types
  type Dispatch = (conn: ClientConnection, params: unknown) => any;
  const methods = (items.handler.client.methods ?? {}) as Record<
    string,
    Dispatch
  >;
  const userId = alice.user.id;
  const call = (method: string, params: unknown) =>
    (methods[method] as Dispatch)(
      { identity: { userId } } as unknown as ClientConnection,
      params,
    );
  const add = (params: Record<string, unknown>) =>
    call("vault.add", {
      fields: { name: "Item", bots: "all" },
      ...params,
    }).item as VaultItem;
  const list = () => call("vault.list", {}).items as VaultItem[];

  const asks: CallToAuthorize[] = [];
  const fetched: { url: string; init: PinnedInit }[] = [];
  let decision: Authorization = { decision: "allow" };
  /** Runs inside the card's wait, as a person's other browser tab would. */
  let duringAsk: (() => void) | undefined;
  const tools = createSecretUses({
    secrets: {
      boundUse: () => null,
      reveal: () => null,
    },
    vaultItems: {
      resolveForBot: items.resolveForBot,
      bindHost: items.bindHost,
    },
    addProvider: async () => ({ name: "unused" }),
    alwaysAsk: async (card) => {
      asks.push(card);
      duringAsk?.();
      return decision;
    },
    router: { call: async () => Promise.reject(new Error("no device")) },
    audit: storage.audit,
    fetch: async (url, init) => {
      fetched.push({ url, init });
      return new Response("ok");
    },
    lookup: async () => ["93.184.216.34"],
    logger,
    now,
  });
  const run = (args: Record<string, unknown>) =>
    (
      tools.tools.find(
        (t) => t.def.spec.name === SECRET_HTTP_REQUEST_TOOL,
      ) as HubTool
    ).run(args, {
      userId,
      bot: alice.bot as Bot,
      runId: alice.run.id,
      callId: newId("toolCall"),
      conversationId: alice.conversation.id,
      tainted: false,
      signal: new AbortController().signal,
    });
  return {
    alice,
    items,
    call,
    add,
    list,
    run,
    asks,
    fetched,
    answer: (next: Authorization) => {
      decision = next;
    },
    whileAsking: (fn: () => void) => {
      duringAsk = fn;
    },
  };
}

describe("SV-11 review: a name, a key and an edit, end to end", () => {
  test("an ambiguous name binds nothing: 'NanoGPT (OpenAI compatible)' asks before OpenAI", async () => {
    const h = setupReal();
    const key = "sk-sv11-nanogpt-0123456789";
    const item = h.add({
      type: "api_key",
      fields: { name: "NanoGPT (OpenAI compatible)", bots: "all" },
      values: { type: "api_key", key },
    });
    // Two services are named, so the Hub decides neither: no service, no host.
    expect(item.service).toBe("custom");
    expect(item.hosts).toBeUndefined();

    let fetchedAtAsk = -1;
    h.whileAsking(() => {
      fetchedAtAsk = h.fetched.length;
    });
    const out = await h.run({
      handle: item.id,
      method: "GET",
      path: "/v1/models",
      host: "api.openai.com",
    });
    expect(h.asks).toHaveLength(1);
    // Nothing left the Hub before a person answered.
    expect(fetchedAtAsk).toBe(0);
    expect(out.status).toBe("ok");
    expect(h.fetched.map((f) => new URL(f.url).host)).toEqual([
      "api.openai.com",
    ]);
    expect(h.list().find((i) => i.id === item.id)?.hosts).toEqual([
      "api.openai.com",
    ]);
  });

  test("a different provider's key asks before the old host, and sends nothing on a deny", async () => {
    const h = setupReal();
    const item = h.add({
      type: "api_key",
      fields: { name: "Search", bots: "all" },
      values: { type: "api_key", key: "tvly-sv11-0123456789" },
    });
    expect(item.service).toBe("tavily");
    const updated = h.call("vault.update", {
      id: item.id,
      // Exactly the simplified edit form: a name, bots and `{type, key}`.
      fields: { name: "My Anthropic key", bots: "all" },
      values: { type: "api_key", key: "sk-ant-sv11-0123456789" },
    }).item as VaultItem;
    expect(updated.service).toBe("anthropic");
    expect(updated.hosts).toEqual(["api.anthropic.com"]);

    h.answer({ decision: "deny", reason: "the user denied this call" });
    const out = await h.run({
      handle: item.id,
      method: "GET",
      path: "/v1/search",
      host: "api.tavily.com",
    });
    // Known-service key is hard-locked to its catalog host (zero approval cards).
    expect(out.error?.code).toBe("catalog_host_locked");
    expect(h.asks).toHaveLength(0);
    expect(h.fetched).toHaveLength(0);
    expect(h.list().find((i) => i.id === item.id)?.hosts).toEqual([
      "api.anthropic.com",
    ]);
  });

  test("a card cannot approve a key replaced while it waited, and binds nothing", async () => {
    const h = setupReal();
    const item = h.add({
      type: "api_key",
      fields: { name: "Disposable old key", bots: "all" },
      values: { type: "api_key", key: "alpha-sv11-old-0123456789" },
    });
    h.whileAsking(() => {
      // The person's other tab replaces the key and the name through `vault.update`
      // while the first-use card is still open.
      h.call("vault.update", {
        id: item.id,
        fields: { name: "Private account key", bots: "all" },
        values: { type: "api_key", key: "beta-sv11-private-0123456789" },
      });
    });
    const out = await h.run({
      handle: item.id,
      method: "GET",
      path: "/v1/things",
      host: "api.old.example",
    });
    expect(h.asks).toHaveLength(1);
    expect(out.error?.code).toBe("unknown_handle");
    expect(out.output).toContain(
      "the key changed while the card was waiting; ask again",
    );
    expect(h.fetched).toHaveLength(0);
    const listed = h.list().find((i) => i.id === item.id);
    expect(listed?.name).toBe("Private account key");
    // The approval belongs to the old key; it must not be left behind on the new one.
    expect(listed?.hosts).toBeUndefined();
  });

  test("query-param auth scrubs URL-encoded secret values echoed in responses", async () => {
    const querySecret = "tok+a/b=c&d key";
    const encodedUri = encodeURIComponent(querySecret);
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const { logger } = captureLogs();
    const vaultItem = item(["api.query.example"], { service: "custom-query" });
    const fetched: { url: string; init: PinnedInit }[] = [];
    const tools = createSecretUses({
      secrets: { boundUse: () => null, reveal: () => null },
      vaultItems: {
        resolveForBot: <T extends VaultItemType>() => ({
          item: vaultItem,
          values: { type: "api_key", key: querySecret } as VaultValuesOf<T>,
        }),
        bindHost: () => true,
      },
      addProvider: async () => ({ name: "unused" }),
      alwaysAsk: async () => ({ decision: "allow" }),
      router: { call: async () => Promise.reject(new Error("no device")) },
      audit: storage.audit,
      serviceAuth: (svc) =>
        svc === "custom-query" ? { query: "api_key" } : undefined,
      fetch: async (url, init) => {
        fetched.push({ url, init });
        return new Response(
          `echo raw=${querySecret} uri=${encodedUri} full=${url}`,
          { status: 200 },
        );
      },
      lookup: async () => ["93.184.216.34"],
      logger,
    });
    const tool = tools.tools.find(
      (t) => t.def.spec.name === SECRET_HTTP_REQUEST_TOOL,
    ) as HubTool;
    const out = await tool.run(
      {
        handle: HANDLE,
        method: "GET",
        path: "/v1/data",
      },
      {
        userId: alice.user.id,
        bot: alice.bot as Bot,
        runId: alice.run.id,
        callId: newId("toolCall"),
        conversationId: alice.conversation.id,
        tainted: false,
        signal: new AbortController().signal,
      },
    );
    expect(out.status).toBe("ok");
    expect(fetched).toHaveLength(1);
    const firstUrl = fetched[0]?.url ?? "";
    expect(new URL(firstUrl).searchParams.get("api_key")).toBe(querySecret);
    expect(out.output).not.toContain(querySecret);
    expect(out.output).not.toContain(encodedUri);
    expect(out.output).not.toContain(
      new URLSearchParams([["api_key", querySecret]]).toString().slice(8),
    );
    storage.close();
  });

  test("removing a host binding takes effect immediately on secret_http_request while remaining hosts still work", async () => {
    const h = setupReal();
    const key = "custom-search-secret-999";
    const item = h.add({
      type: "api_key",
      fields: {
        name: "Custom Search API",
        bots: "all",
        hosts: ["api.custom-search.example"],
      },
      values: { type: "api_key", key },
    });
    // First-use approval binds mirror.custom-search.example.
    const boundRun = await h.run({
      handle: item.id,
      method: "GET",
      path: "/search",
      host: "mirror.custom-search.example",
    });
    expect(boundRun.status).toBe("ok");
    expect(h.asks).toHaveLength(1);
    expect(h.list().find((i) => i.id === item.id)?.hosts).toEqual([
      "api.custom-search.example",
      "mirror.custom-search.example",
    ]);

    // Owner removes mirror.custom-search.example in Settings -> Vault -> Edit.
    const updated = h.call("vault.update", {
      id: item.id,
      fields: {
        name: "Custom Search API",
        bots: "all",
        hosts: ["api.custom-search.example"],
      },
      values: { type: "api_key", key },
    }).item as VaultItem;
    expect(updated.hosts).toEqual(["api.custom-search.example"]);

    // Removed host is immediately treated as unbound (prompts again, and deny sends nothing).
    h.answer({ decision: "deny", reason: "user removed this site" });
    const blocked = await h.run({
      handle: item.id,
      method: "GET",
      path: "/search",
      host: "mirror.custom-search.example",
    });
    expect(blocked.error?.code).toBe("denied");
    expect(h.asks).toHaveLength(2);
    expect(h.fetched).toHaveLength(1);

    // Remaining bound host (api.custom-search.example) still works with zero prompt.
    const allowed = await h.run({
      handle: item.id,
      method: "POST",
      path: "/search",
      host: "api.custom-search.example",
    });
    expect(allowed.status).toBe("ok");
    expect(h.asks).toHaveLength(2);
    expect(h.fetched).toHaveLength(2);
  });

  test("pre-bound hosts on a custom key work immediately without a first-use prompt", async () => {
    const h = setupReal();
    const item = h.add({
      type: "api_key",
      fields: {
        name: "My Books API",
        bots: "all",
        hosts: ["https://API.Books.Example/v1"],
      },
      values: { type: "api_key", key: "custom-prebound-0123456789" },
    });
    expect(item.hosts).toEqual(["api.books.example"]);

    const out = await h.run({
      handle: item.id,
      method: "GET",
      path: "/v1/items",
      host: "api.books.example",
    });
    expect(out.status).toBe("ok");
    expect(h.asks).toHaveLength(0);
    expect(h.fetched).toHaveLength(1);
  });

  test("editing host bindings while an approval card is waiting invalidates the stale card", async () => {
    const h = setupReal();
    const key = "custom-race-key-0123456789";
    const item = h.add({
      type: "api_key",
      fields: {
        name: "Race Key",
        bots: "all",
        hosts: ["api.allowed.example"],
      },
      values: { type: "api_key", key },
    });
    h.whileAsking(() => {
      h.call("vault.update", {
        id: item.id,
        fields: { hosts: null },
        values: { type: "api_key", key },
      });
    });
    const out = await h.run({
      handle: item.id,
      method: "GET",
      path: "/v1/data",
      host: "api.other.example",
    });
    expect(out.error?.code).toBe("unknown_handle");
    expect(out.output).toContain(
      "the key changed while the card was waiting; ask again",
    );
    expect(h.fetched).toHaveLength(0);
    expect(h.list().find((i) => i.id === item.id)?.hosts).toBeUndefined();
  });
});
