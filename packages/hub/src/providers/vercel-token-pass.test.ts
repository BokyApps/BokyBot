import { describe, expect, test } from "bun:test";
import {
  fetchVercelCredits,
  parseVercelCredits,
  VERCEL_TOKEN_PASS_PLUS_MONTHLY_GRANT_USD,
} from "./vercel-token-pass.ts";

describe("parseVercelCredits", () => {
  test("parses active $5 Token Pass with 5-hour window and exact monthly grant (window.limit * 5)", () => {
    const info = parseVercelCredits({
      balance: "95.50",
      token_pass: {
        remaining: "12.34",
        resets_at: "2026-12-01T00:00:00.000Z",
        window: {
          limit: "4.00",
          used: "1.25",
          started_at: "2026-11-15T12:00:00.000Z",
          resets_at: "2026-11-15T17:00:00.000Z",
        },
      },
      total_used: "4.50",
    });

    expect(info).not.toBeNull();
    expect(info?.hasTokenPass).toBe(true);
    expect(info?.remainingUsd).toBe(12.34);
    expect(info?.monthlyGrantUsd).toBe(20);
    expect(info?.windows).toEqual([
      {
        name: "5-hour",
        usedPercent: 31,
        resetsAt: Date.parse("2026-11-15T17:00:00.000Z"),
      },
      {
        name: "Monthly",
        usedPercent: 38,
        resetsAt: Date.parse("2026-12-01T00:00:00.000Z"),
      },
    ]);
  });

  test("handles idle 5-hour window before first request (used=0, resets_at=null)", () => {
    const info = parseVercelCredits({
      balance: "0.00",
      token_pass: {
        remaining: "20.00",
        resets_at: "2027-02-01T00:00:00.000Z",
        window: {
          limit: "4.00",
          used: "0",
          started_at: null,
          resets_at: null,
        },
      },
      total_used: "0.00",
    });

    expect(info?.hasTokenPass).toBe(true);
    expect(info?.windows).toEqual([
      { name: "5-hour", usedPercent: 0 },
      {
        name: "Monthly",
        usedPercent: 0,
        resetsAt: Date.parse("2027-02-01T00:00:00.000Z"),
      },
    ]);
  });

  test("parses Token Pass Plus (window: null) using the documented Plus monthly grant", () => {
    const info = parseVercelCredits({
      balance: "10.00",
      token_pass: {
        remaining: String(VERCEL_TOKEN_PASS_PLUS_MONTHLY_GRANT_USD * 0.6),
        resets_at: "2027-02-01T00:00:00.000Z",
        window: null,
      },
      total_used: "0.00",
    });

    expect(info?.hasTokenPass).toBe(true);
    expect(info?.window).toBeNull();
    expect(info?.windows).toEqual([
      {
        name: "Monthly",
        usedPercent: 40,
        resetsAt: Date.parse("2027-02-01T00:00:00.000Z"),
      },
    ]);
  });

  test("prefers explicit token_pass.granted when window is null or prorated", () => {
    const info = parseVercelCredits({
      balance: "5",
      total_used: "0.0005",
      token_pass: {
        granted: "5",
        remaining: "3.75",
        resets_at: "2027-02-01T08:00:00.000Z",
        window: null,
      },
    });

    expect(info?.hasTokenPass).toBe(true);
    expect(info?.monthlyGrantUsd).toBe(5);
    expect(info?.windows).toEqual([
      {
        name: "Monthly",
        usedPercent: 25,
        resetsAt: Date.parse("2027-02-01T08:00:00.000Z"),
      },
    ]);
  });

  test("reports 100% used when remaining is 0", () => {
    const info = parseVercelCredits({
      balance: "0",
      token_pass: {
        remaining: "0",
        resets_at: "2027-02-01T00:00:00.000Z",
        window: null,
      },
    });
    expect(info?.hasTokenPass).toBe(true);
    expect(info?.remainingUsd).toBe(0);
    expect(info?.windows).toEqual([
      {
        name: "Monthly",
        usedPercent: 100,
        resetsAt: Date.parse("2027-02-01T00:00:00.000Z"),
      },
    ]);
  });

  test("gracefully handles partial fields (remaining: null with active window, or both missing)", () => {
    const partial = parseVercelCredits({
      balance: "0",
      token_pass: {
        remaining: null,
        resets_at: "2027-02-01T00:00:00.000Z",
        window: {
          limit: "4.00",
          used: "2.00",
          resets_at: "2027-01-02T10:00:00.000Z",
        },
      },
    });
    expect(partial?.hasTokenPass).toBe(true);
    expect(partial?.remainingUsd).toBeNull();
    expect(partial?.windows).toEqual([
      {
        name: "5-hour",
        usedPercent: 50,
        resetsAt: Date.parse("2027-01-02T10:00:00.000Z"),
      },
    ]);

    const unreadable = parseVercelCredits({
      balance: "0",
      token_pass: {
        remaining: null,
        resets_at: null,
        window: null,
      },
    });
    expect(unreadable?.hasTokenPass).toBe(true);
    expect(unreadable?.windows).toEqual([]);
  });

  test("returns hasTokenPass=false when token_pass is null or absent", () => {
    const noPass = parseVercelCredits({
      balance: "50.00",
      token_pass: null,
      total_used: "12.00",
    });
    expect(noPass).toEqual({
      hasTokenPass: false,
      remainingUsd: null,
      monthlyGrantUsd: null,
      window: null,
      windows: [],
    });
    expect(parseVercelCredits("bad")).toBeNull();
    expect(parseVercelCredits(null)).toBeNull();
  });
});

describe("fetchVercelCredits", () => {
  test("calls /credits with Bearer key and redirect:error, rejecting non-Vercel URLs", async () => {
    await expect(
      fetchVercelCredits("https://openrouter.ai/api/v1", "secret-key"),
    ).rejects.toThrow("Vercel AI Gateway");

    const seen: {
      url: string;
      auth: string | null;
      redirect?: string | undefined;
    }[] = [];
    const info = await fetchVercelCredits(
      "https://ai-gateway.vercel.sh/v1/",
      "vck_test_secret_12345678",
      async (url, init) => {
        const headers = new Headers(init?.headers);
        seen.push({
          url: String(url),
          auth: headers.get("authorization"),
          redirect: init?.redirect,
        });
        return new Response(
          JSON.stringify({
            balance: "0",
            token_pass: {
              remaining: "15.00",
              resets_at: "2027-02-01T00:00:00.000Z",
              window: { limit: "4.00", used: "1.00", resets_at: null },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );

    expect(seen).toEqual([
      {
        url: "https://ai-gateway.vercel.sh/v1/credits",
        auth: "Bearer vck_test_secret_12345678",
        redirect: "error",
      },
    ]);
    expect(info.hasTokenPass).toBe(true);
    expect(info.windows.map((w) => [w.name, w.usedPercent])).toEqual([
      ["5-hour", 25],
      ["Monthly", 25],
    ]);
  });

  test("never leaks API key or raw body on HTTP or parse failures", async () => {
    const key = "vck_super_secret_token_99999";
    await expect(
      fetchVercelCredits(
        "https://ai-gateway.vercel.sh/v1",
        key,
        async () => new Response(`invalid ${key}`, { status: 401 }),
      ),
    ).rejects.toThrow("HTTP 401");

    try {
      await fetchVercelCredits(
        "https://ai-gateway.vercel.sh/v1",
        key,
        async () => new Response(`raw secret ${key}`, { status: 500 }),
      );
    } catch (err) {
      expect(String(err)).not.toContain(key);
    }
  });
});
