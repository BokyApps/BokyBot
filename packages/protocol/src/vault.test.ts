import { describe, expect, test } from "bun:test";
import { toJSONSchema, z } from "zod";
import * as f from "../testing/fixtures.ts";
import {
  ClientToHub,
  Event,
  HubToClient,
  HubToNode,
  type MethodTable,
  NodeToHub,
  parseApiKeyHost,
  SecretRequest,
  SshUsername,
  VAULT_SERVICES,
  VaultEnvName,
  VaultItem,
  VaultItemUpdateFields,
  VaultRequestForm,
  VaultSite,
  VaultValues,
} from "./index.ts";

/** Every place in the contract that holds `VaultValues`, found by identity, not by name. */
function placesHoldingValues(): string[] {
  const registry = z.registry<{ id: string }>();
  registry.add(VaultValues, { id: "VaultValues" });
  const holds = (schema: z.ZodType, io: "input" | "output") =>
    JSON.stringify(
      toJSONSchema(schema, {
        io,
        unrepresentable: "any",
        metadata: registry,
      }),
    ).includes('"#/$defs/VaultValues"') ||
    // The schema itself is `VaultValues` (a result's own field still refs it).
    schema === VaultValues;
  const found: string[] = [];
  if (holds(Event, "output")) found.push("Event");
  if (holds(VaultItem, "output")) found.push("VaultItem");
  if (holds(SecretRequest, "output")) found.push("SecretRequest");
  const tables: Record<string, MethodTable> = {
    NodeToHub,
    HubToNode,
    ClientToHub,
    HubToClient,
  };
  for (const [tn, table] of Object.entries(tables)) {
    for (const [m, def] of Object.entries(table)) {
      if (holds(def.params, "input")) found.push(`${tn} ${m} params`);
      if (def.kind === "request" && holds(def.result, "output"))
        found.push(`${tn} ${m} result`);
    }
  }
  return found.sort();
}

describe("vault values travel in four places only (SV-01, PR-34)", () => {
  test("the key, password, card number and passkey key are never in an item, an event or a request card", () => {
    expect(placesHoldingValues()).toEqual(
      [
        "ClientToHub secret.submit params",
        "ClientToHub vault.add params",
        "ClientToHub vault.reveal result",
        "ClientToHub vault.update params",
      ].sort(),
    );
  });

  test("an item strips any value field a careless Hub copies into it", () => {
    const parsed = VaultItem.parse({
      ...f.vaultItem,
      password: "hunter2hunter2",
      key: "sk-live-xxxxxxxxxxxx",
      number: "4242424242424242",
    });
    const text = JSON.stringify(parsed);
    for (const leaked of ["hunter2", "sk-live", "4242424242424242"])
      expect(text).not.toContain(leaked);
  });
});

describe("item values", () => {
  test("a password is kept as typed, trailing space and all", () => {
    const v = VaultValues.parse({ type: "login", password: "pa ss " });
    expect(v).toEqual({ type: "login", password: "pa ss " });
  });

  test("a login needs a user name or a password, so an empty one can't be saved", () => {
    expect(
      VaultValues.safeParse({ type: "login", totp: "JBSWY3DPEHPK3PXP" })
        .success,
    ).toBe(false);
  });

  test("a card number takes 12 to 19 digits with spaces or dashes, and nothing else", () => {
    const card = (number: string) =>
      VaultValues.safeParse({
        type: "card",
        number,
        expMonth: "4",
        expYear: "2029",
      }).success;
    expect(card("4242 4242 4242 4242")).toBe(true);
    expect(card("4242-4242-4242-4242")).toBe(true);
    expect(card("4242")).toBe(false);
    expect(card("4242 4242 4242 4242 4242 4")).toBe(false);
    expect(card("4242424242424242<script>")).toBe(false);
  });

  test("a passkey's key and ids are base64url, so no JSON or PEM armour slips through", () => {
    const base = {
      type: "passkey",
      credentialId: "AAEC",
      keyValue: "MIGHAgEA",
      rpId: "github.com",
    };
    expect(VaultValues.safeParse(base).success).toBe(true);
    expect(
      VaultValues.safeParse({
        ...base,
        keyValue: "-----BEGIN PRIVATE KEY-----",
      }).success,
    ).toBe(false);
    expect(
      VaultValues.safeParse({ ...base, rpId: "https://github.com" }).success,
    ).toBe(false);
  });

  test("an oversized value is refused rather than truncated", () => {
    expect(
      VaultValues.safeParse({ type: "api_key", key: "k".repeat(16 * 1024 + 1) })
        .success,
    ).toBe(false);
  });

  test("an ssh_key accepts privateKey, optional passphrase, and strips raw secrets from VaultItem", () => {
    const parsed = VaultValues.parse({
      type: "ssh_key",
      privateKey:
        "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n",
      passphrase: "top secret passphrase",
    });
    expect(parsed.type).toBe("ssh_key");
    const item = VaultItem.parse({
      ...f.vaultSshKey,
      privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nsecret\n",
      passphrase: "should-be-stripped",
    });
    expect(JSON.stringify(item)).not.toContain("BEGIN OPENSSH");
    expect(JSON.stringify(item)).not.toContain("should-be-stripped");
  });

  test("an ssh_key accepts single-line password (preserving trailing space) or key, not both or neither", () => {
    const pw = VaultValues.parse({
      type: "ssh_key",
      password: "pa ss ",
    });
    expect(pw).toEqual({ type: "ssh_key", password: "pa ss " });

    expect(VaultValues.safeParse({ type: "ssh_key" }).success).toBe(false);
    expect(
      VaultValues.safeParse({
        type: "ssh_key",
        privateKey:
          "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n",
        password: "secret",
      }).success,
    ).toBe(false);
    expect(
      VaultValues.safeParse({ type: "ssh_key", password: "line1\nline2" })
        .success,
    ).toBe(false);
    expect(
      VaultValues.safeParse({ type: "ssh_key", password: "line1\rline2" })
        .success,
    ).toBe(false);
    expect(
      VaultValues.safeParse({
        type: "ssh_key",
        password: "secret",
        passphrase: "nope",
      }).success,
    ).toBe(false);
    expect(
      VaultValues.safeParse({
        type: "ssh_key",
        password: "secret",
        publicKey: "ssh-ed25519 AAAA",
      }).success,
    ).toBe(false);

    const stripped = VaultItem.parse({
      ...f.vaultSshKey,
      sshAuth: "password",
      hasPassword: true,
      hasSudoPassword: true,
      sudoUsesSshPassword: true,
      password: "top-secret-ssh-password",
      sudoPassword: "top-secret-sudo-password",
    });
    expect(stripped.sshAuth).toBe("password");
    expect(stripped.hasSudoPassword).toBe(true);
    expect(stripped.sudoUsesSshPassword).toBe(true);
    expect(JSON.stringify(stripped)).not.toContain("top-secret-ssh-password");
    expect(JSON.stringify(stripped)).not.toContain("top-secret-sudo-password");
  });

  test("an ssh_key accepts single-line sudoPassword with either key or password auth and rejects multiline", () => {
    const withKey = VaultValues.parse({
      type: "ssh_key",
      privateKey:
        "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n",
      sudoPassword: "sudo-pw ",
    });
    expect(withKey).toMatchObject({
      type: "ssh_key",
      sudoPassword: "sudo-pw ",
    });

    const withPw = VaultValues.parse({
      type: "ssh_key",
      password: "ssh-pw",
      sudoPassword: "sudo-pw",
    });
    expect(withPw).toMatchObject({
      type: "ssh_key",
      password: "ssh-pw",
      sudoPassword: "sudo-pw",
    });

    expect(
      VaultValues.safeParse({
        type: "ssh_key",
        password: "ssh-pw",
        sudoPassword: "line1\nline2",
      }).success,
    ).toBe(false);
    expect(
      VaultValues.safeParse({
        type: "ssh_key",
        password: "ssh-pw",
        sudoPassword: "line1\rline2",
      }).success,
    ).toBe(false);
  });

  test("sudo VaultItem supports optional sshItem, hosts, and sshUsername without device", () => {
    const sshSudo = VaultItem.parse({
      ...f.vaultCard,
      type: "sudo",
      name: "Prod SSH Sudo",
      sshItem: f.vaultSshKey.id,
      hosts: ["198.51.100.10:22"],
      sshUsername: "ubuntu",
      hasPassword: true,
    });
    expect(sshSudo.device).toBeUndefined();
    expect(sshSudo.sshItem).toBe(f.vaultSshKey.id);
    expect(sshSudo.hosts).toEqual(["198.51.100.10:22"]);
    expect(sshSudo.sshUsername).toBe("ubuntu");
  });

  test("SshUsername rejects leading hyphens and shell characters", () => {
    expect(SshUsername.safeParse("deploy").success).toBe(true);
    expect(SshUsername.safeParse("deploy_bot-1").success).toBe(true);
    expect(SshUsername.safeParse("-oProxyCommand=id").success).toBe(false);
    expect(SshUsername.safeParse("root;id").success).toBe(false);
  });
});

describe("env names for use as is (SV-05)", () => {
  test("a credential-looking name is accepted", () => {
    for (const n of [
      "TAVILY_API_KEY",
      "X_BEARER_TOKEN",
      "GH_PAT",
      "DB_PASSWORD",
    ])
      expect(VaultEnvName.safeParse(n).success).toBe(true);
  });

  test("a name that changes what a command runs is refused", () => {
    for (const n of [
      "PATH",
      "LD_PRELOAD",
      "NODE_OPTIONS",
      "BASH_ENV",
      "BOKY_VAULT_KEY",
      "BOKY_NODE_TOKEN",
      "tavily_api_key",
      "TAVILY API KEY",
    ])
      expect(VaultEnvName.safeParse(n).success).toBe(false);
  });

  test("every catalogue service's own env name is valid", () => {
    for (const s of VAULT_SERVICES)
      expect(VaultEnvName.safeParse(s.env).success).toBe(true);
  });

  test("SV-11: the catalogue's detection hints are well formed", () => {
    const ids = VAULT_SERVICES.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const s of VAULT_SERVICES) {
      for (const prefix of s.keyPrefixes ?? [])
        expect(prefix.length).toBeGreaterThan(0);
      for (const keyword of s.keywords ?? [])
        expect(keyword.trim().length).toBeGreaterThan(0);
      if (s.auth !== undefined && "header" in s.auth)
        expect(s.auth.header).toMatch(/^[A-Za-z0-9-]{1,64}$/);
    }
    // A bare `sk-` is every major LLM key's start, so it names no service (SV-11).
    expect(
      VAULT_SERVICES.some((s) => (s.keyPrefixes ?? []).includes("sk-")),
    ).toBe(false);
  });
});

describe("sites and request cards", () => {
  test("a site is a bare host, so a fill can't be pointed at a path or a scheme", () => {
    expect(VaultSite.parse({ host: "facebook.com" })).toEqual({
      host: "facebook.com",
      match: "domain",
    });
    for (const host of [
      "https://facebook.com",
      "facebook.com/login",
      "user@facebook.com",
      "FACEBOOK.COM",
    ])
      expect(VaultSite.safeParse({ host }).success).toBe(false);
  });

  test("a bot-written item name can't hide characters from the person reading the card", () => {
    expect(
      VaultRequestForm.safeParse({ type: "login", name: "Face‮koob" }).success,
    ).toBe(false);
    expect(
      VaultRequestForm.safeParse({ type: "login", name: "Facebook" }).success,
    ).toBe(true);
  });

  test("a bot can't ask the card to type in a passkey", () => {
    expect(VaultRequestForm.safeParse({ type: "passkey" }).success).toBe(false);
  });

  test("secret.submit takes a secret or values, never both and never neither", () => {
    const submit = ClientToHub["secret.submit"].params;
    const requestId = "srq_secret0001";
    expect(submit.safeParse({ requestId, secret: "x" }).success).toBe(true);
    expect(
      submit.safeParse({
        requestId,
        values: { type: "api_key", key: "x" },
        expiresIn: 600,
      }).success,
    ).toBe(true);
    expect(
      submit.safeParse({
        requestId,
        secret: "x",
        values: { type: "api_key", key: "x" },
      }).success,
    ).toBe(false);
    expect(submit.safeParse({ requestId }).success).toBe(false);
  });

  test("SV-11: a chat card may carry the key's name, as model text", () => {
    const submit = ClientToHub["secret.submit"].params;
    const requestId = "srq_secret0001";
    expect(
      submit.safeParse({
        requestId,
        values: { type: "api_key", key: "x" },
        name: "My Tavily key",
      }).success,
    ).toBe(true);
    expect(
      submit.safeParse({
        requestId,
        values: { type: "api_key", key: "x" },
        name: "Face\u202ekoob",
      }).success,
    ).toBe(false);
  });

  test("an expiry under a minute is refused, so a typo can't delete a secret on save", () => {
    const add = ClientToHub["vault.add"].params;
    const params = {
      type: "api_key",
      fields: { name: "Tavily", service: "tavily" },
      values: { type: "api_key", key: "tvly-x" },
    };
    expect(add.safeParse({ ...params, expiresIn: 600 }).success).toBe(true);
    expect(add.safeParse({ ...params, expiresIn: 5 }).success).toBe(false);
  });

  test("purge needs the typed word", () => {
    const purge = ClientToHub["vault.purge"].params;
    expect(purge.safeParse({ confirm: "PURGE" }).success).toBe(true);
    expect(purge.safeParse({ confirm: "purge" }).success).toBe(false);
    expect(purge.safeParse({}).success).toBe(false);
  });

  test("parseApiKeyHost normalizes bare hosts and https URLs and fails closed on unsafe inputs", () => {
    expect(parseApiKeyHost("api.tavily.com")).toEqual({
      ok: true,
      host: "api.tavily.com",
    });
    expect(parseApiKeyHost("  API.Tavily.COM.:443  ")).toEqual({
      ok: true,
      host: "api.tavily.com",
    });
    expect(parseApiKeyHost("api.example.com:8443")).toEqual({
      ok: true,
      host: "api.example.com:8443",
    });
    expect(parseApiKeyHost("https://OceanOfPDF.com/book/123?q=1#top")).toEqual({
      ok: true,
      host: "oceanofpdf.com",
    });
    expect(parseApiKeyHost("HTTPS://API.Example.Org:8443/v1")).toEqual({
      ok: true,
      host: "api.example.org:8443",
    });

    for (const bad of [
      "",
      "   ",
      "http://api.example.com",
      "ftp://api.example.com",
      "javascript:alert(1)",
      "https://user:pass@api.example.com",
      "*.example.com",
      "https://*.example.com",
      "127.0.0.1",
      "10.0.0.1",
      "169.254.169.254",
      "192.168.1.1",
      "172.16.0.1",
      "8.8.8.8",
      "0.0.0.0",
      "0x7f.1",
      "2130706433",
      "0177.0.0.1",
      "https://127.0.0.1/admin",
      "https://169.254.169.254/latest/meta-data",
      "[::1]",
      "https://[::1]/x",
      "[fe80::1]",
      "[fd00:ec2::254]",
      "localhost",
      "api.localhost",
      "https://localhost/v1",
      "printer.local",
      "foo.localdomain",
      "metadata.google.internal",
      "metadata.goog",
      "router.home.arpa",
      "intranet",
      "api.example.com/path",
      "api.example.com?q=1",
      "api.example.com:0",
      "api.example.com:65536",
      "api.example.com:",
      "bad host.com",
      "api.example.com\r\nX-Evil: 1",
    ]) {
      expect(parseApiKeyHost(bad).ok).toBe(false);
    }
  });

  test("VaultItemUpdateFields accepts null, empty array, and https URLs while VaultItem enforces canonical SecretHost", () => {
    expect(VaultItemUpdateFields.safeParse({ hosts: null }).success).toBe(true);
    expect(VaultItemUpdateFields.safeParse({ hosts: [] }).success).toBe(true);
    expect(
      VaultItemUpdateFields.safeParse({
        hosts: ["https://api.example.com/v1", "api.tavily.com"],
      }).success,
    ).toBe(true);
    expect(
      VaultItemUpdateFields.safeParse({ hosts: ["http://evil.example"] })
        .success,
    ).toBe(false);
    expect(
      VaultItemUpdateFields.safeParse({ hosts: ["*.example.com"] }).success,
    ).toBe(false);
    expect(
      VaultItem.safeParse({
        ...f.vaultItem,
        hosts: ["https://api.example.com"],
      }).success,
    ).toBe(false);
  });
});
