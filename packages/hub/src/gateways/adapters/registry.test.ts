import { describe, expect, test } from "bun:test";
import { parseApprovalCommandText } from "../approvals-bridge.ts";
import { formatApprovalCallback, parseApprovalCallback } from "./contract.ts";
import {
  assertAllowedHttpsUrl,
  backoffDelayMs,
  chunkText,
  readResponseBytesBounded,
  redactErrorMessage,
} from "./http.ts";
import { createDefaultGatewayAdapterRegistry } from "./registry.ts";

describe("gateway adapter registry", () => {
  test("registers all 6 outbound-only platforms", () => {
    const registry = createDefaultGatewayAdapterRegistry();
    expect([...registry.keys()].sort()).toEqual([
      "discord",
      "matrix",
      "ntfy",
      "slack",
      "telegram",
      "whatsapp",
    ]);
    for (const [platform, adapter] of registry.entries()) {
      expect(adapter.platform).toBe(platform);
      expect(typeof adapter.testConnection).toBe("function");
      expect(typeof adapter.connect).toBe("function");
    }
  });
});

describe("contract callback & command parsers", () => {
  test("round-trips approval callback payloads", () => {
    const raw = formatApprovalCallback("apr_123", "macABC", "approve");
    expect(parseApprovalCallback(raw)).toEqual({
      approvalId: "apr_123",
      callbackMac: "macABC",
      decision: "approve",
    });
    expect(
      parseApprovalCallback(formatApprovalCallback("apr_1", "mac1")),
    ).toEqual({
      approvalId: "apr_1",
      callbackMac: "mac1",
    });
    expect(parseApprovalCallback("other:1:2")).toBeNull();
    expect(parseApprovalCallback("boky_apr:onlyone")).toBeNull();
    expect(parseApprovalCallback("boky_apr:id:mac:maybe")).toBeNull();
  });

  test("parses case-insensitive Crockford Base32 text approval commands", () => {
    expect(parseApprovalCommandText("approve 7h4k2p")).toEqual({
      decision: "approve",
      shortCode: "7H4K2P",
    });
    expect(parseApprovalCommandText("  DENY  oIl123  ")).toEqual({
      decision: "deny",
      shortCode: "011123",
    });
    expect(parseApprovalCommandText("please approve 7H4K2P")).toBeNull();
    expect(parseApprovalCommandText("approve this")).toBeNull();
  });
});

describe("adapter http helpers", () => {
  test("enforces HTTPS host allowlist and rejects non-standard ports/credentials", () => {
    const ok = assertAllowedHttpsUrl(
      "https://sub.slack-files.com/file.png",
      ["files.slack.com"],
      [".slack-files.com"],
    );
    expect(ok.hostname).toBe("sub.slack-files.com");
    expect(() =>
      assertAllowedHttpsUrl("http://files.slack.com/a", ["files.slack.com"]),
    ).toThrow(/HTTPS/);
    expect(() =>
      assertAllowedHttpsUrl("https://evil.example/a", ["files.slack.com"]),
    ).toThrow(/disallowed host/);
    expect(() =>
      assertAllowedHttpsUrl("https://u:p@files.slack.com/a", [
        "files.slack.com",
      ]),
    ).toThrow(/credentials/);
    expect(() =>
      assertAllowedHttpsUrl("https://files.slack.com:8443/a", [
        "files.slack.com",
      ]),
    ).toThrow(/port/);
  });

  test("reads bounded bytes and aborts on overflow", async () => {
    const okRes = new Response(new Uint8Array([1, 2, 3, 4]));
    expect([...(await readResponseBytesBounded(okRes, 10))]).toEqual([
      1, 2, 3, 4,
    ]);
    const bigRes = new Response(new Uint8Array(64));
    await expect(readResponseBytesBounded(bigRes, 16)).rejects.toThrow(
      /maximum size/,
    );
    const headerRes = new Response(new Uint8Array(4), {
      headers: { "content-length": "999999" },
    });
    await expect(readResponseBytesBounded(headerRes, 16)).rejects.toThrow(
      /maximum size/,
    );
  });

  test("chunks long text and preserves triple-backtick code fences", () => {
    const code = `intro\n\`\`\`ts\n${"const x = 1;\n".repeat(40)}\`\`\`\ndone`;
    const chunks = chunkText(code, 160);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(160);
    }
    expect(chunks[0]?.endsWith("```")).toBe(true);
    expect(chunks[1]?.startsWith("```ts")).toBe(true);
  });

  test("computes bounded backoff with jitter and redacts secrets", () => {
    expect(backoffDelayMs(0, 1_000, 60_000, () => 0)).toBe(800);
    expect(backoffDelayMs(0, 1_000, 60_000, () => 1)).toBe(1_200);
    expect(backoffDelayMs(20, 1_000, 60_000, () => 0.5)).toBe(60_000);
    expect(
      redactErrorMessage(
        new Error(
          "GET https://api.telegram.org/bot12345:SECRETKEY/getMe failed",
        ),
        ["12345:SECRETKEY"],
      ),
    ).not.toContain("SECRETKEY");
  });
});
