import { describe, expect, test } from "bun:test";
import { fixtures as f } from "../testing/index.ts";
import {
  ClientToHub,
  Event,
  presetHost,
  QuarantineKind,
  quarantinePlaceholder,
  SECRET_VALUE_MAX,
  SecretHost,
  SecretQuarantine,
  SecretRequest,
  SecretSource,
  SecretUse,
} from "./index.ts";

const VALUE = "sk-or-v1-0123456789abcdef";

describe("P-08: the value travels only in secret.submit", () => {
  test("a request or an event that somehow carries the value parses without it, so a client never stores or replays it", () => {
    const leaky = { ...f.secretRequest, value: VALUE, secret: VALUE };
    expect(JSON.stringify(SecretRequest.parse(leaky))).not.toContain(VALUE);
    for (const type of ["secret.requested", "secret.resolved"] as const) {
      const event = Event.parse({
        seq: 1,
        ts: 0,
        type,
        data: { request: leaky, value: VALUE },
      });
      expect(JSON.stringify(event)).not.toContain(VALUE);
    }
  });

  test("submit takes the value exactly as typed, and refuses an empty or oversized one", () => {
    const submit = ClientToHub["secret.submit"].params;
    const requestId = f.ids.secretRequest;
    // A password may start or end with a space: trimming would store the wrong one.
    expect(submit.parse({ requestId, secret: " pass word " }).secret).toBe(
      " pass word ",
    );
    expect(
      submit.safeParse({
        requestId,
        secret: "x".repeat(SECRET_VALUE_MAX),
      }).success,
    ).toBe(true);
    for (const secret of ["", "x".repeat(SECRET_VALUE_MAX + 1)]) {
      expect(submit.safeParse({ requestId, secret }).success).toBe(false);
    }
  });

  test("a submit or cancel names its request by a request id, never by another kind of id", () => {
    for (const method of ["secret.submit", "secret.cancel"] as const) {
      const r = ClientToHub[method].params.safeParse({
        requestId: f.ids.approval,
        secret: VALUE,
      });
      expect(r.success).toBe(false);
    }
  });
});

describe("P-08: the card shows where the value goes, and the model's words as text", () => {
  test("an http use names one bare host: no scheme, path, userinfo, wildcard or uppercase that could hide another one", () => {
    for (const host of [
      "api.openrouter.ai",
      "localhost:8080",
      "example.com:65535",
      "192.168.1.10",
      "my-router.lan:443",
    ]) {
      expect(SecretHost.safeParse(host).success).toBe(true);
    }
    for (const host of [
      "",
      "https://api.openrouter.ai",
      "api.openrouter.ai/v1",
      "user@evil.example",
      "api.openrouter.ai@evil.example",
      "*.openrouter.ai",
      "API.OpenRouter.ai",
      "api.openrouter.ai.",
      "-evil.example",
      "evil.example:0",
      "evil.example:65536",
      "evil.example:99999x",
      "a b.example",
      "evil.example\nHost: other",
      `${"a".repeat(64)}.example`,
      // Spellings a URL parser reads as another address (here 127.0.0.1 or 1.2.0.3).
      "0x7f.1",
      "2130706433",
      "0177.0.0.1",
      "1.2.3",
      "999.999.999.999",
    ]) {
      expect(SecretHost.safeParse(host).success).toBe(false);
    }
  });

  test("model-written label, purpose, store name and path can't carry control characters or new lines", () => {
    const base = f.secretRequest;
    for (const bad of ["line\nbreak", "esc\u001b[2J", "sep arator"]) {
      expect(SecretRequest.safeParse({ ...base, label: bad }).success).toBe(
        false,
      );
      expect(SecretRequest.safeParse({ ...base, purpose: bad }).success).toBe(
        false,
      );
      expect(
        SecretUse.safeParse({ kind: "store", backend: "bitwarden", name: bad })
          .success,
      ).toBe(false);
      expect(
        SecretUse.safeParse({ kind: "file", deviceId: f.ids.pc, path: bad })
          .success,
      ).toBe(false);
    }
    expect(SecretRequest.safeParse({ ...base, label: "" }).success).toBe(false);
  });

  test("every use is one of the four the plan allows; an unknown kind or store is refused", () => {
    for (const use of [
      { kind: "provider", host: "llm.example.com" },
      { kind: "provider", preset: "openrouter", name: "OpenRouter" },
      { kind: "http", host: "api.example.com" },
      { kind: "store", backend: "openbao", name: "kv/router#password" },
      { kind: "file", deviceId: f.ids.pc, path: "~/.config/app/token" },
    ]) {
      expect(SecretUse.safeParse(use).success).toBe(true);
    }
    for (const use of [
      { kind: "env" },
      { kind: "store", backend: "1password", name: "x" },
      { kind: "file", deviceId: f.ids.pc, path: "" },
      { kind: "provider", preset: "Not A Preset!" },
    ]) {
      expect(SecretUse.safeParse(use).success).toBe(false);
    }
  });

  test("a provider key goes to a bound host: an injected run can't route it to its own endpoint", () => {
    const ok = (use: object) => SecretUse.safeParse(use).success;
    // A preset with a fixed address binds it; naming that same host is fine.
    expect(presetHost("openrouter")).toBe("openrouter.ai");
    expect(presetHost("anthropic")).toBe("api.anthropic.com");
    expect(ok({ kind: "provider", preset: "openrouter" })).toBe(true);
    expect(
      ok({ kind: "provider", preset: "openrouter", host: "openrouter.ai" }),
    ).toBe(true);
    // ...but not another host under that preset's name.
    expect(
      ok({ kind: "provider", preset: "openrouter", host: "evil.example" }),
    ).toBe(false);
    // No preset, an editable one, or an unknown one: the host must be named.
    expect(presetHost("custom")).toBeNull();
    expect(presetHost("ollama-local")).toBeNull();
    expect(ok({ kind: "provider" })).toBe(false);
    expect(ok({ kind: "provider", preset: "custom" })).toBe(false);
    expect(ok({ kind: "provider", preset: "no-such-preset" })).toBe(false);
    expect(
      ok({ kind: "provider", preset: "custom", host: "llm.example.com" }),
    ).toBe(true);
  });

  test("bidi and zero-width characters can't make the card read differently from what it says", () => {
    const base = f.secretRequest;
    for (const c of ["\u202e", "\u200b", "\u2066", "\ufeff", "\u200f"]) {
      const bad = `api.example${c}.com`;
      expect(SecretRequest.safeParse({ ...base, label: bad }).success).toBe(
        false,
      );
      expect(SecretRequest.safeParse({ ...base, purpose: bad }).success).toBe(
        false,
      );
      for (const use of [
        { kind: "store", backend: "openbao", name: bad },
        { kind: "file", deviceId: f.ids.pc, path: bad },
        { kind: "provider", host: "llm.example.com", name: bad },
      ]) {
        expect(SecretUse.safeParse(use).success).toBe(false);
      }
    }
  });

  test("the label is trimmed, and one of only spaces is refused", () => {
    const base = f.secretRequest;
    const parsed = SecretRequest.parse({ ...base, label: "  OpenRouter key " });
    expect(parsed.label).toBe("OpenRouter key");
    expect(SecretRequest.safeParse({ ...base, label: "   " }).success).toBe(
      false,
    );
  });
});

describe("P-09: a held secret is described, never carried", () => {
  const q = f.quarantine;
  const USE = { kind: "http", host: "api.openai.com" } as const;
  const HASH =
    "b5bb9d8014a0f9b1d61e21e796d78dccdf1352f23cd32812f4850b878ae4944c";

  test("a quarantine event that somehow carries the value, a prefix or a hash parses without them", () => {
    const leaky = {
      ...q,
      value: VALUE,
      prefix: VALUE.slice(0, 8),
      hash: HASH,
      secret: VALUE,
    };
    for (const type of [
      "secret.quarantined",
      "secret.quarantineResolved",
    ] as const) {
      const event = Event.parse({
        seq: 1,
        ts: 0,
        type,
        data: { quarantine: leaky },
      });
      const wire = JSON.stringify(event);
      for (const leak of [VALUE, VALUE.slice(0, 8), HASH])
        expect(wire).not.toContain(leak);
    }
  });

  test("the placeholder is the label and the id only, so it can't smuggle a prefix of the value", () => {
    expect(q.placeholder).toBe("[secret held: OpenAI-style key, q_held0001]");
    for (const placeholder of [
      `[secret held: OpenAI-style key ${VALUE.slice(0, 8)}…, q_held0001]`,
      "[secret held: OpenAI-style key, q_other0001]",
      "[redacted]",
    ]) {
      expect(SecretQuarantine.safeParse({ ...q, placeholder }).success).toBe(
        false,
      );
    }
    // A label change must come with its placeholder: the two can't drift apart.
    expect(
      SecretQuarantine.safeParse({ ...q, label: "password" }).success,
    ).toBe(false);
    expect(
      SecretQuarantine.safeParse({
        ...q,
        label: "password",
        placeholder: quarantinePlaceholder("password", q.id),
      }).success,
    ).toBe(true);
  });

  test("the longest label and id still make a valid placeholder, so a real hold is never refused for length", () => {
    const id = `q_${"a".repeat(64)}`;
    const label = "k".repeat(64);
    const placeholder = quarantinePlaceholder(label, id);
    expect(placeholder.length).toBeGreaterThan(128);
    expect(
      SecretQuarantine.safeParse({ ...q, id, label, placeholder }).success,
    ).toBe(true);
  });

  test("the detector's label is trimmed, and one of only spaces is refused", () => {
    expect(
      SecretQuarantine.safeParse({
        ...q,
        label: "   ",
        placeholder: quarantinePlaceholder("   ", q.id),
      }).success,
    ).toBe(false);
    const parsed = SecretQuarantine.parse({
      ...q,
      label: " OpenAI-style key ",
      placeholder: q.placeholder,
    });
    expect(parsed.label).toBe("OpenAI-style key");
    // An untrimmed placeholder no longer matches: the Hub builds it from the trimmed label.
    expect(
      SecretQuarantine.safeParse({
        ...q,
        label: " OpenAI-style key ",
        placeholder: quarantinePlaceholder(" OpenAI-style key ", q.id),
      }).success,
    ).toBe(false);
  });

  test("the kind is one of four, and a quarantine id is a q_ id, never another kind", () => {
    expect(QuarantineKind.options).toEqual([
      "api_key",
      "private_key",
      "password",
      "token",
    ]);
    expect(SecretQuarantine.safeParse({ ...q, kind: "entropy" }).success).toBe(
      false,
    );
    for (const method of ["secret.keep", "secret.discard"] as const) {
      const params = ClientToHub[method].params;
      expect(params.safeParse({ quarantineId: q.id, use: USE }).success).toBe(
        true,
      );
      expect(
        params.safeParse({ quarantineId: f.ids.secretRequest, use: USE })
          .success,
      ).toBe(false);
    }
    expect(
      ClientToHub["secret.forgetSource"].params.safeParse({ sourceId: q.id })
        .success,
    ).toBe(false);
  });

  test("keep without a use is refused, so the Hub never picks where a kept key may be sent", () => {
    const keep = ClientToHub["secret.keep"].params;
    expect(keep.safeParse({ quarantineId: q.id }).success).toBe(false);
    expect(
      keep.safeParse({ quarantineId: q.id, label: "App key" }).success,
    ).toBe(false);
    // The use is checked as a card's is: one bare host, not a URL that could hide another.
    expect(
      keep.safeParse({
        quarantineId: q.id,
        use: { kind: "http", host: "https://api.openai.com@evil.example" },
      }).success,
    ).toBe(false);
    expect(keep.parse({ quarantineId: q.id, use: USE }).use).toEqual(USE);
  });

  test("a hold names the bot a kept value is bound to, or none, and then it can only be discarded", () => {
    expect(SecretQuarantine.parse(q).botId).toBe(f.ids.boss);
    const { botId: _, ...noBot } = q;
    expect(SecretQuarantine.parse(noBot).botId).toBeUndefined();
    expect(
      SecretQuarantine.safeParse({ ...q, botId: f.ids.owner }).success,
    ).toBe(false);
  });

  test("keep takes a name the user typed: trimmed, and no control, bidi or zero-width characters", () => {
    const keep = ClientToHub["secret.keep"].params;
    expect(
      keep.parse({ quarantineId: q.id, use: USE, label: " App key " }).label,
    ).toBe("App key");
    for (const label of [
      "   ",
      "a\nb",
      "api.example\u202e.com",
      "x".repeat(129),
    ]) {
      expect(
        keep.safeParse({ quarantineId: q.id, use: USE, label }).success,
      ).toBe(false);
    }
  });

  test("a URL source has no userinfo, query or fragment, where a token could ride along", () => {
    const url = (u: string) => SecretSource.safeParse({ kind: "url", url: u });
    for (const ok of [
      "https://paste.example/raw/abc",
      "http://192.168.1.10:8080/config",
    ]) {
      expect(url(ok).success).toBe(true);
    }
    for (const bad of [
      "https://paste.example/raw?key=sk-123",
      "https://paste.example/raw#token",
      // Empty, but kept by the parser: a second spelling of the same source.
      "https://paste.example/raw?",
      "https://paste.example/raw#",
      "https://user:pass@paste.example/raw",
      "ftp://files.example/key",
      "javascript:alert(1)",
      "HTTPS://Paste.Example/raw",
      "https://paste.example/a\u202eb",
      "not a url",
    ]) {
      expect(url(bad).success).toBe(false);
    }
  });

  test("a credential in a URL's path or a file name passes the schema, so the Hub must scrub sources (H-64)", () => {
    // Documented as passing, not hidden: the schema can't tell a token from a path segment.
    // If this ever fails, the schema learned to refuse them and H-64's scrub rule can be revisited.
    expect(
      SecretSource.safeParse({
        kind: "url",
        url: "https://api.telegram.org/bot123456:AAH-canary/getUpdates",
      }).success,
    ).toBe(true);
    expect(
      SecretSource.safeParse({
        kind: "file",
        deviceId: f.ids.pc,
        path: "~/keys/sk-proj-canary0001.txt",
      }).success,
    ).toBe(true);
  });

  test("a file source's path is untrusted text, and a tool source names a real tool", () => {
    const file = (path: string) =>
      SecretSource.safeParse({ kind: "file", deviceId: f.ids.pc, path });
    expect(file("~/projects/app/.env").success).toBe(true);
    for (const bad of ["", "a\nb", "evil\u202e.env"])
      expect(file(bad).success).toBe(false);
    expect(
      SecretSource.safeParse({
        kind: "tool",
        tool: "mcp_github_get_file",
        deviceId: f.ids.pc,
      }).success,
    ).toBe(true);
    expect(
      SecretSource.safeParse({ kind: "tool", tool: "Shell; rm -rf /" }).success,
    ).toBe(false);
  });
});
