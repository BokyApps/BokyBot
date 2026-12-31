/**
 * SV-03: the Secret Vault's pure rules. Search and filters see only what is not sealed; an
 * expiry becomes the seconds the Hub takes; each form is checked against the protocol's
 * schemas with a fixed sentence; a Bitwarden export maps onto our passkey values; and a
 * copied value is cleared only while the clipboard still holds it.
 */
import { describe, expect, test } from "bun:test";
import { BotId, ErrorCode, RpcError, type VaultItem } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import {
  bitwardenPasskeys,
  copyWithClear,
  DEFAULT_EXPIRY,
  splitHosts,
  sshInstallCommand,
  totpSecondsLeft,
  VAULT_API_KEY_HOSTS_DUPLICATE_ERROR,
  VAULT_API_KEY_HOSTS_ERROR,
  VAULT_API_KEY_HOSTS_LIMIT_ERROR,
  VAULT_CARD_NUMBER_ERROR,
  VAULT_EXPIRY_OPTIONS,
  VAULT_KEY_ERROR,
  VAULT_LOGIN_VALUE_ERROR,
  VAULT_NAME_ERROR,
  VAULT_SITES_ERROR,
  VAULT_SSH_BODY_ERROR,
  VAULT_SSH_HOSTS_ERROR,
  VAULT_SSH_KEY_ERROR,
  VAULT_SSH_KEY_TOO_LONG_ERROR,
  VAULT_SSH_PARSE_ERROR,
  VAULT_SSH_PASSPHRASE_INCORRECT_ERROR,
  VAULT_SSH_PASSPHRASE_REQUIRED_ERROR,
  VAULT_SSH_PASSWORD_ERROR,
  VAULT_SSH_PASSWORD_MULTILINE_ERROR,
  VAULT_SSH_PASSWORD_USERNAME_ERROR,
  VAULT_SSH_PUBLIC_KEY_ERROR,
  VAULT_SSH_PUTTY_ERROR,
  VAULT_SSH_RFC4716_ERROR,
  VAULT_SSH_SUDO_PASSWORD_ERROR,
  VAULT_SSH_SUDO_PASSWORD_MULTILINE_ERROR,
  VAULT_SSH_UNSUPPORTED_ERROR,
  VAULT_SUDO_DEVICE_ERROR,
  VAULT_SUDO_PASSWORD_ERROR,
  VAULT_SUDO_SSH_PASSWORD_MULTILINE_ERROR,
  VAULT_SUDO_SSH_TARGET_ERROR,
  type VaultApiKeyDraft,
  type VaultCardDraft,
  type VaultLoginDraft,
  validateApiKeyHostEntry,
  vaultBotsText,
  vaultErrorText,
  vaultExpiresIn,
  vaultExpiryText,
  vaultMatchesBot,
  vaultMatchesQuery,
  vaultMatchesStatus,
  vaultPayload,
  vaultSshGeneratePayload,
  vaultSubtitle,
  vaultSudoDevices,
} from "./vault.ts";

const NOW = 1_791_000_000_000;

const login: VaultItem = {
  ...f.vaultItem,
  name: "Facebook",
  sites: [{ host: "facebook.com", match: "domain" }],
};

const apiKey: VaultItem = { ...f.vaultApiKey, name: "Tavily" };
const card: VaultItem = { ...f.vaultCard, name: "Travel card" };
const passkey: VaultItem = { ...f.vaultPasskey, name: "GitHub" };

const apiDraft = (over: Partial<VaultApiKeyDraft> = {}): VaultApiKeyDraft => ({
  name: "Tavily",
  bots: "all",
  expiry: DEFAULT_EXPIRY,
  key: "tvly-key",
  ...over,
});

const loginDraft = (over: Partial<VaultLoginDraft> = {}): VaultLoginDraft => ({
  name: "Facebook",
  bots: "all",
  expiry: DEFAULT_EXPIRY,
  sites: "facebook.com",
  match: "domain",
  username: "sarel@example.com",
  password: "hunter2",
  totp: "JBSWY3DPEHPK3PXP",
  note: "",
  ...over,
});

const cardDraft = (over: Partial<VaultCardDraft> = {}): VaultCardDraft => ({
  name: "Travel card",
  bots: "all",
  expiry: DEFAULT_EXPIRY,
  cardholderName: "Sarel Botha",
  number: "4242 4242 4242 4242",
  expMonth: "04",
  expYear: "2030",
  code: "123",
  note: "",
  ...over,
});

describe("SV-03: the vault list's search and filters", () => {
  test("search matches the name, the service and the site hosts, case-insensitively", () => {
    expect(vaultMatchesQuery(apiKey, "tav")).toBe(true);
    expect(vaultMatchesQuery(login, "FACEBOOK")).toBe(true);
    expect(vaultMatchesQuery(login, "face")).toBe(true);
    expect(vaultMatchesQuery(login, "tavily")).toBe(false);
    expect(vaultMatchesQuery(login, "hunter2")).toBe(false);
    expect(vaultMatchesQuery(passkey, "github.com")).toBe(true);
    expect(vaultMatchesQuery(card, "4242")).toBe(false);
  });

  test("the status filter tells active, revoked and expiring within a day apart", () => {
    const soon = { ...card, expiresAt: NOW + 60 * 60_000 };
    const later = { ...card, expiresAt: NOW + 3 * 24 * 60 * 60_000 };
    expect(vaultMatchesStatus(soon, "active", NOW)).toBe(true);
    expect(vaultMatchesStatus(soon, "expiring", NOW)).toBe(true);
    expect(vaultMatchesStatus(later, "expiring", NOW)).toBe(false);
    expect(vaultMatchesStatus(passkey, "revoked", NOW)).toBe(true);
    expect(vaultMatchesStatus(apiKey, "revoked", NOW)).toBe(false);
  });

  test("the bot filter matches an all-bots item for every bot and a list only for its own", () => {
    const bot = BotId.parse("bot_boss0001");
    const other = BotId.parse("bot_other0001");
    expect(vaultMatchesBot(apiKey, bot)).toBe(true);
    expect(vaultMatchesBot(apiKey, "all")).toBe(true);
    expect(vaultMatchesBot(card, bot)).toBe(true);
    expect(vaultMatchesBot(card, other)).toBe(false);
  });

  test("a row says whose bots may use it, by name", () => {
    expect(vaultBotsText(apiKey, [f.boss])).toBe("All bots");
    expect(vaultBotsText(card, [f.boss])).toBe("Boss");
    const unknown = { ...card, bots: [BotId.parse("bot_gone00001")] };
    expect(vaultBotsText(unknown, [])).toBe("1 bot");
  });

  test("a row's second line says what the Hub worked out from the key", () => {
    expect(vaultSubtitle(apiKey)).toBe("Works with Tavily (api.tavily.com)");
    // SV-11 review: the item's own hosts, so a site a person approved later is listed.
    expect(
      vaultSubtitle({
        ...apiKey,
        hosts: ["api.tavily.com", "api.extra.example"],
      }),
    ).toBe("Works with Tavily (api.tavily.com, api.extra.example)");
    expect(vaultSubtitle({ ...apiKey, hosts: [] })).toBe("Works with Tavily");
    expect(vaultSubtitle({ ...apiKey, service: "custom", hosts: [] })).toBe(
      "Works with: not used yet",
    );
    expect(
      vaultSubtitle({ ...apiKey, service: "custom", hosts: ["api.other.com"] }),
    ).toBe("Works with api.other.com");
    expect(vaultSubtitle(login)).toBe("facebook.com");
    expect(vaultSubtitle(passkey)).toBe("github.com");
    expect(vaultSubtitle(card)).toBe("Visa •••• 4242");
  });

  test("the expiry line counts down, and a never-expiring item has none", () => {
    expect(vaultExpiryText(undefined, NOW)).toBeUndefined();
    expect(vaultExpiryText(NOW + 9 * 60_000, NOW)).toBe("expires in 9 min");
    expect(vaultExpiryText(NOW + 3 * 60 * 60_000, NOW)).toBe("expires in 3 h");
    expect(vaultExpiryText(NOW + 3 * 24 * 60 * 60_000, NOW)).toBe(
      "expires in 3 days",
    );
    expect(vaultExpiryText(NOW - 1, NOW)).toBe("expired");
  });
});

describe("SV-03: the expiry picker", () => {
  test("the fixed choices are the seconds the protocol takes, and Never is null", () => {
    expect(vaultExpiresIn({ kind: "never", date: "" }, NOW)).toEqual({
      ok: true,
      value: null,
    });
    expect(vaultExpiresIn({ kind: "10m", date: "" }, NOW)).toEqual({
      ok: true,
      value: 600,
    });
    expect(vaultExpiresIn({ kind: "30d", date: "" }, NOW)).toEqual({
      ok: true,
      value: 30 * 24 * 60 * 60,
    });
    expect(VAULT_EXPIRY_OPTIONS.map((o) => o.label)).toContain("1 week");
  });

  test("a date becomes the seconds until its end, and a past date is refused", () => {
    const date = new Date(NOW + 2 * 24 * 60 * 60_000)
      .toISOString()
      .slice(0, 10);
    const result = vaultExpiresIn({ kind: "date", date }, NOW);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toBeGreaterThan(24 * 60 * 60);
    expect(vaultExpiresIn({ kind: "date", date: "2020-01-01" }, NOW)).toEqual({
      ok: false,
      error: "Choose a date in the future.",
    });
    expect(vaultExpiresIn({ kind: "date", date: "" }, NOW).ok).toBe(false);
  });
});

describe("SV-03, SV-11: the add/edit forms, checked before they are sent", () => {
  test("an API key sends only its name and key; the Hub works out the rest", () => {
    const payload = vaultPayload("api_key", apiDraft(), NOW);
    expect(payload.ok).toBe(true);
    if (!payload.ok) return;
    expect(payload.fields).toEqual({ name: "Tavily", bots: "all" });
    expect(payload.values).toEqual({ type: "api_key", key: "tvly-key" });
    expect(payload.expiresIn).toBeNull();
  });

  test("an API key with any name and a key is accepted, and an empty key is not", () => {
    // Free text: no "_KEY" convention, no service chosen, punctuation allowed.
    for (const name of ["My key", "Nano-GPT", "grok (personal)", "!!!"]) {
      const payload = vaultPayload("api_key", apiDraft({ name }), NOW);
      expect(payload.ok).toBe(true);
      if (payload.ok) expect(payload.fields.name).toBe(name);
    }
    expect(vaultPayload("api_key", apiDraft({ key: "" }), NOW)).toEqual({
      ok: false,
      error: VAULT_KEY_ERROR,
    });
  });

  test("a login needs a user name or a password, and at least one site", () => {
    expect(
      vaultPayload("login", loginDraft({ username: "", password: "" }), NOW),
    ).toEqual({ ok: false, error: VAULT_LOGIN_VALUE_ERROR });
    expect(vaultPayload("login", loginDraft({ sites: "" }), NOW)).toEqual({
      ok: false,
      error: VAULT_SITES_ERROR,
    });
    const ok = vaultPayload("login", loginDraft(), NOW);
    expect(ok.ok).toBe(true);
    if (ok.ok)
      expect(ok.values).toEqual({
        type: "login",
        username: "sarel@example.com",
        password: "hunter2",
        totp: "JBSWY3DPEHPK3PXP",
      });
  });

  test("a card needs a 12-to-19-digit number, an expiry and a small CVC", () => {
    expect(vaultPayload("card", cardDraft({ number: "4242" }), NOW)).toEqual({
      ok: false,
      error: VAULT_CARD_NUMBER_ERROR,
    });
    expect(vaultPayload("card", cardDraft({ expMonth: "13" }), NOW).ok).toBe(
      false,
    );
    expect(vaultPayload("card", cardDraft({ code: "12345" }), NOW).ok).toBe(
      false,
    );
    const ok = vaultPayload("card", cardDraft(), NOW);
    expect(ok.ok).toBe(true);
    if (ok.ok)
      expect(ok.values).toMatchObject({
        type: "card",
        number: "4242 4242 4242 4242",
        expMonth: "04",
      });
  });

  test("a name that is blank or hidden characters is refused by its own sentence", () => {
    expect(vaultPayload("api_key", apiDraft({ name: "  " }), NOW)).toEqual({
      ok: false,
      error: VAULT_NAME_ERROR,
    });
    expect(
      vaultPayload("api_key", apiDraft({ name: "a\u202Eb" }), NOW),
    ).toEqual({ ok: false, error: VAULT_NAME_ERROR });
  });

  test("choosing no bot is refused", () => {
    expect(vaultPayload("api_key", apiDraft({ bots: [] }), NOW).ok).toBe(false);
  });

  test("a hosts field splits on commas, spaces and new lines", () => {
    expect(splitHosts("A.example.com, b.example.com\nc.example.com")).toEqual([
      "a.example.com",
      "b.example.com",
      "c.example.com",
    ]);
  });

  test("a login keeps each site's own match rule, so a rename can't widen a host", () => {
    const payload = vaultPayload(
      "login",
      loginDraft({
        sites: "",
        match: "domain",
        siteList: [
          { host: "accounts.other.com", match: "host" },
          { host: "example.com", match: "domain" },
        ],
      }),
      NOW,
    );
    expect(payload.ok).toBe(true);
    if (!payload.ok) return;
    expect(payload.fields.sites).toEqual([
      { host: "accounts.other.com", match: "host" },
      { host: "example.com", match: "domain" },
    ]);
  });

  test("an untouched expiry is left out, so a precise expiresAt survives a rename", () => {
    const payload = vaultPayload("card", cardDraft(), NOW, {
      keepExpiry: true,
    });
    expect(payload.ok).toBe(true);
    if (!payload.ok) return;
    expect(payload.expiresIn).toBeUndefined();
  });
});

describe("SV-03: a Bitwarden JSON export's passkeys", () => {
  const keyValue = "MIIB+abc/def=";
  const b64Export = JSON.stringify({
    encrypted: false,
    items: [
      {
        name: "GitHub",
        type: 1,
        login: {
          fido2Credentials: [
            {
              // Bitwarden's current export form: the `b64.` prefix and base64url.
              credentialId: "b64.Y3JlZA",
              keyAlgorithm: "ECDSA",
              keyCurve: "P-256",
              keyValue,
              rpId: "github.com",
              userHandle: "dXNlcg==",
              userName: "sarel",
              // Its export writes these as strings, not numbers/booleans.
              counter: "5",
              discoverable: "false",
            },
          ],
        },
      },
      { name: "No passkey", type: 1, login: {} },
    ],
  });

  test("decodes the b64. id form and reads the exported counter and discoverable strings", () => {
    const result = bitwardenPasskeys(b64Export);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.passkeys).toHaveLength(1);
    expect(result.passkeys[0]?.fields.name).toBe("GitHub");
    expect(result.passkeys[0]?.values).toMatchObject({
      type: "passkey",
      credentialId: "Y3JlZA",
      keyValue: "MIIB-abc_def",
      rpId: "github.com",
      userName: "sarel",
      counter: 5,
      discoverable: false,
    });
  });

  test("a legacy GUID id becomes its 16 bytes in base64url", () => {
    const result = bitwardenPasskeys(
      JSON.stringify({
        items: [
          {
            name: "GitLab",
            type: 1,
            login: {
              fido2Credentials: [
                {
                  credentialId: "3f2504e0-4f89-11d3-9a0c-0305e82c3301",
                  keyAlgorithm: "ECDSA",
                  keyCurve: "P-256",
                  keyValue,
                  rpId: "gitlab.com",
                  counter: "0",
                  discoverable: "true",
                },
              ],
            },
          },
        ],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.passkeys[0]?.values).toMatchObject({
      credentialId: "PyUE4E-JEdOaDAMF6CwzAQ",
      counter: 0,
      discoverable: true,
    });
  });

  test("an id that can't be parsed or a non-ECDSA key is skipped", () => {
    const result = bitwardenPasskeys(
      JSON.stringify({
        items: [
          {
            name: "Mixed",
            type: 1,
            login: {
              fido2Credentials: [
                {
                  credentialId: "not an id!",
                  keyAlgorithm: "ECDSA",
                  keyCurve: "P-256",
                  keyValue,
                  rpId: "a.example.com",
                },
                {
                  credentialId: "b64.Y3JlZA",
                  keyAlgorithm: "RSA",
                  keyCurve: "P-256",
                  keyValue,
                  rpId: "b.example.com",
                },
                {
                  credentialId: "b64.Y3JlZA",
                  keyAlgorithm: "ECDSA",
                  keyCurve: "P-384",
                  keyValue,
                  rpId: "c.example.com",
                },
              ],
            },
          },
        ],
      }),
    );
    expect(result).toEqual({ ok: true, passkeys: [], skipped: 3 });
  });

  test("a file that is not a Bitwarden export says so", () => {
    expect(bitwardenPasskeys("not json").ok).toBe(false);
    expect(bitwardenPasskeys("{}").ok).toBe(false);
    expect(
      bitwardenPasskeys(JSON.stringify({ items: [{ name: "x", login: {} }] })),
    ).toEqual({ ok: false, error: "That export has no passkeys in it." });
  });
});

describe("SV-03: copy and the TOTP countdown", () => {
  test("a copied value is cleared only while the clipboard still holds it", async () => {
    const writes: string[] = [];
    let current = "";
    let run: (() => void) | undefined;
    const clipboard = {
      writeText: async (text: string) => {
        writes.push(text);
        current = text;
      },
      readText: async () => current,
    };
    const copied = await copyWithClear(clipboard, "secret", 30_000, (fn) => {
      run = fn;
    });
    expect(copied).toBe(true);
    expect(writes).toEqual(["secret"]);
    current = "something else";
    run?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(writes).toEqual(["secret"]);
  });

  test("it clears the value when the clipboard still has it, and skips when unreadable", async () => {
    const writes: string[] = [];
    let current = "";
    let run: (() => void) | undefined;
    await copyWithClear(
      {
        writeText: async (text) => {
          writes.push(text);
          current = text;
        },
        readText: async () => current,
      },
      "secret",
      1,
      (fn) => {
        run = fn;
      },
    );
    run?.();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(writes).toEqual(["secret", ""]);

    const noRead: string[] = [];
    await copyWithClear(
      { writeText: async (text) => void noRead.push(text) },
      "secret",
      1,
      (fn) => fn(),
    );
    await Promise.resolve();
    expect(noRead).toEqual(["secret"]);
    expect(await copyWithClear(undefined, "secret", 1)).toBe(false);
  });

  test("the TOTP countdown never goes negative", () => {
    expect(totpSecondsLeft(NOW + 24_000, NOW)).toBe(24);
    expect(totpSecondsLeft(NOW - 1, NOW)).toBe(0);
  });
});

describe("SV-12: a sudo password", () => {
  const sudoDraft = (over: { device?: string; password?: string } = {}) => ({
    name: "PC sudo",
    bots: "all" as const,
    expiry: DEFAULT_EXPIRY,
    device: f.pc.id as string,
    password: "pc-sudo-pw",
    ...over,
  });

  test("sends its device as a field and the password as its one value", () => {
    const payload = vaultPayload("sudo", sudoDraft(), NOW);
    expect(payload).toEqual({
      ok: true,
      type: "sudo",
      fields: { name: "PC sudo", bots: "all", device: f.pc.id },
      values: { type: "sudo", password: "pc-sudo-pw" },
      expiresIn: null,
    });
  });

  test("needs a device and a password, and the refusal never repeats the password", () => {
    expect(vaultPayload("sudo", sudoDraft({ device: "" }), NOW)).toEqual({
      ok: false,
      error: VAULT_SUDO_DEVICE_ERROR,
    });
    expect(vaultPayload("sudo", sudoDraft({ password: "" }), NOW)).toEqual({
      ok: false,
      error: VAULT_SUDO_PASSWORD_ERROR,
    });
    const long = "x".repeat(16_384);
    const refused = vaultPayload("sudo", sudoDraft({ password: long }), NOW);
    expect(refused).toEqual({ ok: false, error: VAULT_SUDO_PASSWORD_ERROR });
  });

  test("its row names the device, or says it is gone", () => {
    const item: VaultItem = {
      ...f.vaultCard,
      type: "sudo",
      name: "PC sudo",
      device: f.pc.id,
    };
    expect(vaultSubtitle(item, [f.pc])).toBe(`Sudo on ${f.pc.name}`);
    expect(vaultSubtitle(item, [])).toBe(
      "Sudo on a device that is no longer paired",
    );
  });

  test("only the user's own devices that are still paired are offered", () => {
    const shared = { ...f.vm, userId: f.member.id };
    const revoked = { ...f.phone, revokedAt: NOW };
    expect(
      vaultSudoDevices([f.pc, shared, revoked], f.owner.id).map((d) => d.id),
    ).toEqual([f.pc.id]);
    expect(vaultSudoDevices([f.pc], undefined)).toEqual([]);
  });
});

describe("SSH keys in Vault helpers", () => {
  const sshDraft = (
    over: Partial<{
      name: string;
      privateKey: string;
      passphrase: string;
      sshUsername: string;
      hosts: string;
      note: string;
    }> = {},
  ) => ({
    name: "Prod Server",
    bots: "all" as const,
    expiry: DEFAULT_EXPIRY,
    privateKey:
      "-----BEGIN OPENSSH PRIVATE KEY-----\nabc123\n-----END OPENSSH PRIVATE KEY-----",
    passphrase: "",
    sshUsername: "deploy",
    hosts: "203.0.113.10, prod.example.com:2222",
    note: "",
    ...over,
  });

  test("validates ssh_key paste payload and vaultSshGeneratePayload", () => {
    const payload = vaultPayload("ssh_key", sshDraft(), NOW);
    expect(payload).toEqual({
      ok: true,
      type: "ssh_key",
      fields: {
        name: "Prod Server",
        bots: "all",
        sshUsername: "deploy",
        hosts: ["203.0.113.10", "prod.example.com:2222"],
      },
      values: {
        type: "ssh_key",
        privateKey:
          "-----BEGIN OPENSSH PRIVATE KEY-----\nabc123\n-----END OPENSSH PRIVATE KEY-----\n",
      },
      expiresIn: null,
    });

    expect(
      vaultPayload("ssh_key", sshDraft({ privateKey: "bad-key" }), NOW).ok,
    ).toBe(false);
    expect(
      vaultPayload("ssh_key", sshDraft({ sshUsername: "-oBadOption" }), NOW).ok,
    ).toBe(false);
    expect(
      vaultPayload("ssh_key", sshDraft({ hosts: "https://not-host/path" }), NOW)
        .ok,
    ).toBe(false);

    const gen = vaultSshGeneratePayload(
      {
        name: "Generated VPS",
        bots: "all",
        expiry: DEFAULT_EXPIRY,
        sshUsername: "root",
        hosts: "203.0.113.10",
        note: "Auto-generated",
      },
      NOW,
    );
    expect(gen).toEqual({
      ok: true,
      params: {
        name: "Generated VPS",
        bots: "all",
        sshUsername: "root",
        hosts: ["203.0.113.10"],
        note: "Auto-generated",
      },
    });
  });

  test("formats ssh_key subtitle and matches ssh metadata in query search", () => {
    expect(vaultSubtitle(f.vaultSshKey)).toBe("ED25519");
    expect(
      vaultSubtitle({
        ...f.vaultSshKey,
        sshUsername: "deploy",
        hosts: ["203.0.113.10", "bastion.example:2222"],
        fingerprint: "SHA256:abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG",
        hasPassphrase: true,
      }),
    ).toBe("ED25519");
    const { keyType: _keyType, ...sshWithoutKeyType } = f.vaultSshKey;
    expect(vaultSubtitle(sshWithoutKeyType)).toBe("SSH key");
    expect(vaultMatchesQuery(f.vaultSshKey, "203.0.113.10")).toBe(true);
    expect(vaultMatchesQuery(f.vaultSshKey, "deploy")).toBe(true);
    expect(vaultMatchesQuery(f.vaultSshKey, "ed25519")).toBe(true);
    expect(vaultMatchesQuery(f.vaultSshKey, "unrelated")).toBe(false);
  });

  test("rejects common SSH key paste mistakes with specific fixed sentences", () => {
    expect(
      vaultPayload(
        "ssh_key",
        sshDraft({ privateKey: "PuTTY-User-Key-File-3: ssh-ed25519" }),
        NOW,
      ),
    ).toEqual({ ok: false, error: VAULT_SSH_PUTTY_ERROR });

    expect(
      vaultPayload(
        "ssh_key",
        sshDraft({ privateKey: "ssh-ed25519 AAAAC3Nza user@host" }),
        NOW,
      ),
    ).toEqual({ ok: false, error: VAULT_SSH_PUBLIC_KEY_ERROR });

    expect(
      vaultPayload(
        "ssh_key",
        sshDraft({ privateKey: "---- BEGIN SSH2 PUBLIC KEY ----\nAAAA" }),
        NOW,
      ),
    ).toEqual({ ok: false, error: VAULT_SSH_RFC4716_ERROR });

    expect(
      vaultPayload(
        "ssh_key",
        sshDraft({ privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc" }),
        NOW,
      ),
    ).toEqual({ ok: false, error: VAULT_SSH_KEY_ERROR });

    expect(
      vaultPayload(
        "ssh_key",
        sshDraft({
          privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${"A".repeat(16_384)}\n-----END OPENSSH PRIVATE KEY-----`,
        }),
        NOW,
      ),
    ).toEqual({ ok: false, error: VAULT_SSH_KEY_TOO_LONG_ERROR });
  });

  test("maps Hub InvalidParams errors to field-specific fixed sentences without echoing values", () => {
    expect(
      vaultErrorText(
        new RpcError(
          ErrorCode.InvalidParams,
          "values.passphrase: this private key requires a passphrase",
        ),
      ),
    ).toBe(VAULT_SSH_PASSPHRASE_REQUIRED_ERROR);

    expect(
      vaultErrorText(
        new RpcError(
          ErrorCode.InvalidParams,
          "values.passphrase: incorrect passphrase for this private key",
        ),
      ),
    ).toBe(VAULT_SSH_PASSPHRASE_INCORRECT_ERROR);

    expect(
      vaultErrorText(
        new RpcError(
          ErrorCode.InvalidParams,
          "values.privateKey: unsupported SSH key type",
        ),
      ),
    ).toBe(VAULT_SSH_UNSUPPORTED_ERROR);

    expect(
      vaultErrorText(
        new RpcError(
          ErrorCode.InvalidParams,
          "values.privateKey: key body contains invalid characters",
        ),
      ),
    ).toBe(VAULT_SSH_BODY_ERROR);

    expect(
      vaultErrorText(
        new RpcError(
          ErrorCode.InvalidParams,
          "values.privateKey: could not parse SSH private key",
        ),
      ),
    ).toBe(VAULT_SSH_PARSE_ERROR);

    expect(
      vaultErrorText(
        new RpcError(ErrorCode.InvalidParams, "invalid params", [
          { path: "fields.hosts", message: "invalid" },
        ]),
      ),
    ).toBe(VAULT_SSH_HOSTS_ERROR);

    expect(
      vaultErrorText(
        new RpcError(ErrorCode.InvalidParams, "unknown secret-abc-123 failure"),
      ),
    ).toBe("The Hub refused one of those fields. Check them and try again.");

    expect(
      vaultErrorText(
        new RpcError(
          ErrorCode.InvalidParams,
          "values.password: must be a single-line password",
        ),
      ),
    ).toBe(VAULT_SSH_PASSWORD_MULTILINE_ERROR);

    expect(
      vaultErrorText(
        new RpcError(ErrorCode.InvalidParams, "invalid params", [
          { path: "values.password", message: "too long" },
        ]),
      ),
    ).toBe(VAULT_SSH_PASSWORD_ERROR);
  });

  test("builds prefilled authorized_keys one-liner and validates SSH password credentials", () => {
    expect(
      sshInstallCommand(
        "  ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKey prod@host\n",
      ),
    ).toBe(
      "mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKey prod@host' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys",
    );

    expect(
      sshInstallCommand("ssh-ed25519 AAAAC3 user's\u0007-key\nignored-second"),
    ).toBe(
      "mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo 'ssh-ed25519 AAAAC3 user'\\''s-key' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys",
    );

    const pwPayload = vaultPayload(
      "ssh_key",
      {
        name: "VPS Password",
        bots: "all",
        expiry: DEFAULT_EXPIRY,
        auth: "password",
        privateKey: "",
        passphrase: "",
        password: "secret-password ",
        sshUsername: "ubuntu",
        hosts: "203.0.113.10:22",
        note: "",
      },
      NOW,
    );
    expect(pwPayload).toEqual({
      ok: true,
      type: "ssh_key",
      fields: {
        name: "VPS Password",
        bots: "all",
        sshUsername: "ubuntu",
        hosts: ["203.0.113.10:22"],
      },
      values: {
        type: "ssh_key",
        password: "secret-password ",
      },
      expiresIn: null,
    });

    expect(
      vaultPayload(
        "ssh_key",
        {
          ...sshDraft({ sshUsername: "" }),
          auth: "password",
          password: "secret",
        },
        NOW,
      ),
    ).toEqual({ ok: false, error: VAULT_SSH_PASSWORD_USERNAME_ERROR });

    expect(
      vaultPayload(
        "ssh_key",
        {
          ...sshDraft({ sshUsername: "ubuntu" }),
          auth: "password",
          password: "",
        },
        NOW,
      ),
    ).toEqual({ ok: false, error: VAULT_SSH_PASSWORD_ERROR });

    expect(
      vaultPayload(
        "ssh_key",
        {
          ...sshDraft({ sshUsername: "ubuntu" }),
          auth: "password",
          password: "line1\nline2",
        },
        NOW,
      ),
    ).toEqual({ ok: false, error: VAULT_SSH_PASSWORD_MULTILINE_ERROR });

    const pwItem: VaultItem = {
      ...f.vaultSshKey,
      sshAuth: "password",
      hasPassword: true,
    };
    expect(vaultSubtitle(pwItem)).toBe("Password");
    expect(vaultMatchesQuery(pwItem, "password")).toBe(true);
  });

  test("validates SSH-enabled sudo payloads, ssh_key remote sudo options, error mappings, and subtitles", () => {
    // 1. Sudo targeting SSH hosts + username
    expect(
      vaultPayload(
        "sudo",
        {
          name: "Prod Box Sudo",
          bots: "all",
          expiry: DEFAULT_EXPIRY,
          target: "ssh",
          device: "",
          hosts: "198.51.100.10:22",
          sshUsername: "ubuntu",
          password: "sudo-ssh-login-pw",
        },
        NOW,
      ),
    ).toEqual({
      ok: true,
      type: "sudo",
      fields: {
        name: "Prod Box Sudo",
        bots: "all",
        hosts: ["198.51.100.10:22"],
        sshUsername: "ubuntu",
      },
      values: { type: "sudo", password: "sudo-ssh-login-pw" },
      expiresIn: null,
    });

    // 2. Sudo targeting device + linked SSH credential
    expect(
      vaultPayload(
        "sudo",
        {
          name: "Both Target Sudo",
          bots: "all",
          expiry: DEFAULT_EXPIRY,
          target: "device",
          alsoSsh: true,
          device: f.pc.id,
          sshItem: f.vaultSshKey.id,
          password: "combined-sudo-pw",
        },
        NOW,
      ),
    ).toEqual({
      ok: true,
      type: "sudo",
      fields: {
        name: "Both Target Sudo",
        bots: "all",
        device: f.pc.id,
        sshItem: f.vaultSshKey.id,
      },
      values: { type: "sudo", password: "combined-sudo-pw" },
      expiresIn: null,
    });

    // Rejects SSH sudo with missing target or multiline password
    expect(
      vaultPayload(
        "sudo",
        {
          name: "Missing SSH Target",
          bots: "all",
          expiry: DEFAULT_EXPIRY,
          target: "ssh",
          device: "",
          hosts: "",
          sshItem: "",
          password: "pw",
        },
        NOW,
      ),
    ).toEqual({ ok: false, error: VAULT_SUDO_SSH_TARGET_ERROR });

    expect(
      vaultPayload(
        "sudo",
        {
          name: "Multiline SSH Sudo",
          bots: "all",
          expiry: DEFAULT_EXPIRY,
          target: "ssh",
          device: "",
          hosts: "198.51.100.10",
          password: "line1\nline2",
        },
        NOW,
      ),
    ).toEqual({ ok: false, error: VAULT_SUDO_SSH_PASSWORD_MULTILINE_ERROR });

    // 3. SSH password item reusing password vs separate sudoPassword, plus key & generate with sudoPassword
    expect(
      vaultPayload(
        "ssh_key",
        {
          ...sshDraft({ sshUsername: "ubuntu" }),
          auth: "password",
          password: "ssh-pw",
          sudoUsesSshPassword: true,
          sudoPassword: "ignored-when-reusing",
        },
        NOW,
      ),
    ).toEqual({
      ok: true,
      type: "ssh_key",
      fields: {
        name: "Prod Server",
        bots: "all",
        sshUsername: "ubuntu",
        hosts: ["203.0.113.10", "prod.example.com:2222"],
        sudoUsesSshPassword: true,
      },
      values: { type: "ssh_key", password: "ssh-pw" },
      expiresIn: null,
    });

    expect(
      vaultPayload(
        "ssh_key",
        {
          ...sshDraft({ sshUsername: "ubuntu" }),
          auth: "password",
          password: "ssh-pw",
          sudoUsesSshPassword: false,
          sudoPassword: "separate-sudo-pw",
        },
        NOW,
      ),
    ).toEqual({
      ok: true,
      type: "ssh_key",
      fields: {
        name: "Prod Server",
        bots: "all",
        sshUsername: "ubuntu",
        hosts: ["203.0.113.10", "prod.example.com:2222"],
      },
      values: {
        type: "ssh_key",
        password: "ssh-pw",
        sudoPassword: "separate-sudo-pw",
      },
      expiresIn: null,
    });

    expect(
      vaultPayload(
        "ssh_key",
        {
          ...sshDraft(),
          sudoPassword: "line1\nline2",
        },
        NOW,
      ),
    ).toEqual({ ok: false, error: VAULT_SSH_SUDO_PASSWORD_MULTILINE_ERROR });

    expect(
      vaultSshGeneratePayload(
        {
          name: "Gen Sudo",
          bots: "all",
          expiry: DEFAULT_EXPIRY,
          sudoPassword: "gen-sudo-pw",
          sshUsername: "deploy",
          hosts: "203.0.113.10",
          note: "",
        },
        NOW,
      ),
    ).toEqual({
      ok: true,
      params: {
        name: "Gen Sudo",
        bots: "all",
        sshUsername: "deploy",
        hosts: ["203.0.113.10"],
        sudoPassword: "gen-sudo-pw",
      },
    });

    // 4. Sudo subtitles for SSH-targeted & combined items
    const sshKeyRef: VaultItem = { ...f.vaultSshKey, name: "Prod Key" };
    expect(
      vaultSubtitle(
        {
          ...f.vaultCard,
          type: "sudo",
          sshItem: sshKeyRef.id,
        },
        [f.pc],
        [sshKeyRef],
      ),
    ).toBe("Sudo for Prod Key");
    expect(
      vaultSubtitle(
        {
          ...f.vaultCard,
          type: "sudo",
          hosts: ["198.51.100.10"],
          sshUsername: "ubuntu",
        },
        [f.pc],
        [],
      ),
    ).toBe("SSH & sudo · ubuntu@198.51.100.10");
    expect(
      vaultSubtitle(
        {
          ...f.vaultCard,
          type: "sudo",
          device: f.pc.id,
          hosts: ["198.51.100.10"],
        },
        [f.pc],
        [],
      ),
    ).toBe(`Sudo on ${f.pc.name} · SSH & sudo · 198.51.100.10`);

    // 5. Server error mappings never echo secret values
    expect(
      vaultErrorText(
        new RpcError(
          ErrorCode.InvalidParams,
          "values.sudoPassword: must be a single-line password",
        ),
      ),
    ).toBe(VAULT_SSH_SUDO_PASSWORD_MULTILINE_ERROR);
    expect(
      vaultErrorText(
        new RpcError(
          ErrorCode.InvalidParams,
          "values.password: must be a single-line password for SSH",
        ),
      ),
    ).toBe(VAULT_SUDO_SSH_PASSWORD_MULTILINE_ERROR);
    expect(
      vaultErrorText(
        new RpcError(ErrorCode.InvalidParams, "values.sudoPassword: invalid"),
      ),
    ).toBe(VAULT_SSH_SUDO_PASSWORD_ERROR);
  });
});

describe("API key allowed sites helpers", () => {
  test("validateApiKeyHostEntry normalizes hosts and https URLs and rejects invalid/private/duplicate/over-limit entries", () => {
    expect(validateApiKeyHostEntry("api.tavily.com", [])).toEqual({
      ok: true,
      host: "api.tavily.com",
    });
    expect(
      validateApiKeyHostEntry("https://OceanOfPDF.com:443/book?id=1", []),
    ).toEqual({
      ok: true,
      host: "oceanofpdf.com",
    });
    expect(validateApiKeyHostEntry("API.Example.org:8443", [])).toEqual({
      ok: true,
      host: "api.example.org:8443",
    });

    expect(
      validateApiKeyHostEntry("https://API.Tavily.com/v1", ["api.tavily.com"]),
    ).toEqual({
      ok: false,
      error: VAULT_API_KEY_HOSTS_DUPLICATE_ERROR,
    });

    const full = Array.from({ length: 16 }, (_, i) => `h${i}.example.com`);
    expect(validateApiKeyHostEntry("h16.example.com", full)).toEqual({
      ok: false,
      error: VAULT_API_KEY_HOSTS_LIMIT_ERROR,
    });

    for (const bad of [
      "",
      "http://api.example.com",
      "127.0.0.1",
      "169.254.169.254",
      "localhost",
      "metadata.google.internal",
      "*.example.com",
    ]) {
      const res = validateApiKeyHostEntry(bad, []);
      expect(res.ok).toBe(false);
    }
  });

  test("vaultPayload includes normalized explicit hosts for api_key and maps server host errors cleanly", () => {
    const withHosts = vaultPayload(
      "api_key",
      apiDraft({
        name: "Custom",
        key: "custom-key",
        hosts: ["https://API.Custom.Org/v1", "api2.custom.org:8443"],
      }),
      NOW,
    );
    expect(withHosts.ok).toBe(true);
    if (withHosts.ok) {
      expect(withHosts.fields.hosts).toEqual([
        "api.custom.org",
        "api2.custom.org:8443",
      ]);
    }

    const dupHosts = vaultPayload(
      "api_key",
      apiDraft({
        name: "Custom",
        key: "custom-key",
        hosts: ["api.custom.org", "https://API.CUSTOM.ORG:443/search"],
      }),
      NOW,
    );
    expect(dupHosts).toEqual({
      ok: false,
      error: VAULT_API_KEY_HOSTS_DUPLICATE_ERROR,
    });

    expect(
      vaultErrorText(
        new RpcError(ErrorCode.InvalidParams, "fields.hosts: duplicate host"),
      ),
    ).toBe("Allowed sites: remove duplicate sites and try again.");
    expect(
      vaultErrorText(
        new RpcError(
          ErrorCode.InvalidParams,
          "fields.hosts: IP addresses aren't allowed for API keys",
        ),
      ),
    ).toBe(
      "Allowed sites: IP addresses aren't allowed for API keys. Enter a domain name.",
    );
    expect(
      vaultErrorText(
        new RpcError(
          ErrorCode.InvalidParams,
          "fields.hosts: Enter a valid domain name",
        ),
      ),
    ).toBe(VAULT_API_KEY_HOSTS_ERROR);
  });
});
