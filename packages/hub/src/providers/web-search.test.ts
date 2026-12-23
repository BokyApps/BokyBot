import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Bot,
  type BotBrain,
  newId,
  type RuntimeId,
} from "@bokybot/protocol";
import { mockLlm } from "@bokybot/protocol/testing";
import { testConfig } from "../../testing/testing.ts";
import { ensureDefaultBot } from "../agent/prompt.ts";
import { assembleHub } from "../assemble.ts";
import { BOOTSTRAP_USER_ID } from "../auth.ts";
import { FREE_WEB_SEARCH_BUILTIN_ID } from "../capabilities/sources.ts";
import { silentLogger } from "../log.ts";
import type { RuntimeAdapter, RuntimeRegistry } from "../runtimes/types.ts";
import {
  resolveBotNativeWebSearch,
  shouldUseHubWebSearch,
} from "./web-search.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function stubRegistry(
  map: Partial<Record<RuntimeId, boolean>>,
): Pick<RuntimeRegistry, "get"> {
  return {
    get(id) {
      if (!(id in map)) return undefined;
      return {
        id,
        nativeWebSearch: map[id],
      } as RuntimeAdapter;
    },
  };
}

describe("resolveBotNativeWebSearch & shouldUseHubWebSearch", () => {
  const registry = stubRegistry({
    antigravity: true,
    "claude-code": true,
    codex: true,
    grok: true,
    commandcode: false,
    opencode: false,
  });

  test("native-capable harnesses use built-in search directly by default (zero Hub fallback)", () => {
    for (const runtimeId of [
      "antigravity",
      "claude-code",
      "codex",
      "grok",
    ] as const) {
      const bot: Pick<Bot, "brain" | "capabilities"> = {
        brain: { kind: "harness", runtimeId, accountId: "default" },
      };
      expect(resolveBotNativeWebSearch(bot, registry)).toEqual({
        supported: true,
        source: "runtime",
        runtimeId,
      });
      expect(
        shouldUseHubWebSearch({
          bot,
          runtimes: registry,
          hubOverrideNative: false,
        }),
      ).toBe(false);
    }
  });

  test("non-search harnesses and all API brains receive Hub web_search fallback automatically", () => {
    const nonSearchBrains: Array<BotBrain | undefined> = [
      undefined,
      { kind: "api" },
      { kind: "api", providerId: newId("provider"), model: "gpt-4o" },
      { kind: "harness", runtimeId: "commandcode", accountId: "default" },
      { kind: "harness", runtimeId: "opencode", accountId: "default" },
    ];
    for (const brain of nonSearchBrains) {
      const bot: Pick<Bot, "brain" | "capabilities"> = {
        ...(brain ? { brain } : {}),
      };
      expect(resolveBotNativeWebSearch(bot, registry).supported).toBe(false);
      expect(
        shouldUseHubWebSearch({
          bot,
          runtimes: registry,
          hubOverrideNative: false,
        }),
      ).toBe(true);
    }
  });

  test("explicit Hub override toggle or per-bot capability override routes native harnesses through Hub web_search", () => {
    const agyBot: Pick<Bot, "brain" | "capabilities"> = {
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
      },
    };
    expect(
      shouldUseHubWebSearch({
        bot: agyBot,
        runtimes: registry,
        hubOverrideNative: true,
      }),
    ).toBe(true);

    const perBotOverride: Pick<Bot, "brain" | "capabilities"> = {
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
      },
      capabilities: {
        web_search: {
          source: { kind: "builtin", builtinId: FREE_WEB_SEARCH_BUILTIN_ID },
          model: "default",
        },
      },
    };
    expect(
      shouldUseHubWebSearch({
        bot: perBotOverride,
        runtimes: registry,
        hubOverrideNative: false,
      }),
    ).toBe(true);
  });

  test("Backup Brain failover from native-search harness to non-search API brain switches seamlessly to Hub web_search", () => {
    const primaryBot: Pick<Bot, "brain" | "capabilities"> = {
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
      },
    };
    const failoverBot: Pick<Bot, "brain" | "capabilities"> = {
      brain: {
        kind: "api",
        providerId: newId("provider"),
        model: "claude-3-7",
      },
    };
    expect(
      shouldUseHubWebSearch({
        bot: primaryBot,
        runtimes: registry,
        hubOverrideNative: false,
      }),
    ).toBe(false);
    expect(
      shouldUseHubWebSearch({
        bot: failoverBot,
        runtimes: registry,
        hubOverrideNative: false,
      }),
    ).toBe(true);
  });
});

describe("assembled Hub native-first web search routing & migration safety", () => {
  async function setupHub() {
    const dataDir = mkdtempSync(join(tmpdir(), "native-web-search-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const freeQueries: string[] = [];
    const llm = new mockLlm.MockLlm([
      mockLlm.reply({ text: "ok" }),
      mockLlm.reply({ text: "ok" }),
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
              title: "Free Result",
              url: "https://example.com/free",
              snippet: "Zero API key snippet.",
            },
          ];
        },
      },
    });
    cleanups.push(() => hub.close());
    const bot = ensureDefaultBot(hub.storage, BOOTSTRAP_USER_ID);
    if (!bot) throw new Error("no default bot");
    return { hub, bot, llm, freeQueries };
  }

  test("existing Grok web_search selection does NOT hijack Antigravity/Claude/Codex/Grok harnesses when override is OFF", async () => {
    const { hub, bot } = await setupHub();
    // Simulate a pre-upgrade Hub whose Grok subscription was previously saved as web_search.
    hub.storage.db
      .query(
        "INSERT INTO capability_settings (user_id, selections) VALUES (?, ?)",
      )
      .run(
        BOOTSTRAP_USER_ID,
        JSON.stringify({
          web_search: {
            source: { kind: "brain", brainId: "harness:grok:default" },
            model: "default",
          },
          x_search: {
            source: { kind: "brain", brainId: "harness:grok:default" },
            model: "default",
          },
        }),
      );

    expect(hub.capabilities.webSearchOverrideNative()).toBe(false);

    const agyBot: Bot = {
      ...bot,
      tools: ["web_search", "x_search"],
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
      },
    };
    const claudeBot: Bot = {
      ...bot,
      tools: ["web_search"],
      brain: {
        kind: "harness",
        runtimeId: "claude-code",
        accountId: "default",
      },
    };
    const codexBot: Bot = {
      ...bot,
      tools: ["web_search"],
      brain: { kind: "harness", runtimeId: "codex", accountId: "default" },
    };
    const cmdCodeBot: Bot = {
      ...bot,
      tools: ["web_search"],
      brain: {
        kind: "harness",
        runtimeId: "commandcode",
        accountId: "default",
      },
    };

    // Context for Antigravity must NOT advertise Grok for web_search, while keeping x_search distinct.
    const agyCtx = hub.capabilities.context(agyBot);
    expect(agyCtx).toContain("web_search: built-in native web search");
    expect(agyCtx).not.toContain("web_search: Grok");
    expect(agyCtx).toContain("x_search: Grok");

    // Hub web_search tool is suppressed for Antigravity/Claude/Codex, but still offered to Command Code & API bots.
    const webTool = hub.capabilityTools.find(
      (t) => t.def.spec.name === "web_search",
    );
    const xTool = hub.capabilityTools.find(
      (t) => t.def.spec.name === "x_search",
    );
    expect(webTool?.offeredTo?.(BOOTSTRAP_USER_ID, agyBot)).toBe(false);
    expect(webTool?.offeredTo?.(BOOTSTRAP_USER_ID, claudeBot)).toBe(false);
    expect(webTool?.offeredTo?.(BOOTSTRAP_USER_ID, codexBot)).toBe(false);
    expect(webTool?.offeredTo?.(BOOTSTRAP_USER_ID, cmdCodeBot)).toBe(true);
    expect(
      webTool?.offeredTo?.(BOOTSTRAP_USER_ID, {
        ...bot,
        brain: { kind: "api" },
      }),
    ).toBe(true);
    // x_search stays distinct and offered even on Antigravity.
    expect(xTool?.offeredTo?.(BOOTSTRAP_USER_ID, agyBot)).toBe(true);

    // Turning the explicit Hub override toggle ON re-enables Hub web_search for Antigravity.
    hub.capabilities.setWebSearchOverrideNative(true);
    expect(hub.capabilities.webSearchOverrideNative()).toBe(true);
    expect(webTool?.offeredTo?.(BOOTSTRAP_USER_ID, agyBot)).toBe(true);
    expect(hub.capabilities.context(agyBot)).toContain("web_search: Grok");
  });

  test("capability.list exposes Built-in Free web search and webSearchOverrideNative=false by default", async () => {
    const { hub } = await setupHub();
    const listMethod =
      hub.capabilities.handler.client?.methods?.["capability.list"];
    const setOverrideMethod =
      hub.capabilities.handler.client?.methods?.[
        "capability.webSearchOverride.set"
      ];
    if (!listMethod || !setOverrideMethod) {
      throw new Error("missing capability methods");
    }
    const fakeConn = {
      identity: { userId: BOOTSTRAP_USER_ID },
    } as never;

    const listed = (await listMethod(fakeConn, {})) as {
      webSearchOverrideNative?: boolean;
      sourceOffers?: Array<{
        slot: string;
        source?: { kind: string; builtinId?: string };
        label?: string;
      }>;
    };
    expect(listed.webSearchOverrideNative).toBe(false);
    expect(
      listed.sourceOffers?.some(
        (o) =>
          o.slot === "web_search" &&
          o.source?.kind === "builtin" &&
          o.source.builtinId === FREE_WEB_SEARCH_BUILTIN_ID,
      ),
    ).toBe(true);

    const toggled = (await setOverrideMethod(fakeConn, {
      overrideNative: true,
    })) as { webSearchOverrideNative: boolean };
    expect(toggled.webSearchOverrideNative).toBe(true);

    const listedAfter = (await listMethod(fakeConn, {})) as {
      webSearchOverrideNative?: boolean;
    };
    expect(listedAfter.webSearchOverrideNative).toBe(true);
  });

  test("stale Hub-level web_search selection falls back cleanly to free search for API bots and never exposes owner config to members", async () => {
    const { hub, bot, freeQueries } = await setupHub();
    // Simulate a deleted/broken Hub-level provider in capability_settings.
    hub.storage.db
      .query(
        "INSERT INTO capability_settings (user_id, selections) VALUES (?, ?)",
      )
      .run(
        BOOTSTRAP_USER_ID,
        JSON.stringify({
          web_search: { providerId: newId("provider"), model: "deleted" },
        }),
      );
    const apiBot: Bot = { ...bot, brain: { kind: "api" } };
    const webTool = hub.capabilityTools.find(
      (t) => t.def.spec.name === "web_search",
    );
    expect(webTool?.offeredTo?.(BOOTSTRAP_USER_ID, apiBot)).toBe(true);
    expect(hub.capabilities.context(apiBot)).toContain(
      "Free web search (no API key)",
    );
    const res = await webTool?.run(
      { query: "stale hub fallback" },
      {
        userId: BOOTSTRAP_USER_ID,
        bot: apiBot,
        tainted: false,
        signal: new AbortController().signal,
      },
    );
    expect(res?.status).toBe("ok");
    expect(freeQueries).toEqual(["stale hub fallback"]);
  });
});
