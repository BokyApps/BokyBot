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

  test("omits content-type on bodyless GET/DELETE and sets it on POST/PATCH", async () => {
    const seen: { method: string; contentType: string | undefined }[] = [];
    const fetchFn: PinnedFetch = async (url, init) => {
      seen.push({
        method: init.method,
        contentType: init.headers["content-type"],
      });
      if (init.method === "GET") return Response.json({ items: [] });
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      if (url.endsWith("/tool_router/session")) {
        return Response.json({ session_id: "trs_1" }, { status: 201 });
      }
      return Response.json({ session_id: "trs_1" });
    };
    const api = createComposioApi({ fetch: fetchFn, lookup: publicLookup });
    await api.verify("ak_test_0123456789");
    await api.createSession("ak_test_0123456789", "bb_user");
    await api.patchSession("ak_test_0123456789", "trs_1", ["google_sheets"]);
    await api.deleteSession("ak_test_0123456789", "trs_1");
    expect(seen).toEqual([
      { method: "GET", contentType: undefined },
      { method: "POST", contentType: "application/json" },
      { method: "PATCH", contentType: "application/json" },
      { method: "DELETE", contentType: undefined },
    ]);
  });

  test("accepts underscore toolkit slugs and nullable or oversized descriptions", async () => {
    const longDesc = "x".repeat(25_000);
    const api = createComposioApi({
      lookup: publicLookup,
      fetch: async (url) => {
        if (url.includes("/toolkits")) {
          return Response.json({
            items: [
              {
                slug: "google_sheets",
                name: "Google Sheets",
                meta: { description: longDesc },
              },
              {
                slug: "hacker_news",
                name: "Hacker News",
                meta: { description: null },
              },
              {
                slug: "aws_s3",
                name: "AWS S3",
                meta: null,
              },
            ],
          });
        }
        return Response.json({
          items: [
            {
              slug: "GOOGLE_SHEETS_GET_VALUES",
              name: "Get values",
              description: null,
              human_description: longDesc,
              toolkit: { slug: "google_sheets" },
              is_deprecated: null,
            },
          ],
          next_cursor: null,
        });
      },
    });
    const toolkits = await api.toolkits("ak_test_0123456789", "");
    expect(toolkits.map((t) => t.slug)).toEqual([
      "google_sheets",
      "hacker_news",
      "aws_s3",
    ]);
    expect(toolkits[0]?.description?.length).toBe(300);
    expect(toolkits[1]?.description).toBeUndefined();
    expect(toolkits[2]?.description).toBeUndefined();

    const tools = await api.tools("ak_test_0123456789", "trs_1");
    expect(tools).toHaveLength(1);
    expect(tools[0]?.toolkit).toBe("google_sheets");
    expect(tools[0]?.description.length).toBe(4000);
  });

  test("captures structured errorCode and errorSlug without leaking error message", async () => {
    const api = createComposioApi({
      lookup: publicLookup,
      fetch: async () =>
        Response.json(
          {
            error: {
              message: "Invalid API key: ak_secret_leak",
              code: 801,
              slug: "APIKey_InvalidAPIKey",
              status: 401,
            },
          },
          { status: 401 },
        ),
    });
    let caught: unknown;
    try {
      await api.verify("ak_test_0123456789");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ComposioApiError);
    const err = caught as ComposioApiError;
    expect(err.kind).toBe("auth");
    expect(err.status).toBe(401);
    expect(err.errorCode).toBe(801);
    expect(err.errorSlug).toBe("APIKey_InvalidAPIKey");
    expect(err.message).not.toContain("ak_secret_leak");
  });

  test("ignores malformed or free-text error slugs on non-2xx responses", async () => {
    const api = createComposioApi({
      lookup: publicLookup,
      fetch: async () =>
        Response.json(
          {
            error: {
              code: "not-a-number",
              slug: "unauthorized secret text",
              message: "upstream verify denied",
            },
          },
          { status: 403 },
        ),
    });
    let caught: unknown;
    try {
      await api.verify("ak_test_0123456789");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ComposioApiError);
    const err = caught as ComposioApiError;
    expect(err.kind).toBe("forbidden");
    expect(err.status).toBe(403);
    expect(err.errorCode).toBeUndefined();
    expect(err.errorSlug).toBeUndefined();
  });

  test("accounts() extracts optional alias, isDefault, userInfo (object or JSON string), state, metadata, email, name, and connectedAt safely", async () => {
    const api = createComposioApi({
      lookup: publicLookup,
      fetch: async () =>
        Response.json({
          items: [
            {
              id: "ca_1",
              toolkit: { slug: "gmail", name: "Gmail" },
              status: "active",
              alias: "Personal",
              is_default: true,
              user_info: { email: "jmsarel@gmail.com", name: "Sarel" },
              connected_at: "2026-12-01T10:00:00Z",
              extra_unknown_field: { nested: [1, 2, 3] },
            },
            {
              id: "ca_2",
              toolkit: { slug: "gmail" },
              status: "ACTIVE",
              user_info: '{"email":"sarel@school.edu"}',
              state: { val: { username: "school_user" } },
              metadata: { department: "CS" },
              connected_at: 1_791_000_000_000,
            },
            {
              id: "ca_3",
              toolkit: { slug: "slack" },
              status: "INITIATED",
              user_info: "not-valid-json",
              is_default: "not-a-bool",
            },
          ],
        }),
    });

    const accounts = await api.accounts("ak_test_0123456789", "bb_user");
    expect(accounts).toEqual([
      {
        id: "ca_1",
        toolkit: "gmail",
        status: "ACTIVE",
        alias: "Personal",
        isDefault: true,
        userInfo: { email: "jmsarel@gmail.com", name: "Sarel" },
        connectedAt: Date.parse("2026-12-01T10:00:00Z"),
      },
      {
        id: "ca_2",
        toolkit: "gmail",
        status: "ACTIVE",
        userInfo: { email: "sarel@school.edu" },
        state: { val: { username: "school_user" } },
        metadata: { department: "CS" },
        connectedAt: 1_791_000_000_000,
      },
      {
        id: "ca_3",
        toolkit: "slack",
        status: "INITIATED",
      },
    ]);
  });
});
