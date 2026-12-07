/**
 * OB-85: a pooled brain's model list is the proxy's for its own credential. These tests pin
 * what a pinned brain may send (never another account's prefix), what it picks when its CLI
 * decides (the newest of each family, the flagship Codex default), and that a failure is a
 * plain `null` that names no value.
 */
import { describe, expect, test } from "bun:test";
import {
  claudeDefaults,
  codexDefault,
  listedModel,
  pinnedBrainModel,
  pinnedClaudeModel,
  plainModel,
  poolModelIds,
} from "./models.ts";

const URL_ = "http://127.0.0.1:40123";
const KEY = "k".repeat(64);
const answer = (ids: string[]) =>
  new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), {
    status: 200,
  });

describe("poolModelIds", () => {
  test("lists only this account's models, as plain names", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const ids = await poolModelIds({
      url: URL_,
      accessKey: KEY,
      prefix: "c-one",
      fetch: async (url, init) => {
        seen = { url, init };
        return answer([
          "c-one/claude-opus-5-5",
          "c-two/claude-opus-5-5",
          "claude-opus-5-5",
          "c-one/claude-sonnet-5-5",
        ]);
      },
    });
    expect(ids).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
    expect(seen?.url).toBe(`${URL_}/v1/models`);
    expect(new Headers(seen?.init.headers).get("authorization")).toBe(
      `Bearer ${KEY}`,
    );
    expect(seen?.init.redirect).toBe("error");
  });

  test("refuses a non-loopback address without sending the key anywhere", async () => {
    let called = 0;
    const ids = await poolModelIds({
      url: "https://pool.example",
      accessKey: KEY,
      prefix: "c-one",
      fetch: async () => {
        called++;
        return answer([]);
      },
    });
    expect(ids).toBeNull();
    expect(called).toBe(0);
  });

  test("a failed, malformed or oversized answer is a plain null that never names the key", async () => {
    for (const fetch of [
      async () => new Response("nope", { status: 503 }),
      async () => new Response("{not json", { status: 200 }),
      async () => {
        throw new Error(`proxy said no to ${KEY}`);
      },
    ]) {
      const ids = await poolModelIds({
        url: URL_,
        accessKey: KEY,
        prefix: "c-one",
        fetch,
      });
      expect(ids).toBeNull();
    }
  });
});

describe("model names", () => {
  test("a caller's prefix never reaches the CLI; the brain's own is the only one added", () => {
    expect(pinnedBrainModel("c-one", "c-other/claude-opus-5-5")).toBe(
      "c-one/claude-opus-5-5",
    );
    expect(pinnedBrainModel("x-one", "g-other/gpt-6-sol")).toBe(
      "x-one/gpt-6-sol",
    );
    // The pool's own brain adds nothing, and still strips what a caller supplied.
    expect(pinnedBrainModel(null, "c-other/claude-opus-5-5")).toBe(
      "claude-opus-5-5",
    );
    expect(plainModel("opus[1m]")).toBe("opus[1m]");
    expect(plainModel("c-one/../../etc/passwd")).toBeNull();
    expect(plainModel("--dangerously-skip-permissions")).toBeNull();
    expect(plainModel("a/b/c")).toBeNull();
  });

  test("a picker entry is shown plain, whether it carries this prefix or another", () => {
    expect(listedModel("c-one/claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(listedModel("c-two/claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(listedModel("claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(listedModel("c-one/")).toBeNull();
  });
});

describe("defaults", () => {
  test("Claude takes the newest of each family the account serves", () => {
    expect(
      claudeDefaults([
        "claude-opus-4-1-20250805",
        "claude-opus-5",
        "claude-opus-5-5",
        "claude-sonnet-4-6",
        "claude-sonnet-5-5",
        "claude-haiku-4-5-20251001",
        "claude-haiku-5-5",
        "claude-fable-5-1",
        "claude-fable-5-2",
      ]),
    ).toEqual({
      model: "claude-sonnet-5-5",
      opus: "claude-opus-5-5",
      sonnet: "claude-sonnet-5-5",
      haiku: "claude-haiku-5-5",
      fable: "claude-fable-5-2",
    });
  });

  test("a list missing a family Claude Code reaches for is not enough to pin", () => {
    expect(claudeDefaults(["claude-sonnet-5-5", "claude-opus-5-5"])).toBeNull();
  });

  test("Codex takes the newest chat model, its flagship tier, and never an image", () => {
    expect(
      codexDefault([
        "gpt-5.6-luna",
        "gpt-6.1-terra",
        "gpt-6.1-sol",
        "gpt-image-2",
        "codex-auto-review",
      ]),
    ).toBe("gpt-6.1-sol");
    expect(codexDefault(["gpt-image-2", "codex-auto-review"])).toBeNull();
  });

  test("pinnedClaudeModel resolves aliases, suffixes, foreign prefixes, and unpinned plain names", () => {
    const defaults = {
      model: "claude-sonnet-5-5",
      opus: "claude-opus-5-5",
      sonnet: "claude-sonnet-5-5",
      haiku: "claude-haiku-5-5",
      fable: "claude-fable-5-2",
    };
    expect(pinnedClaudeModel("c-one", "opus", defaults)).toBe(
      "c-one/claude-opus-5-5",
    );
    expect(pinnedClaudeModel("c-one", "sonnet", defaults)).toBe(
      "c-one/claude-sonnet-5-5",
    );
    expect(pinnedClaudeModel("c-one", "haiku", defaults)).toBe(
      "c-one/claude-haiku-5-5",
    );
    expect(pinnedClaudeModel("c-one", "fable", defaults)).toBe(
      "c-one/claude-fable-5-2",
    );
    expect(pinnedClaudeModel("c-one", "default", defaults)).toBe(
      "c-one/claude-sonnet-5-5",
    );
    expect(pinnedClaudeModel("c-one", "best", defaults)).toBe(
      "c-one/claude-fable-5-2",
    );
    expect(
      pinnedClaudeModel("c-one", "best", {
        model: defaults.model,
        opus: defaults.opus,
        sonnet: defaults.sonnet,
        haiku: defaults.haiku,
      }),
    ).toBe("c-one/claude-opus-5-5");
    expect(pinnedClaudeModel("c-one", "opus[1m]", defaults)).toBe(
      "c-one/claude-opus-5-5[1m]",
    );
    expect(pinnedClaudeModel("c-one", "opusplan", defaults)).toBe("opusplan");
    expect(pinnedClaudeModel("c-one", "opusplan[1m]", defaults)).toBe(
      "opusplan[1m]",
    );
    expect(pinnedClaudeModel("c-one", "g-other/opus", defaults)).toBe(
      "c-one/claude-opus-5-5",
    );
    expect(pinnedClaudeModel("c-one", "c-other/opus[1m]", defaults)).toBe(
      "c-one/claude-opus-5-5[1m]",
    );
    expect(
      pinnedClaudeModel("c-one", "c-other/claude-opus-4-6", defaults),
    ).toBe("c-one/claude-opus-4-6");
    expect(() => pinnedClaudeModel("c-one", "opus", null)).toThrow(
      "model name",
    );
    expect(() =>
      pinnedClaudeModel("c-one", "fable", {
        model: defaults.model,
        opus: defaults.opus,
        sonnet: defaults.sonnet,
        haiku: defaults.haiku,
      }),
    ).toThrow("model name");
    expect(pinnedClaudeModel(null, "c-other/opus")).toBe("opus");
    expect(pinnedClaudeModel(null, "c-other/opus[1m]")).toBe("opus[1m]");
    expect(pinnedClaudeModel(null, "c-other/claude-opus-5-5")).toBe(
      "claude-opus-5-5",
    );
  });
});
