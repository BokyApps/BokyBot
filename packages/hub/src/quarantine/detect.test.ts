import { describe, expect, test } from "bun:test";
import { detectSecrets } from "./detect.ts";

/** The one hit in `text`, or a helpful failure. */
function only(text: string) {
  const hits = detectSecrets(text);
  expect(hits).toHaveLength(1);
  return hits[0] as ReturnType<typeof detectSecrets>[number];
}

describe("H-64 the detector finds well-known credential shapes (SEC-23's rules)", () => {
  test("an OpenAI-style key is found and labelled without exposing the value", () => {
    const key = "sk-abcdefghijklmnopqrstuvwxyz0123456789";
    const hit = only(`the key is ${key} ok`);
    expect(hit.kind).toBe("api_key");
    expect(hit.label).toBe("OpenAI-style key");
    expect(hit.value).toBe(key);
    expect(hit.start).toBe("the key is ".length);
  });

  test("a GitHub token, a Groq key and a JWT each get their own label", () => {
    const gh = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij";
    const gsk = `gsk_${"A".repeat(40)}`;
    expect(only(`x ${gh}`).label).toBe("GitHub token");
    expect(only(`x ${gsk}`).label).toBe("Groq key");
    // A JWT: two base64url JSON objects and a signature.
    const jwt = `eyJ${"a".repeat(20)}.eyJ${"b".repeat(20)}.${"c".repeat(20)}`;
    const hit = only(`token ${jwt}`);
    expect(hit.kind).toBe("token");
    expect(hit.label).toBe("JWT");
  });

  test("a PEM private key block is held whole, from BEGIN to END", () => {
    const pem = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEAabcdefghijklmnopqrstuvwxyz0123456789",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const hit = only(`before\n${pem}\nafter`);
    expect(hit.kind).toBe("private_key");
    expect(hit.value).toBe(pem);
  });

  test("a truncated PEM block (no END) is still held", () => {
    const hit = only("-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkq");
    expect(hit.kind).toBe("private_key");
    expect(hit.value).toContain("MIIEvQIBADANBgkq");
  });
});

describe("H-64 the detector's assignment rule", () => {
  test("NAME=value catches a password in an .env file", () => {
    const hit = only("DB_PASSWORD=hunter2hunter2\n");
    expect(hit.kind).toBe("password");
    expect(hit.value).toBe("hunter2hunter2");
  });

  test('"name": "value" catches a JSON api key', () => {
    const hit = only('{ "apiKey": "sk-something-really-long-1234" }');
    // The shape rule wins; either way it is held.
    expect(hit.value).toBe("sk-something-really-long-1234");
  });

  test("name: value catches a YAML secret", () => {
    const hit = only("service_token: abcdef1234567890\n");
    expect(hit.kind).toBe("token");
    expect(hit.value).toBe("abcdef1234567890");
  });

  test("a name that does not say credential is left alone", () => {
    expect(detectSecrets("username=alicebobcharlie")).toEqual([]);
    expect(detectSecrets("count: 123456789")).toEqual([]);
  });

  test("a placeholder value is refused", () => {
    expect(detectSecrets("PASSWORD=changeme")).toEqual([]);
    expect(detectSecrets("api_key=<your-key>")).toEqual([]);
    expect(detectSecrets("secret=********")).toEqual([]);
    // An unexpanded placeholder: the `${` is literal text, not an interpolation.
    expect(detectSecrets(`TOKEN=\${TOKEN}`)).toEqual([]);
  });

  test("a single-quoted value is caught as .env, YAML and Python write it", () => {
    const env = only("DB_PASSWORD='hunter2hunter2'\n");
    expect(env.kind).toBe("password");
    expect(env.value).toBe("hunter2hunter2");
    const yaml = only("password: 'hunter2hunter2'\n");
    expect(yaml.value).toBe("hunter2hunter2");
    const py = only("{'password': 'hunter2hunter2'}");
    expect(py.value).toBe("hunter2hunter2");
  });

  test("a name that merely contains a keyword is left alone", () => {
    // Whole words only: these ordinary config names are not credentials (H-64).
    expect(detectSecrets('"tokenizer": "cl100k_base"')).toEqual([]);
    expect(detectSecrets("max_tokens_per_request: 40960000")).toEqual([]);
  });

  test("a value that is only digits is not held", () => {
    expect(detectSecrets("token: 123456789")).toEqual([]);
  });

  test("a real value starting with `your` is held; the example forms are not", () => {
    expect(only("password=yourmom12345").value).toBe("yourmom12345");
    expect(detectSecrets("password=your_password")).toEqual([]);
    expect(detectSecrets("api_key=your-api-key")).toEqual([]);
  });
});

describe("H-64 no bare entropy rule", () => {
  test("a hash, a commit id and a UUID pass through", () => {
    const text = [
      `sha256: ${"a".repeat(64)}`,
      "commit 0123456789abcdef0123456789abcdef01234567",
      "id 550e8400-e29b-41d4-a716-446655440000",
    ].join("\n");
    expect(detectSecrets(text)).toEqual([]);
  });

  test("overlapping hits are collapsed to one", () => {
    // The bearer rule and an sk- rule can both see the same span; one hit must survive.
    const hits = detectSecrets(
      "Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz0123456789",
    );
    expect(hits).toHaveLength(1);
  });
});

describe("H-64 what a scan leaves behind", () => {
  test("a bearer token is held without the `Bearer` keyword, which stays in the text", () => {
    const token = "abcdefghijklmnopqrstuvwxyz0123";
    const hit = only(`Authorization: Bearer ${token}`);
    expect(hit.value).toBe(token);
    expect(hit.start).toBe("Authorization: Bearer ".length);
  });

  test("a placeholder or [redacted] in an assignment is not a new find", () => {
    expect(
      detectSecrets('{"api_key": "[secret held: API key, q_abcdefgh]"}'),
    ).toEqual([]);
    expect(detectSecrets("PASSWORD=[redacted]")).toEqual([]);
  });
});

describe("H-64 ordinary text is not held (heuristic, not a licence to keep nothing)", () => {
  test("prose and code with no credential shape yield nothing", () => {
    expect(
      detectSecrets("The quick brown fox\nfunction f(x) { return x + 1; }\n"),
    ).toEqual([]);
  });

  test("source-code assignments, type annotations, and JSX props next to sensitive names do not false-positive", () => {
    const code = [
      "const nextSudoUsesSshPassword =\n  rawPatch.sudoUsesSshPassword === null",
      'envSecret: Buffer.alloc(32).toString("base64"),',
      "secretUses: ReturnType<typeof createSecretUses>;",
      "token: SecretQuarantine;",
      'terminalSecret: node.capabilities.includes("terminal.secret"),',
      "const secret = secrets.getSecret(userId, id);",
      "busySecretId={busySecretId}",
      'busySecretId: SecretRequest["id"] | undefined;',
      "const token = process.env.API_TOKEN;",
    ].join("\n");
    expect(detectSecrets(code)).toEqual([]);
  });
});
