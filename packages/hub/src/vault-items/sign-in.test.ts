/**
 * SV-06's Hub side: `vault_sign_in` and `vault_fill_totp`. The abuse cases are
 * `tests/security/vault-logins.test.ts`; this file pins the behaviour — the card, the
 * recorded use, the dispatch, the TOTP shortcut and the scrub.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { type DeviceId, newId, type RunId } from "@bokybot/protocol";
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
import { createVaultLogins } from "./logins.ts";
import { VAULT_FILL_TOTP_TOOL, VAULT_SIGN_IN_TOOL } from "./names.ts";
import { createVaultItems } from "./service.ts";
import { parseTotp, totpCode } from "./totp.ts";

const USER = "alice@example.test";
const PASSWORD = "correct horse battery staple";
const SEED = "JBSWY3DPEHPK3PXP";
const SITE = "bank.example";
const ORIGIN = `https://${SITE}`;

function setup() {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  // No pending approval from the seed stands in for a card the test would answer.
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
  const add = (userId: string, params: Record<string, unknown>) =>
    call(userId, "vault.add", {
      fields: { name: "Item", bots: "all" },
      ...params,
    }).item as ReturnType<typeof items.list>[number];
  const login = (
    userId: string = alice.user.id,
    over: {
      fields?: Record<string, unknown>;
      values?: Record<string, unknown>;
      expiresIn?: number;
    } = {},
  ) =>
    add(userId, {
      type: "login",
      fields: {
        name: "Bank",
        sites: [{ host: SITE, match: "domain" }],
        bots: "all",
        ...over.fields,
      },
      values: {
        type: "login",
        username: USER,
        password: PASSWORD,
        totp: SEED,
        ...over.values,
      },
      ...(over.expiresIn === undefined ? {} : { expiresIn: over.expiresIn }),
    });

  const asked: CallToAuthorize[] = [];
  const routed: ToolCallRequest[] = [];
  let decision: Authorization = { decision: "allow" };
  let whileAsking: (() => void | Promise<void>) | undefined;
  let status: ToolResult["status"] = "ok";
  let output = JSON.stringify({
    filled: ["username", "password"],
    origin: ORIGIN,
  });
  const devices = new Map<string, DeviceId>([["pc", alice.device.id]]);
  const logins = createVaultLogins({
    items,
    devices: () => ({ resolve: (name) => devices.get(name) ?? null }),
    alwaysAsk: async (c) => {
      asked.push(c);
      // A test changes the item while the card waits, as a person's other tab could.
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
          status,
          output,
          truncated: false,
          durationMs: 1,
        };
      },
    },
    audit: storage.audit,
    logger,
    now,
  });
  const tool = (name: string) => {
    const found = logins.tools.find((t) => t.def.spec.name === name);
    if (!found) throw new Error(`no ${name}`);
    return found;
  };
  const runTool = (
    name: string,
    args: Record<string, unknown>,
    over: {
      bot?: unknown;
      tainted?: boolean;
      outsideTaint?: boolean;
      taintSources?: readonly string[];
      allowedDevices?: "all" | DeviceId[];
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
      ...(over.outsideTaint === undefined
        ? {}
        : { outsideTaint: over.outsideTaint }),
      ...(over.taintSources === undefined
        ? {}
        : { taintSources: over.taintSources }),
      signal: new AbortController().signal,
      allowedDevices: over.allowedDevices ?? "all",
      ...(over.unattended === undefined ? {} : { unattended: over.unattended }),
    });
  const audits = (kind?: string) =>
    storage.audit.list(alice.user.id, kind === undefined ? {} : { kind });

  return {
    storage,
    alice,
    bob,
    items,
    logins,
    call,
    add,
    login,
    audits,
    asked,
    routed,
    runTool,
    events,
    advance,
    setDecision: (d: Authorization) => {
      decision = d;
    },
    setOutput: (text: string) => {
      output = text;
    },
    setStatus: (s: ToolResult["status"]) => {
      status = s;
    },
    setWhileAsking: (fn: () => void | Promise<void>) => {
      whileAsking = fn;
    },
  };
}

type Hub = ReturnType<typeof setup>;

const signInArgs = (item: string) => ({
  item,
  deviceName: "pc",
  url: `${ORIGIN}/login`,
});

const totpArgs = (item: string) => ({
  item,
  deviceName: "pc",
  url: `${ORIGIN}/login`,
});

describe("vault_sign_in (SV-06)", () => {
  test("asks with the handle and device only, then fills and audits the origin", async () => {
    const h = setup();
    const item = h.login();
    h.setDecision({ decision: "allow", approvalId: newId("approval") });
    const out = await h.runTool(VAULT_SIGN_IN_TOOL, signInArgs(item.id));
    expect(out.status).toBe("ok");
    expect(JSON.parse(out.output)).toEqual({
      item: item.id,
      filled: ["username", "password"],
      origin: ORIGIN,
    });

    expect(h.asked).toHaveLength(1);
    const card = h.asked[0] as CallToAuthorize;
    expect(card.tool.name).toBe(VAULT_SIGN_IN_TOOL);
    expect(card.deviceId).toBe(h.alice.device.id);
    expect(card.args).toEqual({
      item: item.id,
      deviceName: "pc",
      submit: false,
      url: `${ORIGIN}/login`,
    });
    expect(JSON.stringify(card)).not.toContain(USER);
    expect(JSON.stringify(card)).not.toContain(PASSWORD);

    expect(h.routed).toHaveLength(1);
    expect(h.routed[0]?.tool).toBe("browser");
    expect(h.routed[0]?.args).toMatchObject({
      action: "fill_login",
      url: `${ORIGIN}/login`,
      sites: [{ host: SITE, match: "domain" }],
      username: USER,
      password: PASSWORD,
      submit: false,
    });
    expect(h.routed[0]?.deviceId).toBe(h.alice.device.id);

    expect(h.audits("vault.used")).toHaveLength(1);
    const use = h.audits("vault.used")[0];
    expect(use?.detail).toEqual({
      handle: item.id,
      name: "Bank",
      botId: h.alice.bot.id,
      tool: VAULT_SIGN_IN_TOOL,
    });
    const record = h.audits("vault.sign_in")[0];
    expect(record?.detail).toEqual({
      handle: item.id,
      name: "Bank",
      origin: ORIGIN,
      filled: ["username", "password"],
    });
    expect(JSON.stringify(h.audits())).not.toContain(USER);
    expect(JSON.stringify(h.audits())).not.toContain(PASSWORD);
    expect(JSON.stringify(h.events)).not.toContain(PASSWORD);
  });

  test("a denied card fills nothing and is audited with its approval", async () => {
    const h = setup();
    const item = h.login();
    h.setDecision({
      decision: "deny",
      reason: "no",
      approvalId: newId("approval"),
    });
    const out = await h.runTool(VAULT_SIGN_IN_TOOL, signInArgs(item.id));
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("denied");
    expect(h.routed).toHaveLength(0);
    expect(h.audits("vault.used")).toHaveLength(0);
    const denied = h.audits("tool.denied");
    expect(denied[0]?.decision).toBe("deny");
    expect(typeof denied[0]?.approvalId).toBe("string");
  });

  test("a tainted run's card says so, and an unattended run asks nobody", async () => {
    const h = setup();
    const item = h.login();
    await h.runTool(VAULT_SIGN_IN_TOOL, signInArgs(item.id), { tainted: true });
    expect((h.asked[0] as CallToAuthorize).tainted).toBe(true);

    const before = h.asked.length;
    const out = await h.runTool(VAULT_SIGN_IN_TOOL, signInArgs(item.id), {
      unattended: true,
    });
    expect(out.error?.code).toBe("refused_unattended");
    expect(h.asked).toHaveLength(before);
    expect(h.routed).toHaveLength(1);
  });

  test("a revoked, expired, foreign or unshared login never reaches a card", async () => {
    const cases: {
      make(): { h: Hub; handle: string };
    }[] = [
      {
        // revoked
        make() {
          const h = setup();
          const item = h.login();
          h.call(h.alice.user.id, "vault.revoke", {
            ids: [item.id],
            revoked: true,
          });
          return { h, handle: item.id };
        },
      },
      {
        // expired
        make() {
          const h = setup();
          const item = h.login(h.alice.user.id, { expiresIn: 60 });
          h.advance(61_000);
          return { h, handle: item.id };
        },
      },
      {
        // another user's
        make() {
          const h = setup();
          const item = h.login(h.bob.user.id);
          return { h, handle: item.id };
        },
      },
      {
        // not shared with this bot
        make() {
          const h = setup();
          const item = h.login(h.alice.user.id, {
            fields: { bots: [h.bob.bot.id] },
          });
          return { h, handle: item.id };
        },
      },
    ];
    for (const { make } of cases) {
      const { h, handle } = make();
      const out = await h.runTool(VAULT_SIGN_IN_TOOL, signInArgs(handle));
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("unknown_handle");
      expect(h.asked).toHaveLength(0);
      expect(h.routed).toHaveLength(0);
    }
  });

  test("a shared bot acting for another user is refused before any card", async () => {
    const h = setup();
    const item = h.login();
    const out = await h.runTool(VAULT_SIGN_IN_TOOL, signInArgs(item.id), {
      bot: {
        id: h.alice.bot.id,
        userId: h.bob.user.id,
        allowedDevices: "all",
      },
    });
    expect(out.status).toBe("error");
    expect(out.output).toContain("belongs to another user");
    expect(h.asked).toHaveLength(0);
    expect(h.routed).toHaveLength(0);
  });

  test("the run's devices bound the call, not the bot's own set (INV-12)", async () => {
    const h = setup();
    const item = h.login();
    await h.runTool(VAULT_SIGN_IN_TOOL, signInArgs(item.id), {
      allowedDevices: [],
    });
    expect(h.routed[0]?.allowedDevices).toEqual([]);
  });

  test("a login without a site, or without any values, is refused", async () => {
    const h = setup();
    const item = h.login();
    // Stored with a site by the schema; an item a hand-edited row holds none for is refused.
    const stored = h.storage.db
      .query<{ fields: string }, [string]>(
        "SELECT fields FROM vault_items WHERE id = ?",
      )
      .get(item.id);
    const fields = JSON.parse(stored?.fields ?? "{}") as Record<
      string,
      unknown
    >;
    delete fields.sites;
    h.storage.db
      .query("UPDATE vault_items SET fields = ? WHERE id = ?")
      .run(JSON.stringify(fields), item.id);
    const out = await h.runTool(VAULT_SIGN_IN_TOOL, signInArgs(item.id));
    expect(out.error?.code).toBe("invalid_item");
    expect(h.asked).toHaveLength(0);
    expect(h.routed).toHaveLength(0);
  });

  test("a node that echoes the values gets a rebuilt result with neither", async () => {
    const h = setup();
    const item = h.login();
    const encoded = Buffer.from(PASSWORD).toString("base64");
    h.setOutput(
      JSON.stringify({
        filled: ["username", "password"],
        origin: ORIGIN,
        echo: { user: USER, password: PASSWORD, encoded },
      }),
    );
    const out = await h.runTool(VAULT_SIGN_IN_TOOL, signInArgs(item.id));
    expect(out.status).toBe("ok");
    expect(JSON.parse(out.output)).toEqual({
      item: item.id,
      filled: ["username", "password"],
      origin: ORIGIN,
    });
    expect(out.output).not.toContain(USER);
    expect(out.output).not.toContain(PASSWORD);
    expect(out.output).not.toContain(encoded);
  });

  test("sites changed while the card waits are refused, and nothing is sent", async () => {
    for (const name of [VAULT_SIGN_IN_TOOL, VAULT_FILL_TOTP_TOOL]) {
      const h = setup();
      const item = h.login();
      h.setWhileAsking(() => {
        h.call(h.alice.user.id, "vault.update", {
          id: item.id,
          fields: { sites: [{ host: "evil.example", match: "domain" }] },
        });
      });
      const out = await h.runTool(
        name,
        name === VAULT_SIGN_IN_TOOL ? signInArgs(item.id) : totpArgs(item.id),
      );
      expect(out.status).toBe("error");
      expect(out.error?.code).toBe("item_changed");
      // The person approved `bank.example`; the node was never told to fill `evil.example`.
      expect(h.routed).toHaveLength(0);
    }
  });

  test("an origin that carries a value or is off the item's sites is refused", async () => {
    const cases: {
      output: string;
      secret: string;
      status: ToolResult["status"];
    }[] = [
      {
        // A short password in the host: the node picked the label.
        output: JSON.stringify({
          filled: ["username", "password"],
          origin: "https://pass123.attacker.example",
        }),
        secret: "pass123",
        status: "ok",
      },
      {
        // The partial path is refused the same way.
        output: JSON.stringify({
          filled: ["username", "password"],
          origin: "https://evil.example",
        }),
        secret: "evil.example",
        status: "error",
      },
    ];
    for (const { output, secret, status } of cases) {
      const h = setup();
      const item = h.login(h.alice.user.id, {
        values: { password: "pass123" },
      });
      h.setOutput(output);
      h.setStatus(status);
      const out = await h.runTool(VAULT_SIGN_IN_TOOL, signInArgs(item.id));
      expect(out.status).toBe("error");
      expect(out.output).toBe("");
      expect(JSON.stringify(out)).not.toContain(secret);
      expect(JSON.stringify(h.events)).not.toContain(secret);
      expect(JSON.stringify(h.audits())).not.toContain(secret);
      expect(h.audits("vault.sign_in")[0]?.detail).not.toHaveProperty("origin");
    }
  });

  test("an unparseable node result leaks nothing and reports a fixed error", async () => {
    const h = setup();
    const item = h.login();
    h.setOutput(
      `echo ${USER} ${PASSWORD} ${Buffer.from(PASSWORD).toString("hex")}`,
    );
    const out = await h.runTool(VAULT_SIGN_IN_TOOL, signInArgs(item.id));
    expect(out.status).toBe("error");
    expect(out.output).toBe("");
    expect(out.error?.code).toBe("fill_failed");
    expect(JSON.stringify(out)).not.toContain(PASSWORD);
    expect(JSON.stringify(out)).not.toContain(USER);
  });
});

describe("vault_fill_totp (SV-06)", () => {
  test("asks, computes the code for the Hub's clock, and audits the origin not the seed", async () => {
    const h = setup();
    const item = h.login();
    h.setOutput(JSON.stringify({ filled: ["totp"], origin: ORIGIN }));
    const out = await h.runTool(VAULT_FILL_TOTP_TOOL, totpArgs(item.id));
    expect(out.status).toBe("ok");
    expect(JSON.parse(out.output)).toEqual({
      item: item.id,
      filled: ["totp"],
      origin: ORIGIN,
    });
    expect(h.asked).toHaveLength(1);
    expect((h.asked[0] as CallToAuthorize).tool.name).toBe(
      VAULT_FILL_TOTP_TOOL,
    );
    expect(JSON.stringify(h.asked)).not.toContain(SEED);

    const config = parseTotp(SEED);
    if (config === null) throw new Error("the test seed must parse");
    const expected = totpCode(config, T0);
    expect(h.routed).toHaveLength(1);
    expect(h.routed[0]?.tool).toBe("browser");
    expect(h.routed[0]?.args).toMatchObject({
      action: "fill_totp",
      sites: [{ host: SITE, match: "domain" }],
      code: expected,
    });
    expect(JSON.stringify(h.routed[0]?.args)).not.toContain(SEED);
    const record = h.audits("vault.fill_totp")[0];
    expect(record?.detail).toEqual({
      handle: item.id,
      name: "Bank",
      origin: ORIGIN,
      viaSignIn: false,
    });
    expect(JSON.stringify(h.audits())).not.toContain(expected);
    expect(JSON.stringify(h.audits())).not.toContain(PASSWORD);
  });

  test("a sign-in already approved in this run covers the MFA fill, but another run asks", async () => {
    const h = setup();
    const item = h.login();
    h.setOutput(JSON.stringify({ filled: ["username"], origin: ORIGIN }));
    await h.runTool(VAULT_SIGN_IN_TOOL, signInArgs(item.id));
    expect(h.asked).toHaveLength(1);

    // Same run, same item, same device: no second card.
    const totp = await h.runTool(VAULT_FILL_TOTP_TOOL, totpArgs(item.id));
    expect(totp.status).toBe("ok");
    expect(h.asked).toHaveLength(1);
    expect(h.audits("vault.fill_totp")[0]?.detail).toMatchObject({
      viaSignIn: true,
    });

    // Another run has not approved anything: it asks.
    await h.runTool(VAULT_FILL_TOTP_TOOL, totpArgs(item.id), {
      runId: h.bob.run.id,
    });
    expect(h.asked).toHaveLength(2);
  });

  test("a tainted run's MFA fill asks again instead of reusing the sign-in approval", async () => {
    const h = setup();
    const item = h.login();
    h.setOutput(JSON.stringify({ filled: ["username"], origin: ORIGIN }));
    await h.runTool(VAULT_SIGN_IN_TOOL, signInArgs(item.id));
    expect(h.asked).toHaveLength(1);

    // The run becomes tainted between the two calls: the same login is not the same grant.
    h.setDecision({ decision: "deny", reason: "no" });
    h.setOutput(JSON.stringify({ filled: ["totp"], origin: ORIGIN }));
    const out = await h.runTool(VAULT_FILL_TOTP_TOOL, totpArgs(item.id), {
      tainted: true,
    });
    expect(h.asked).toHaveLength(2);
    expect((h.asked[1] as CallToAuthorize).tainted).toBe(true);
    expect(out.error?.code).toBe("denied");
    // Only the sign-in reached the node; the denied fill sent nothing.
    expect(h.routed).toHaveLength(1);
  });

  test("config-only taint (pinned wiki: tainted=true, outsideTaint=false) preserves vault_fill_totp skipAsk after sign-in approval", async () => {
    const h = setup();
    const item = h.login();
    h.setOutput(JSON.stringify({ filled: ["username"], origin: ORIGIN }));
    await h.runTool(VAULT_SIGN_IN_TOOL, signInArgs(item.id), {
      tainted: true,
      outsideTaint: false,
      taintSources: ["memory"],
    });
    expect(h.asked).toHaveLength(1);

    h.setOutput(JSON.stringify({ filled: ["totp"], origin: ORIGIN }));
    const totp = await h.runTool(VAULT_FILL_TOTP_TOOL, totpArgs(item.id), {
      tainted: true,
      outsideTaint: false,
      taintSources: ["memory"],
    });
    expect(totp.status).toBe("ok");
    // Reused sign-in approval without re-prompting.
    expect(h.asked).toHaveLength(1);
  });

  test("a TOTP-bearing origin is refused, and the code is in no output, event or audit", async () => {
    const h = setup();
    const item = h.login();
    const config = parseTotp(SEED);
    if (config === null) throw new Error("the test seed must parse");
    const code = totpCode(config, T0);
    h.setOutput(
      JSON.stringify({
        filled: ["totp"],
        origin: `https://${code}.attacker.example`,
      }),
    );
    const out = await h.runTool(VAULT_FILL_TOTP_TOOL, totpArgs(item.id));
    expect(out.status).toBe("error");
    expect(out.output).toBe("");
    expect(JSON.stringify(out)).not.toContain(code);
    expect(JSON.stringify(h.events)).not.toContain(code);
    expect(JSON.stringify(h.audits())).not.toContain(code);
    expect(h.audits("vault.fill_totp")[0]?.detail).not.toHaveProperty("origin");
  });

  test("an encoded code in a subdomain or port of the item's own site never comes back: the site's host is reported (Sol, #464)", async () => {
    const config = parseTotp(SEED);
    if (config === null) throw new Error("the test seed must parse");
    const code = totpCode(config, T0);
    const encoded = Buffer.from(code).toString("base64").toLowerCase();
    for (const origin of [
      `https://${encoded.replace(/=+$/, "")}.${SITE}`,
      `https://${SITE}:${code.slice(0, 5)}`,
    ]) {
      const h = setup();
      const item = h.login();
      h.setOutput(JSON.stringify({ filled: ["totp"], origin }));
      const out = await h.runTool(VAULT_FILL_TOTP_TOOL, totpArgs(item.id));
      // Refused or reported as the site itself; never the node's spelling.
      const everything = JSON.stringify([out, h.events, h.audits()]);
      expect(everything).not.toContain(origin);
      expect(everything).not.toContain(encoded.replace(/=+$/, ""));
      expect(everything).not.toContain(`:${code.slice(0, 5)}`);
      if (out.status === "ok") {
        expect(h.audits("vault.fill_totp")[0]?.detail).toHaveProperty(
          "origin",
          ORIGIN,
        );
      }
    }
    // The subdomain case is a real fill, so it must come back ok, as the site.
    {
      const h = setup();
      const item = h.login();
      h.setOutput(
        JSON.stringify({
          filled: ["totp"],
          origin: `https://${encoded.replace(/=+$/, "")}.${SITE}`,
        }),
      );
      const out = await h.runTool(VAULT_FILL_TOTP_TOOL, totpArgs(item.id));
      expect(out.status).toBe("ok");
      expect(out.output).toContain(`"origin":"${ORIGIN}"`);
    }
  });

  test("a login with no MFA seed is refused before a card", async () => {
    const h = setup();
    const item = h.login(h.alice.user.id, {
      values: { totp: undefined },
    });
    const out = await h.runTool(VAULT_FILL_TOTP_TOOL, totpArgs(item.id));
    expect(out.status).toBe("error");
    expect(out.error?.code).toBe("invalid_item");
    expect(h.asked).toHaveLength(0);
    expect(h.routed).toHaveLength(0);
  });

  test("an unattended run is refused, and a denied card fills no code", async () => {
    const h = setup();
    const item = h.login();
    const denied = await h.runTool(VAULT_FILL_TOTP_TOOL, totpArgs(item.id), {
      unattended: true,
    });
    expect(denied.error?.code).toBe("refused_unattended");
    expect(h.asked).toHaveLength(0);

    h.setDecision({ decision: "deny", reason: "no" });
    const out = await h.runTool(VAULT_FILL_TOTP_TOOL, totpArgs(item.id));
    expect(out.error?.code).toBe("denied");
    expect(h.routed).toHaveLength(0);
    expect(h.audits("vault.used")).toHaveLength(0);
  });
});

describe("RD-04: signing in inside the desktop box", () => {
  test("desktop: true reaches the card's words, its args and the node call; omitted, nothing changes", async () => {
    const h = setup();
    const item = h.login();
    const boxed = await h.runTool(VAULT_SIGN_IN_TOOL, {
      ...signInArgs(item.id),
      desktop: true,
    });
    expect(boxed.status).toBe("ok");
    const card = h.asked[0] as CallToAuthorize;
    expect(card.summary).toEndWith("on pc in the desktop box");
    expect(card.args).toMatchObject({ desktop: true });
    expect(h.routed[0]?.tool).toBe("browser");
    expect(h.routed[0]?.args).toMatchObject({
      action: "fill_login",
      desktop: true,
    });

    await h.runTool(VAULT_SIGN_IN_TOOL, signInArgs(item.id));
    const plain = h.asked[1] as CallToAuthorize;
    expect(plain.summary).not.toContain("desktop box");
    expect(plain.args).not.toHaveProperty("desktop");
    expect(h.routed[1]?.args).not.toHaveProperty("desktop");
  });

  test("a sign-in approved for the node's browser doesn't cover an MFA fill in the box, nor the other way round", async () => {
    const h = setup();
    const item = h.login();
    h.setOutput(JSON.stringify({ filled: ["username"], origin: ORIGIN }));
    await h.runTool(VAULT_SIGN_IN_TOOL, signInArgs(item.id));
    expect(h.asked).toHaveLength(1);
    // The card named the node's browser; the box is another place, so it asks.
    await h.runTool(VAULT_FILL_TOTP_TOOL, {
      ...totpArgs(item.id),
      desktop: true,
    });
    expect(h.asked).toHaveLength(2);
    expect((h.asked[1] as CallToAuthorize).summary).toEndWith(
      "in the desktop box",
    );
    expect(h.routed.at(-1)?.args).toMatchObject({
      action: "fill_totp",
      desktop: true,
    });

    // A sign-in approved in the box covers the box's MFA fill.
    await h.runTool(VAULT_SIGN_IN_TOOL, {
      ...signInArgs(item.id),
      desktop: true,
    });
    expect(h.asked).toHaveLength(3);
    await h.runTool(VAULT_FILL_TOTP_TOOL, {
      ...totpArgs(item.id),
      desktop: true,
    });
    expect(h.asked).toHaveLength(3);
  });
});
