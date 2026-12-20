/**
 * U-34: the held-secret text helpers, the Keep form's checks and the placeholder parser.
 * Pure, so these pin the exact sentences the card and the chip show, that Keep can only
 * send a `use` the protocol accepts, and that only P-09's placeholder shape becomes a chip.
 */
import { describe, expect, test } from "bun:test";
import {
  ErrorCode,
  quarantinePlaceholder,
  type SecretQuarantine,
  type SecretSource,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import {
  canKeep,
  EMPTY_USE,
  humanizeToolSource,
  isPending,
  keepInput,
  matchPlaceholder,
  QUARANTINE_NOT_TAKEN,
  quarantineAgeText,
  quarantineCompactSourceText,
  quarantineDisplayTitle,
  quarantineErrorText,
  quarantineExpiryText,
  quarantineInboxTitle,
  quarantineKindText,
  quarantineOutcome,
  quarantineShownStatus,
  quarantineSourceText,
} from "./quarantine.ts";

const NOW = f.quarantine.createdAt;

describe("U-34: what the card calls a found secret", () => {
  test("every kind has a human label", () => {
    expect(quarantineKindText("api_key")).toBe("API key");
    expect(quarantineKindText("private_key")).toBe("Private key");
    expect(quarantineKindText("password")).toBe("Password");
    expect(quarantineKindText("token")).toBe("Token");
  });

  test("every source names where it was found, and an unknown device still names one", () => {
    const file: SecretSource = {
      kind: "file",
      deviceId: f.pc.id,
      path: "~/.aws/credentials",
    };
    expect(quarantineSourceText(file, "PC")).toBe(
      "in ~/.aws/credentials on PC",
    );
    expect(quarantineSourceText(file)).toContain(f.pc.id);
    expect(
      quarantineSourceText({ kind: "url", url: "https://example.com/setup" }),
    ).toBe("at https://example.com/setup");
    expect(
      quarantineSourceText(
        { kind: "tool", tool: "shell", deviceId: f.pc.id },
        "PC",
        "cat ~/.env",
      ),
    ).toBe("in Terminal command (cat ~/.env) on PC");
    expect(quarantineSourceText({ kind: "tool", tool: "runtime_other" })).toBe(
      "in Agent tool output",
    );
    expect(humanizeToolSource("runtime_other")).toBe("Agent tool output");
    expect(humanizeToolSource("mcp_hub_shell")).toBe("Terminal command");
    expect(quarantineSourceText({ kind: "message" })).toBe("in a chat message");
  });

  test("a hidden character in a path shows as an escape, not as reordered text", () => {
    const text = quarantineSourceText({
      kind: "file",
      deviceId: f.pc.id,
      path: "~/a\u202Eb",
    });
    expect(text).not.toContain("\u202E");
    expect(text).toContain("\\u{202e}");
  });

  test("age and expiry are relative to an injected clock, never a timezone", () => {
    expect(quarantineAgeText(NOW, NOW + 30_000)).toBe("Found just now");
    expect(quarantineAgeText(NOW, NOW + 5 * 60_000)).toBe("Found 5 min ago");
    expect(quarantineAgeText(NOW, NOW + 3 * 60 * 60_000)).toBe("Found 3 h ago");
    expect(quarantineExpiryText(NOW + 22 * 60 * 60_000, NOW)).toBe(
      "Deleted in 22 h unless you keep it",
    );
    expect(quarantineExpiryText(NOW, NOW)).toBe(
      "Deleted within a minute unless you keep it",
    );
  });

  test("every outcome says what happened to the value", () => {
    expect(quarantineOutcome("kept")).toContain("one of your secrets");
    expect(quarantineOutcome("discarded")).toContain("deleted");
    expect(quarantineOutcome("expired")).toContain("deleted");
  });

  test("errors are fixed sentences: the Hub's text never reaches the card", () => {
    const leak = { code: ErrorCode.Internal, message: "sk-live-LEAKED" };
    expect(quarantineErrorText(leak)).not.toContain("LEAKED");
    expect(quarantineErrorText({ code: ErrorCode.NotFound })).toContain(
      "no longer exists",
    );
    expect(quarantineErrorText({ code: ErrorCode.Conflict })).toContain(
      "only be discarded",
    );
    expect(QUARANTINE_NOT_TAKEN).toContain("Nothing you pressed was applied");
  });

  test("a hold with no bot can't be kept (P-09)", () => {
    const { botId: _, ...noBot } = f.quarantine;
    expect(canKeep(f.quarantine)).toBe(true);
    expect(canKeep(noBot as SecretQuarantine)).toBe(false);
  });

  test("a hold past its expiry reads as expired, even before the Hub says so (review #2)", () => {
    const q = f.quarantine;
    expect(quarantineShownStatus(q, q.expiresAt - 1)).toBe("pending");
    expect(quarantineShownStatus(q, q.expiresAt)).toBe("expired");
    expect(quarantineShownStatus(q, q.expiresAt + 1)).toBe("expired");
    expect(isPending(q, q.expiresAt - 1)).toBe(true);
    expect(isPending(q, q.expiresAt)).toBe(false);
    // Expiry never overwrites a decision the Hub already made.
    expect(
      quarantineShownStatus({ ...q, status: "kept" }, q.expiresAt + 1),
    ).toBe("kept");
  });

  test("quarantineDisplayTitle formats bare generic labels cleanly and keeps specific labels direct", () => {
    expect(quarantineDisplayTitle({ kind: "token", label: "token" })).toBe(
      "Detected access token",
    );
    expect(quarantineDisplayTitle({ kind: "api_key", label: "API key" })).toBe(
      "Detected API key",
    );
    expect(
      quarantineDisplayTitle({ kind: "password", label: "password" }),
    ).toBe("Detected password");
    expect(quarantineDisplayTitle({ kind: "token", label: "secret" })).toBe(
      "Detected credential",
    );
    expect(
      quarantineDisplayTitle({ kind: "private_key", label: "private key" }),
    ).toBe("Detected private key");
    expect(
      quarantineInboxTitle({
        kind: "token",
        label: "GitHub token (ghp_••••)",
      }),
    ).toBe("GitHub token (ghp_••••)");
    expect(
      quarantineDisplayTitle({ kind: "password", label: "DB_PASSWORD" }),
    ).toBe("DB_PASSWORD");
  });

  test("quarantineCompactSourceText formats concise basenames, parent/base for dotfiles/credentials/config, URLs, humanized tools, and chat messages", () => {
    expect(
      quarantineCompactSourceText(
        { kind: "file", deviceId: f.pc.id, path: "~/.aws/credentials" },
        { botName: "Boss" },
      ),
    ).toBe(".aws/credentials · Boss");
    expect(
      quarantineCompactSourceText({
        kind: "file",
        deviceId: f.pc.id,
        path: "/home/alice/myapp/.env.local",
      }),
    ).toBe("myapp/.env.local");
    expect(
      quarantineCompactSourceText({
        kind: "file",
        deviceId: f.pc.id,
        path: "/etc/service/config.json",
      }),
    ).toBe("service/config.json");
    expect(
      quarantineCompactSourceText({
        kind: "file",
        deviceId: f.pc.id,
        path: "/home/alice/scripts/deploy.sh",
      }),
    ).toBe("deploy.sh");
    expect(
      quarantineCompactSourceText(
        { kind: "tool", tool: "shell", deviceId: f.pc.id },
        { botName: "Boss", sourceDetail: "env" },
      ),
    ).toBe("Terminal command (env) · Boss");
    expect(
      quarantineCompactSourceText(
        { kind: "tool", tool: "runtime_other" },
        { botName: "Terry" },
      ),
    ).toBe("Agent tool output · Terry");
    expect(
      quarantineCompactSourceText({
        kind: "url",
        url: "https://api.example.com/v1/setup",
      }),
    ).toBe("api.example.com/v1/setup");
    expect(
      quarantineCompactSourceText({
        kind: "url",
        url: "https://api.example.com/",
      }),
    ).toBe("api.example.com");
    expect(
      quarantineCompactSourceText({ kind: "message" }, { botName: "Boss" }),
    ).toBe("Chat message · Boss");
    const escaped = quarantineCompactSourceText({
      kind: "file",
      deviceId: f.pc.id,
      path: "/home/alice/a\u202Eb.env",
    });
    expect(escaped).not.toContain("\u202E");
    expect(escaped).toContain("\\u{202e}");
  });
});

describe("U-34: Keep sends a name and a use the protocol accepts", () => {
  const q = f.quarantine;

  test("an empty name falls back to the detector's label", () => {
    const r = keepInput(q, "  ", { ...EMPTY_USE, kind: "http", host: "x.io" });
    expect(r).toEqual({
      ok: true,
      label: q.label,
      use: { kind: "http", host: "x.io" },
    });
  });

  test("no use chosen is refused: a detector can't know where a key belongs", () => {
    expect(keepInput(q, "Work key", EMPTY_USE)).toEqual({
      ok: false,
      error: "Choose where it may be sent.",
    });
  });

  test("a host is trimmed and lowercased; a URL or a path instead of a host is refused", () => {
    const ok = keepInput(q, "k", {
      ...EMPTY_USE,
      kind: "provider",
      host: " API.Example.com ",
    });
    expect(ok.ok && ok.use).toEqual({
      kind: "provider",
      host: "api.example.com",
    });
    for (const host of ["https://evil.example/x", "a b", ""]) {
      const r = keepInput(q, "k", { ...EMPTY_USE, kind: "http", host });
      expect(r.ok).toBe(false);
    }
  });

  test("a store use needs a name; a file use needs a device and a path", () => {
    expect(
      keepInput(q, "k", { ...EMPTY_USE, kind: "store", storeName: "" }).ok,
    ).toBe(false);
    expect(
      keepInput(q, "k", {
        ...EMPTY_USE,
        kind: "store",
        backend: "openbao",
        storeName: "kv/app",
      }),
    ).toMatchObject({
      ok: true,
      use: { kind: "store", backend: "openbao", name: "kv/app" },
    });
    expect(
      keepInput(q, "k", { ...EMPTY_USE, kind: "file", path: "~/k" }).ok,
    ).toBe(false);
    expect(
      keepInput(q, "k", {
        ...EMPTY_USE,
        kind: "file",
        deviceId: f.pc.id,
        path: "~/k",
      }),
    ).toMatchObject({ ok: true, use: { kind: "file", deviceId: f.pc.id } });
  });

  test("a name with a hidden character is refused, and the error never quotes it", () => {
    const r = keepInput(q, "key\u202Eevil", {
      ...EMPTY_USE,
      kind: "http",
      host: "x.io",
    });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).not.toContain("evil");
  });
});

describe("U-34: the placeholder parser", () => {
  test("P-09's own placeholder is recognised, label and id", () => {
    const text = `see ${f.quarantine.placeholder} here`;
    expect(matchPlaceholder(text, 4)).toEqual({
      label: f.quarantine.label,
      id: f.quarantine.id,
      length: f.quarantine.placeholder.length,
    });
    expect(matchPlaceholder(text, 0)).toBeUndefined();
  });

  test("a label with a comma still parses, up to P-09's 64 characters", () => {
    const label = "Key, from env";
    const m = matchPlaceholder(quarantinePlaceholder(label, "q_abc123"), 0);
    expect(m?.label).toBe(label);
    const long = quarantinePlaceholder("x".repeat(65), "q_abc123");
    expect(matchPlaceholder(long, 0)).toBeUndefined();
  });

  test("look-alikes stay literal: a wrong id, a value where the id goes, a line break", () => {
    for (const text of [
      "[secret held: OpenAI-style key, sk-abc123456]",
      "[secret held: OpenAI-style key, q_ab]",
      "[secret held: Open\nAI, q_abc123456]",
      "[secret held: , q_abc123456]",
    ]) {
      expect(matchPlaceholder(text, 0)).toBeUndefined();
    }
  });
});
