import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  type ClientConnection,
  createEventStream,
  createLogger,
  createQuarantine,
  createVaultItems,
  openVault,
  USER_SECRET_KIND,
} from "@bokybot/hub";
import { memoryStorage, seedTenant, T0 } from "@bokybot/hub/testing";
import {
  type BotId,
  type DeviceId,
  ErrorCode,
  type Event,
  RpcError,
  type UserId,
  type UserSecret,
  type VaultItem,
} from "@bokybot/protocol";
import { secretsRepo } from "../secrets/repo.ts";

const TEST_DEVICE = "dev_00000000000000000000000001" as DeviceId;

/**
 * SV-02's Hub side: the `vault.*` methods, the expiry sweep, the derived metadata and the
 * `vault_list` tool. The clock is injected everywhere, so "a minute later" is a variable,
 * never a sleep.
 */
function setup() {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  let clock = T0;
  const now = () => clock;
  const advance = (ms: number) => {
    clock += ms;
  };
  const events: Event[] = [];
  /** Silent output, but it still registers secrets: `scrubKnown` is how a test sees one. */
  const logger = createLogger({ level: "silent" });
  const stream = createEventStream({
    storage,
    logger,
    now,
    onEvents: (_userId, batch) => events.push(...batch),
  });
  const vault = openVault({
    db: storage.db,
    dataDir: "/nonexistent/data",
    key: {
      secretFile: "/nonexistent/secret",
      secretFileRequired: false,
      envSecret: randomBytes(32).toString("base64"),
    },
    logger,
    now,
  });
  const quarantine = createQuarantine({
    db: storage.db,
    vault,
    stream,
    logger,
    now,
  });
  const policyChanges: { userId: UserId; handle?: string }[] = [];
  const items = createVaultItems({
    db: storage.db,
    vault,
    stream,
    audit: storage.audit,
    quarantine,
    logger,
    ownsDevice: (uid, did) => uid === alice.user.id && did === TEST_DEVICE,
    onSecretPolicyChanged: (userId, handle) => {
      policyChanges.push({ userId, ...(handle ? { handle } : {}) });
    },
    now,
  });
  // biome-ignore lint/suspicious/noExplicitAny: test-only dispatch across method types
  type Dispatch = (conn: ClientConnection, params: unknown) => any;
  const methods = (items.handler.client.methods ?? {}) as Record<
    string,
    Dispatch
  >;
  const call = (userId: UserId, method: string, params: unknown) =>
    (methods[method] as Dispatch)(
      { identity: { userId } } as unknown as ClientConnection,
      params,
    );
  const secrets = secretsRepo(storage.db);

  const add = (userId: UserId, params: Record<string, unknown>) => {
    const res = call(userId, "vault.add", {
      fields: { name: "Item", bots: "all" },
      ...params,
    });
    return res instanceof Promise ? res.then((r) => r.item) : res.item;
  };

  const list = (userId: UserId) =>
    call(userId, "vault.list", {}).items as VaultItem[];

  const runTool = (
    userId: UserId,
    botId: BotId,
    args: unknown,
    botOwner: UserId = userId,
  ) =>
    items.tool.run(args as Record<string, unknown>, {
      userId,
      bot: { id: botId, userId: botOwner } as never,
      tainted: false,
      signal: new AbortController().signal,
    });

  /** An H-61 secret, as `secret.submit` stores one. */
  const legacy = (
    userId: UserId,
    label: string,
    use: UserSecret["use"],
    botId: BotId,
    value: string,
  ) => {
    const ref = vault.put(userId, USER_SECRET_KIND, value);
    secrets.addSecret(userId, {
      handle: ref,
      label,
      use,
      botId,
      createdAt: now(),
    });
    return ref;
  };

  return {
    storage,
    db: storage.db,
    alice,
    bob,
    vault,
    quarantine,
    items,
    call,
    add,
    list,
    runTool,
    legacy,
    secrets,
    events,
    policyChanges,
    logger,
    now,
    advance,
  };
}

function rpc(fn: () => unknown): RpcError {
  try {
    fn();
  } catch (e) {
    if (e instanceof RpcError) return e;
    throw e;
  }
  throw new Error("expected an RpcError");
}

const API_KEY = {
  type: "api_key",
  fields: { name: "Tavily", service: "tavily", bots: "all" },
  values: { type: "api_key", key: "tvly-sv02-0123456789abcdef" },
};

describe("vault.add", () => {
  test("an api key takes its hosts and env name from the service and keeps the key sealed", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, API_KEY);
    expect(item.type).toBe("api_key");
    expect(item.hosts).toEqual(["api.tavily.com"]);
    expect(item.envName).toBe("TAVILY_API_KEY");
    expect(item.source).toBe("settings");
    expect(item.status).toBe("active");
    expect(JSON.stringify(item)).not.toContain(API_KEY.values.key);
    expect(h.vault.has(h.alice.user.id, item.id)).toBe(true);
    const last = h.events[h.events.length - 1];
    expect(last?.type).toBe("vault.changed");
    const changed = (last?.data ?? {}) as { item?: { id?: string } };
    expect(changed.item?.id).toBe(item.id);
  });

  test("a name and a key are enough: the key's prefix names the service (SV-11)", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, {
      type: "api_key",
      fields: { name: "Web search key", bots: "all" },
      values: { type: "api_key", key: "tvly-sv11-0123456789abcdef" },
    });
    expect(item.service).toBe("tavily");
    expect(item.hosts).toEqual(["api.tavily.com"]);
    expect(item.envName).toBe("TAVILY_API_KEY");
    // A recognised service turns on the powers it can for this key.
    expect(item.useFor).toEqual(["web_search"]);
  });

  test("a name keyword names the service when the key says nothing (SV-11)", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, {
      type: "api_key",
      fields: { name: "My NanoGPT key", bots: "all" },
      values: { type: "api_key", key: "nano-0123456789abcdef" },
    });
    expect(item.service).toBe("nanogpt");
    expect(item.hosts).toEqual(["nano-gpt.com"]);
    expect(item.envName).toBe("NANOGPT_API_KEY");
  });

  test("an unknown key is stored with no hosts, and its env name is derived", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, {
      type: "api_key",
      fields: { name: "My new key", bots: "all" },
      values: { type: "api_key", key: "abc-0123456789abcdef" },
    });
    expect(item.service).toBe("custom");
    expect(item.hosts).toBeUndefined();
    expect(item.envName).toBe("MY_NEW_KEY");
  });

  test("two derived env names stay unique by taking _2", () => {
    const h = setup();
    const add = (name: string, key: string) =>
      h.add(h.alice.user.id, {
        type: "api_key",
        fields: { name, bots: "all" },
        values: { type: "api_key", key },
      });
    expect(add("My new key", "abc-0123456789abcdef").envName).toBe(
      "MY_NEW_KEY",
    );
    expect(add("My new key", "def-0123456789abcdef").envName).toBe(
      "MY_NEW_2_KEY",
    );
  });

  test("a custom key keeps the host and env name the user gave", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, {
      type: "api_key",
      fields: {
        name: "Other",
        service: "custom",
        hosts: ["api.example.com"],
        envName: "EXAMPLE_API_KEY",
        bots: "all",
      },
      values: { type: "api_key", key: "custom-key-0123456789" },
    });
    expect(item.hosts).toEqual(["api.example.com"]);
    expect(item.envName).toBe("EXAMPLE_API_KEY");
    expect(item.service).toBe("custom");
  });

  test("values of another type are InvalidParams naming values.type", () => {
    const h = setup();
    const e = rpc(() =>
      h.add(h.alice.user.id, {
        ...API_KEY,
        values: { type: "login", username: "alice" },
      }),
    );
    expect(e.code).toBe(ErrorCode.InvalidParams);
    expect(e.message).toContain("values.type");
  });

  test("a login records which values it holds and needs at least one site", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, {
      type: "login",
      fields: {
        name: "Bank",
        sites: [{ host: "bank.example", match: "domain" }],
        bots: "all",
      },
      values: {
        type: "login",
        username: "alice",
        password: "correct horse battery staple",
        totp: "JBSWY3DPEHPK3PXP",
      },
    });
    expect(item.hasUsername).toBe(true);
    expect(item.hasPassword).toBe(true);
    expect(item.hasTotp).toBe(true);
    expect(item.hasNote).toBe(false);
    expect(item.sites).toEqual([{ host: "bank.example", match: "domain" }]);

    const missing = rpc(() =>
      h.add(h.alice.user.id, {
        type: "login",
        fields: { name: "Bank", bots: "all" },
        values: { type: "login", password: "x" },
      }),
    );
    expect(missing.code).toBe(ErrorCode.InvalidParams);
    expect(missing.message).toContain("fields.sites");
  });

  test("a passkey's site is its rpId, and the rpId is shown as metadata", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, {
      type: "passkey",
      fields: { name: "GitHub", bots: "all" },
      values: {
        type: "passkey",
        credentialId: "credential-id",
        keyValue: "private-key-pkcs8",
        rpId: "github.com",
        counter: 0,
        discoverable: true,
      },
    });
    expect(item.rpId).toBe("github.com");
    expect(item.sites).toEqual([{ host: "github.com", match: "host" }]);
    expect(item.hasPassword).toBe(false);
  });

  test("a card keeps digits only and derives its brand and last four", () => {
    const h = setup();
    const card = (number: string, name: string) =>
      h.add(h.alice.user.id, {
        type: "card",
        fields: { name, bots: "all" },
        values: {
          type: "card",
          number,
          expMonth: "11",
          expYear: "2030",
          cardholderName: "A Person",
        },
      });
    const visa = card("4111 1111 1111 1111", "Visa");
    expect(visa.brand).toBe("visa");
    expect(visa.last4).toBe("1111");
    expect(card("5555-5555-5555-4444", "MC").brand).toBe("mastercard");
    expect(card("2221 0000 0000 0009", "MC 2").brand).toBe("mastercard");
    expect(card("2720 0000 0000 0000", "MC 3").brand).toBe("mastercard");
    expect(card("2220 0000 0000 0000", "not MC").brand).toBe("card");
    expect(card("3782 822463 10005", "Amex").brand).toBe("amex");
    expect(card("378282246310005", "Amex").last4).toBe("0005");
    expect(card("6011 1111 1111 1117", "Discover").brand).toBe("discover");
    expect(card("6500 0000 0000 0000", "Discover 2").brand).toBe("discover");
    expect(card("9999 9999 9999 9999", "Other").brand).toBe("card");

    const revealed = h.call(h.alice.user.id, "vault.reveal", {
      id: card("4111 1111 1111 1111", "Visa again").id,
    }).values;
    expect(revealed.number).toBe("4111111111111111");
  });

  test("every value field worth scrubbing is registered for redaction when stored", () => {
    const h = setup();
    const password = "correct-horse-battery-staple";
    const seed = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
    h.add(h.alice.user.id, {
      type: "login",
      fields: {
        name: "Bank",
        sites: [{ host: "bank.example", match: "domain" }],
        bots: "all",
      },
      values: { type: "login", username: "alice", password, totp: seed },
    });
    h.add(h.alice.user.id, API_KEY);
    // Seconds later an error, a trace step or the chat says the same text: SEC-23's
    // registration is what turns it into `[redacted]` (the blob is JSON, so the vault
    // registers each field, not the whole `{...}` string).
    expect(h.logger.scrubKnown(password)).toBe("[redacted]");
    expect(h.logger.scrubKnown(seed)).toBe("[redacted]");
    expect(h.logger.scrubKnown(API_KEY.values.key)).not.toBe(
      API_KEY.values.key,
    );
  });

  test("expiresIn is turned into expiresAt with the Hub's own clock", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, { ...API_KEY, expiresIn: 600 });
    expect(item.expiresAt).toBe(T0 + 600_000);
  });
});

describe("vault.list", () => {
  test("is newest first and excludes an expired item at once", () => {
    const h = setup();
    const first = h.add(h.alice.user.id, API_KEY);
    h.advance(1000);
    const second = h.add(h.alice.user.id, {
      ...API_KEY,
      fields: { ...API_KEY.fields, name: "Second" },
    });
    h.advance(1000);
    const expiring = h.add(h.alice.user.id, {
      ...API_KEY,
      expiresIn: 60,
      fields: { ...API_KEY.fields, name: "Short lived" },
    });
    expect(h.list(h.alice.user.id).map((i) => i.id)).toEqual([
      expiring.id,
      second.id,
      first.id,
    ]);
    h.advance(60_000);
    expect(h.list(h.alice.user.id).map((i) => i.id)).toEqual([
      second.id,
      first.id,
    ]);
    expect(
      rpc(() => h.call(h.alice.user.id, "vault.reveal", { id: expiring.id }))
        .code,
    ).toBe(ErrorCode.NotFound);
  });

  test("lists the H-61 secrets as legacy api keys, with the hosts their use is bound to", () => {
    const h = setup();
    const http = h.legacy(
      h.alice.user.id,
      "Bank key",
      { kind: "http", host: "bank.example" },
      h.alice.bot.id,
      "legacy-http-secret-0123456789",
    );
    const provider = h.legacy(
      h.alice.user.id,
      "OpenRouter",
      { kind: "provider", preset: "openrouter" },
      h.alice.bot.id,
      "legacy-provider-secret-0123456789",
    );
    const file = h.legacy(
      h.alice.user.id,
      "Server password",
      { kind: "file", deviceId: h.alice.device.id, path: "/srv/secret" },
      h.alice.bot.id,
      "legacy-file-secret-0123456789",
    );
    const listed = h.list(h.alice.user.id);
    expect(listed.map((i) => i.source)).toEqual(["legacy", "legacy", "legacy"]);
    const byId = new Map(listed.map((i) => [i.id, i]));
    expect(byId.get(http)).toMatchObject({
      type: "api_key",
      name: "Bank key",
      hosts: ["bank.example"],
      bots: [h.alice.bot.id],
    });
    expect(byId.get(provider)).toMatchObject({
      name: "OpenRouter",
      hosts: ["openrouter.ai"],
    });
    expect(byId.get(file)).toMatchObject({ name: "Server password" });
    expect(byId.get(file)?.hosts).toBeUndefined();
    expect(JSON.stringify(listed)).not.toContain("legacy-http-secret");
  });
});

describe("vault.update", () => {
  test("merges fields, replaces the values under the same handle, and clears an expiry", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, { ...API_KEY, expiresIn: 600 });
    const key = "tvly-replacement-0123456789";
    h.advance(1000);
    const updated = h.call(h.alice.user.id, "vault.update", {
      id: item.id,
      fields: { name: "Renamed" },
      values: { type: "api_key", key },
      expiresIn: null,
    }).item;
    expect(updated.id).toBe(item.id);
    expect(updated.name).toBe("Renamed");
    expect(updated.expiresAt).toBeUndefined();
    expect(updated.updatedAt).toBeGreaterThan(item.updatedAt);
    const revealed = h.call(h.alice.user.id, "vault.reveal", {
      id: item.id,
    }).values;
    expect(revealed.key).toBe(key);
    expect(h.vault.has(h.alice.user.id, item.id)).toBe(true);
  });

  test("a new card number moves the brand and last four with it", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, {
      type: "card",
      fields: { name: "Card", bots: "all" },
      values: {
        type: "card",
        number: "4111111111111111",
        expMonth: "1",
        expYear: "30",
      },
    });
    const updated = h.call(h.alice.user.id, "vault.update", {
      id: item.id,
      values: {
        type: "card",
        number: "5555 5555 5555 4444",
        expMonth: "2",
        expYear: "31",
      },
    }).item;
    expect(updated.brand).toBe("mastercard");
    expect(updated.last4).toBe("4444");
  });

  test("values of another type are refused and the old ones stay", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, API_KEY);
    const e = rpc(() =>
      h.call(h.alice.user.id, "vault.update", {
        id: item.id,
        values: { type: "login", password: "x" },
      }),
    );
    expect(e.code).toBe(ErrorCode.InvalidParams);
    expect(e.message).toContain("values.type");
    expect(
      h.call(h.alice.user.id, "vault.reveal", { id: item.id }).values.key,
    ).toBe(API_KEY.values.key);
  });

  test("a field-only update keeps who may use the item, and an explicit all or list replaces it", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, {
      ...API_KEY,
      fields: { ...API_KEY.fields, bots: [h.alice.bot.id] },
    });
    const updated = h.call(h.alice.user.id, "vault.update", {
      id: item.id,
      fields: { name: "Renamed" },
    }).item;
    expect(updated.name).toBe("Renamed");
    // An absent `bots` leaves it alone: a rename must not widen a narrowed item.
    expect(updated.bots).toEqual([h.alice.bot.id]);
    // An explicit "all" widens it again.
    const widened = h.call(h.alice.user.id, "vault.update", {
      id: item.id,
      fields: { bots: "all" },
    }).item;
    expect(widened.bots).toBe("all");
    // An explicit list narrows an item that every bot could use.
    const all = h.add(h.alice.user.id, API_KEY);
    const narrowed = h.call(h.alice.user.id, "vault.update", {
      id: all.id,
      fields: { bots: [h.alice.bot.id] },
    }).item;
    expect(narrowed.bots).toEqual([h.alice.bot.id]);
  });

  test("an API key's edit keeps the note the simplified form never shows (SV-11 review)", () => {
    const h = setup();
    const note = "Team key, renew in May";
    const item = h.add(h.alice.user.id, {
      type: "api_key",
      fields: { name: "Web search", bots: "all" },
      values: { type: "api_key", key: "tvly-sv11-original-0123456789", note },
    });
    expect(item.hasNote).toBe(true);
    // A host a person approved later is part of the item, not of the catalogue.
    h.items.bindHost(h.alice.user.id, item.id, "api.extra.example", h.now());

    const renamed = h.call(h.alice.user.id, "vault.update", {
      id: item.id,
      // Exactly what packages/ui/src/vault.ts sends for an edited API key: name, bots,
      // `{type, key}` and no note. The Hub keeps the sealed note it already holds.
      fields: { name: "Web search key", bots: "all" },
      values: { type: "api_key", key: "tvly-sv11-original-0123456789" },
    }).item;
    expect(renamed.name).toBe("Web search key");
    expect(renamed.service).toBe("tavily");
    expect(renamed.hosts).toEqual(["api.tavily.com", "api.extra.example"]);
    expect(renamed.envName).toBe("TAVILY_API_KEY");
    expect(renamed.hasNote).toBe(true);
    expect(
      h.call(h.alice.user.id, "vault.reveal", { id: item.id }).values.note,
    ).toBe(note);
  });

  test("a rotation of the same provider's key keeps the hosts a person approved (SV-11 review)", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, {
      type: "api_key",
      fields: { name: "Search", bots: "all" },
      values: { type: "api_key", key: "tvly-sv11-old-0123456789" },
    });
    h.items.bindHost(h.alice.user.id, item.id, "api.extra.example", h.now());
    const rotated = h.call(h.alice.user.id, "vault.update", {
      id: item.id,
      fields: { name: "Search", bots: "all" },
      values: { type: "api_key", key: "tvly-sv11-new-0123456789" },
    }).item;
    expect(rotated.service).toBe("tavily");
    expect(rotated.hosts).toEqual(["api.tavily.com", "api.extra.example"]);
    expect(rotated.envName).toBe("TAVILY_API_KEY");
  });

  test("a different provider's key takes its own service and hosts (SV-11 review)", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, {
      type: "api_key",
      fields: { name: "Search", bots: "all" },
      values: { type: "api_key", key: "tvly-sv11-0123456789" },
    });
    const updated = h.call(h.alice.user.id, "vault.update", {
      id: item.id,
      // The simplified edit: a new name, a new key, and nothing else.
      fields: { name: "My Anthropic key", bots: "all" },
      values: { type: "api_key", key: "sk-ant-sv11-0123456789" },
    }).item;
    expect(updated.service).toBe("anthropic");
    expect(updated.hosts).toEqual(["api.anthropic.com"]);
    expect(updated.envName).toBe("ANTHROPIC_API_KEY");
    // Tavily's web-search power does not follow a key it never described.
    expect(updated.useFor ?? []).not.toContain("web_search");
  });

  test("a new unknown key drops the hosts approved for the old one (SV-11 review)", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, {
      type: "api_key",
      fields: { name: "Private key", bots: "all" },
      values: { type: "api_key", key: "alpha-sv11-0123456789" },
    });
    expect(item.hosts).toBeUndefined();
    h.items.bindHost(h.alice.user.id, item.id, "api.old.example", h.now());
    const updated = h.call(h.alice.user.id, "vault.update", {
      id: item.id,
      fields: { name: "Private key", bots: "all" },
      values: { type: "api_key", key: "beta-sv11-0123456789" },
    }).item;
    expect(updated.service).toBe("custom");
    expect(updated.hosts).toBeUndefined();
    expect(updated.envName).toBe("PRIVATE_KEY");
  });

  test("an explicit field from an API caller still wins over re-detection", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, API_KEY);
    const updated = h.call(h.alice.user.id, "vault.update", {
      id: item.id,
      fields: {
        name: "My Anthropic key",
        bots: "all",
        hosts: ["api.proxy.example"],
        envName: "MY_ANTHROPIC_KEY",
      },
      values: { type: "api_key", key: "sk-ant-sv11-0123456789" },
    }).item;
    expect(updated.service).toBe("anthropic");
    expect(updated.hosts).toEqual(["api.proxy.example"]);
    expect(updated.envName).toBe("MY_ANTHROPIC_KEY");
  });

  test("an unknown id and another user's are the same NotFound", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, API_KEY);
    const theirs = rpc(() =>
      h.call(h.bob.user.id, "vault.update", { id: item.id }),
    );
    const unknown = rpc(() =>
      h.call(h.bob.user.id, "vault.update", {
        id: "vlt_00000000000000000000000000",
      }),
    );
    expect(theirs.code).toBe(ErrorCode.NotFound);
    expect({ code: theirs.code, message: theirs.message }).toEqual({
      code: unknown.code,
      message: unknown.message,
    });
  });

  test("a legacy secret's binding can't change, but it can still be deleted", () => {
    const h = setup();
    const handle = h.legacy(
      h.alice.user.id,
      "Legacy",
      { kind: "http", host: "bank.example" },
      h.alice.bot.id,
      "legacy-secret-0123456789",
    );
    const e = rpc(() =>
      h.call(h.alice.user.id, "vault.update", {
        id: handle,
        fields: { name: "Renamed" },
      }),
    );
    expect(e.code).toBe(ErrorCode.Conflict);
    expect(
      h.call(h.alice.user.id, "vault.delete", { ids: [handle] }).deleted,
    ).toBe(1);
    expect(h.list(h.alice.user.id)).toEqual([]);
  });
});

describe("vault.reveal", () => {
  test("a login with a TOTP seed also returns the code that works now", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, {
      type: "login",
      fields: {
        name: "Bank",
        sites: [{ host: "bank.example", match: "domain" }],
        bots: "all",
      },
      values: {
        type: "login",
        username: "alice",
        totp: "JBSWY3DPEHPK3PXP",
      },
    });
    const revealed = h.call(h.alice.user.id, "vault.reveal", { id: item.id });
    expect(revealed.totp).toEqual({
      code: revealed.totp.code,
      period: 30,
      validUntil: T0 + 30_000,
    });
    expect(revealed.totp.code).toMatch(/^[0-9]{6}$/);
  });

  test("an unparseable TOTP seed reveals the login without a code", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, {
      type: "login",
      fields: {
        name: "Bank",
        sites: [{ host: "bank.example", match: "domain" }],
        bots: "all",
      },
      values: { type: "login", password: "pw", totp: "not-a-seed!" },
    });
    const revealed = h.call(h.alice.user.id, "vault.reveal", { id: item.id });
    expect(revealed.values.password).toBe("pw");
    expect(revealed.totp).toBeUndefined();
  });

  test("is audited with the handle and the name, never a value", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, API_KEY);
    h.call(h.alice.user.id, "vault.reveal", { id: item.id });
    const rows = h.storage.audit.list(h.alice.user.id);
    const revealed = rows.find((r) => r.kind === "vault.revealed");
    expect(revealed?.detail).toEqual({ handle: item.id, name: "Tavily" });
    expect(JSON.stringify(rows)).not.toContain(API_KEY.values.key);
  });
});

describe("vault.delete and vault.revoke", () => {
  test("delete removes the row and its vault entry and announces the ids", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, API_KEY);
    expect(h.call(h.alice.user.id, "vault.delete", { ids: [item.id] })).toEqual(
      { deleted: 1 },
    );
    expect(h.list(h.alice.user.id)).toEqual([]);
    expect(h.vault.has(h.alice.user.id, item.id)).toBe(false);
    expect(h.events.at(-1)).toMatchObject({
      type: "vault.removed",
      data: { ids: [item.id] },
    });
  });

  test("another user's ids are skipped, not counted and not deleted", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, API_KEY);
    expect(h.call(h.bob.user.id, "vault.delete", { ids: [item.id] })).toEqual({
      deleted: 0,
    });
    expect(
      h.call(h.bob.user.id, "vault.revoke", {
        ids: [item.id],
        revoked: true,
      }),
    ).toEqual({ changed: 0 });
    expect(h.list(h.alice.user.id)[0]?.status).toBe("active");
  });

  test("revoke keeps the item, changes its status and restores it", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, API_KEY);
    expect(
      h.call(h.alice.user.id, "vault.revoke", {
        ids: [item.id],
        revoked: true,
      }),
    ).toEqual({ changed: 1 });
    expect(h.list(h.alice.user.id)[0]).toMatchObject({
      id: item.id,
      status: "revoked",
    });
    // Restoring needs no extra state; the same call flips it back.
    expect(
      h.call(h.alice.user.id, "vault.revoke", {
        ids: [item.id],
        revoked: false,
      }),
    ).toEqual({ changed: 1 });
    expect(h.list(h.alice.user.id)[0]?.status).toBe("active");
  });
});

describe("the expiry sweep", () => {
  test("deletes an expired item, its vault entry, and announces it once", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, { ...API_KEY, expiresIn: 60 });
    h.advance(60_000);
    expect(h.list(h.alice.user.id)).toEqual([]);
    const removedBefore = h.events.filter(
      (e) => e.type === "vault.removed",
    ).length;
    expect(h.items.sweep()).toBe(1);
    expect(h.vault.has(h.alice.user.id, item.id)).toBe(false);
    expect(h.events.filter((e) => e.type === "vault.removed").length).toBe(
      removedBefore + 1,
    );
    expect(h.events.at(-1)).toMatchObject({
      type: "vault.removed",
      data: { ids: [item.id] },
    });
    expect(h.items.sweep()).toBe(0);
  });
});

describe("vault.purge", () => {
  test("removes the caller's items, legacy secrets and held quarantines, and nobody else's", () => {
    const h = setup();
    const item = h.add(h.alice.user.id, API_KEY);
    const handle = h.legacy(
      h.alice.user.id,
      "Legacy",
      { kind: "http", host: "bank.example" },
      h.alice.bot.id,
      "purge-legacy-secret-0123456789",
    );
    h.quarantine.hold("found sk-0123456789abcdef0123456789abcdef in a page", {
      ownerId: h.alice.user.id,
      botId: h.alice.bot.id,
      source: { kind: "tool", tool: "web_fetch" },
    });
    const bobItem = h.add(h.bob.user.id, API_KEY);
    const bobHandle = h.legacy(
      h.bob.user.id,
      "Bob's",
      { kind: "http", host: "bank.example" },
      h.bob.bot.id,
      "bob-legacy-secret-0123456789",
    );

    expect(
      h.call(h.alice.user.id, "vault.purge", { confirm: "PURGE" }),
    ).toEqual({ deleted: 3 });
    expect(h.list(h.alice.user.id)).toEqual([]);
    expect(h.vault.has(h.alice.user.id, item.id)).toBe(false);
    expect(h.vault.has(h.alice.user.id, handle)).toBe(false);
    expect(
      h.db
        .query(
          "SELECT COUNT(*) AS n FROM secret_quarantines WHERE user_id = ? AND status = 'pending'",
        )
        .get(h.alice.user.id),
    ).toEqual({ n: 0 });
    // Bob is untouched.
    expect(
      h
        .list(h.bob.user.id)
        .map((i) => i.id)
        .sort(),
    ).toEqual([bobItem.id, bobHandle].sort());
    expect(h.vault.has(h.bob.user.id, bobItem.id)).toBe(true);
  });
});

describe("vault_list", () => {
  test("shows a bot the active items it may use, with no value", async () => {
    const h = setup();
    const all = h.add(h.alice.user.id, API_KEY);
    const onlyOther = h.add(h.alice.user.id, {
      ...API_KEY,
      fields: {
        ...API_KEY.fields,
        name: "Coder's key",
        bots: ["bot_00000000000000000000000000"],
      },
    });
    const result = await h.runTool(h.alice.user.id, h.alice.bot.id, {});
    expect(result.status).toBe("ok");
    expect(result.output).toContain(all.id);
    expect(result.output).not.toContain(onlyOther.id);
    expect(result.output).not.toContain(API_KEY.values.key);
    expect(JSON.parse(result.output)).toEqual([
      expect.objectContaining({
        id: all.id,
        type: "api_key",
        name: "Tavily",
        service: "tavily",
        hosts: ["api.tavily.com"],
        envName: "TAVILY_API_KEY",
      }),
    ]);
  });

  test("a revoked or expired item is not offered to a bot", async () => {
    const h = setup();
    const revoked = h.add(h.alice.user.id, API_KEY);
    const expiring = h.add(h.alice.user.id, {
      ...API_KEY,
      fields: { ...API_KEY.fields, name: "Short" },
      expiresIn: 60,
    });
    h.call(h.alice.user.id, "vault.revoke", {
      ids: [revoked.id],
      revoked: true,
    });
    h.advance(60_000);
    const result = await h.runTool(h.alice.user.id, h.alice.bot.id, {});
    expect(result.output).not.toContain(revoked.id);
    expect(result.output).not.toContain(expiring.id);
  });

  test("filters by type and by a substring of the name, service or site hosts", async () => {
    const h = setup();
    h.add(h.alice.user.id, API_KEY);
    const login = h.add(h.alice.user.id, {
      type: "login",
      fields: {
        name: "My bank",
        sites: [{ host: "bank.example", match: "domain" }],
        bots: "all",
      },
      values: { type: "login", username: "alice", password: "pw" },
    });
    const logins = await h.runTool(h.alice.user.id, h.alice.bot.id, {
      type: "login",
    });
    expect(JSON.parse(logins.output).map((i: { id: string }) => i.id)).toEqual([
      login.id,
    ]);
    const site = await h.runTool(h.alice.user.id, h.alice.bot.id, {
      query: "bank.example",
    });
    expect(JSON.parse(site.output).map((i: { id: string }) => i.id)).toEqual([
      login.id,
    ]);
    const service = await h.runTool(h.alice.user.id, h.alice.bot.id, {
      query: "tavily",
    });
    expect(JSON.parse(service.output)).toHaveLength(1);
  });

  test("another user's bot sees nothing of theirs", async () => {
    const h = setup();
    h.add(h.alice.user.id, API_KEY);
    const result = await h.runTool(h.bob.user.id, h.alice.bot.id, {});
    expect(result.status).toBe("ok");
    expect(result.output).not.toContain("Tavily");
  });

  test("an unknown argument is an error, not a widened list", async () => {
    const h = setup();
    const result = await h.runTool(h.alice.user.id, h.alice.bot.id, {
      userId: h.bob.user.id,
    });
    expect(result.status).toBe("error");
  });
});

describe("vault ssh_key items", () => {
  test("vault.ssh.generate, vault.add, vault.update (preserve derived & clear nullable fields), vault.reveal and vault_list", async () => {
    const h = setup();
    const { generateSshKeypair } = await import("./ssh.ts");

    const generated = (
      await h.call(h.alice.user.id, "vault.ssh.generate", {
        name: "Prod Server",
        sshUsername: "deploy",
        hosts: ["203.0.113.10"],
        bots: [h.alice.bot.id],
        note: "Main VPS key",
      })
    ).item as VaultItem;

    expect(generated.type).toBe("ssh_key");
    expect(generated.sshUsername).toBe("deploy");
    expect(generated.hosts).toEqual(["203.0.113.10"]);
    expect(generated.keyType).toBe("ed25519");
    expect(generated.publicKey).toMatch(/^ssh-ed25519 AAAA/);
    expect(generated.fingerprint).toMatch(/^SHA256:/);
    expect(generated.hasPassphrase).toBe(false);
    expect(generated.hasNote).toBe(true);

    // Reveal returns private key & public key
    const revealed = h.call(h.alice.user.id, "vault.reveal", {
      id: generated.id,
    });
    expect(revealed.values.type).toBe("ssh_key");
    expect(revealed.values.privateKey).toContain(
      "-----BEGIN OPENSSH PRIVATE KEY-----",
    );

    // Metadata-only update preserves derived fields & clears nullable restrictions when null
    const updated = h.call(h.alice.user.id, "vault.update", {
      id: generated.id,
      fields: { name: "Prod Any Host", sshUsername: null, hosts: null },
    }).item as VaultItem;
    expect(updated.name).toBe("Prod Any Host");
    expect(updated.sshUsername).toBeUndefined();
    expect(updated.hosts).toBeUndefined();
    expect(updated.publicKey).toBe(generated.publicKey);
    expect(updated.fingerprint).toBe(generated.fingerprint);
    expect(updated.keyType).toBe("ed25519");

    // Manual vault.add normalizes key and derives metadata
    const pair = await generateSshKeypair("uploaded-key");
    const added = (await h.add(h.alice.user.id, {
      type: "ssh_key",
      fields: {
        name: "Uploaded Key",
        sshUsername: "deploy",
        hosts: ["prod.example.com"],
        bots: "all",
      },
      values: {
        type: "ssh_key",
        privateKey: pair.privateKey,
      },
    })) as VaultItem;
    expect(added.publicKey).toBe(pair.publicKey);
    expect(added.fingerprint).toBe(pair.fingerprint);

    // vault_list filters ssh_key and exposes only non-secret metadata
    const listed = await h.runTool(h.alice.user.id, h.alice.bot.id, {
      type: "ssh_key",
      query: "prod.example.com",
    });
    expect(listed.status).toBe("ok");
    expect(listed.output).toContain(added.id);
    expect(listed.output).not.toContain(generated.id);
    expect(listed.output).not.toContain(pair.privateKey);
    expect(JSON.parse(listed.output)).toEqual([
      expect.objectContaining({
        id: added.id,
        type: "ssh_key",
        sshAuth: "key",
        sshUsername: "deploy",
        publicKey: pair.publicKey,
        fingerprint: pair.fingerprint,
        keyType: "ed25519",
      }),
    ]);
  });

  test("ssh_key password credentials require sshUsername, reveal password, list sshAuth without secrets, and switch cleanly between password and key", async () => {
    const h = setup();
    const { generateSshKeypair } = await import("./ssh.ts");

    // Missing sshUsername is rejected for SSH password credentials
    expect(() =>
      h.add(h.alice.user.id, {
        type: "ssh_key",
        fields: { name: "Missing User SSH", bots: "all" },
        values: { type: "ssh_key", password: "secret-password " },
      }),
    ).toThrow(/username/i);

    const created = h.add(h.alice.user.id, {
      type: "ssh_key",
      fields: {
        name: "VPS Root Password",
        sshUsername: "root",
        hosts: ["198.51.100.5"],
        bots: [h.alice.bot.id],
      },
      values: {
        type: "ssh_key",
        password: "ssh-pw-trailing ",
      },
    }) as VaultItem;
    expect(created.type).toBe("ssh_key");
    expect(created.sshAuth).toBe("password");
    expect(created.sshUsername).toBe("root");
    expect(created.hasPassword).toBe(true);
    expect(created.hasPassphrase).toBe(false);
    expect(created.publicKey).toBeUndefined();
    expect(created.fingerprint).toBeUndefined();
    expect(created.keyType).toBeUndefined();

    // Reveal returns exact password (including trailing space)
    const revealed = h.call(h.alice.user.id, "vault.reveal", {
      id: created.id,
    });
    expect(revealed.values).toEqual({
      type: "ssh_key",
      password: "ssh-pw-trailing ",
    });

    // vault_list exposes sshAuth: "password" & hasPassword: true without secret text
    const listed = await h.runTool(h.alice.user.id, h.alice.bot.id, {
      type: "ssh_key",
      query: "password",
    });
    expect(listed.status).toBe("ok");
    expect(listed.output).not.toContain("ssh-pw-trailing");
    expect(JSON.parse(listed.output)).toEqual([
      expect.objectContaining({
        id: created.id,
        type: "ssh_key",
        sshAuth: "password",
        sshUsername: "root",
        hasPassword: true,
      }),
    ]);

    // Clearing sshUsername on a password SSH item is rejected
    expect(() =>
      h.call(h.alice.user.id, "vault.update", {
        id: created.id,
        fields: { sshUsername: null },
      }),
    ).toThrow(/username/i);

    // Switching password -> key populates key metadata & clears hasPassword
    const pair = await generateSshKeypair("switched-key");
    const asKey = (
      await h.call(h.alice.user.id, "vault.update", {
        id: created.id,
        fields: { name: "VPS Switched Key", hosts: null },
        values: { type: "ssh_key", privateKey: pair.privateKey },
      })
    ).item as VaultItem;
    expect(asKey.sshAuth).toBe("key");
    expect(asKey.hasPassword).toBe(false);
    expect(asKey.publicKey).toBe(pair.publicKey);
    expect(asKey.fingerprint).toBe(pair.fingerprint);
    expect(asKey.keyType).toBe("ed25519");

    // Switching key -> password clears stale publicKey, fingerprint, and keyType
    const backToPassword = h.call(h.alice.user.id, "vault.update", {
      id: created.id,
      fields: { name: "VPS Back To Password", sshUsername: "ubuntu" },
      values: { type: "ssh_key", password: "new-secret-password" },
    }).item as VaultItem;
    expect(backToPassword.sshAuth).toBe("password");
    expect(backToPassword.sshUsername).toBe("ubuntu");
    expect(backToPassword.hasPassword).toBe(true);
    expect(backToPassword.publicKey).toBeUndefined();
    expect(backToPassword.fingerprint).toBeUndefined();
    expect(backToPassword.keyType).toBeUndefined();
  });

  test("vault.ssh.generate with sudoPassword, ssh_key sudoUsesSshPassword toggle, SSH-enabled sudo CRUD, and sshSudoForBot priority", async () => {
    const h = setup();

    // Generate key with optional sudoPassword -> sets hasSudoPassword without exposing password
    const generated = (
      await h.call(h.alice.user.id, "vault.ssh.generate", {
        name: "Gen + Sudo",
        sshUsername: "deploy",
        hosts: ["203.0.113.50:22"],
        sudoPassword: "gen-sudo-secret ",
      })
    ).item as VaultItem;
    expect(generated.hasSudoPassword).toBe(true);
    expect(JSON.stringify(generated)).not.toContain("gen-sudo-secret");
    const genRevealed = h.call(h.alice.user.id, "vault.reveal", {
      id: generated.id,
    });
    expect(genRevealed.values.sudoPassword).toBe("gen-sudo-secret ");

    // Password ssh_key with sudoUsesSshPassword toggle in metadata update
    const pwSsh = h.add(h.alice.user.id, {
      type: "ssh_key",
      fields: {
        name: "PW Reused Sudo",
        sshUsername: "ubuntu",
        hosts: ["203.0.113.51"],
        sudoUsesSshPassword: true,
        bots: [h.alice.bot.id],
      },
      values: { type: "ssh_key", password: "ssh-login-pw" },
    }) as VaultItem;
    expect(pwSsh.sudoUsesSshPassword).toBe(true);
    expect(pwSsh.hasSudoPassword).toBe(true);

    const toggledOff = h.call(h.alice.user.id, "vault.update", {
      id: pwSsh.id,
      fields: { sudoUsesSshPassword: null },
    }).item as VaultItem;
    expect(toggledOff.sudoUsesSshPassword).toBeUndefined();
    expect(toggledOff.hasSudoPassword).toBe(false);

    // Standalone sudo items: rejects Bob's sshItem, rejects multiline password for SSH target, allows SSH-only & combined targets
    const bobSsh = (
      await h.call(h.bob.user.id, "vault.ssh.generate", {
        name: "Bob SSH",
        sshUsername: "bob",
      })
    ).item as VaultItem;
    expect(() =>
      h.add(h.alice.user.id, {
        type: "sudo",
        fields: { name: "Steal Bob SSH", sshItem: bobSsh.id, bots: "all" },
        values: { type: "sudo", password: "pw" },
      }),
    ).toThrow(/fields\.sshItem/);

    expect(() =>
      h.add(h.alice.user.id, {
        type: "sudo",
        fields: {
          name: "Multiline SSH Sudo",
          hosts: ["203.0.113.55"],
          bots: "all",
        },
        values: { type: "sudo", password: "line1\nline2" },
      }),
    ).toThrow(/values\.password/);

    const hostSudo = h.add(h.alice.user.id, {
      type: "sudo",
      fields: {
        name: "Host Sudo",
        hosts: ["203.0.113.50"],
        sshUsername: "ops",
        bots: [h.alice.bot.id],
      },
      values: { type: "sudo", password: "host-sudo-pw" },
    }) as VaultItem;
    h.advance(10);
    const linkedSudo = h.add(h.alice.user.id, {
      type: "sudo",
      fields: {
        name: "Linked Sudo",
        sshItem: generated.id,
        bots: [h.alice.bot.id],
      },
      values: { type: "sudo", password: "linked-sudo-pw" },
    }) as VaultItem;
    h.advance(10);
    // Device-only sudo item must never be returned by sshSudoForBot
    const deviceSudo = h.add(h.alice.user.id, {
      type: "sudo",
      fields: {
        name: "Device Sudo",
        device: TEST_DEVICE,
        bots: [h.alice.bot.id],
      },
      values: { type: "sudo", password: "device-only-pw" },
    }) as VaultItem;
    expect(deviceSudo.device).toBe(TEST_DEVICE);

    // Priority: linked sshItem wins over host-matched sudo
    const match1 = h.items.sshSudoForBot(
      { userId: h.alice.user.id, bot: h.alice.bot },
      { sshItemId: generated.id, hostname: "203.0.113.50", port: 22 },
    );
    expect(match1?.item.id).toBe(linkedSudo.id);
    expect(match1?.password).toBe("linked-sudo-pw");

    // Different sshItem falls back to host match
    const match2 = h.items.sshSudoForBot(
      { userId: h.alice.user.id, bot: h.alice.bot },
      { sshItemId: pwSsh.id, hostname: "203.0.113.50", port: 22 },
    );
    expect(match2?.item.id).toBe(hostSudo.id);
    expect(match2?.password).toBe("host-sudo-pw");

    // Unmatched host returns null (never returns deviceSudo)
    expect(
      h.items.sshSudoForBot(
        { userId: h.alice.user.id, bot: h.alice.bot },
        { sshItemId: pwSsh.id, hostname: "10.9.9.9", port: 22 },
      ),
    ).toBeNull();

    // Update clears device & moves to SSH hosts cleanly, and vault_list exposes metadata without secrets
    h.advance(10);
    const movedToSsh = h.call(h.alice.user.id, "vault.update", {
      id: deviceSudo.id,
      fields: { device: null, hosts: ["10.9.9.9"], sshUsername: "admin" },
    }).item as VaultItem;
    expect(movedToSsh.device).toBeUndefined();
    expect(movedToSsh.hosts).toEqual(["10.9.9.9"]);
    expect(movedToSsh.sshUsername).toBe("admin");

    const listed = await h.runTool(h.alice.user.id, h.alice.bot.id, {
      type: "ssh_key",
    });
    expect(listed.output).not.toContain("gen-sudo-secret");
    expect(JSON.parse(listed.output)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: generated.id, hasSudoPassword: true }),
      ]),
    );
  });
});

describe("secret.saveToVault", () => {
  test("moves a pending held secret (even without a botId) into vault_items atomically, auto-detects known service, and isolates other users", () => {
    const h = setup();
    const key = `sk-${"A".repeat(40)}`;
    const heldText = h.quarantine.hold(`found ${key} in shell`, {
      ownerId: h.alice.user.id,
      source: { kind: "tool", tool: "shell" },
    });
    const quarantineId = heldText.match(/, (q_[A-Za-z0-9]+)\]/)?.[1];
    expect(quarantineId).toBeDefined();

    // Another user sees NotFound and cannot save Alice's held secret.
    expect(() =>
      h.call(h.bob.user.id, "secret.saveToVault", { quarantineId }),
    ).toThrow(RpcError);

    const saved = h.call(h.alice.user.id, "secret.saveToVault", {
      quarantineId,
      name: "Saved OpenAI key",
    }) as { status: string; item?: VaultItem };
    expect(saved.status).toBe("kept");
    expect(saved.item?.type).toBe("api_key");
    expect(saved.item?.source).toBe("quarantine");
    expect(saved.item?.name).toBe("Saved OpenAI key");
    expect(saved.item?.service).toBe("openai");
    expect(saved.item?.hosts).toContain("api.openai.com");

    // Calling again after resolution is a safe no-op returning the resolved status.
    const again = h.call(h.alice.user.id, "secret.saveToVault", {
      quarantineId,
    }) as { status: string; item?: VaultItem };
    expect(again).toEqual({ status: "kept" });

    // The vault item is stored and listed cleanly; the quarantine hold is no longer pending.
    const listed = h.call(h.alice.user.id, "vault.list", {}) as {
      items: VaultItem[];
    };
    expect(saved.item?.id).toBeDefined();
    expect(listed.items.some((i) => i.id === saved.item?.id)).toBe(true);
    expect(
      h.storage.db
        .query<{ n: number }, [string]>(
          "SELECT COUNT(*) AS n FROM secret_quarantines WHERE user_id = ? AND status = 'pending'",
        )
        .get(h.alice.user.id)?.n,
    ).toBe(0);
  });
});

describe("API key host bindings CRUD, validation, cache invalidation, and audit", () => {
  test("creates a custom API key with normalized pre-bound hosts and audits them without leaking the key", () => {
    const h = setup();
    const secretKey = "custom-secret-value-0123456789";
    const item = h.add(h.alice.user.id, {
      type: "api_key",
      fields: {
        name: "My Custom API",
        bots: "all",
        hosts: [
          "https://API.Example.COM/v1/search?q=1",
          "api2.example.org:8443",
        ],
      },
      values: { type: "api_key", key: secretKey },
    });
    expect(item.service).toBe("custom");
    expect(item.hosts).toEqual(["api.example.com", "api2.example.org:8443"]);

    const auditRows = h.storage.audit.list(h.alice.user.id);
    expect(JSON.stringify(auditRows)).not.toContain(secretKey);
    const added = auditRows.find((r) => r.kind === "vault.added");
    expect(added?.detail).toMatchObject({
      handle: item.id,
      hosts: ["api.example.com", "api2.example.org:8443"],
    });
  });

  test("removes remembered extra hosts, adds new hosts, clears all hosts, and keeps empty hosts across renames", () => {
    const h = setup();
    const key = "tvly-bindings-test-0123456789";

    const item = h.add(h.alice.user.id, {
      type: "api_key",
      fields: { name: "Tavily", bots: "all" },
      values: { type: "api_key", key },
    }) as VaultItem;
    expect(item.hosts).toEqual(["api.tavily.com"]);

    // Simulate remembered extra hosts from prior approvals.
    expect(
      h.items.bindHost(h.alice.user.id, item.id, "oceanofpdf.com", h.now()),
    ).toBe(true);
    expect(
      h.items.bindHost(h.alice.user.id, item.id, "annas-archive.org", h.now()),
    ).toBe(true);

    // 1. Remove extra hosts while keeping default (sending values too, as VaultEditForm does).
    const trimmed = h.call(h.alice.user.id, "vault.update", {
      id: item.id,
      fields: { name: "Tavily", bots: "all", hosts: ["api.tavily.com"] },
      values: { type: "api_key", key },
    }).item as VaultItem;
    expect(trimmed.service).toBe("tavily");
    expect(trimmed.hosts).toEqual(["api.tavily.com"]);
    expect(h.policyChanges.some((c) => c.handle === item.id)).toBe(true);

    const hostAudits = h.storage.audit
      .list(h.alice.user.id)
      .filter((r) => r.kind === "vault.hostsUpdated");
    expect(hostAudits).toHaveLength(1);
    expect(hostAudits[0]?.detail).toMatchObject({
      handle: item.id,
      added: [],
      removed: ["oceanofpdf.com", "annas-archive.org"],
      hosts: ["api.tavily.com"],
    });
    expect(JSON.stringify(hostAudits)).not.toContain(key);

    // 2. Add a host via https:// URL normalization.
    const addedHost = h.call(h.alice.user.id, "vault.update", {
      id: item.id,
      fields: {
        name: "Tavily",
        bots: "all",
        hosts: ["api.tavily.com", "https://Search.Custom.Org:8443/v1"],
      },
      values: { type: "api_key", key },
    }).item as VaultItem;
    expect(addedHost.hosts).toEqual([
      "api.tavily.com",
      "search.custom.org:8443",
    ]);

    // 3. Clear ALL hosts via `null` on a recognized service key (must NOT re-add api.tavily.com!).
    const clearedNull = h.call(h.alice.user.id, "vault.update", {
      id: item.id,
      fields: { name: "Tavily", bots: "all", hosts: null },
      values: { type: "api_key", key },
    }).item as VaultItem;
    expect(clearedNull.service).toBe("tavily");
    expect(clearedNull.hosts).toBeUndefined();

    // 4. Subsequent rename without touching `hosts` must keep hosts cleared (NOT re-add default!).
    const renamed = h.call(h.alice.user.id, "vault.update", {
      id: item.id,
      fields: { name: "Tavily (locked)", bots: "all" },
      values: { type: "api_key", key },
    }).item as VaultItem;
    expect(renamed.service).toBe("tavily");
    expect(renamed.hosts).toBeUndefined();

    // 5. Re-add via update, then clear via `hosts: []` as well.
    const restored = h.call(h.alice.user.id, "vault.update", {
      id: item.id,
      fields: { hosts: ["api.tavily.com"] },
    }).item as VaultItem;
    expect(restored.hosts).toEqual(["api.tavily.com"]);

    const clearedEmpty = h.call(h.alice.user.id, "vault.update", {
      id: item.id,
      fields: { hosts: [] },
      values: { type: "api_key", key },
    }).item as VaultItem;
    expect(clearedEmpty.hosts).toBeUndefined();
  });

  test("rejects invalid, private, IP-literal, wildcard, and duplicate hosts on add, update, and bindHost", () => {
    const h = setup();
    const key = "custom-fail-closed-0123456789";
    const badHostCases = [
      ["127.0.0.1"],
      ["169.254.169.254"],
      ["10.0.0.1"],
      ["192.168.1.1"],
      ["8.8.8.8"],
      ["localhost"],
      ["api.localhost"],
      ["metadata.google.internal"],
      ["printer.local"],
      ["*.example.com"],
      ["http://api.example.com"],
      ["api.example.com", "https://API.EXAMPLE.COM:443/v1"],
      Array.from({ length: 17 }, (_, i) => `h${i}.example.com`),
    ];

    for (const badHosts of badHostCases) {
      const err = rpc(() =>
        h.add(h.alice.user.id, {
          type: "api_key",
          fields: { name: "Bad", bots: "all", hosts: badHosts },
          values: { type: "api_key", key },
        }),
      );
      expect(err.code).toBe(ErrorCode.InvalidParams);
      expect(err.message).toContain("fields.hosts");
    }

    const valid = h.add(h.alice.user.id, {
      type: "api_key",
      fields: { name: "Good", bots: "all", hosts: ["api.example.com"] },
      values: { type: "api_key", key },
    });
    for (const badHosts of badHostCases) {
      const err = rpc(() =>
        h.call(h.alice.user.id, "vault.update", {
          id: valid.id,
          fields: { hosts: badHosts },
        }),
      );
      expect(err.code).toBe(ErrorCode.InvalidParams);
      expect(err.message).toContain("fields.hosts");
    }
    // Existing valid binding stays intact after refused updates.
    const listed = h
      .call(h.alice.user.id, "vault.list", {})
      .items.find((i: VaultItem) => i.id === valid.id);
    expect(listed?.hosts).toEqual(["api.example.com"]);

    // bindHost also fails closed on private/IP/invalid hosts.
    for (const bad of [
      "127.0.0.1",
      "169.254.169.254",
      "localhost",
      "metadata.google.internal",
      "*.example.com",
      "http://evil.example",
    ]) {
      expect(h.items.bindHost(h.alice.user.id, valid.id, bad, h.now())).toBe(
        false,
      );
    }
  });
});
