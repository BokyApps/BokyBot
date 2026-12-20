import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { CREDENTIAL_RULES } from "../log.ts";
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
    expect(hit.label).toBe("OpenAI-style key (sk-••••)");
    expect(hit.value).toBe(key);
    expect(hit.start).toBe("the key is ".length);
  });

  test("a GitHub token, a Groq key and a JWT each get their own static prefix label", () => {
    const gh = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij";
    const gsk = `gsk_${"A".repeat(40)}`;
    expect(only(`x ${gh}`).label).toBe("GitHub token (ghp_••••)");
    expect(only(`x ${gsk}`).label).toBe("Groq key (gsk_••••)");
    // A JWT: two base64url JSON objects and a signature.
    const jwt = `eyJ${"a".repeat(20)}.eyJ${"b".repeat(20)}.${"c".repeat(20)}`;
    const hit = only(`token ${jwt}`);
    expect(hit.kind).toBe("token");
    expect(hit.label).toBe("JWT (eyJ••••)");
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

  test("an encrypted PEM block with RFC 1421 headers is held whole", () => {
    const pem = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "Proc-Type: 4,ENCRYPTED",
      "DEK-Info: AES-128-CBC,0123456789ABCDEF",
      "",
      "MIIEowIBAAKCAQEAabcdefghijklmnopqrstuvwxyz0123456789",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const hit = only(`before\n${pem}\nafter`);
    expect(hit.kind).toBe("private_key");
    expect(hit.value).toBe(pem);
  });

  test("a truncated PEM block (no END) with real key bytes is still held", () => {
    const hit = only("-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkq");
    expect(hit.kind).toBe("private_key");
    expect(hit.value).toContain("MIIEvQIBADANBgkq");
  });

  test("a PEM private key block with blank lines inside the body is held whole in one hit (HIGH 3)", () => {
    const pem = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEAabcdefghijklmnopqrstuvwxyz0123456789",
      "",
      "MIIEowIBAAKCAQEAzyxwvutsrqponmlkjihgfedcba9876543210",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const hit = only(`before\n${pem}\nafter`);
    expect(hit.kind).toBe("private_key");
    expect(hit.label).toBe("PEM private key");
    expect(hit.value).toBe(pem);

    // Truncated PEM with an internal blank line still holds both body halves.
    const truncated = [
      "-----BEGIN PRIVATE KEY-----",
      "MIIEvQIBADANBgkq1111",
      "",
      "MIIEvQIBADANBgkq2222",
    ].join("\n");
    const truncHit = only(`${truncated}\n\nregular text afterwards`);
    expect(truncHit.value).toBe(truncated);
  });

  test("Opus H1: PEM keys in git diff, cat -n, timestamped logs, single-line space-separated, and JSON-escaped formats are held whole", () => {
    // 1. git diff prefixed PEM
    const diffPem = [
      "- -----BEGIN RSA PRIVATE KEY-----",
      "-MIIEowIBAAKCAQEAabcdefghijklmnopqrstuvwxyz0123456789",
      "- -----END RSA PRIVATE KEY-----",
    ].join("\n");
    const diffHit = only(`diff --git a/key b/key\n${diffPem}\n`);
    expect(diffHit.kind).toBe("private_key");
    expect(diffHit.value).toContain("MIIEowIBAAKCAQEA");
    expect(diffHit.value).toEndWith("-----END RSA PRIVATE KEY-----");

    // 2. cat -n numbered PEM
    const catNPem = [
      "     1\t-----BEGIN OPENSSH PRIVATE KEY-----",
      "     2\tb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB",
      "     3\t-----END OPENSSH PRIVATE KEY-----",
    ].join("\n");
    const catHit = only(catNPem);
    expect(catHit.kind).toBe("private_key");
    expect(catHit.value).toContain("b3BlbnNzaC1rZXktdjE");
    expect(catHit.value).toEndWith("-----END OPENSSH PRIVATE KEY-----");

    // 3. Timestamp-prefixed log PEM
    const logPem = [
      "2026-12-17T02:00:00Z INFO -----BEGIN EC PRIVATE KEY-----",
      "2026-12-17T02:00:00Z INFO MHcCAQEEIabcdefghijklmnopqrstuvwxyz0123456789",
      "2026-12-17T02:00:00Z INFO -----END EC PRIVATE KEY-----",
    ].join("\n");
    const logHit = only(logPem);
    expect(logHit.kind).toBe("private_key");
    expect(logHit.value).toContain("MHcCAQEEI");
    expect(logHit.value).toEndWith("-----END EC PRIVATE KEY-----");

    // 4. Single-line space-separated PEM
    const singleLine =
      'PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY----- MIIEowIBAAKCAQEAabcdefghijklmnopqrstuvwxyz0123456789 -----END RSA PRIVATE KEY-----"';
    const singleHit = only(singleLine);
    expect(singleHit.kind).toBe("private_key");
    expect(singleHit.value).toBe(
      "-----BEGIN RSA PRIVATE KEY----- MIIEowIBAAKCAQEAabcdefghijklmnopqrstuvwxyz0123456789 -----END RSA PRIVATE KEY-----",
    );

    // 5. JSON-escaped `\n` RSA & OPENSSH PEMs
    const jsonRsa =
      '{"private_key": "-----BEGIN RSA PRIVATE KEY-----\\nMIIEowIBAAKCAQEAabcdefghijklmnopqrstuvwxyz0123456789\\n-----END RSA PRIVATE KEY-----"}';
    const jsonRsaHit = only(jsonRsa);
    expect(jsonRsaHit.kind).toBe("private_key");
    expect(jsonRsaHit.value).toStartWith("-----BEGIN RSA PRIVATE KEY-----");
    expect(jsonRsaHit.value).toEndWith("-----END RSA PRIVATE KEY-----");

    const jsonSsh =
      '{"sshKey": "-----BEGIN OPENSSH PRIVATE KEY-----\\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ\\n-----END OPENSSH PRIVATE KEY-----"}';
    const jsonSshHit = only(jsonSsh);
    expect(jsonSshHit.kind).toBe("private_key");
    expect(jsonSshHit.value).toContain("b3BlbnNzaC1rZXktdjE");

    // Linear performance on many unclosed BEGIN headers
    const manyBegins = "-----BEGIN PRIVATE KEY-----\n".repeat(2000);
    const t0 = performance.now();
    expect(detectSecrets(manyBegins)).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(50);
  });

  test("bare PEM headers without key material (placeholders, startsWith checks) are NOT held", () => {
    const code = [
      'placeholder="-----BEGIN PRIVATE KEY-----"',
      'if (raw.startsWith("-----BEGIN OPENSSH PRIVATE KEY-----")) return true;',
      "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----",
      "-----BEGIN PRIVATE KEY-----\n<paste private key here>\n-----END PRIVATE KEY-----",
    ].join("\n");
    expect(detectSecrets(code)).toEqual([]);
  });

  test("true-positive recall across all CREDENTIAL_RULES and INV-07 zero value leakage in labels", () => {
    // Synthetic, obviously fake fixtures matching each well-known rule, with their fixed prefix.
    const samples: {
      fixture: string;
      fixedPrefix: string;
      expectedLabel: string;
    }[] = [
      {
        fixture: `GOCSPX-${"Z9y8X7w6V5u4T3s2R1q0P9o8N7m6"}`,
        fixedPrefix: "GOCSPX-",
        expectedLabel: "Google OAuth secret (GOCSPX-••••)",
      },
      {
        fixture: `sk-${"AbCdEfGhIjKlMnOpQrStUvWxYz012345"}`,
        fixedPrefix: "sk-",
        expectedLabel: "OpenAI-style key (sk-••••)",
      },
      {
        fixture: `sk_live_${"9876543210abcdef"}`,
        fixedPrefix: "sk_",
        expectedLabel: "Stripe key (sk_••••)",
      },
      {
        fixture: `rk_test_${"9876543210abcdef"}`,
        fixedPrefix: "rk_",
        expectedLabel: "Stripe key (rk_••••)",
      },
      {
        fixture: `xai-${"AbCdEfGhIjKlMnOpQrStUvWxYz012345"}`,
        fixedPrefix: "xai-",
        expectedLabel: "xAI key (xai-••••)",
      },
      {
        fixture: `gsk_${"AbCdEfGhIjKlMnOpQrStUvWxYz012345"}`,
        fixedPrefix: "gsk_",
        expectedLabel: "Groq key (gsk_••••)",
      },
      {
        fixture: `tvly-${"AbCdEfGhIjKlMnOpQrStUvWx"}`,
        fixedPrefix: "tvly-",
        expectedLabel: "Tavily key (tvly-••••)",
      },
      {
        fixture: `ghp_${"AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"}`,
        fixedPrefix: "ghp_",
        expectedLabel: "GitHub token (ghp_••••)",
      },
      {
        fixture: `gho_${"AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"}`,
        fixedPrefix: "gho_",
        expectedLabel: "GitHub token (gho_••••)",
      },
      {
        fixture: `ghu_${"AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"}`,
        fixedPrefix: "ghu_",
        expectedLabel: "GitHub token (ghu_••••)",
      },
      {
        fixture: `ghs_${"AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"}`,
        fixedPrefix: "ghs_",
        expectedLabel: "GitHub token (ghs_••••)",
      },
      {
        fixture: `ghr_${"AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"}`,
        fixedPrefix: "ghr_",
        expectedLabel: "GitHub token (ghr_••••)",
      },
      {
        fixture: `github_pat_${"AbCdEfGhIjKlMnOpQrStUvWx"}`,
        fixedPrefix: "github_pat_",
        expectedLabel: "GitHub token (github_pat_••••)",
      },
      {
        fixture: `glpat-${"AbCdEfGhIjKlMnOpQrStUv"}`,
        fixedPrefix: "glpat-",
        expectedLabel: "GitLab token (glpat-••••)",
      },
      {
        fixture: `hf_${"AbCdEfGhIjKlMnOpQrStUvWxYzAbCdEfGh"}`,
        fixedPrefix: "hf_",
        expectedLabel: "Hugging Face token (hf_••••)",
      },
      {
        fixture: `npm_${"AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"}`,
        fixedPrefix: "npm_",
        expectedLabel: "npm token (npm_••••)",
      },
      {
        fixture: `dop_v1_${"0123456789abcdef".repeat(4)}`,
        fixedPrefix: "dop_v1_",
        expectedLabel: "DigitalOcean token (dop_v1_••••)",
      },
      {
        fixture: "AKIAIOSFODNN7EXAMPLE",
        fixedPrefix: "AKIA",
        expectedLabel: "AWS access key (AKIA••••)",
      },
      {
        fixture: "ASIAIOSFODNN7EXAMPLE",
        fixedPrefix: "ASIA",
        expectedLabel: "AWS access key (ASIA••••)",
      },
      {
        fixture: `AIza${"SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q"}`,
        fixedPrefix: "AIza",
        expectedLabel: "Google API key (AIza••••)",
      },
      {
        fixture: `xoxb-${"123456789012-123456789012-AbCdEfGhIjKlMnOp"}`,
        fixedPrefix: "xox",
        expectedLabel: "Slack token (xox-••••)",
      },
      {
        fixture: `hvs.${"AbCdEfGhIjKlMnOpQrStUvWxYz"}`,
        fixedPrefix: "hv",
        expectedLabel: "HashiCorp Vault token (hv••••)",
      },
      {
        fixture: `eyJ${"aB1cD2eF3gH4iJ5kL6mN"}.eyJ${"oP7qR8sT9uV0wX1yZ2aB"}.${"cD3eF4gH5iJ6kL7mN8oP"}`,
        fixedPrefix: "eyJ",
        expectedLabel: "JWT (eyJ••••)",
      },
      {
        fixture: `boky_ext_${"AbCdEfGhIjKlMnOpQrStUvWx"}`,
        fixedPrefix: "boky_ext_",
        expectedLabel: "BokyBot bridge token (boky_ext_••••)",
      },
    ];

    for (const rule of CREDENTIAL_RULES) {
      expect(rule.label.length).toBeLessThanOrEqual(64);
    }

    for (const { fixture, fixedPrefix, expectedLabel } of samples) {
      const hit = only(`prefix ${fixture} suffix`);
      expect(hit.value).toBe(fixture);
      expect(hit.label).toBe(expectedLabel);
      expect(hit.label.length).toBeLessThanOrEqual(64);
      // INV-07: zero 4-char substring of the matched secret past its fixed rule prefix may appear in label.
      const secretTail = fixture.slice(fixedPrefix.length);
      for (let i = 0; i + 4 <= secretTail.length; i++) {
        expect(hit.label).not.toContain(secretTail.slice(i, i + 4));
      }
    }
  });
});

describe("H-64 the detector's assignment rule", () => {
  test("NAME=value catches a password in an .env file and maps to a static canonical label", () => {
    const hit = only("DB_PASSWORD=hunter2hunter2\n");
    expect(hit.kind).toBe("password");
    expect(hit.label).toBe("DB password");
    expect(hit.value).toBe("hunter2hunter2");
  });

  test("canonical assignment names map to static labels while unknown names fall back to generic labels (INV-07)", () => {
    expect(only("password=hunter2hunter2").label).toBe("password");
    expect(only("secret=myS3cr3tVal99").label).toBe("secret");
    expect(only("token=tok9876543210abc").label).toBe("token");
    expect(only("api_key=k9876543210abcdef").label).toBe("API key");
    expect(only("STRIPE_WEBHOOK_SECRET=whsec_9876543210abc").label).toBe(
      "Stripe webhook secret",
    );
    expect(only("service_token: abcdef1234567890\n").label).toBe(
      "Service token",
    );
    // INV-07: untrusted key names must NEVER be echoed into `hit.label`.
    const leaked = only("secret_LEAKME1234=LEAKME1234");
    expect(leaked.label).toBe("secret");
    expect(leaked.label).not.toContain("LEAKME");
    expect(only("custom_foo_password=MySecret12345").label).toBe("password");
    expect(only("MY_CUSTOM_API_KEY=k9876543210abcdef").label).toBe("API key");
    expect(only("CUSTOM_PRIVATE_KEY=priv9876543210abc").label).toBe(
      "private key",
    );
    expect(only("CUSTOM_THING_TOKEN=tok9876543210abc").label).toBe("token");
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

  test("refresh_token, access_token, keystore_password, webhook_request_secret, url_signing_secret still match", () => {
    expect(only("refresh_token=rft9876543210abc").value).toBe(
      "rft9876543210abc",
    );
    expect(only("access_token=act9876543210abc").value).toBe(
      "act9876543210abc",
    );
    expect(only("keystore_password=ksp9876543210abc").value).toBe(
      "ksp9876543210abc",
    );
    expect(only("webhook_request_secret=whs9876543210abc").value).toBe(
      "whs9876543210abc",
    );
    expect(only("url_signing_secret=uss9876543210abc").value).toBe(
      "uss9876543210abc",
    );
  });

  test("64-char hex JWT_SECRET, URL with credentials, dotted token, and 4-word diceware passphrase are still caught", () => {
    const hex64 = "a1b2c3d4e5f60718".repeat(4);
    expect(only(`JWT_SECRET=${hex64}`).value).toBe(hex64);
    expect(
      only('DATABASE_PASSWORD="https://admin:s3cr3tPass@db.example.com/prod"')
        .value,
    ).toBe("https://admin:s3cr3tPass@db.example.com/prod");
    expect(only("oauth_token=ya29.a0AfH6SMBx123456").value).toBe(
      "ya29.a0AfH6SMBx123456",
    );
    expect(only('vault_password="correct horse battery staple"').value).toBe(
      "correct horse battery staple",
    );
  });

  test("HIGH 1 regressions: verb-prefixed env keys, camelCase passwords, 6-word passphrases, webhook path secrets, 40/64-char hex, and multiline JSON", () => {
    // 1. Real env var prefixes (RESET_TOKEN, READ_API_KEY, WRITE_TOKEN, CREATE_TOKEN)
    expect(only("RESET_TOKEN=rst9876543210abc").value).toBe("rst9876543210abc");
    expect(only("READ_API_KEY=rak9876543210abc").value).toBe(
      "rak9876543210abc",
    );
    expect(only("WRITE_TOKEN=wrt9876543210abc").value).toBe("wrt9876543210abc");
    expect(only("CREATE_TOKEN=crt9876543210abc").value).toBe(
      "crt9876543210abc",
    );
    expect(only("reset_token: rst9876543210abc\n").value).toBe(
      "rst9876543210abc",
    );
    expect(only('{"resetToken": "rst9876543210abc"}').value).toBe(
      "rst9876543210abc",
    );

    // 2. Unquoted camelCase / PascalCase passwords in .env and YAML
    expect(only("DB_PASSWORD=MySuperSecretPass\n").value).toBe(
      "MySuperSecretPass",
    );
    expect(only("password: MyDatabasePass\n").value).toBe("MyDatabasePass");

    // 3. Six-word diceware passphrases
    expect(
      only('vault_password="correct horse battery staple river stone"').value,
    ).toBe("correct horse battery staple river stone");

    // 4. Webhook URLs carrying path secrets (Slack, Discord, Telegram, opaque hook paths)
    const slackHook = `https://hooks.slack.com/${"services"}/T00000000/B00000000/${"AbCdEfGhIjKlMnOpQrStUvWx"}`;
    const discordHook = `https://discord.com/api/${"webhooks"}/123456789012345678/${"abcdef1234567890ABCDEF1234567890"}`;
    const telegramHook = `https://api.telegram.org/${"bot"}123456:${"ABC-DEF1234ghIkl-zyx57W2v1u123ew11"}/sendMessage`;
    expect(only(`WEBHOOK_SECRET=${slackHook}`).value).toBe(slackHook);
    expect(only(`WEBHOOK_URL=${slackHook}`).value).toBe(slackHook);
    expect(only(`DISCORD_WEBHOOK_URL=${discordHook}`).value).toBe(discordHook);
    expect(only(`BOT_TOKEN=${telegramHook}`).value).toBe(telegramHook);
    // Plain webhook route URLs without path secrets are still excluded.
    expect(
      detectSecrets('WEBHOOK_URL="https://hooks.example.com/v1/webhook"'),
    ).toEqual([]);

    // 5. 40-char hex secrets under explicit secret/password/API key names & 64-char hex in flow YAML
    const hex40 = "0123456789abcdef0123456789abcdef01234567";
    expect(only(`WEBHOOK_SECRET=${hex40}`).value).toBe(hex40);
    expect(only(`API_KEY=${hex40}`).value).toBe(hex40);
    expect(only(`DB_PASSWORD=${hex40}`).value).toBe(hex40);
    const hex64 = "a1b2c3d4e5f60718".repeat(4);
    expect(only(`{jwt_secret: ${hex64}}`).value).toBe(hex64);

    // 6. Multiline JSON and Python assignments
    expect(only('{\n  "password":\n    "supersecret123"\n}').value).toBe(
      "supersecret123",
    );
    expect(only("{\n  'password':\n    'supersecret123'\n}").value).toBe(
      "supersecret123",
    );
  });

  test("Opus H2 + M1 + M3 regressions: special-char passwords, shell/YAML operators, and Android/Meta env prefixes", () => {
    // Special chars like `(` and `#` in passwords must NOT trigger CODE_CALL/CODE_INDEX.
    expect(only("DB_PASSWORD=kP9x(mQ2#zL\n").value).toBe("kP9x(mQ2#zL");
    expect(only("DB_PASSWORD=kP9x[mQ2#zL\n").value).toBe("kP9x[mQ2#zL");

    // Shell tight `NAME=value` followed by `&&` or `;`, and flow YAML with digits/alnum secrets.
    expect(
      only("export WEBHOOK_SECRET=MyRealWebhookSecret && echo ok").value,
    ).toBe("MyRealWebhookSecret");
    expect(only("DB_PASSWORD=Sup3rS3cretPw;").value).toBe("Sup3rS3cretPw");
    expect(only("{password: Sup3rS3cretPw, user: admin}").value).toBe(
      "Sup3rS3cretPw",
    );

    // Opus M3: Android key.properties `storePassword`, Meta `VERIFY_TOKEN`, `BUILD_TOKEN`, etc.
    expect(only("storePassword=androidKeystorePw123").value).toBe(
      "androidKeystorePw123",
    );
    expect(only("VERIFY_TOKEN=metaVerifyTok98765").value).toBe(
      "metaVerifyTok98765",
    );
    expect(only("BUILD_TOKEN=ciBuildTok987654").value).toBe("ciBuildTok987654");
  });

  test("HIGH 4 performance: 32KB pathological non-letter run in prose check completes in < 50ms", () => {
    const payload = `password="word ${"!".repeat(32_768)}a word"`;
    const started = performance.now();
    detectSecrets(payload);
    const elapsedMs = performance.now() - started;
    expect(elapsedMs).toBeLessThan(50);
  });

  test("CODE_CALL ReDoS regression: unclosed paren with long identifier completes in < 50ms", () => {
    const started = performance.now();
    expect(detectSecrets(`token=f(${"a".repeat(60)}`)).toEqual([]);
    expect(detectSecrets(`token=f(1${"a".repeat(60)}`)).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(50);
  });

  test("offset calculation stays exact even when value appears inside the key name", () => {
    const text = 'my_password_key="password_key_1234"';
    const hit = only(text);
    expect(text.slice(hit.start, hit.end)).toBe("password_key_1234");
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

describe("H-64 no bare entropy rule & explicit non-secret value exclusions", () => {
  test("a hash, a commit id and a UUID pass through", () => {
    const text = [
      `sha256: ${"a".repeat(64)}`,
      "commit 0123456789abcdef0123456789abcdef01234567",
      "id 550e8400-e29b-41d4-a716-446655440000",
    ].join("\n");
    expect(detectSecrets(text)).toEqual([]);
  });

  test("full non-secret value matrix beside sensitive assignment names produces 0 hits", () => {
    const nonSecrets = [
      // 40-char git commit SHA
      "DEPLOY_TOKEN=0123456789abcdef0123456789abcdef01234567",
      // Docker/Podman digests
      `IMAGE_SECRET="sha256:${"a1b2c3d4".repeat(8)}"`,
      `IMAGE_TOKEN="sha512:${"0123456789abcdef".repeat(8)}"`,
      // npm/bun SRI hashes
      'INTEGRITY_TOKEN="sha512-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/"',
      // UUIDs
      'SESSION_TOKEN="550e8400-e29b-41d4-a716-446655440000"',
      // BokyBot internal IDs + UNTRUSTED markers
      'SECRET="vlt_0123456789abcdefghjkmnpqrs"',
      'TOKEN="usr_0123456789abcdefghjkmnpqrs"',
      'PASSWORD="term_0123456789abcdefghjkmnpqrs"',
      'API_KEY="nup_0123456789abcdefghjkmnpqrs"',
      'AUTH_TOKEN="dtl_0123456789abcdefghjkmnpqrs"',
      'FENCE_TOKEN="UNTRUSTED-0123456789abcdef"',
      // Public SSH fingerprints and public SSH keys
      `SSH_PRIVATE_KEY="SHA256:${"A".repeat(43)}"`,
      'SSH_KEY="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockPublicKeyMaterialForTestOnly user@host"',
      // Build asset hashes
      'BUNDLE_TOKEN="app-a1b2c3d4.js"',
      'STYLE_SECRET="main.deadbeef.css"',
      // File paths
      'PRIVATE_KEY="~/.ssh/id_ed25519"',
      'API_KEY="./config/secrets.json"',
      'DB_PASSWORD="../env/local.env"',
      'SSH_KEY="/home/alice/.ssh/id_rsa"',
      'TLS_PRIVATE_KEY="/etc/ssl/private/server.key"',
      'WIN_SECRET="C:\\Users\\alice\\.config\\app.json"',
      // Plain URLs without credentials
      'OAUTH_TOKEN="https://auth.example.com/oauth/token"',
      'WS_TOKEN="wss://hub.example.com/ws"',
      // SCREAMING_SNAKE_CASE constants
      'AUTH_TOKEN="DEFAULT_SESSION_TOKEN"',
      // Generic label echoes & [REDACTED]
      'PASSWORD="current-password"',
      'API_KEY="[REDACTED]"',
      // Human prose sentences
      'password: "Enter your account password to sign in."',
      'secret: "This value is stored securely in your vault"',
      // Mid-sentence English colon
      "Provide your username or password: required to fill a login form",
      // JS ternary expression
      'const label = isApi ? "api_key" : "custom_display_label";',
    ].join("\n");
    expect(detectSecrets(nonSecrets)).toEqual([]);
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
    expect(hit.label).toBe("Bearer token");
    expect(hit.start).toBe("Authorization: Bearer ".length);
  });

  test("a placeholder or [redacted] in an assignment is not a new find", () => {
    expect(
      detectSecrets('{"api_key": "[secret held: API key, q_abcdefgh]"}'),
    ).toEqual([]);
    expect(detectSecrets("PASSWORD=[redacted]")).toEqual([]);
  });
});

describe("H-64 ordinary text and production source code do not false-positive", () => {
  test("prose and code with no credential shape yield nothing", () => {
    expect(
      detectSecrets("The quick brown fox\nfunction f(x) { return x + 1; }\n"),
    ).toEqual([]);
  });

  test("live staging false-positive corpus produces 0 hits", () => {
    const corpus = [
      // Composer.tsx
      "const token = item.token;",
      `...(pasted ? { token: \`[\${name}]\` } : {}),`,
      // PowerUserShell.tsx
      "const allSecretRequests = useHubSelector((s) => s.secretRequests);",
      "secretRequests: allSecretRequests,",
      // boot.tsx
      "token: config.token,",
      // browser.ts / login.ts
      "const rawSudoPw = parsed.data.password;",
      "password: MarkedField;",
      "input: HTMLInputElement;",
      "if (token === expectedToken) return;",
      "if (password == otherPassword) return;",
      // wayland-backend.ts
      "handle_token: new Variant('s', token),",
      "restore_token: new Variant('s', restoreToken),",
      "export function portalRequestPath(uniqueName: string, token: string): string {",
      // coding-cli.ts / store.ts
      'const TOKEN_KEY = "boky.token";',
      "this.#lastToken = nextToken;",
      "const token = extra[i];",
      "const secret = match?.[1];",
      "const authservToken = (segments[0] ?? '').trim();",
      // AuthScreen.tsx / VaultForms.tsx
      'placeholder="-----BEGIN PRIVATE KEY-----"',
      "const nextSudoUsesSshPassword =\n  rawPatch.sudoUsesSshPassword === null",
      'envSecret: Buffer.alloc(32).toString("base64"),',
      "secretUses: ReturnType<typeof createSecretUses>;",
      "token: SecretQuarantine;",
      'terminalSecret: node.capabilities.includes("terminal.secret"),',
      "const secret = secrets.getSecret(userId, id);",
      "busySecretId={busySecretId}",
      'busySecretId: SecretRequest["id"] | undefined;',
      "const token = process.env.API_TOKEN;",
      "const secret = useMemo(() => compute(), []);",
      "const token = (options: Options) => options.token;",
      "privateKey: Uint8Array;",
      "tokens: ReadonlyArray<string>;",
    ].join("\n");
    expect(detectSecrets(corpus)).toEqual([]);
  });

  test("repo-wide non-test source self-scan asserts 0 false-positive hits", () => {
    const repoRoot = resolve(import.meta.dir, "../../../..");
    const packagesDir = join(repoRoot, "packages");
    const findings: string[] = [];

    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        if (
          entry === "node_modules" ||
          entry === "dist" ||
          entry === "build" ||
          entry === "testing"
        ) {
          continue;
        }
        const full = join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) {
          walk(full);
        } else if (
          /\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(entry) &&
          !/\.(?:test|spec)\.[a-z]+$/.test(entry) &&
          entry !== "testing.ts"
        ) {
          const text = readFileSync(full, "utf8");
          for (const hit of detectSecrets(text)) {
            const line = text.slice(0, hit.start).split("\n").length;
            findings.push(
              `${relative(repoRoot, full)}:${line} [${hit.kind}: ${hit.label}]`,
            );
          }
        }
      }
    };

    walk(packagesDir);
    expect(findings).toEqual([]);
  }, 30_000);

  test("JSON-escaped TypeScript schema/event declarations produce zero false-positive hits", () => {
    const rawCode = [
      'export const SecretRequested = event(\n  "secret.requested",\n  z.object({ request: SecretRequest }),\n);',
      'export const SecretQuarantined = event(\n  "secret.quarantined",\n  z.object({ quarantine: SecretQuarantine }),\n);',
      "export const UserSecret = z.object({\n  handle: SecretHandle,\n});",
      'export const SecretUse = z.discriminatedUnion("kind", [\n  z.object({ kind: z.literal("vault") }),\n]);',
    ].join("\n");
    expect(detectSecrets(rawCode)).toEqual([]);
    // Also verify when serialized inside a JSON tool-result envelope (literal \n and \").
    const jsonEscaped = JSON.stringify({ status: "ok", output: rawCode });
    expect(detectSecrets(jsonEscaped)).toEqual([]);
  });

  test("expanded canonical provider labels map statically without value leakage", () => {
    const sample = [
      "DEEPSEEK_API_KEY=ds_live_9a8b7c6d5e4f3a2b1c",
      "CLOUDFLARE_API_TOKEN=cf_tok_9a8b7c6d5e4f3a2b1c",
      "SUPABASE_SERVICE_ROLE_KEY=sb_srv_9a8b7c6d5e4f3a2b1c",
    ].join("\n");
    const hits = detectSecrets(sample);
    expect(hits.map((h) => [h.label, h.sourceType])).toEqual([
      ["DeepSeek API key", "canonical_assignment"],
      ["Cloudflare API token", "canonical_assignment"],
      ["Supabase service key", "canonical_assignment"],
    ]);
  });
});
