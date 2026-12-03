/**
 * U-05: how the page decides which Hub to talk to and where the token comes from.
 *
 * The interesting cases are the refusals. A token in the query string has already leaked (it
 * reaches server logs, browser history and `Referer`), so it must never be used — and a page
 * served over plain HTTP off loopback must not send one at all (INV-18, PR-28).
 */
import { describe, expect, test } from "bun:test";
import {
  clientUrl,
  configFromPage,
  credentialKeyIn,
  fragmentToken,
  readStoredToken,
  rememberToken,
  safeStorage,
  TOKEN_KEY,
} from "./hub-config.ts";

const storage = (value: string | null = null) => ({ getItem: () => value });
const page = (overrides: Partial<Parameters<typeof configFromPage>[0]> = {}) =>
  configFromPage({
    origin: "http://127.0.0.1:8080",
    hash: "",
    search: "",
    storage: storage(),
    ...overrides,
  });

describe("clientUrl", () => {
  test("maps the page's origin onto the client endpoint", () => {
    expect(clientUrl("http://127.0.0.1:8080")).toBe(
      "ws://127.0.0.1:8080/ws/client",
    );
    expect(clientUrl("https://hub.example.com")).toBe(
      "wss://hub.example.com/ws/client",
    );
  });

  test("refuses an origin that would put a token on the wire in the clear", () => {
    // Plain HTTP off loopback is how a self-hosted Hub is reached before it has TLS. The SDK
    // refuses ws:// there, and the UI turns that into "no usable origin" rather than downgrade.
    expect(clientUrl("http://hub.example.com")).toBeUndefined();
    expect(clientUrl("http://192.168.1.10:8080")).toBeUndefined();
  });

  test("refuses anything that is not a web origin", () => {
    for (const origin of ["", "not a url", "file:///tmp", "ws://127.0.0.1:1"]) {
      expect({ origin, url: clientUrl(origin) }).toEqual({
        origin,
        url: undefined,
      });
    }
  });
});

describe("fragmentToken", () => {
  test("reads a token from the fragment, with or without the hash", () => {
    expect(fragmentToken("#token=abc123")).toBe("abc123");
    expect(fragmentToken("token=abc123")).toBe("abc123");
    expect(fragmentToken("#a=1&token=abc123&b=2")).toBe("abc123");
  });

  test("a token in the same fragment as an AA-02 chat deep link still configures the Hub", () => {
    expect(fragmentToken("#token=abc123&chats&conversation=cnv_conv0001")).toBe(
      "abc123",
    );
    expect(
      page({ hash: "#token=abc123&chats&conversation=cnv_conv0001" }),
    ).toEqual({
      ok: true,
      url: "ws://127.0.0.1:8080/ws/client",
      token: "abc123",
      from: "fragment",
    });
  });

  test("is undefined when there is no usable token", () => {
    for (const hash of ["", "#", "#token=", "#token=%20", "#other=1"]) {
      expect({ hash, token: fragmentToken(hash) }).toEqual({
        hash,
        token: undefined,
      });
    }
  });
});

describe("credentialKeyIn", () => {
  test("spots the keys that mean a token leaked into the query string", () => {
    expect(credentialKeyIn("?token=abc")).toBe("token");
    expect(credentialKeyIn("?a=1&access_token=abc")).toBe("access_token");
    expect(credentialKeyIn("?apiKey=abc")).toBe("apiKey");
  });

  test("leaves an ordinary query string alone", () => {
    for (const search of ["", "?", "?tab=devices", "?cursors=3"]) {
      expect({ search, key: credentialKeyIn(search) }).toEqual({
        search,
        key: undefined,
      });
    }
  });
});

describe("configFromPage", () => {
  test("takes the token from the fragment and says where it came from", () => {
    expect(page({ hash: "#token=from-fragment" })).toEqual({
      ok: true,
      url: "ws://127.0.0.1:8080/ws/client",
      token: "from-fragment",
      from: "fragment",
    });
  });

  test("falls back to what this tab remembered", () => {
    expect(page({ storage: storage("remembered") })).toEqual({
      ok: true,
      url: "ws://127.0.0.1:8080/ws/client",
      token: "remembered",
      from: "stored",
    });
  });

  test("a fresh fragment wins over what was remembered", () => {
    const config = page({ hash: "#token=new", storage: storage("old") });
    expect(config).toMatchObject({ ok: true, token: "new", from: "fragment" });
  });

  test("refuses a token that arrived in the query string", () => {
    // The point of this branch: do not help an operator paper over a leaked credential.
    expect(page({ search: "?token=leaked" })).toEqual({
      ok: false,
      url: "ws://127.0.0.1:8080/ws/client",
      reason: "token-in-query",
    });
  });

  test("reports a missing token, but still says where the Hub is", () => {
    expect(page()).toEqual({
      ok: false,
      url: "ws://127.0.0.1:8080/ws/client",
      reason: "no-token",
    });
  });

  test("a credential-shaped query key still refuses, even beside a good fragment", () => {
    // Fail closed whatever else is present: the credential in the query has already leaked.
    for (const search of [
      "?token=leaked",
      "?access_token=leaked",
      "?apikey=leaked",
    ]) {
      expect({ search, ...page({ search, hash: "#token=good" }) }).toEqual({
        search,
        ok: false,
        url: "ws://127.0.0.1:8080/ws/client",
        reason: "token-in-query",
      });
    }
  });

  test("an ordinary parameter does not lock the page out or block a good token", () => {
    // A hit refuses to connect at all, so a false positive costs a working UI: `?auth=1` and
    // `?key=…` are plausible innocent parameters, and they must not be read as credentials.
    for (const search of ["?auth=1", "?key=abc", "?tab=devices"]) {
      expect({ search, ...page({ search, hash: "#token=good" }) }).toEqual({
        search,
        ok: true,
        url: "ws://127.0.0.1:8080/ws/client",
        token: "good",
        from: "fragment",
      });
    }
  });

  test("reports an origin it cannot use, with no URL to offer", () => {
    expect(page({ origin: "http://hub.example.com" })).toEqual({
      ok: false,
      reason: "bad-origin",
    });
  });

  test("survives a storage that throws (private mode, blocked cookies)", () => {
    const hostile = {
      getItem: () => {
        throw new Error("storage is blocked");
      },
    };
    expect(page({ storage: hostile })).toMatchObject({
      ok: false,
      reason: "no-token",
    });
    expect(readStoredToken(hostile)).toBeUndefined();
  });

  test("never puts the token in the URL it hands the client", () => {
    const config = page({ hash: "#token=secret-value-1234567890" });
    expect(config.ok && config.token).toBe("secret-value-1234567890");
    expect(config.ok && config.url).not.toContain("secret-value");
    expect(config.ok && config.url).not.toContain("token");
  });
});

describe("safeStorage", () => {
  /** Accessing `sessionStorage` can throw before any method is called. */
  const denied = () =>
    safeStorage(() => {
      throw new Error("SecurityError: storage is blocked");
    });

  test("a browser that denies storage still decides what to do", () => {
    // Without this the page would throw while evaluating its arguments and render nothing.
    expect(
      configFromPage({
        origin: "http://127.0.0.1:8080",
        hash: "",
        search: "",
        storage: denied(),
      }),
    ).toEqual({
      ok: false,
      url: "ws://127.0.0.1:8080/ws/client",
      reason: "no-token",
    });
  });

  test("a token handed to a denied storage is kept for this page load", () => {
    const storage = denied();
    expect(storage.getItem(TOKEN_KEY)).toBeNull();
    expect(() => storage.setItem(TOKEN_KEY, "held-in-memory")).not.toThrow();
    expect(storage.getItem(TOKEN_KEY)).toBe("held-in-memory");
  });

  test("passes a working storage straight through", () => {
    const real = new Map([["a", "1"]]);
    const storage = safeStorage(() => ({
      getItem: (k: string) => real.get(k) ?? null,
      setItem: (k: string, v: string) => void real.set(k, v),
    }));
    expect(storage.getItem("a")).toBe("1");
  });
});

describe("rememberToken", () => {
  test("writes under the documented key", () => {
    const written: [string, string][] = [];
    rememberToken({ setItem: (k, v) => written.push([k, v]) }, "abc123");
    expect(written).toEqual([[TOKEN_KEY, "abc123"]]);
  });

  test("a storage that refuses to write is not fatal", () => {
    expect(() =>
      rememberToken(
        {
          setItem: () => {
            throw new Error("quota");
          },
        },
        "abc123",
      ),
    ).not.toThrow();
  });
});
