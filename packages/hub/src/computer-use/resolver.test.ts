import { expect, test } from "bun:test";
import type {
  Bot,
  BotBrain,
  Provider,
  ProviderId,
  UserId,
} from "@bokybot/protocol";
import { BOOTSTRAP_USER_ID } from "../auth.ts";
import type { LlmProvider } from "../providers/index.ts";
import { createComputerUseResolver } from "./resolver.ts";

const fakeLlm = (tag: string): LlmProvider => ({
  async *stream() {
    yield { type: "text", text: tag };
    yield { type: "done", reason: "stop" };
  },
});

test("resolves Hub-wide computer_use_brain singleton against BOOTSTRAP_USER_ID for shared owner bots", () => {
  const memberId = "usr_member" as UserId;
  const providerId = "prv_or" as ProviderId;
  const openRouterProvider = {
    id: providerId,
    userId: BOOTSTRAP_USER_ID,
    name: "OpenRouter",
    kind: "openai_compat",
    baseUrl: "https://openrouter.ai/api/v1",
    models: ["~typesafe/jev-latest"],
    enabled: true,
  } as unknown as Provider;

  const lookedUpUsers: UserId[] = [];
  const resolver = createComputerUseResolver({
    storage: {
      providers: {
        getUsable: (uid: UserId, pid: ProviderId) => {
          lookedUpUsers.push(uid);
          return uid === BOOTSTRAP_USER_ID && pid === providerId
            ? openRouterProvider
            : null;
        },
      } as never,
      runtimeSettings: {
        computerUseBrainRef: (): BotBrain => ({
          kind: "api",
          providerId,
          model: "~typesafe/jev-latest",
        }),
      } as never,
    },
    capabilityFetch: () => async () => new Response("{}", { status: 200 }),
  });

  // Member using an owner-shared bot resolves against BOOTSTRAP_USER_ID.
  const sharedOwnerBot = {
    id: "bot_shared",
    userId: BOOTSTRAP_USER_ID,
  } as unknown as Bot;
  const backend = resolver.resolve(memberId, sharedOwnerBot);
  expect(backend?.kind).toBe("decisions");
  expect(backend?.fromDedicatedSlot).toBe(true);
  expect(lookedUpUsers).toEqual([BOOTSTRAP_USER_ID]);

  // Member's own private bot does NOT use owner's dedicated singleton.
  const memberPrivateBot = {
    id: "bot_member",
    userId: memberId,
  } as unknown as Bot;
  expect(resolver.resolve(memberId, memberPrivateBot)).toBeNull();
});

test("resolves dedicated harness Computer Use brain and falls back to harness-backed bot main brain", () => {
  let configured: BotBrain | null = {
    kind: "harness",
    runtimeId: "codex",
    accountId: "default",
  };
  const harnessCalls: BotBrain[] = [];
  const resolver = createComputerUseResolver({
    storage: {
      providers: { getUsable: () => null } as never,
      runtimeSettings: {
        computerUseBrainRef: () => configured,
      } as never,
    },
    capabilityFetch: () => async () => new Response("{}", { status: 200 }),
    resolveHarnessBrain: (brain) => {
      harnessCalls.push(brain);
      if (brain.kind !== "harness") return null;
      return {
        model: brain.runtimeId === "codex" ? "gpt-5.6-luna" : "sonnet",
        llm: fakeLlm(brain.runtimeId),
        providerId: `harness:${brain.runtimeId}:${brain.accountId ?? "default"}`,
      };
    },
    fallbackMainModel: () => null,
  });

  const ownerBot = {
    id: "bot_owner",
    userId: BOOTSTRAP_USER_ID,
    brain: { kind: "harness", runtimeId: "claude-code", accountId: "a-work" },
  } as unknown as Bot;

  // Dedicated harness slot resolves cleanly.
  const dedicated = resolver.resolve(BOOTSTRAP_USER_ID, ownerBot);
  expect(dedicated?.kind).toBe("vision_llm");
  expect(dedicated?.fromDedicatedSlot).toBe(true);
  expect(dedicated?.providerId).toBe("harness:codex:default");

  // When dedicated slot is unset (Automatic), harness-backed bot falls back to its own harness brain.
  configured = null;
  const fallback = resolver.resolve(BOOTSTRAP_USER_ID, ownerBot);
  expect(fallback?.kind).toBe("vision_llm");
  expect(fallback?.fromDedicatedSlot).toBe(false);
  expect(fallback?.providerId).toBe("harness:claude-code:a-work");
  expect(harnessCalls).toHaveLength(2);
});

test("resolves Google Gemini API models/gemini-decision-2 to DecisionsClient instead of vision_llm", async () => {
  const providerId = "prv_google" as ProviderId;
  const googleProvider = {
    id: providerId,
    userId: BOOTSTRAP_USER_ID,
    name: "Google Gemini API",
    kind: "openai-compatible",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    models: ["models/gemini-decision-2", "models/gemini-2.5-flash"],
    enabled: true,
  } as unknown as Provider;

  let fetchedUrl = "";
  const resolver = createComputerUseResolver({
    storage: {
      providers: {
        getUsable: (_uid: UserId, pid: ProviderId) =>
          pid === providerId ? googleProvider : null,
      } as never,
      runtimeSettings: {
        computerUseBrainRef: (): BotBrain => ({
          kind: "api",
          providerId,
          model: "models/gemini-decision-2",
        }),
      } as never,
    },
    capabilityFetch: () => async (url) => {
      fetchedUrl = url;
      return new Response(
        JSON.stringify({ answers: { ok: { type: "noul", noul: 0.9 } } }),
        { status: 200 },
      );
    },
    resolveApiModel: () => {
      throw new Error(
        "should not fall back to vision_llm for gemini-decision-2",
      );
    },
  });

  const ownerBot = {
    id: "bot_chuck",
    userId: BOOTSTRAP_USER_ID,
  } as unknown as Bot;
  const backend = resolver.resolve(BOOTSTRAP_USER_ID, ownerBot);
  expect(backend?.kind).toBe("decisions");
  if (backend?.kind === "decisions") {
    const out = await backend.client.decide({
      model: backend.model,
      contextText: "check",
      questions: { ok: { type: "noul", instructions: "ok?" } },
    });
    expect(fetchedUrl).toBe(
      "https://generativelanguage.googleapis.com/v1beta/decisions",
    );
    expect(out.ok).toEqual({ type: "noul", noul: 0.9 });
  }
});
