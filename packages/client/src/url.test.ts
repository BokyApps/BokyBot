import { describe, expect, test } from "bun:test";
import { HubClient } from "./client.ts";
import { HubUrlError } from "./errors.ts";
import { hubKey, isLoopbackHost, normalizeHubUrl } from "./url.ts";

describe("Hub URL rules", () => {
  test("wss:// to any host is fine", () => {
    expect(normalizeHubUrl("wss://hub.example.com/ws/client")).toBe(
      "wss://hub.example.com/ws/client",
    );
    expect(normalizeHubUrl("wss://hub.example.com:8443/ws/client")).toContain(
      ":8443",
    );
  });

  test("plain ws:// only to localhost", () => {
    for (const host of [
      "localhost:8080",
      "LOCALHOST",
      "127.0.0.1:1234",
      "127.8.9.10",
      "[::1]:8080",
      "hub.localhost",
      "localhost.",
    ]) {
      expect(() => normalizeHubUrl(`ws://${host}/ws/client`)).not.toThrow();
    }
    for (const host of [
      "example.com",
      "192.168.1.10:8080",
      "10.0.0.1",
      "0.0.0.0",
      "127.0.0.1.evil.com",
      "localhost.evil.com",
      "evil-localhost",
      "[::2]",
      "[::ffff:7f00:1]",
      "128.0.0.1",
    ]) {
      expect(() => normalizeHubUrl(`ws://${host}/ws/client`)).toThrow(
        HubUrlError,
      );
    }
    // 127.1 is normalized to 127.0.0.1 by the URL parser: that really is loopback.
    expect(() => normalizeHubUrl("ws://127.1/ws/client")).not.toThrow();
    // An octal/hex trick that resolves elsewhere is not treated as loopback.
    expect(() => normalizeHubUrl("ws://0x7f000001.evil.com/")).toThrow(
      HubUrlError,
    );
  });

  test("other schemes are refused", () => {
    for (const url of [
      "http://localhost/ws/client",
      "https://hub.example.com/ws/client",
      "ftp://x",
      "javascript:alert(1)",
      "hub.example.com/ws/client",
      "",
    ]) {
      expect(() => normalizeHubUrl(url)).toThrow(HubUrlError);
    }
  });

  test("no credentials or tokens in the URL, and the error does not echo them", () => {
    for (const url of [
      "wss://user:hunter2@hub.example.com/ws/client",
      "wss://hub.example.com/ws/client?token=abc123",
      "wss://hub.example.com/ws/client?access_token=abc123",
      "wss://hub.example.com/ws/client?api_key=abc123",
      "wss://hub.example.com/ws/client?Session=abc123",
    ]) {
      let message = "";
      try {
        normalizeHubUrl(url);
      } catch (e) {
        expect(e).toBeInstanceOf(HubUrlError);
        message = (e as Error).message;
      }
      expect(message).not.toBe("");
      expect(message).not.toContain("hunter2");
      expect(message).not.toContain("abc123");
      expect(message).not.toContain("hub.example.com");
    }
    // Harmless query parameters are allowed.
    expect(() =>
      normalizeHubUrl("wss://hub.example.com/ws/client?v=1"),
    ).not.toThrow();
  });

  test("a bare origin gets /ws/client, and the hash is dropped", () => {
    expect(normalizeHubUrl("wss://hub.example.com")).toBe(
      "wss://hub.example.com/ws/client",
    );
    expect(normalizeHubUrl("wss://hub.example.com/boky/ws/client#x")).toBe(
      "wss://hub.example.com/boky/ws/client",
    );
  });

  test("hubKey ignores the trailing slash and the query", () => {
    expect(hubKey("wss://hub.example.com/ws/client/?v=1")).toBe(
      "wss://hub.example.com/ws/client",
    );
  });

  test("isLoopbackHost", () => {
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("example.com")).toBe(false);
    expect(isLoopbackHost("127.0.0.999")).toBe(false);
  });

  test("HubClient refuses a bad URL at construction", () => {
    expect(
      () =>
        new HubClient({ url: "ws://hub.example.com/ws/client", token: "t" }),
    ).toThrow(HubUrlError);
    expect(
      () =>
        new HubClient({
          url: "ws://localhost:1/ws/client",
          token: "t",
          cache: false,
        }),
    ).not.toThrow();
  });
});
