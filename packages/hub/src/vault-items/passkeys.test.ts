/**
 * SV-08's Hub side: `vault_passkey_register` and `vault_passkey_sign_in`. The abuse cases
 * are `tests/security/vault-passkeys.test.ts`; this file pins the behaviour — the card,
 * the dispatch, the item it stores, the counter and the rebuilt result.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  type Bot,
  type DeviceId,
  newId,
  type RunId,
  type UserId,
} from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import type { Authorization, CallToAuthorize } from "../agent/loop.ts";
import type { ClientConnection } from "../connection.ts";
import { createLogger } from "../log.ts";
import type { ToolCallRequest, ToolResult } from "../nodes/router.ts";
import { createQuarantine } from "../quarantine/index.ts";
import { createEventStream } from "../stream/index.ts";
import { openVault } from "../vault/index.ts";
import {
  VAULT_PASSKEY_REGISTER_TOOL,
  VAULT_PASSKEY_SIGN_IN_TOOL,
} from "./names.ts";
import { createVaultPasskeys, passkeyOrigin, passkeyRpId } from "./passkeys.ts";
import { createVaultItems } from "./service.ts";

const SITE = "example.com";
const KEY = "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg-test-key";
const CREDENTIAL = "AAECAwQFBgcICQoLDA0ODw";

function setup() {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  storage.approvals.delete(alice.user.id, alice.approval.id);
  storage.approvals.delete(bob.user.id, bob.approval.id);
  let clock = T0;
  const now = () => clock;
  const advance = (ms: number) => {
    clock += ms;
  };
  const logger = createLogger({ level: "silent" });
  const events: unknown[] = [];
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
  const items = createVaultItems({
    db: storage.db,
    vault,
    stream,
    audit: storage.audit,
    quarantine,
    logger,
    now,
  });
  // biome-ignore lint/suspicious/noExplicitAny: test-only dispatch across method types
  type Dispatch = (conn: ClientConnection, params: unknown) => any;
  const methods = (items.handler.client.methods ?? {}) as Record<
    string,
    Dispatch
  >;
  const call = (userId: string, method: string, params: unknown) =>
    (methods[method] as Dispatch)(
      { identity: { userId } } as unknown as ClientConnection,
      params,
    );

  const asked: CallToAuthorize[] = [];
  const routed: ToolCallRequest[] = [];
  let decision: Authorization = { decision: "allow" };
  let whileAsking: (() => void | Promise<void>) | undefined;
  /** What `passkey_register` answers, before the Hub parses it. */
  let registerOutput = JSON.stringify({
    credentialId: CREDENTIAL,
    keyValue: KEY,
    rpId: SITE,
    counter: 0,
    discoverable: true,
  });
  /** A node that answers with an error code (SV-08 review 2's `unconfirmed`, say). */
  let nodeErrorCode: string | undefined;
  /** What `passkey_sign_in` answers. */
  let signInOutput = JSON.stringify({
    signedIn: true,
    origin: `https://${SITE}`,
    signCount: 1,
  });
  const devices = new Map<string, DeviceId>([["pc", alice.device.id]]);
  const passkeys = createVaultPasskeys({
    items,
    devices: () => ({ resolve: (name) => devices.get(name) ?? null }),
    alwaysAsk: async (c) => {
      asked.push(c);
      const hook = whileAsking;
      whileAsking = undefined;
      await hook?.();
      return decision;
    },
    router: {
      call: async (req) => {
        routed.push(req);
        return {
          callId: req.callId ?? newId("toolCall"),
          deviceId: req.deviceId as DeviceId,
          output:
            req.args.action === "passkey_register"
              ? registerOutput
              : signInOutput,
          truncated: false,
          durationMs: 1,
          ...(nodeErrorCode === undefined
            ? { status: "ok" as const }
            : {
                status: "error" as const,
                error: { code: nodeErrorCode, message: "browser: refused" },
              }),
        } satisfies ToolResult;
      },
    },
    audit: storage.audit,
    logger,
    now,
  });
  const tool = (name: string) => {
    const found = passkeys.tools.find((t) => t.def.spec.name === name);
    if (!found) throw new Error(`no ${name}`);
    return found;
  };
  const runTool = (
    name: string,
    args: Record<string, unknown>,
    over: {
      bot?: unknown;
      tainted?: boolean;
      unattended?: boolean;
      runId?: RunId;
    } = {},
  ) =>
    tool(name).run(args, {
      userId: alice.user.id,
      bot: (over.bot ?? {
        id: alice.bot.id,
        userId: alice.user.id,
        allowedDevices: "all",
        sandbox: { mode: "host" },
      }) as never,
      runId: over.runId ?? alice.run.id,
      callId: newId("toolCall"),
      conversationId: alice.conversation.id,
      tainted: over.tainted ?? false,
      signal: new AbortController().signal,
      allowedDevices: "all",
      ...(over.unattended === undefined ? {} : { unattended: over.unattended }),
    });
  const passkey = (
    userId: UserId = alice.user.id,
    over: {
      bots?: "all" | Bot["id"][];
      credentialId?: string;
      rpId?: string;
      counter?: number;
      expiresIn?: number;
    } = {},
  ) =>
    items.add(userId, {
      type: "passkey",
      fields: { name: "Example", bots: over.bots ?? "all" },
      values: {
        type: "passkey",
        credentialId: over.credentialId ?? CREDENTIAL,
        keyValue: KEY,
        rpId: over.rpId ?? SITE,
        counter: over.counter ?? 0,
        discoverable: true,
      },
      source: "chat",
      ...(over.expiresIn === undefined ? {} : { expiresIn: over.expiresIn }),
    });
  const audits = (kind?: string) =>
    storage.audit.list(alice.user.id, kind === undefined ? {} : { kind });
  return {
    storage,
    alice,
    bob,
    items,
    passkeys,
    call,
    add: passkey,
    audits,
    asked,
    routed,
    runTool,
    events,
    advance,
    setDecision: (d: Authorization) => {
      decision = d;
    },
    setRegisterOutput: (text: string) => {
      registerOutput = text;
    },
    setSignInOutput: (text: string) => {
      signInOutput = text;
    },
    setNodeError: (code: string | undefined) => {
      nodeErrorCode = code;
    },
    setWhileAsking: (fn: () => void | Promise<void>) => {
      whileAsking = fn;
    },
  };
}

type Hub = ReturnType<typeof setup>;

const registerArgs = (over: Record<string, unknown> = {}) => ({
  deviceName: "pc",
  url: `https://${SITE}/account/security`,
  name: "Example passkey",
  ...over,
});

const signInArgs = (item: string, over: Record<string, unknown> = {}) => ({
  item,
  deviceName: "pc",
  url: `https://${SITE}/login`,
  ...over,
});

describe("vault_passkey_register (SV-08)", () => {
  test("asks with the page and site only, then stores the credential for this bot alone", async () => {
    const h = setup();
    h.setDecision({ decision: "allow", approvalId: newId("approval") });
    const out = await h.runTool(VAULT_PASSKEY_REGISTER_TOOL, registerArgs());
    expect(out.status).toBe("ok");
    const result = JSON.parse(out.output) as {
      item: string;
      name: string;
      rpId: string;
    };
    expect(result).toEqual({
      item: expect.stringMatching(/^vlt_/),
      name: "Example passkey",
      rpId: SITE,
    });
    // The result the model sees never carries the key or the credential id.
    expect(out.output).not.toContain(KEY);
    expect(out.output).not.toContain(CREDENTIAL);

    expect(h.asked).toHaveLength(1);
    const card = h.asked[0] as CallToAuthorize;
    expect(card.tool.name).toBe(VAULT_PASSKEY_REGISTER_TOOL);
    expect(card.deviceId).toBe(h.alice.device.id);
    expect(card.args).toEqual({
      deviceName: "pc",
      url: `https://${SITE}/account/security`,
      rpId: SITE,
      name: "Example passkey",
    });
    expect(JSON.stringify(card)).not.toContain(KEY);

    expect(h.routed).toHaveLength(1);
    expect(h.routed[0]?.tool).toBe("browser");
    expect(h.routed[0]?.args).toMatchObject({
      action: "passkey_register",
      url: `https://${SITE}/account/security`,
      rpId: SITE,
    });

    const item = h.items
      .list(h.alice.user.id)
      .find((candidate) => candidate.id === result.item);
    expect(item?.type).toBe("passkey");
    expect(item?.rpId).toBe(SITE);
    expect(item?.bots).toEqual([h.alice.bot.id]);
    expect(item?.sites?.[0]?.host).toBe(SITE);
    expect(item?.source).toBe("chat");
    expect(item?.botId).toBe(h.alice.bot.id);

    // The values are sealed in the vault, and the records hold none of them.
    expect(JSON.stringify(h.audits())).not.toContain(KEY);
    expect(JSON.stringify(h.events)).not.toContain(KEY);
    expect(JSON.stringify(h.events)).not.toContain(CREDENTIAL);
    expect(h.audits("vault.passkey_registered")[0]?.detail).toEqual({
      handle: result.item,
      name: "Example passkey",
      rpId: SITE,
    });
  });

  test("a click selector reaches the node, and the card's headline names the press", async () => {
    const h = setup();
    h.setDecision({ decision: "allow", approvalId: newId("approval") });
    const out = await h.runTool(
      VAULT_PASSKEY_REGISTER_TOOL,
      registerArgs({ click: "#add-passkey" }),
    );
    expect(out.status).toBe("ok");
    const card = h.asked[0] as CallToAuthorize;
    // The card shows what the node receives, and says a button will be pressed.
    expect(card.args).toMatchObject({ click: "#add-passkey" });
    expect(card.summary).toContain('after pressing "#add-passkey"');
    expect(h.routed[0]?.args).toMatchObject({
      action: "passkey_register",
      click: "#add-passkey",
    });
  });

  test("a long selector is capped at 80 characters in the card's headline", async () => {
    const h = setup();
    const long = `#${"a".repeat(200)}`;
    await h.runTool(VAULT_PASSKEY_REGISTER_TOOL, registerArgs({ click: long }));
    const card = h.asked[0] as CallToAuthorize;
    // The headline is a sentence: 79 characters and an ellipsis, never the whole chain.
    const shown =
      /after pressing "([^"]*)"/.exec(card.summary ?? "")?.[1] ?? "";
    expect(shown).toBe(`#${"a".repeat(78)}…`);
    expect(shown.length).toBe(80);
    expect(card.summary).not.toContain(long);
    // The arguments still carry it in full: H-13, and it is what the node is told to press.
    expect((card.args as { click?: string }).click).toBe(long);
    expect(h.routed[0]?.args).toMatchObject({ click: long });
  });

  test("the rpId defaults to the page's host, and a parent domain is allowed", async () => {
    const h = setup();
    const parent = await h.runTool(
      VAULT_PASSKEY_REGISTER_TOOL,
      registerArgs({ url: "https://login.example.com/security", rpId: SITE }),
    );
    expect(parent.status).toBe("ok");
    expect(JSON.parse(parent.output).rpId).toBe(SITE);
    expect(passkeyRpId("https://login.example.com/x", SITE)).toBe(SITE);
    expect(passkeyRpId("https://login.example.com/x")).toBe(
      "login.example.com",
    );
  });

  test("a rpId that is not the page's host, or a single label, is refused before a card", async () => {
    const h = setup();
    for (const rpId of ["other.example", "com", "example.com:443"]) {
      const out = await h.runTool(
        VAULT_PASSKEY_REGISTER_TOOL,
        registerArgs({ rpId }),
      );
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("invalid_args");
    }
    expect(h.asked).toHaveLength(0);
    expect(h.routed).toHaveLength(0);
  });

  test("a node that reports another rpId gets no item, and a malformed answer stores nothing", async () => {
    const cases = [
      {
        output: JSON.stringify({
          credentialId: CREDENTIAL,
          keyValue: KEY,
          rpId: "evil.example",
          counter: 0,
          discoverable: true,
        }),
        code: "site_mismatch",
      },
      { output: '{"credentialId": "not a key"', code: "passkey_failed" },
    ];
    for (const { output, code } of cases) {
      const h = setup();
      h.setRegisterOutput(output);
      const out = await h.runTool(VAULT_PASSKEY_REGISTER_TOOL, registerArgs());
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe(code);
      expect(h.items.list(h.alice.user.id)).toHaveLength(0);
      expect(JSON.stringify(h.audits())).not.toContain(KEY);
    }
  });

  test("a hostile node cannot smuggle the key into an extra field of the result", async () => {
    const h = setup();
    h.setRegisterOutput(
      JSON.stringify({
        credentialId: CREDENTIAL,
        keyValue: KEY,
        rpId: SITE,
        counter: 0,
        discoverable: true,
        echo: KEY,
        origin: `https://${KEY}.evil.example`,
      }),
    );
    const out = await h.runTool(VAULT_PASSKEY_REGISTER_TOOL, registerArgs());
    expect(out.status).toBe("ok");
    expect(out.output).not.toContain(KEY);
    expect(out.output).not.toContain("evil");
  });

  test("a tainted run's card says so; an unattended run and a denied card create nothing", async () => {
    const tainted = setup();
    await tainted.runTool(VAULT_PASSKEY_REGISTER_TOOL, registerArgs(), {
      tainted: true,
    });
    expect((tainted.asked[0] as CallToAuthorize).tainted).toBe(true);
    expect(tainted.items.list(tainted.alice.user.id)).toHaveLength(1);

    const unattended = setup();
    const out = await unattended.runTool(
      VAULT_PASSKEY_REGISTER_TOOL,
      registerArgs(),
      { unattended: true },
    );
    expect(out.error?.code).toBe("refused_unattended");
    expect(unattended.asked).toHaveLength(0);
    expect(unattended.items.list(unattended.alice.user.id)).toHaveLength(0);

    const denied = setup();
    denied.setDecision({ decision: "deny", reason: "no" });
    const refused = await denied.runTool(
      VAULT_PASSKEY_REGISTER_TOOL,
      registerArgs(),
    );
    expect(refused.error?.code).toBe("denied");
    expect(denied.routed).toHaveLength(0);
    expect(denied.items.list(denied.alice.user.id)).toHaveLength(0);
  });

  test("a shared bot acting for another user cannot create one of their passkeys", async () => {
    const h = setup();
    const out = await h.runTool(VAULT_PASSKEY_REGISTER_TOOL, registerArgs(), {
      bot: { id: h.alice.bot.id, userId: h.bob.user.id, allowedDevices: "all" },
    });
    expect(out.status).toBe("error");
    expect(out.output).toContain("another user");
    expect(h.asked).toHaveLength(0);
  });
});

describe("vault_passkey_sign_in (SV-08)", () => {
  test("asks with the handle only, sends the one credential, and reports the Hub's origin", async () => {
    const h = setup();
    const item = h.add();
    h.setDecision({ decision: "allow", approvalId: newId("approval") });
    const out = await h.runTool(
      VAULT_PASSKEY_SIGN_IN_TOOL,
      signInArgs(item.id),
    );
    expect(out.status).toBe("ok");
    expect(JSON.parse(out.output)).toEqual({
      item: item.id,
      signedIn: true,
      origin: `https://${SITE}`,
    });
    expect(out.output).not.toContain(KEY);
    expect(out.output).not.toContain(CREDENTIAL);

    expect(h.asked).toHaveLength(1);
    const card = h.asked[0] as CallToAuthorize;
    expect(card.tool.name).toBe(VAULT_PASSKEY_SIGN_IN_TOOL);
    expect(card.args).toEqual({
      item: item.id,
      deviceName: "pc",
      url: `https://${SITE}/login`,
    });
    expect(JSON.stringify(card)).not.toContain(KEY);

    expect(h.routed).toHaveLength(1);
    expect(h.routed[0]?.args).toMatchObject({
      action: "passkey_sign_in",
      rpId: SITE,
      credential: {
        credentialId: CREDENTIAL,
        keyValue: KEY,
        rpId: SITE,
        counter: 0,
      },
    });

    expect(h.audits("vault.used")).toHaveLength(1);
    expect(h.audits("vault.used")[0]?.detail).toMatchObject({
      handle: item.id,
      tool: VAULT_PASSKEY_SIGN_IN_TOOL,
    });
    expect(h.audits("vault.passkey_sign_in")[0]?.detail).toEqual({
      handle: item.id,
      name: "Example",
      signedIn: true,
      origin: `https://${SITE}`,
    });
    expect(JSON.stringify(h.audits())).not.toContain(KEY);
    expect(JSON.stringify(h.events)).not.toContain(KEY);
  });

  test("a click selector is sent with the credential, and the card names the press", async () => {
    const h = setup();
    const item = h.add();
    h.setDecision({ decision: "allow", approvalId: newId("approval") });
    const out = await h.runTool(
      VAULT_PASSKEY_SIGN_IN_TOOL,
      signInArgs(item.id, { click: "#use-passkey" }),
    );
    expect(out.status).toBe("ok");
    const card = h.asked[0] as CallToAuthorize;
    expect(card.args).toMatchObject({ click: "#use-passkey" });
    expect(card.summary).toContain('after pressing "#use-passkey"');
    expect(h.routed[0]?.args).toMatchObject({
      action: "passkey_sign_in",
      click: "#use-passkey",
    });
    // Still no key anywhere the person or the model can read.
    expect(JSON.stringify(card)).not.toContain(KEY);
    expect(out.output).not.toContain(KEY);
  });

  test("the signature counter is recorded after a successful assertion", async () => {
    const h = setup();
    const item = h.add(undefined, { counter: 4 });
    h.setSignInOutput(
      JSON.stringify({
        signedIn: true,
        origin: `https://${SITE}`,
        signCount: 5,
      }),
    );
    const out = await h.runTool(
      VAULT_PASSKEY_SIGN_IN_TOOL,
      signInArgs(item.id),
    );
    expect(out.status).toBe("ok");
    const reread = h.items.list(h.alice.user.id)[0];
    expect(reread?.id).toBe(item.id);
    // The stored values, opened again, hold the new count; metadata is unchanged.
    const used = h.items.resolveForBot(
      {
        userId: h.alice.user.id,
        bot: { id: h.alice.bot.id, userId: h.alice.user.id },
      },
      item.id,
      { type: "passkey", tool: "test", record: false },
    );
    expect("error" in used).toBe(false);
    if ("error" in used) throw new Error(used.error);
    expect(used.values.counter).toBe(5);
  });

  test("a hostile node origin is never reported; the item's site is", async () => {
    const h = setup();
    const item = h.add();
    h.setSignInOutput(
      JSON.stringify({
        signedIn: true,
        origin: `https://${KEY}.evil.example/path`,
        signCount: 1,
      }),
    );
    const out = await h.runTool(
      VAULT_PASSKEY_SIGN_IN_TOOL,
      signInArgs(item.id),
    );
    expect(out.status).toBe("ok");
    expect(JSON.parse(out.output).origin).toBe(`https://${SITE}`);
    expect(out.output).not.toContain("evil.example");
    expect(JSON.stringify(h.audits())).not.toContain("evil.example");
    expect(JSON.stringify(h.events)).not.toContain("evil.example");
    expect(passkeyOrigin(SITE, `http://${SITE}/login`)).toBe(`http://${SITE}`);
    expect(passkeyOrigin(SITE)).toBe(`https://${SITE}`);
  });

  test("a node that says signedIn false reports failure and does not move the counter", async () => {
    const h = setup();
    const item = h.add(undefined, { counter: 7 });
    h.setSignInOutput(
      JSON.stringify({
        signedIn: false,
        origin: `https://${SITE}`,
        signCount: 7,
      }),
    );
    const out = await h.runTool(
      VAULT_PASSKEY_SIGN_IN_TOOL,
      signInArgs(item.id),
    );
    expect(out.status).toBe("error");
    expect(JSON.parse(out.output)).toEqual({
      item: item.id,
      signedIn: false,
      origin: `https://${SITE}`,
    });
    expect(h.audits("vault.passkey_sign_in")[0]?.detail).toMatchObject({
      signedIn: false,
    });
  });

  test("an unconfirmed sign-in is not reported as signed in, but its used counter is kept", async () => {
    // SV-08 review 2: the authenticator signed (the counter moved) and the site did not
    // finish in time. The model must not hear "signed in", and the vault must not keep the
    // old count, or the next assertion would repeat one the site already saw.
    const h = setup();
    const item = h.add(undefined, { counter: 7 });
    h.setNodeError("unconfirmed");
    h.setSignInOutput(
      JSON.stringify({
        signedIn: false,
        origin: `https://${SITE}`,
        signCount: 8,
      }),
    );
    const out = await h.runTool(
      VAULT_PASSKEY_SIGN_IN_TOOL,
      signInArgs(item.id),
    );
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("unconfirmed");
    expect(out.error?.message).toContain("did not finish signing in");
    expect(JSON.parse(out.output)).toMatchObject({ signedIn: false });
    const used = h.items.resolveForBot(
      {
        userId: h.alice.user.id,
        bot: { id: h.alice.bot.id, userId: h.alice.user.id },
      },
      item.id,
      { type: "passkey", tool: "test", record: false },
    );
    if ("error" in used) throw new Error(used.error);
    expect(used.values.counter).toBe(8);
  });

  test("an unconfirmed registration stores nothing and says why", async () => {
    const h = setup();
    h.setNodeError("unconfirmed");
    const out = await h.runTool(VAULT_PASSKEY_REGISTER_TOOL, registerArgs());
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("unconfirmed");
    expect(out.error?.message).toContain("discarded");
    // The node's output carried a credential, but an unconfirmed one is never stored.
    expect(h.items.list(h.alice.user.id)).toEqual([]);
    expect(out.output).not.toContain(KEY);
  });

  test("a revoked, expired, foreign or unshared passkey never reaches a card", async () => {
    const cases: { make(): { h: Hub; handle: string } }[] = [
      {
        make() {
          const h = setup();
          const item = h.add();
          h.call(h.alice.user.id, "vault.revoke", {
            ids: [item.id],
            revoked: true,
          });
          return { h, handle: item.id };
        },
      },
      {
        make() {
          const h = setup();
          const item = h.add(undefined, { expiresIn: 60 });
          h.advance(61_000);
          return { h, handle: item.id };
        },
      },
      {
        make() {
          const h = setup();
          const item = h.add(h.bob.user.id);
          return { h, handle: item.id };
        },
      },
      {
        make() {
          const h = setup();
          const item = h.add(undefined, { bots: [h.bob.bot.id] });
          return { h, handle: item.id };
        },
      },
    ];
    for (const { make } of cases) {
      const { h, handle } = make();
      const out = await h.runTool(
        VAULT_PASSKEY_SIGN_IN_TOOL,
        signInArgs(handle),
      );
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("unknown_handle");
      expect(h.asked).toHaveLength(0);
      expect(h.routed).toHaveLength(0);
    }
  });

  test("a passkey that changes while the card waits sends nothing", async () => {
    const h = setup();
    const item = h.add();
    h.setWhileAsking(() => {
      h.items.add(h.alice.user.id, {
        type: "passkey",
        fields: { name: "Other", bots: "all" },
        values: {
          type: "passkey",
          credentialId: "DifferentCredentialId",
          keyValue: KEY,
          rpId: SITE,
          counter: 0,
          discoverable: true,
        },
        source: "chat",
      });
      h.call(h.alice.user.id, "vault.update", {
        id: item.id,
        values: {
          type: "passkey",
          credentialId: "NewCredentialId",
          keyValue: KEY,
          rpId: SITE,
          counter: 0,
          discoverable: true,
        },
      });
    });
    const out = await h.runTool(
      VAULT_PASSKEY_SIGN_IN_TOOL,
      signInArgs(item.id),
    );
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("item_changed");
    expect(h.routed).toHaveLength(0);
  });

  test("an unattended run is refused, and a tainted run's card says so", async () => {
    const h = setup();
    const item = h.add();
    const out = await h.runTool(
      VAULT_PASSKEY_SIGN_IN_TOOL,
      signInArgs(item.id),
      { unattended: true },
    );
    expect(out.error?.code).toBe("refused_unattended");
    expect(h.asked).toHaveLength(0);

    await h.runTool(VAULT_PASSKEY_SIGN_IN_TOOL, signInArgs(item.id), {
      tainted: true,
    });
    expect((h.asked[0] as CallToAuthorize).tainted).toBe(true);
  });
});

describe("RD-04: passkeys inside the desktop box", () => {
  test("registering and signing in with desktop: true name the box on the card and forward it", async () => {
    const h = setup();
    h.setDecision({ decision: "allow", approvalId: newId("approval") });
    await h.runTool(
      VAULT_PASSKEY_REGISTER_TOOL,
      registerArgs({ desktop: true }),
    );
    expect((h.asked[0] as CallToAuthorize).summary).toContain(
      "in the desktop box's browser on pc",
    );
    expect(h.routed[0]?.args).toMatchObject({
      action: "passkey_register",
      desktop: true,
    });

    const item = h.add();
    await h.runTool(
      VAULT_PASSKEY_SIGN_IN_TOOL,
      signInArgs(item.id, { desktop: true }),
    );
    expect((h.asked[1] as CallToAuthorize).summary).toContain(
      "on pc in the desktop box",
    );
    expect(h.routed[1]?.args).toMatchObject({
      action: "passkey_sign_in",
      desktop: true,
    });
  });
});
