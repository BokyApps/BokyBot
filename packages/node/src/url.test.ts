import { describe, expect, test } from "bun:test";
import { Node } from "./node.ts";
import { HubUrlError, isLoopbackHost, resolveHubUrl } from "./url.ts";

const refused = (input: string) => {
  try {
    resolveHubUrl(input);
  } catch (e) {
    expect(e).toBeInstanceOf(HubUrlError);
    return (e as HubUrlError).message;
  }
  throw new Error(`expected ${input} to be refused`);
};

describe("TLS is required except for a local Hub", () => {
  test("plain ws:// to a remote host is refused", () => {
    for (const url of [
      "ws://hub.example.com",
      "ws://hub.example.com:8080/ws/node",
      "ws://192.168.1.10:8080",
      "ws://10.0.0.5",
      "ws://[2001:db8::1]",
      "ws://0.0.0.0:1234",
      "ws://localhost.evil.com",
      "ws://127.0.0.1.evil.com",
      "ws://evil.localhost", // only the exact name `localhost` counts
      "http://hub.example.com",
    ]) {
      expect(refused(url)).toContain("wss://");
    }
  });

  test("wss:// is accepted anywhere", () => {
    expect(resolveHubUrl("wss://hub.example.com").href).toBe(
      "wss://hub.example.com/ws/node",
    );
    expect(resolveHubUrl("https://hub.example.com:8443").href).toBe(
      "wss://hub.example.com:8443/ws/node",
    );
    expect(resolveHubUrl("wss://hub.example.com/custom/path").pathname).toBe(
      "/custom/path",
    );
  });

  test("ws:// is accepted for loopback hosts", () => {
    for (const url of [
      "ws://localhost:3000",
      "ws://LOCALHOST:3000",
      "ws://127.0.0.1:3000",
      "ws://127.5.6.7",
      "ws://[::1]:3000",
      "ws://[::ffff:127.0.0.1]:3000",
      "http://localhost:3000",
    ]) {
      const out = resolveHubUrl(url);
      expect(out.protocol).toBe("ws:");
      expect(out.pathname).toBe("/ws/node");
    }
  });

  test("the node refuses at construction, before any connection", () => {
    expect(
      () => new Node({ hubUrl: "ws://hub.example.com", token: "t" }),
    ).toThrow(HubUrlError);
    expect(
      () => new Node({ hubUrl: "wss://hub.example.com", token: "t" }),
    ).not.toThrow();
  });

  test("isLoopbackHost", () => {
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("128.0.0.1")).toBe(false);
    expect(isLoopbackHost("[::ffff:8.8.8.8]")).toBe(false);
    expect(isLoopbackHost("example.com")).toBe(false);
  });
});

describe("other address rules", () => {
  test("no credentials, query string or fragment (and the message doesn't echo them)", () => {
    for (const url of [
      "wss://user:s3cret@hub.example.com",
      "wss://hub.example.com/ws/node?token=s3cret",
      "wss://hub.example.com/ws/node#s3cret",
    ]) {
      expect(refused(url)).not.toContain("s3cret");
    }
  });

  test("other schemes and garbage are refused", () => {
    for (const url of [
      "ftp://hub.example.com",
      "hub.example.com",
      "",
      "wss://",
    ]) {
      refused(url);
    }
  });
});
