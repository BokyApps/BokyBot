import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientError, createStore, RpcError } from "@bokybot/client";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  REAUTH_MS,
  silentLogger,
  startHub,
} from "@bokybot/hub";
import { testConfig } from "@bokybot/hub/testing";
import { ErrorCode, type SecretQuarantine } from "@bokybot/protocol";
import { MobileApp } from "./app.ts";
import { webBridge } from "./bridge.ts";
import { createSessionStore } from "./session-store.ts";
import {
  AuthError,
  autoHide,
  configValueText,
  isReauthRequired,
  pendingQuarantines,
  SECTIONS,
  SettingsAuth,
  SettingsService,
  settingsErrorText,
  visibleSections,
  withStepUp,
} from "./settings.ts";

const TOKEN = "session-token-abcdefghijklmnop";
const HUB = "https://hub.example";

/** A fetch that records each call and answers from `reply`. */
function recorder(
  reply: (path: string, init: RequestInit) => Response = () =>
    Response.json({ ok: true }),
) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    return reply(new URL(url).pathname, init);
  };
  return { calls, fetch };
}
const headersOf = (init: RequestInit) => init.headers as Record<string, string>;

describe("sections", () => {
  test("a member never sees the owner-only sections; the owner sees all ten", () => {
    expect(SECTIONS.map((s) => s.id)).toEqual([
      "account",
      "notifications",
      "bots",
      "brains",
      "devices",
      "vault",
      "connectors",
      "memory",
      "people",
      "advanced",
    ]);
    const member = visibleSections("member").map((s) => s.id);
    expect(member).not.toContain("brains");
    expect(member).not.toContain("people");
    expect(member).not.toContain("advanced");
    expect(member).toHaveLength(7);
    expect(visibleSections(undefined)).toEqual(visibleSections("member"));
    expect(visibleSections("owner")).toHaveLength(10);
  });
});

describe("SettingsAuth", () => {
  test("a device sends its token as Bearer, never a cookie, and only to the Hub", async () => {
    const r = recorder((path) =>
      path === "/api/auth/members"
        ? Response.json({
            members: [
              {
                userId: "usr_a",
                loginName: "anna",
                role: "member",
                disabled: false,
                createdAt: 1,
              },
              { userId: 5, loginName: "bad" },
            ],
          })
        : Response.json({ ok: true }),
    );
    const auth = new SettingsAuth({
      hubBase: HUB,
      fetch: r.fetch,
      credential: { kind: "token", token: async () => TOKEN },
    });
    expect(auth.bearer).toBe(true);
    const members = await auth.members();
    expect(members).toEqual([
      {
        userId: "usr_a",
        loginName: "anna",
        role: "member",
        disabled: false,
        createdAt: 1,
      },
    ]);
    await auth.setDisabled("usr_a", true);
    const [get, post] = r.calls;
    expect(get?.url).toBe(`${HUB}/api/auth/members`);
    expect(get?.init.method).toBe("GET");
    expect(get?.init.credentials).toBe("omit");
    expect(get?.init.redirect).toBe("error");
    expect(headersOf(get?.init ?? {}).authorization).toBe(`Bearer ${TOKEN}`);
    expect(get?.init.body).toBeUndefined();
    expect(post?.init.method).toBe("POST");
    expect(headersOf(post?.init ?? {})["content-type"]).toBe(
      "application/json",
    );
    expect(JSON.parse(String(post?.init.body))).toEqual({
      userId: "usr_a",
      disabled: true,
    });
  });

  test("a browser build uses the same-origin cookie and sends no Authorization", async () => {
    const r = recorder(() =>
      Response.json({
        claimed: true,
        signedIn: true,
        loginName: "owner",
        totp: false,
        role: "owner",
        recent: true,
      }),
    );
    const auth = new SettingsAuth({
      hubBase: HUB,
      fetch: r.fetch,
      credential: { kind: "cookie" },
    });
    expect(auth.bearer).toBe(false);
    expect(await auth.state()).toEqual({
      claimed: true,
      signedIn: true,
      loginName: "owner",
      totp: false,
      role: "owner",
      recent: true,
    });
    expect(r.calls[0]?.init.credentials).toBe("same-origin");
    expect(headersOf(r.calls[0]?.init ?? {}).authorization).toBeUndefined();
  });

  test("no stored token is signed_out without calling the Hub", async () => {
    const r = recorder();
    const auth = new SettingsAuth({
      hubBase: HUB,
      fetch: r.fetch,
      credential: { kind: "token", token: async () => null },
    });
    await expect(auth.passkeys()).rejects.toMatchObject({
      code: "signed_out",
    });
    expect(r.calls).toHaveLength(0);
  });

  test("a refusal becomes its code; a transport failure says nothing of itself", async () => {
    const refused = new SettingsAuth({
      hubBase: HUB,
      fetch: async () =>
        Response.json(
          { error: "reauth_required", message: "confirm it's you" },
          { status: 403 },
        ),
      credential: { kind: "cookie" },
    });
    const e = await refused.beginTotp().catch((x) => x);
    expect(e).toBeInstanceOf(AuthError);
    expect(e.code).toBe("reauth_required");
    expect(isReauthRequired(e)).toBe(true);

    const broken = new SettingsAuth({
      hubBase: HUB,
      fetch: async () => {
        throw new Error(`failed https://hub.example?token=${TOKEN}`);
      },
      credential: { kind: "token", token: async () => TOKEN },
    });
    const f = await broken.invites().catch((x) => x);
    expect(f.code).toBe("unreachable");
    expect(settingsErrorText(f)).not.toContain(TOKEN);
    expect(f.message).not.toContain(TOKEN);
  });
});

describe("step-up", () => {
  test("asks once, re-authenticates, and retries the work", async () => {
    let calls = 0;
    const reauths: unknown[] = [];
    const result = await withStepUp(
      async () => {
        calls++;
        if (calls === 1)
          throw new RpcError(ErrorCode.ReauthRequired, "reauth required");
        return "revealed";
      },
      {
        reauth: async (password, totp) => {
          reauths.push({ password, totp });
        },
      },
      async () => ({ password: "pw", totp: "123456" }),
    );
    expect(result).toBe("revealed");
    expect(calls).toBe(2);
    expect(reauths).toEqual([{ password: "pw", totp: "123456" }]);
  });

  test("a wrong password asks again with a reason; a cancel stops", async () => {
    const reasons: (string | undefined)[] = [];
    let tries = 0;
    await expect(
      withStepUp(
        async () => {
          throw new AuthError("reauth_required");
        },
        {
          reauth: async () => {
            tries++;
            throw new AuthError("invalid");
          },
        },
        async (reason) => {
          reasons.push(reason);
          return reasons.length < 3 ? { password: "wrong" } : null;
        },
      ),
    ).rejects.toMatchObject({ code: "cancelled" });
    expect(tries).toBe(2);
    expect(reasons[0]).toBeUndefined();
    expect(reasons[1]).toContain("didn't work");
  });

  test("any other failure passes straight through without a prompt", async () => {
    let prompted = false;
    const e = await withStepUp(
      async () => {
        throw new RpcError(ErrorCode.Forbidden, "no");
      },
      { reauth: async () => {} },
      async () => {
        prompted = true;
        return null;
      },
    ).catch((x) => x);
    expect(e.code).toBe(ErrorCode.Forbidden);
    expect(prompted).toBe(false);
  });
});

describe("error text", () => {
  test("is our own words, never the Hub's or the transport's text", () => {
    const secret = "sk-live-0123456789";
    expect(
      settingsErrorText(new RpcError(ErrorCode.Forbidden, `nope ${secret}`)),
    ).toBe("You don't have permission to do that.");
    expect(
      settingsErrorText(new RpcError(-1, `weird ${secret}`)),
    ).not.toContain(secret);
    expect(
      settingsErrorText(new ClientError("timeout", `t ${secret}`)),
    ).not.toContain(secret);
    expect(settingsErrorText(new Error(secret))).not.toContain(secret);
    // A rule-naming password message is the one Hub text worth showing.
    expect(
      settingsErrorText(
        new AuthError("invalid", "password: use at least 12 characters"),
      ),
    ).toBe("password: use at least 12 characters");
    expect(settingsErrorText(new AuthError("owner_only"))).toBe(
      "Only the Hub's owner can do that.",
    );
  });
});

describe("helpers", () => {
  test("autoHide hides once, at the time or on demand", () => {
    let pending: (() => void) | undefined;
    let cleared = 0;
    let hidden = 0;
    const timers = {
      set: (fn: () => void) => {
        pending = fn;
        return 1;
      },
      clear: () => {
        cleared++;
      },
    };
    const h = autoHide(() => hidden++, 1000, timers);
    pending?.();
    h.hide();
    expect(hidden).toBe(1);
    const early = autoHide(() => hidden++, 1000, timers);
    early.hide();
    pending?.();
    expect(hidden).toBe(2);
    expect(cleared).toBe(2);
  });

  test("pendingQuarantines keeps only live pending holds", () => {
    const q = (id: string, status: string, expiresAt: number) =>
      ({ id, status, expiresAt }) as unknown as SecretQuarantine;
    expect(
      pendingQuarantines(
        [q("a", "pending", 200), q("b", "pending", 50), q("c", "kept", 200)],
        100,
      ).map((x): string => x.id),
    ).toEqual(["a"]);
  });

  test("a redacted config value never shows", () => {
    expect(configValueText({ redacted: true, value: "hunter2" })).toBe(
      "hidden",
    );
    expect(configValueText({ redacted: false, value: null })).toBe("not set");
    expect(configValueText({ redacted: false, value: ["a", "b"] })).toBe(
      "a, b",
    );
    expect(configValueText({ redacted: false, value: { x: 1 } })).toBe("set");
  });

  test("the service routes RPCs through step-up and prefers the socket's role", async () => {
    let n = 0;
    const svc = new SettingsService({
      client: {
        store: createStore(),
        user: { id: "usr_o", role: "owner", approvalMode: "paranoid" },
        request: async (method) => {
          n++;
          if (method === "vault.reveal" && n === 1)
            throw new RpcError(ErrorCode.ReauthRequired, "x");
          return { method };
        },
      },
      auth: new SettingsAuth({
        hubBase: HUB,
        fetch: async (url) =>
          new URL(url).pathname === "/api/auth/state"
            ? Response.json({ claimed: true, signedIn: true, role: "member" })
            : Response.json({ ok: true }),
        credential: { kind: "cookie" },
      }),
      prompt: async () => ({ password: "pw" }),
    });
    expect(
      await svc.rpc<{ method: string }>("vault.reveal", { id: "x" }),
    ).toEqual({
      method: "vault.reveal",
    });
    expect((await svc.refresh()).role).toBe("owner");
    expect(svc.role).toBe("owner");
    expect(svc.approvalMode).toBe("paranoid");
    expect(svc.devices()).toEqual([]);
    expect(svc.heldSecrets()).toEqual([]);
  });
});

// ── Against a real Hub ────────────────────────────────────────────────────────

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

describe("Settings over Bearer against a real Hub", () => {
  test("the app's own settingsAuth() manages people and 2FA with its token, step-up included", async () => {
    const clock = { t: Date.now() };
    const dir = mkdtempSync(join(tmpdir(), "mobile-settings-"));
    const config = testConfig({ dataDir: dir });
    const assembled = await assembleHub(config, {
      logger: silentLogger,
      now: () => clock.t,
    });
    const server = await startHub(config, {
      logger: silentLogger,
      handler: assembled.handler,
      authenticator: assembled.authenticator,
      routes: assembled.routes,
    });
    cleanups.push(async () => {
      await server.stop();
      await assembled.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const password = "correct horse battery staple";
    const origin = server.url.replace(/\/$/, "");
    const claim = await fetch(`${origin}/api/setup/admin`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ username: "owner", password }),
    });
    expect(claim.status).toBe(201);
    const token = assembled.accounts.startSession(BOOTSTRAP_USER_ID, "app");

    // The phone: a token in its secure store, and no cookie jar at all.
    const kept = new Map<string, string>();
    const bridge = {
      ...webBridge(),
      platform: "android" as const,
      secureStore: {
        get: async (k: string) => kept.get(k) ?? null,
        set: async (k: string, v: string) => {
          kept.set(k, v);
        },
        remove: async (k: string) => {
          kept.delete(k);
        },
      },
    };
    const app = new MobileApp({
      bridge,
      hubBase: origin.replace("127.0.0.1", "localhost"),
    });
    await createSessionStore(
      bridge.secureStore,
      `boky.session:${app.hubBase}`,
    ).save(token);
    const auth = new MobileApp({
      bridge,
      hubBase: app.hubBase,
      // Plain fetch: Bun keeps no cookies, so only the Bearer header can sign this in.
      fetch: (url, init) => fetch(url, init),
    }).settingsAuth();
    expect(auth.bearer).toBe(true);

    const state = await auth.state();
    expect(state).toMatchObject({
      signedIn: true,
      loginName: "owner",
      role: "owner",
    });
    expect((await auth.members()).map((m) => m.loginName)).toEqual(["owner"]);
    const invite = await auth.createInvite();
    expect(invite.link).toMatch(/\/invite#token=[A-Za-z0-9_-]+$/);
    expect(invite.link.startsWith("http")).toBe(true);
    const invites = await auth.invites();
    expect(invites).toHaveLength(1);
    await auth.revokeInvite(invites[0]?.inviteId ?? "");
    expect((await auth.invites())[0]?.status).toBe("revoked");
    expect(await auth.passkeys()).toEqual([]);

    // The sign-in grows stale: a sensitive change asks for the password, then works.
    clock.t += REAUTH_MS + 1_000;
    const prompts: (string | undefined)[] = [];
    const seed = await withStepUp(
      () => auth.beginTotp(),
      auth,
      async (reason) => {
        prompts.push(reason);
        return prompts.length === 1
          ? { password: "not the password at all" }
          : { password };
      },
    );
    expect(prompts).toHaveLength(2);
    expect(seed.secret.length).toBeGreaterThan(10);

    // Sign out everywhere ends this token too.
    await auth.logoutEverywhere();
    await expect(auth.state()).rejects.toMatchObject({ code: "signed_out" });
  });
});
