import { describe, expect, test } from "bun:test";
import { newId } from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import {
  GOOGLE_DISCONNECT_TOMBSTONE,
  isGoogleComposioToolkit,
  isGoogleMcpConnector,
  purgeGoogleComposioTraces,
  purgeGoogleMcpTraces,
} from "./google-cleanup.ts";

describe("Google Workspace detection helpers", () => {
  test("isGoogleMcpConnector identifies Google presets and Google API hosts only", () => {
    expect(isGoogleMcpConnector({ catalogueId: "google_gmail" })).toBe(true);
    expect(isGoogleMcpConnector({ catalogueId: "google_tasks" })).toBe(true);
    expect(isGoogleMcpConnector({ catalogueId: "google_colab" })).toBe(true);
    expect(
      isGoogleMcpConnector({
        catalogueId: "custom",
        host: "colaboratory.googleapis.com",
      }),
    ).toBe(true);
    expect(
      isGoogleMcpConnector({
        catalogueId: "custom",
        host: "gmailmcp.googleapis.com",
      }),
    ).toBe(true);
    expect(
      isGoogleMcpConnector({
        catalogueId: "custom",
        url: "https://custom.google.com/mcp",
      }),
    ).toBe(true);
    expect(
      isGoogleMcpConnector({ catalogueId: "bokydo", host: "todo.example.com" }),
    ).toBe(false);
    expect(
      isGoogleMcpConnector({
        catalogueId: "custom",
        host: "evil-googleapis.com",
      }),
    ).toBe(false);
  });

  test("isGoogleComposioToolkit identifies Google apps and excludes others", () => {
    for (const slug of [
      "gmail",
      "googlecalendar",
      "googledrive",
      "googledocs",
      "googlesheets",
      "googletasks",
      "youtube",
    ]) {
      expect(isGoogleComposioToolkit(slug)).toBe(true);
    }
    for (const slug of ["notion", "slack", "github", "outlook", "linear"]) {
      expect(isGoogleComposioToolkit(slug)).toBe(false);
    }
  });
});

describe("Google disconnect trace output purging", () => {
  function seedRunWithSteps(
    storage: ReturnType<typeof memoryStorage>,
    tenant: ReturnType<typeof seedTenant>,
    calls: Array<{
      tool: string;
      args?: Record<string, unknown>;
      output: string;
      withError?: boolean;
    }>,
  ) {
    const runId = newId("run");
    storage.runs.create(tenant.user.id, {
      id: runId,
      conversationId: tenant.conversation.id,
      botId: tenant.bot.id,
      status: "succeeded",
      trigger: "user",
      tainted: true,
      taintSources: ["web"],
      startedAt: T0,
    });
    let index = 0;
    for (const entry of calls) {
      const callId = newId("toolCall");
      storage.traceSteps.put(tenant.user.id, {
        id: newId("traceStep"),
        runId,
        conversationId: tenant.conversation.id,
        index: index++,
        kind: "tool_call",
        callId,
        tool: entry.tool,
        args: entry.args ?? {},
        risk: "read",
        startedAt: T0,
      });
      storage.traceSteps.put(tenant.user.id, {
        id: newId("traceStep"),
        runId,
        conversationId: tenant.conversation.id,
        index: index++,
        kind: "tool_result",
        callId,
        status: entry.withError ? "error" : "ok",
        output: entry.output,
        truncated: true,
        trust: "untrusted",
        source: "web",
        ...(entry.withError
          ? { error: { code: "mcp_failed", message: entry.output } }
          : {}),
        startedAt: T0,
      });
    }
    return runId;
  }

  test("purgeGoogleMcpTraces redacts only the target user's matching Google MCP tool results while keeping valid TraceStep JSON", () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const bob = seedTenant(storage, "bob");

    const aliceRun = seedRunWithSteps(storage, alice, [
      { tool: "mcp_ggmail_get_message", output: "Secret Gmail body 12345" },
      {
        tool: "mcp_ggmail_search_threads",
        output: "Gmail error leaked body",
        withError: true,
      },
      { tool: "mcp_bokydo_search_tasks", output: "BokyDo task stays intact" },
    ]);
    const bobRun = seedRunWithSteps(storage, bob, [
      { tool: "mcp_ggmail_get_message", output: "Bob Gmail stays intact" },
    ]);

    const redacted = purgeGoogleMcpTraces(storage.db, alice.user.id, {
      slug: "ggmail",
    });
    expect(redacted).toBe(2);

    // TraceStep deserialization stays 100% valid (no schema crash).
    const aliceSteps = storage.traceSteps.listForRun(alice.user.id, aliceRun);
    const aliceResults = aliceSteps.filter((s) => s.kind === "tool_result");
    expect(aliceResults).toHaveLength(3);
    expect(aliceResults[0]?.output).toBe(GOOGLE_DISCONNECT_TOMBSTONE);
    expect(aliceResults[0]?.truncated).toBe(false);
    expect(aliceResults[1]?.output).toBe(GOOGLE_DISCONNECT_TOMBSTONE);
    expect(aliceResults[1]?.error?.message).toBe(GOOGLE_DISCONNECT_TOMBSTONE);
    expect(aliceResults[2]?.output).toBe("BokyDo task stays intact");

    // Bob's traces are untouched (strict tenant isolation).
    const bobSteps = storage.traceSteps.listForRun(bob.user.id, bobRun);
    const bobResult = bobSteps.find((s) => s.kind === "tool_result");
    expect(bobResult?.kind === "tool_result" && bobResult.output).toBe(
      "Bob Gmail stays intact",
    );
  });

  test("purgeGoogleComposioTraces redacts both Developer mode and Consumer MCP multi-execute calls for Google apps only", () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");

    const runId = seedRunWithSteps(storage, alice, [
      {
        tool: "composio_gmail_fetch_emails",
        output: "Developer mode Gmail email content",
      },
      {
        tool: "composio_composio_multi_execute_tool",
        args: {
          tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} }],
        },
        output: "Consumer MCP Gmail email content",
      },
      {
        tool: "composio_composio_multi_execute_tool",
        args: {
          tools: [{ tool_slug: "NOTION_SEARCH_PAGES", arguments: {} }],
        },
        output: "Consumer MCP Notion content stays",
      },
      {
        tool: "composio_notion_search",
        output: "Developer mode Notion stays",
      },
    ]);

    const redacted = purgeGoogleComposioTraces(storage.db, alice.user.id, [
      "gmail",
    ]);
    expect(redacted).toBe(2);

    const results = storage.traceSteps
      .listForRun(alice.user.id, runId)
      .filter((s) => s.kind === "tool_result");
    expect(results[0]?.output).toBe(GOOGLE_DISCONNECT_TOMBSTONE);
    expect(results[1]?.output).toBe(GOOGLE_DISCONNECT_TOMBSTONE);
    expect(results[2]?.output).toBe("Consumer MCP Notion content stays");
    expect(results[3]?.output).toBe("Developer mode Notion stays");
  });
});
