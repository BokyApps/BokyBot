import { describe, expect, test } from "bun:test";
import { mockLlm } from "@bokybot/protocol/testing";
import { readConfig, smoke } from "./provider-smoke.ts";

const { MockLlm, reply } = mockLlm;

describe("provider smoke", () => {
  test("a model that calls get_time and then answers passes both turns", async () => {
    const mock = new MockLlm([
      reply({ toolCalls: [{ name: "get_time", args: {} }] }),
      reply({ text: "It is 12:00 UTC." }),
    ]);
    const lines: string[] = [];
    const ok = await smoke(mock, "mock-model", (l) => lines.push(l));

    expect(ok).toBe(true);
    expect(lines).toContain("PASS turn 1: get_time called, done: tool_calls");
    expect(lines).toContain("PASS turn 2: final answer, done: stop");
    // The tool's answer is what the second request carries back to the model.
    expect(mock.requests[0]?.tools?.map((t) => t.name)).toEqual(["get_time"]);
    expect(mock.requests[1]?.messages.at(-1)).toMatchObject({
      role: "tool",
      content: "2026-10-08T12:00:00Z",
    });
  });

  test("a model that never calls the tool fails turn 1 and turn 2 is not run", async () => {
    const mock = new MockLlm([
      reply({ text: "I cannot tell the time." }),
      reply({ text: "unused" }),
    ]);
    const lines: string[] = [];
    const ok = await smoke(mock, "mock-model", (l) => lines.push(l));

    expect(ok).toBe(false);
    expect(lines).toContain("FAIL turn 1: done: stop, expected tool_calls");
    expect(lines).toContain("FAIL turn 2: not run, turn 1 failed");
    expect(mock.requests).toHaveLength(1);
  });

  test("missing required variables are named, and no value is echoed", () => {
    const result = readConfig({ BOKY_SMOKE_API_KEY: "sk-secret-123" });

    expect(result).toEqual({
      ok: false,
      missing: ["BOKY_SMOKE_BASE_URL", "BOKY_SMOKE_MODEL"],
    });
    expect(JSON.stringify(result)).not.toContain("sk-secret");
  });

  test("the API key is optional, so a keyless Ollama config is accepted", () => {
    const result = readConfig({
      BOKY_SMOKE_BASE_URL: "http://127.0.0.1:11434/v1",
      BOKY_SMOKE_MODEL: "qwen2.5:7b",
    });

    expect(result).toEqual({
      ok: true,
      config: {
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "qwen2.5:7b",
        apiKey: undefined,
      },
    });
  });
});
