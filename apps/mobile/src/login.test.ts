import { describe, expect, test } from "bun:test";
import {
  buildLoginUrl,
  exchangeLoginCode,
  loginThroughBrowser,
  parseAuthCallback,
  validateHubBase,
} from "./login.ts";

const STATE = "abcdefghijklmnop";
const CODE = "ABCDEFGHIJKLMNOP";
const TOKEN = "session-token-1234567890";

describe("validateHubBase", () => {
  test("accepts https off loopback and http on loopback, refuses the rest", () => {
    expect(validateHubBase("https://hub.example").host).toBe("hub.example");
    expect(validateHubBase("http://127.0.0.1:8080").host).toBe(
      "127.0.0.1:8080",
    );
    expect(validateHubBase("http://[::1]:8080").host).toBe("[::1]:8080");
    // 127.1.0.1 is in 127/8, so it is loopback too; 127.0.0.999 is not.
    expect(validateHubBase("http://localhost:8080").host).toBe(
      "localhost:8080",
    );
    expect(validateHubBase("http://127.1.0.1:8080").host).toBe(
      "127.1.0.1:8080",
    );
    expect(() => validateHubBase("http://127.0.0.999:8080")).toThrow();
    expect(() => validateHubBase("http://hub.example")).toThrow();
    expect(() => validateHubBase("ftp://hub.example")).toThrow();
    expect(() => validateHubBase("https://user:pass@hub.example")).toThrow();
  });
});

describe("buildLoginUrl", () => {
  test("points at the Hub's login page with the app's callback and a state", () => {
    const url = new URL(buildLoginUrl("https://hub.example", STATE));
    expect(url.origin).toBe("https://hub.example");
    expect(url.pathname).toBe("/app/login");
    expect(url.searchParams.get("redirect")).toBe("bokybot://auth");
    expect(url.searchParams.get("state")).toBe(STATE);
  });

  test("refuses a short state", () => {
    expect(() => buildLoginUrl("https://hub.example", "short")).toThrow();
  });
});

describe("parseAuthCallback", () => {
  test("accepts a code when the state matches", () => {
    const result = parseAuthCallback(
      `bokybot://auth?code=${CODE}&state=${STATE}`,
      STATE,
    );
    expect(result).toEqual({ ok: true, code: CODE });
  });

  test("refuses a callback whose state does not match", () => {
    // A malicious page can fire this scheme too; a wrong state must not complete a login.
    expect(
      parseAuthCallback(
        `bokybot://auth?code=${CODE}&state=wrongwrongwrongw`,
        STATE,
      ),
    ).toBeNull();
  });

  test("refuses a callback that is not this app's scheme", () => {
    expect(
      parseAuthCallback(`other://auth?code=${CODE}&state=${STATE}`, STATE),
    ).toBeNull();
    expect(parseAuthCallback("https://hub.example/?code=x", STATE)).toBeNull();
  });

  test("surfaces a Hub error without carrying other text", () => {
    const result = parseAuthCallback(
      `bokybot://auth?error=cancelled&state=${STATE}`,
      STATE,
    );
    expect(result).toEqual({ ok: false, error: "cancelled" });
  });

  test("keeps only lowercase letters and underscores in a Hub error", () => {
    const result = parseAuthCallback(
      `bokybot://auth?error=Access_Denied-123&state=${STATE}`,
      STATE,
    );
    expect(result).toEqual({ ok: false, error: "ccess_enied" });
  });

  test("refuses a malformed code", () => {
    expect(
      parseAuthCallback(`bokybot://auth?code=..&state=${STATE}`, STATE),
    ).toBeNull();
  });
});

describe("exchangeLoginCode", () => {
  test("returns the Hub's token", async () => {
    const fetchImpl = async () =>
      new Response(JSON.stringify({ token: TOKEN }), { status: 200 });
    expect(
      await exchangeLoginCode("https://hub.example", CODE, fetchImpl),
    ).toBe(TOKEN);
  });

  test("refuses a non-ok response without leaking its body", async () => {
    const fetchImpl = async () =>
      new Response(JSON.stringify({ error: "bad_code" }), { status: 400 });
    await expect(
      exchangeLoginCode("https://hub.example", CODE, fetchImpl),
    ).rejects.toThrow("400");
  });

  test("refuses a response with no usable token", async () => {
    const fetchImpl = async () =>
      new Response(JSON.stringify({ token: "x" }), { status: 200 });
    await expect(
      exchangeLoginCode("https://hub.example", CODE, fetchImpl),
    ).rejects.toThrow();
  });
});

describe("loginThroughBrowser", () => {
  test("opens the browser and exchanges the returned code", async () => {
    let opened: string | undefined;
    const bridge = {
      openAuthSession: async (url: string) => {
        opened = url;
        return `bokybot://auth?code=${CODE}&state=${STATE}`;
      },
    };
    const fetchImpl = async () =>
      new Response(JSON.stringify({ token: TOKEN }), { status: 200 });
    const token = await loginThroughBrowser(bridge, "https://hub.example", {
      state: STATE,
      fetch: fetchImpl,
    });
    expect(token).toBe(TOKEN);
    expect(opened).toContain("/app/login");
  });

  test("refuses a callback for a different state", async () => {
    const bridge = {
      openAuthSession: async () =>
        `bokybot://auth?code=${CODE}&state=otherstateotherstate`,
    };
    await expect(
      loginThroughBrowser(bridge, "https://hub.example", { state: STATE }),
    ).rejects.toThrow("unexpected");
  });
});
