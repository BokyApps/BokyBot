/**
 * CN-09: the REST client's small contract points that the fake Composio server can't show.
 * A delete is one: Composio may answer `204 No Content`, and the client must read that as
 * success rather than an unparseable body.
 */
import { describe, expect, test } from "bun:test";
import { ComposioApiError, createComposioApi } from "@bokybot/hub";
import type { PinnedFetch } from "../net/egress.ts";

const publicLookup = async (): Promise<string[]> => ["93.184.216.34"];

describe("CN-09: the Composio REST client", () => {
  test("a 204 from a delete is success, not an invalid answer", async () => {
    const methods: string[] = [];
    const fetchFn: PinnedFetch = async (_url, init) => {
      methods.push(init.method);
      return new Response(null, { status: 204 });
    };
    const api = createComposioApi({ fetch: fetchFn, lookup: publicLookup });
    await api.deleteSession("ak_test_0123456789", "trs_test");
    await api.deleteAccount("ak_test_0123456789", "ca_test");
    expect(methods).toEqual(["DELETE", "DELETE"]);
  });

  test("maps 401 to auth and 403 to forbidden with numeric status and never echoes body", async () => {
    const cases = [
      { status: 401, kind: "auth", body: "APIKey_InvalidAPIKey secret-leak" },
      { status: 403, kind: "forbidden", body: "Forbidden by IP allowlist" },
      { status: 429, kind: "quota", body: "rate limit details" },
      { status: 500, kind: "server", body: "internal trace" },
    ] as const;

    for (const c of cases) {
      const api = createComposioApi({
        lookup: publicLookup,
        fetch: async () =>
          Response.json({ error: { message: c.body } }, { status: c.status }),
      });
      let caught: unknown;
      try {
        await api.verify("ak_test_0123456789");
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ComposioApiError);
      const err = caught as ComposioApiError;
      expect(err.kind).toBe(c.kind);
      expect(err.status).toBe(c.status);
      expect(err.message).not.toContain(c.body);
    }
  });

  test("preserves 302 status on redirect error", async () => {
    const api = createComposioApi({
      lookup: publicLookup,
      fetch: async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://evil.example/redirect" },
        }),
    });
    let caught: unknown;
    try {
      await api.verify("ak_test_0123456789");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ComposioApiError);
    const err = caught as ComposioApiError;
    expect(err.kind).toBe("redirect");
    expect(err.status).toBe(302);
  });

  test("tools() falls back to human_description when description is absent or empty", async () => {
    const api = createComposioApi({
      lookup: publicLookup,
      fetch: async () =>
        Response.json({
          items: [
            {
              slug: "GMAIL_FETCH_EMAILS",
              name: "Fetch emails",
              description: "Primary description.",
              human_description: "Human fallback.",
              toolkit: { slug: "gmail" },
            },
            {
              slug: "GMAIL_LIST_THREADS",
              name: "List threads",
              human_description: "Fallback when description is missing.",
              toolkit: { slug: "gmail" },
            },
            {
              slug: "GMAIL_SEND_EMAIL",
              name: "Send email",
              description: "",
              human_description: "Fallback when description is empty.",
              toolkit: { slug: "gmail" },
            },
          ],
          next_cursor: null,
        }),
    });

    const tools = await api.tools("ak_test_0123456789", "trs_1");
    expect(tools.map((t) => [t.slug, t.description])).toEqual([
      ["GMAIL_FETCH_EMAILS", "Primary description."],
      ["GMAIL_LIST_THREADS", "Fallback when description is missing."],
      ["GMAIL_SEND_EMAIL", "Fallback when description is empty."],
    ]);
  });
});
