/**
 * Abuse cases for H-10's step-up (T1.02) and OB-94's directional trusted-browser policy:
 * - A live session (<=3 days idle, <30 days old) may tighten, remove or rename without
 *   re-auth.
 * - Anything that widens access, removes a human approval / root confirmation, sends data or prompts somewhere new, or installs/executes new code keeps the
 *   10-minute recent-auth rule.
 * - One activity rule across HTTP and WebSocket: heartbeats/pings are NOT activity; every
 *   expiry path (idle sweep, WS re-check, HTTP-time expiry, 30-day absolute cap, revocation)
 *   closes that session's live sockets.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  createAccounts,
  createLogger,
  REAUTH_MS,
  requireRecentAuth,
  SESSION_IDLE_MS,
  SESSION_TTL_MS,
  STEP_UP_METHODS,
  type StepUpState,
  startHub,
  widensHubSetting,
} from "@bokybot/hub";
import { testConfig } from "@bokybot/hub/testing";
import {
  approvalPolicy,
  type DeviceId,
  ErrorCode,
  newId,
  PROTOCOL_VERSION,
  type UserId,
} from "@bokybot/protocol";
import { SoftAuthenticator } from "./harness/webauthn.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const PASSWORD = "correct horse battery staple";
const DAY_MS = 24 * 3600_000;

async function hub() {
  const dir = mkdtempSync(join(tmpdir(), "h10su-"));
  const logger = createLogger({ level: "error", sink: () => {} });
  const clock = { t: Date.now() };
  const config = testConfig({ dataDir: dir });
  const assembled = await assembleHub(config, { logger, now: () => clock.t });
  const server = await startHub(config, {
    logger,
    handler: assembled.handler,
    authenticator: assembled.authenticator,
    routes: assembled.routes,
  });
  cleanups.push(async () => {
    await server.stop();
    await assembled.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const port = new URL(server.url).port;
  const origin = `http://localhost:${port}`;
  const post = (path: string, body: unknown, cookie?: string) =>
    fetch(`${server.url}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: `localhost:${port}`,
        origin,
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    });
  const claim = await post("/api/setup/admin", {
    username: "sarel",
    password: PASSWORD,
  });
  const cookie = (claim.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const login = async () => {
    const r = await post("/api/auth/login", {
      loginName: "sarel",
      password: PASSWORD,
    });
    expect(r.status).toBe(200);
    return (r.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  };
  return { server, assembled, dir, origin, post, cookie, login, clock };
}

const errorOf = async (r: Response) =>
  ((await r.json()) as { error: string }).error;

interface OpenWs {
  call: (
    method: string,
    params: unknown,
  ) => Promise<{
    result?: unknown;
    error?: { code: number; message?: string };
  }>;
  ping: () => Promise<void>;
  waitClosed: (timeoutMs?: number) => Promise<number>;
  closedCode: () => number | undefined;
  close: () => void;
}

/** Opens /ws/client with the cookie, signs in with the session, and keeps it open. */
async function openWs(url: string, cookie: string): Promise<OpenWs> {
  const ws = new WebSocket(`${url.replace(/^http/, "ws")}/ws/client`, {
    headers: { cookie },
  } as unknown as string[]);
  const inbox: {
    id?: number;
    result?: unknown;
    error?: { code: number; message?: string };
  }[] = [];
  let closed: number | undefined;
  let nextId = 1;
  ws.onmessage = (e) => inbox.push(JSON.parse(String(e.data)));
  ws.onclose = (e) => {
    closed = e.code;
  };
  await new Promise((r) => (ws.onopen = r));
  cleanups.push(() => {
    if (closed === undefined) ws.close();
  });
  const reply = async (id: number) => {
    for (let i = 0; i < 300; i++) {
      const m = inbox.find((x) => x.id === id);
      if (m) return m;
      if (closed !== undefined) throw new Error(`socket closed: ${closed}`);
      await Bun.sleep(10);
    }
    throw new Error("no reply");
  };
  const send = (method: string, params: unknown) => {
    const id = nextId++;
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return reply(id);
  };
  await send("client.hello", {
    protocolVersion: PROTOCOL_VERSION,
    client: { name: "t", version: "0" },
  });
  const authed = await send("client.auth", { method: "session" });
  if (!authed.result) throw new Error("session sign-in failed");
  return {
    call: send,
    ping: async () => {
      const r = await send("ping", { t: Date.now() });
      if (!r.result) throw new Error("ping failed");
    },
    waitClosed: async (timeoutMs = 3000) => {
      const started = Date.now();
      while (closed === undefined && Date.now() - started < timeoutMs) {
        await Bun.sleep(10);
      }
      if (closed === undefined) throw new Error("socket did not close");
      return closed;
    },
    closedCode: () => closed,
    close: () => ws.close(),
  };
}

/** Opens /ws/client with the cookie, signs in with the session, sends one request. */
async function wsCall(
  url: string,
  cookie: string,
  method: string,
  params: unknown,
): Promise<{ result?: unknown; error?: { code: number; message?: string } }> {
  const conn = await openWs(url, cookie);
  try {
    return await conn.call(method, params);
  } finally {
    conn.close();
  }
}

test("a fresh sign-in may add a passkey; ten minutes later it must confirm it's you first", async () => {
  const h = await hub();
  const fresh = await h.post(
    "/api/auth/passkey/register/options",
    {},
    h.cookie,
  );
  expect(fresh.status).toBe(200);
  h.clock.t += REAUTH_MS + 1000;
  for (const path of [
    "/api/auth/passkey/register/options",
    "/api/auth/passkey/register/verify",
    "/api/auth/passkey/remove",
    "/api/auth/totp/begin",
  ]) {
    const r = await h.post(path, {}, h.cookie);
    expect(r.status).toBe(403);
    expect(await errorOf(r)).toBe("reauth_required");
  }
  // The state endpoint tells the UI before it tries.
  const state = (await (
    await fetch(`${h.server.url}/api/auth/state`, {
      headers: { cookie: h.cookie },
    })
  ).json()) as { recent: boolean };
  expect(state.recent).toBe(false);
});

test("a wrong password doesn't refresh the session, guessing locks it, the right one does", async () => {
  const h = await hub();
  h.clock.t += REAUTH_MS + 1000;
  const wrong = await h.post(
    "/api/auth/reauth",
    { password: "not the password at all" },
    h.cookie,
  );
  expect(wrong.status).toBe(401);
  expect((await h.post("/api/auth/totp/begin", {}, h.cookie)).status).toBe(403);
  // No session: no re-authentication to be had.
  expect(
    (await h.post("/api/auth/reauth", { password: PASSWORD })).status,
  ).toBe(401);
  const ok = await h.post("/api/auth/reauth", { password: PASSWORD }, h.cookie);
  expect(ok.status).toBe(200);
  expect((await h.post("/api/auth/totp/begin", {}, h.cookie)).status).toBe(200);
  // Guessing the password through re-auth is throttled like a login.
  h.clock.t += REAUTH_MS + 1000;
  for (let i = 0; i < 5; i++) {
    await h.post(
      "/api/auth/reauth",
      { password: `guess ${i} guess` },
      h.cookie,
    );
  }
  const locked = await h.post(
    "/api/auth/reauth",
    { password: PASSWORD },
    h.cookie,
  );
  expect(locked.status).toBe(429);
});

test("re-authenticating with a passkey works only with this account's own passkey", async () => {
  const h = await hub();
  const mine = new SoftAuthenticator();
  const o = (await (
    await h.post("/api/auth/passkey/register/options", {}, h.cookie)
  ).json()) as { ceremony: string; options: { challenge: string } };
  await h.post(
    "/api/auth/passkey/register/verify",
    {
      ceremony: o.ceremony,
      response: mine.create(o.options.challenge, "localhost", h.origin),
    },
    h.cookie,
  );
  h.clock.t += REAUTH_MS + 1000;
  const viaPasskey = async (a: SoftAuthenticator) => {
    const opts = (await (
      await h.post("/api/auth/passkey/login/options", {})
    ).json()) as { ceremony: string; options: { challenge: string } };
    return h.post(
      "/api/auth/reauth/passkey",
      {
        ceremony: opts.ceremony,
        response: a.get(opts.options.challenge, "localhost", h.origin),
      },
      h.cookie,
    );
  };
  expect((await viaPasskey(new SoftAuthenticator())).status).toBe(401);
  expect((await h.post("/api/auth/totp/begin", {}, h.cookie)).status).toBe(403);
  expect((await viaPasskey(mine)).status).toBe(200);
  expect((await h.post("/api/auth/totp/begin", {}, h.cookie)).status).toBe(200);
});

test("over the WebSocket, a live-but-old session can't re-point a provider or change the Approval brain, but may remove a provider (OB-94)", async () => {
  const h = await hub();
  const params = { providerId: "prv_00000000000000000000000000" };
  h.clock.t += REAUTH_MS + 1000;
  const stale = await wsCall(h.server.url, h.cookie, "provider.update", {
    ...params,
    name: "Elsewhere",
  });
  expect(stale.error?.code).toBe(ErrorCode.ReauthRequired);
  const pick = await wsCall(h.server.url, h.cookie, "brain.approval.set", {
    brain: null,
  });
  expect(pick.error?.code).toBe(ErrorCode.ReauthRequired);
  // Removing a provider reduces access: allowed on a live session.
  const remove = await wsCall(
    h.server.url,
    h.cookie,
    "provider.remove",
    params,
  );
  expect(remove.error?.code).not.toBe(ErrorCode.ReauthRequired);
  // Reading is not a change: it still works.
  const list = await wsCall(h.server.url, h.cookie, "provider.list", {});
  expect(list.result).toBeDefined();
  await h.post("/api/auth/reauth", { password: PASSWORD }, h.cookie);
  const fresh = await wsCall(h.server.url, h.cookie, "provider.update", {
    ...params,
    name: "Elsewhere",
  });
  // Past the gate: the Hub now answers about the provider itself.
  expect(fresh.error?.code).not.toBe(ErrorCode.ReauthRequired);
  const freshBrain = await wsCall(
    h.server.url,
    h.cookie,
    "brain.approval.set",
    {
      brain: null,
    },
  );
  expect(freshBrain.result).toEqual({ brain: null });
});

test("runtime reads and everyday ops pass on a live session; install, enable, login, account add/remove keep 10-min re-auth (DF-55, OB-94)", async () => {
  const h = await hub();
  h.clock.t += REAUTH_MS + 1000;
  for (const method of ["runtime.scan", "runtime.list"]) {
    const read = await wsCall(h.server.url, h.cookie, method, {});
    expect(read.error).toBeUndefined();
    expect(read.result).toBeDefined();
  }
  for (const [method, params] of [
    ["runtime.login.start", { runtimeId: "claude-code" }],
    ["runtime.account.add", { runtimeId: "claude-code" }],
    ["runtime.install", { runtimeId: "claude-code" }],
    ["runtime.enable", { runtimeId: "claude-code", enabled: true }],
    [
      "runtime.account.remove",
      { runtimeId: "claude-code", accountId: "acc-1", confirm: false },
    ],
  ] as const) {
    const r = await wsCall(h.server.url, h.cookie, method, params);
    expect(r.error?.code).toBe(ErrorCode.ReauthRequired);
  }
  // Everyday runtime ops (check, cancel, rename, login cancel/signOut) pass the step-up gate.
  for (const [method, params] of [
    ["runtime.cancel", { runtimeId: "claude-code" }],
    ["runtime.login.cancel", { runtimeId: "claude-code" }],
    [
      "runtime.account.rename",
      { runtimeId: "claude-code", accountId: "default", label: "Work" },
    ],
  ] as const) {
    const r = await wsCall(h.server.url, h.cookie, method, params);
    expect(r.error?.code).not.toBe(ErrorCode.ReauthRequired);
  }
  await h.post("/api/auth/reauth", { password: PASSWORD }, h.cookie);
  const fresh = await wsCall(h.server.url, h.cookie, "runtime.login.start", {
    runtimeId: "claude-code",
  });
  expect(fresh.error?.code).not.toBe(ErrorCode.ReauthRequired);
});

test("a stale live session can't install a drafted skill until it re-authenticates (H-42, OB-94)", async () => {
  const h = await hub();
  const params = {
    proposalId: "skp_00000000000000000000000000",
    hash: "0".repeat(64),
  };
  h.clock.t += REAUTH_MS + 1000;
  const stale = await wsCall(
    h.server.url,
    h.cookie,
    "skill.approveProposal",
    params,
  );
  expect(stale.error?.code).toBe(ErrorCode.ReauthRequired);
  await h.post("/api/auth/reauth", { password: PASSWORD }, h.cookie);
  const fresh = await wsCall(
    h.server.url,
    h.cookie,
    "skill.approveProposal",
    params,
  );
  // Past the gate: the Hub answers about the proposal itself.
  expect(fresh.error?.code).toBe(ErrorCode.NotFound);
});

test("curator proposals, unpinning and enabling/expanding curator review keep 10-min re-auth; pinning and narrowing curator config pass on a live session (K-03, OB-94)", async () => {
  const h = await hub();
  const opened = {
    enabled: true,
    unusedDays: 30,
    reviewEnabled: true,
    includeInstalled: true,
    includeBundled: true,
  };
  const narrowed = {
    enabled: false,
    unusedDays: 90,
    reviewEnabled: false,
    includeInstalled: false,
    includeBundled: false,
  };
  h.clock.t += REAUTH_MS + 1000;
  // Strict: approving a curator proposal, unpinning, and enabling/expanding curator review.
  const proposal = await wsCall(
    h.server.url,
    h.cookie,
    "skill.approveCuratorProposal",
    { proposalId: "skc_00000000000000000000000000", hash: "0".repeat(64) },
  );
  expect(proposal.error?.code).toBe(ErrorCode.ReauthRequired);
  const unpin = await wsCall(h.server.url, h.cookie, "skill.setSkillPinned", {
    name: "nothing-like-this",
    pinned: false,
  });
  expect(unpin.error?.code).toBe(ErrorCode.ReauthRequired);
  const expand = await wsCall(
    h.server.url,
    h.cookie,
    "skill.setCuratorConfig",
    { config: opened },
  );
  expect(expand.error?.code).toBe(ErrorCode.ReauthRequired);
  // Everyday: pinning a skill passes past step-up (to NotFound on unknown skill).
  const pin = await wsCall(h.server.url, h.cookie, "skill.setSkillPinned", {
    name: "nothing-like-this",
    pinned: true,
  });
  expect(pin.error?.code).toBe(ErrorCode.NotFound);

  // Re-auth allows expanding curator review; afterwards, a stale session may narrow it.
  await h.post("/api/auth/reauth", { password: PASSWORD }, h.cookie);
  const expanded = await wsCall(
    h.server.url,
    h.cookie,
    "skill.setCuratorConfig",
    { config: opened },
  );
  expect((expanded.result as { config: unknown }).config).toEqual(opened);

  h.clock.t += REAUTH_MS + 1000;
  const reduced = await wsCall(
    h.server.url,
    h.cookie,
    "skill.setCuratorConfig",
    { config: narrowed },
  );
  expect((reduced.result as { config: unknown }).config).toEqual(narrowed);
});

test("a stale live session can't widen a bot's sandbox until it re-authenticates, but may narrow it (SB-02, OB-94)", async () => {
  const h = await hub();
  await wsCall(h.server.url, h.cookie, "bot.create", { name: "Test bot" });
  const list = await wsCall(h.server.url, h.cookie, "bot.list", {});
  const botId = (list.result as { bots: { id: string }[] }).bots[0]?.id;
  h.clock.t += REAUTH_MS + 1000;
  const host = { botId, sandbox: { mode: "host" } };
  const stale = await wsCall(h.server.url, h.cookie, "bot.update", host);
  expect(stale.error?.code).toBe(ErrorCode.ReauthRequired);
  // Re-auth lets the owner widen to host; then a stale live session may tighten back.
  await h.post("/api/auth/reauth", { password: PASSWORD }, h.cookie);
  const widened = await wsCall(h.server.url, h.cookie, "bot.update", host);
  expect((widened.result as { bot: { sandbox: unknown } }).bot.sandbox).toEqual(
    { mode: "host" },
  );
  h.clock.t += REAUTH_MS + 1000;
  const narrowed = await wsCall(h.server.url, h.cookie, "bot.update", {
    botId,
    sandbox: { mode: "sandboxed" },
  });
  expect(
    (narrowed.result as { bot: { sandbox: unknown } }).bot.sandbox,
  ).toEqual({ mode: "sandboxed" });
});

test("every directional method rejects widening (-32010) and allows narrowing on a live-but-old session (OB-94)", async () => {
  const h = await hub();
  // Seed a device, a member, and two allowed folder roots while fresh.
  const deviceId = newId("device") as DeviceId;
  h.assembled.storage.devices.create(BOOTSTRAP_USER_ID, {
    id: deviceId,
    name: "Laptop",
    kind: "desktop",
    status: "online",
    createdAt: h.clock.t,
    lastSeenAt: h.clock.t,
    policy: approvalPolicy("auto"),
  });
  const memberId = newId("user") as UserId;
  h.assembled.storage.users.create({
    id: memberId,
    displayName: "Member",
    role: "member",
    createdAt: h.clock.t,
  });
  const rootsBase = mkdtempSync(join(tmpdir(), "boky-stepup-roots-"));
  cleanups.push(() => rmSync(rootsBase, { recursive: true, force: true }));
  const rootA = join(rootsBase, "root-a");
  const rootB = join(rootsBase, "root-b");
  const rootC = join(rootsBase, "root-c");
  for (const r of [rootA, rootB, rootC]) mkdirSync(r, { recursive: true });

  // Enable devices/sharing/routines/projects and seed folder roots & trusted models while fresh.
  for (const key of ["devices", "sharing", "routines", "projects"] as const) {
    const r = await wsCall(h.server.url, h.cookie, "hub.settings.set", {
      key,
      value: true,
    });
    expect(r.error).toBeUndefined();
  }
  expect(
    (
      await wsCall(h.server.url, h.cookie, "device.setBotOnly", {
        deviceId,
        botOnly: true,
      })
    ).error,
  ).toBeUndefined();
  expect(
    (
      await wsCall(h.server.url, h.cookie, "user.setApprovalMode", {
        mode: "auto",
      })
    ).error,
  ).toBeUndefined();
  expect(
    (
      await wsCall(h.server.url, h.cookie, "folder.roots.set", {
        roots: [rootA, rootB],
      })
    ).error,
  ).toBeUndefined();
  expect(
    (
      await wsCall(h.server.url, h.cookie, "usage.setBudget", {
        targetUserId: memberId,
        dailyTokens: 10_000,
      })
    ).error,
  ).toBeUndefined();

  // Session is now >10 min old, still <3 days idle (live trusted browser).
  h.clock.t += REAUTH_MS + 1000;

  // 1. device.setPolicy: widening (smart -> yolo) strict; narrowing (smart -> manual) everyday.
  expect(
    (
      await wsCall(h.server.url, h.cookie, "device.setPolicy", {
        deviceId,
        mode: "yolo",
      })
    ).error?.code,
  ).toBe(ErrorCode.ReauthRequired);
  expect(
    (
      await wsCall(h.server.url, h.cookie, "device.setPolicy", {
        deviceId,
        mode: "paranoid",
      })
    ).error,
  ).toBeUndefined();
  // Now on manual: moving back to smart is widening -> strict.
  expect(
    (
      await wsCall(h.server.url, h.cookie, "device.setPolicy", {
        deviceId,
        mode: "auto",
      })
    ).error?.code,
  ).toBe(ErrorCode.ReauthRequired);

  // 2. user.setApprovalMode: widening (smart -> yolo) strict; narrowing (smart -> manual) everyday.
  expect(
    (
      await wsCall(h.server.url, h.cookie, "user.setApprovalMode", {
        mode: "yolo",
      })
    ).error?.code,
  ).toBe(ErrorCode.ReauthRequired);
  expect(
    (
      await wsCall(h.server.url, h.cookie, "user.setApprovalMode", {
        mode: "paranoid",
      })
    ).error,
  ).toBeUndefined();
  expect(
    (
      await wsCall(h.server.url, h.cookie, "user.setApprovalMode", {
        mode: "auto",
      })
    ).error?.code,
  ).toBe(ErrorCode.ReauthRequired);

  // 3. device.setBotOnly: turning off = everyday; turning on = strict.
  expect(
    (
      await wsCall(h.server.url, h.cookie, "device.setBotOnly", {
        deviceId,
        botOnly: false,
      })
    ).error,
  ).toBeUndefined();
  expect(
    (
      await wsCall(h.server.url, h.cookie, "device.setBotOnly", {
        deviceId,
        botOnly: true,
      })
    ).error?.code,
  ).toBe(ErrorCode.ReauthRequired);

  // 5. usage.setBudget: raise/clear = strict; lower = everyday.
  expect(
    (
      await wsCall(h.server.url, h.cookie, "usage.setBudget", {
        targetUserId: memberId,
        dailyTokens: 20_000,
      })
    ).error?.code,
  ).toBe(ErrorCode.ReauthRequired);
  expect(
    (
      await wsCall(h.server.url, h.cookie, "usage.setBudget", {
        targetUserId: memberId,
        dailyTokens: null,
      })
    ).error?.code,
  ).toBe(ErrorCode.ReauthRequired);
  expect(
    (
      await wsCall(h.server.url, h.cookie, "usage.setBudget", {
        targetUserId: memberId,
        dailyTokens: 5_000,
      })
    ).error,
  ).toBeUndefined();

  // 6. folder.roots.set: adding a root = strict; removing a root = everyday.
  expect(
    (
      await wsCall(h.server.url, h.cookie, "folder.roots.set", {
        roots: [rootA, rootB, rootC],
      })
    ).error?.code,
  ).toBe(ErrorCode.ReauthRequired);
  expect(
    (
      await wsCall(h.server.url, h.cookie, "folder.roots.set", {
        roots: [rootA],
      })
    ).error,
  ).toBeUndefined();

  // 7. hub.settings.set: disabling OS sandbox or enabling sharing/devices/routines/projects = strict;
  //    enabling OS sandbox or disabling feature surfaces = everyday.
  expect(
    (
      await wsCall(h.server.url, h.cookie, "hub.settings.set", {
        key: "runtimeSandbox",
        value: false,
      })
    ).error?.code,
  ).toBe(ErrorCode.ReauthRequired);
  expect(
    (
      await wsCall(h.server.url, h.cookie, "hub.settings.set", {
        key: "runtimeSandbox",
        value: true,
      })
    ).error,
  ).toBeUndefined();
  for (const key of ["sharing", "devices", "routines", "projects"] as const) {
    expect(
      (
        await wsCall(h.server.url, h.cookie, "hub.settings.set", {
          key,
          value: false,
        })
      ).error,
    ).toBeUndefined();
    expect(
      (
        await wsCall(h.server.url, h.cookie, "hub.settings.set", {
          key,
          value: true,
        })
      ).error?.code,
    ).toBe(ErrorCode.ReauthRequired);
  }

  // 8. approval.respond: always_device = strict; screen_session = everyday; once = plain.
  const baseRespond = {
    approvalId: "apr_00000000000000000000000000",
    decision: "approve",
    argsHash: `sha256:${"0".repeat(64)}`,
  };
  expect(
    (
      await wsCall(h.server.url, h.cookie, "approval.respond", {
        ...baseRespond,
        scope: "always_device",
      })
    ).error?.code,
  ).toBe(ErrorCode.ReauthRequired);
  expect(
    (
      await wsCall(h.server.url, h.cookie, "approval.respond", {
        ...baseRespond,
        scope: "screen_session",
      })
    ).error?.code,
  ).not.toBe(ErrorCode.ReauthRequired);
  expect(
    (
      await wsCall(h.server.url, h.cookie, "approval.respond", {
        ...baseRespond,
        scope: "once",
      })
    ).error?.code,
  ).not.toBe(ErrorCode.ReauthRequired);
});

test("an unattended socket answering only pings expires at 3 idle days (WS check, idle sweep, and fresh connect tested before any HTTP call) (OB-94)", async () => {
  const h = await hub();

  // Case A: open sockets answering/sending pings only; WS RPC past 3d closes ALL sockets without sweep or HTTP.
  const s1 = await openWs(h.server.url, h.cookie);
  const s2 = await openWs(h.server.url, h.cookie);
  for (let day = 0; day < 2; day++) {
    h.clock.t += DAY_MS;
    await s1.ping();
    await s2.ping();
    // Background usage poll without refresh:true is not user activity either.
    await s1.call("usage.subscriptions", {});
  }
  // Cross the 3-day idle boundary — NO HTTP call and NO sweepSessions() yet.
  h.clock.t += DAY_MS + 1000;
  await expect(s1.call("bot.list", {})).rejects.toThrow("socket closed: 4001");
  expect(await s1.waitClosed()).toBe(4001);
  expect(await s2.waitClosed()).toBe(4001);
  // New WS auth fails too, still before any HTTP call.
  await expect(
    wsCall(h.server.url, h.cookie, "provider.remove", {
      providerId: "prv_00000000000000000000000000",
    }),
  ).rejects.toThrow("session sign-in failed");
  expect(
    (await h.post("/api/auth/reauth", { password: PASSWORD }, h.cookie)).status,
  ).toBe(401);

  // Case B: idle sweep closes an unattended open socket even when it only answered pings.
  const cookie2 = await h.login();
  const idleSock = await openWs(h.server.url, cookie2);
  h.clock.t += 2 * DAY_MS;
  await idleSock.ping();
  h.clock.t += DAY_MS + 1000;
  h.assembled.accounts.sweepSessions();
  expect(await idleSock.waitClosed()).toBe(4001);
});

test("a socket kept active via WS requests stays alive up to 30 days, then is cut at the 30-day absolute cap (OB-94)", async () => {
  const h = await hub();
  const live = await openWs(h.server.url, h.cookie);
  // Used every 2 days for 28 days: user-originated WS RPCs refresh last_seen_at so sweep keeps it open.
  for (let i = 0; i < 14; i++) {
    h.clock.t += 2 * DAY_MS;
    const r = await live.call("bot.list", {});
    expect(r.error).toBeUndefined();
    h.assembled.accounts.sweepSessions();
    expect(live.closedCode()).toBeUndefined();
  }
  // Still trusted at day 28: everyday step-up passes, strict step-up needs 10-min re-auth.
  const everyday = await live.call("provider.remove", {
    providerId: "prv_00000000000000000000000000",
  });
  expect(everyday.error?.code).not.toBe(ErrorCode.ReauthRequired);
  const strict = await live.call("vault.reveal", {
    id: "vlt_00000000000000000000000000",
  });
  expect(strict.error?.code).toBe(ErrorCode.ReauthRequired);

  // Cross the 30-day absolute cap (still only 2 days since last activity — NOT idle).
  h.clock.t += 2 * DAY_MS + 1000;
  await expect(live.call("bot.list", {})).rejects.toThrow(
    "socket closed: 4001",
  );
  expect(await live.waitClosed()).toBe(4001);

  // Also verify sweepSessions cuts an active socket at the 30-day cap without waiting for an RPC.
  const cookie2 = await h.login();
  const active2 = await openWs(h.server.url, cookie2);
  for (let i = 0; i < 14; i++) {
    h.clock.t += 2 * DAY_MS;
    expect((await active2.call("bot.list", {})).error).toBeUndefined();
  }
  h.clock.t += 2 * DAY_MS + 1000;
  h.assembled.accounts.sweepSessions();
  expect(await active2.waitClosed()).toBe(4001);
});

test("HTTP-time idle or absolute expiry immediately closes the session's live WebSocket (OB-94)", async () => {
  const h = await hub();
  const signedIn = async (cookie: string) =>
    (
      (await (
        await fetch(`${h.server.url}/api/auth/state`, {
          headers: { cookie },
        })
      ).json()) as { signedIn: boolean }
    ).signedIn;

  // Idle HTTP expiry closes open WS without sweepSessions.
  const idleSock = await openWs(h.server.url, h.cookie);
  h.clock.t += SESSION_IDLE_MS + 1000;
  expect(await signedIn(h.cookie)).toBe(false);
  expect(await idleSock.waitClosed()).toBe(4001);

  // Absolute 30-day HTTP expiry closes an active open WS without sweepSessions.
  const cookie2 = await h.login();
  const activeSock = await openWs(h.server.url, cookie2);
  for (let i = 0; i < 14; i++) {
    h.clock.t += 2 * DAY_MS;
    expect((await activeSock.call("bot.list", {})).error).toBeUndefined();
  }
  h.clock.t += 2 * DAY_MS + 1000;
  expect(await signedIn(cookie2)).toBe(false);
  expect(await activeSock.waitClosed()).toBe(4001);
});

test("independent step-up policy matrix: strict, everyday, and directional methods with fail-closed checks (OB-94)", () => {
  type PolicyEntry =
    | { kind: "strict"; params?: unknown }
    | { kind: "everyday"; params?: unknown }
    | {
        kind: "directional";
        widen: unknown;
        narrow: unknown;
        stateDependent: boolean;
      }
    | {
        kind: "conditional";
        strict: unknown;
        everyday: unknown;
        plain: unknown;
      };

  // Independent expected-policy table (NOT derived from STRICT_STEP_UP / DIRECTIONAL_STEP_UP):
  // dropping any sensitive method from strict/directional lists fails this test.
  const EXPECTED_POLICY: Record<string, PolicyEntry> = {
    // Original 14 strict + 7 newly strict = 21 strict-always methods.
    "device.approve": { kind: "strict" },
    "device.share": { kind: "strict" },
    "provider.add": { kind: "strict" },
    "provider.update": { kind: "strict" },
    "provider.signIn": { kind: "strict" },
    "runtime.account.add": { kind: "strict" },
    "runtime.account.remove": { kind: "strict" },
    "runtime.login.start": { kind: "strict" },
    "runtime.login.submit": { kind: "strict" },
    "runtime.install": { kind: "strict" },
    "runtime.enable": { kind: "strict" },
    "brain.approval.set": { kind: "strict" },
    "mcp.approve": { kind: "strict" },
    "mcp.setServer": { kind: "strict" },
    "skill.approveProposal": { kind: "strict" },
    "skill.approveCuratorProposal": { kind: "strict" },
    "secret.keep": { kind: "strict" },
    "vault.update": { kind: "strict" },
    "vault.reveal": { kind: "strict" },
    "hub.config.set": { kind: "strict" },
    "hub.update.apply": { kind: "strict" },
    // External Bot Bridge: a token is lasting access; a webhook URL sends data somewhere new.
    "bridge.create": { kind: "strict" },
    "bridge.update": { kind: "strict" },
    "bridge.rotateToken": { kind: "strict" },

    // 9 directional methods (widening strict, narrowing everyday, ambiguous {} fails closed).
    "brain.swarm.set": {
      kind: "directional",
      widen: {
        brain: {
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "default",
        },
        allowSwarm: true,
      },
      narrow: {
        brain: {
          kind: "harness",
          runtimeId: "claude-code",
          accountId: "default",
        },
        allowSwarm: false,
      },
      stateDependent: false,
    },
    "device.setPolicy": {
      kind: "directional",
      widen: { deviceId: "dev_1", mode: "yolo" },
      narrow: { deviceId: "dev_1", mode: "paranoid" },
      stateDependent: true,
    },
    "user.setApprovalMode": {
      kind: "directional",
      widen: { mode: "yolo" },
      narrow: { mode: "paranoid" },
      stateDependent: true,
    },
    "device.setBotOnly": {
      kind: "directional",
      widen: { deviceId: "dev_1", botOnly: true },
      narrow: { deviceId: "dev_1", botOnly: false },
      stateDependent: false,
    },
    "usage.setBudget": {
      kind: "directional",
      widen: { targetUserId: "usr_m", dailyTokens: null },
      narrow: { targetUserId: "usr_m", dailyTokens: 500 },
      stateDependent: true,
    },
    "folder.roots.set": {
      kind: "directional",
      widen: { roots: ["/work", "/etc"] },
      narrow: { roots: [] },
      stateDependent: true,
    },
    "skill.setSkillPinned": {
      kind: "directional",
      widen: { name: "deploy", pinned: false },
      narrow: { name: "deploy", pinned: true },
      stateDependent: false,
    },
    "skill.setCuratorConfig": {
      kind: "directional",
      widen: {
        config: {
          enabled: true,
          unusedDays: 90,
          reviewEnabled: true,
          includeInstalled: false,
          includeBundled: false,
        },
      },
      narrow: {
        config: {
          enabled: false,
          unusedDays: 90,
          reviewEnabled: false,
          includeInstalled: false,
          includeBundled: false,
        },
      },
      stateDependent: true,
    },

    // 9 everyday methods (live session enough).
    "device.revoke": { kind: "everyday" },
    "device.delete": { kind: "everyday" },
    "provider.remove": { kind: "everyday" },
    "registry.install": { kind: "everyday" },
    "runtime.check": { kind: "everyday" },
    "runtime.cancel": { kind: "everyday" },
    "runtime.account.rename": { kind: "everyday" },
    "runtime.login.cancel": { kind: "everyday" },
    "runtime.login.signOut": { kind: "everyday" },
    "bridge.rotateWebhookSecret": { kind: "everyday" },

    // Conditional gate (`STEP_UP_WHEN`).
    "approval.respond": {
      kind: "conditional",
      strict: { decision: "approve", scope: "always_device" },
      everyday: { decision: "approve", scope: "screen_session" },
      plain: { decision: "approve", scope: "once" },
    },
  };

  // Every method in STEP_UP_METHODS + approval.respond must be classified in the independent table.
  expect(Object.keys(EXPECTED_POLICY).sort()).toEqual(
    [...STEP_UP_METHODS, "approval.respond"].sort(),
  );

  const state: StepUpState = {
    devicePolicy: (_u, id) => (id === "dev_1" ? approvalPolicy("auto") : null),
    userApprovalMode: () => "auto",
    userDevicePolicies: () => [approvalPolicy("auto")],
    dailyBudget: (id) =>
      id === "usr_m"
        ? { exists: true, dailyTokens: 1000 }
        : { exists: false, dailyTokens: null },
    folderRoots: () => ["/work"],
    curatorConfig: () => ({
      enabled: true,
      unusedDays: 90,
      reviewEnabled: false,
      includeInstalled: false,
      includeBundled: false,
    }),
  };

  const makeGated = (opts: {
    recent: boolean;
    trusted: boolean;
    withState: boolean;
  }) => {
    const calls: string[] = [];
    const methods = Object.fromEntries(
      Object.keys(EXPECTED_POLICY).map((name) => [
        name,
        () => calls.push(name),
      ]),
    );
    const gated = requireRecentAuth(
      { client: { methods } } as unknown as Parameters<
        typeof requireRecentAuth
      >[0],
      {
        recent: () => opts.recent,
        trusted: () => opts.trusted,
        claimed: () => true,
        ...(opts.withState ? { state } : {}),
      },
    ).client?.methods as Record<string, (c: unknown, p: unknown) => unknown>;
    return { gated, calls };
  };

  const conn = { identity: { userId: "usr_x", session: "digest" } };
  const liveOld = makeGated({ recent: false, trusted: true, withState: true });
  const liveOldNoState = makeGated({
    recent: false,
    trusted: true,
    withState: false,
  });
  const dead = makeGated({ recent: false, trusted: false, withState: true });
  const fresh = makeGated({ recent: true, trusted: true, withState: true });

  for (const [name, spec] of Object.entries(EXPECTED_POLICY)) {
    if (spec.kind === "strict") {
      expect(() => liveOld.gated[name]?.(conn, spec.params ?? {})).toThrow(
        "confirm it's you",
      );
      expect(() => dead.gated[name]?.(conn, spec.params ?? {})).toThrow(
        "confirm it's you",
      );
      fresh.gated[name]?.(conn, spec.params ?? {});
    } else if (spec.kind === "everyday") {
      liveOld.gated[name]?.(conn, spec.params ?? {});
      expect(() => dead.gated[name]?.(conn, spec.params ?? {})).toThrow(
        "confirm it's you",
      );
    } else if (spec.kind === "directional") {
      // Widening -> strict on live-but-old; empty/ambiguous {} fails closed.
      expect(() => liveOld.gated[name]?.(conn, spec.widen)).toThrow(
        "confirm it's you",
      );
      expect(() => liveOld.gated[name]?.(conn, {})).toThrow("confirm it's you");
      // Narrowing -> passes on live-but-old, refused on dead session.
      liveOld.gated[name]?.(conn, spec.narrow);
      expect(() => dead.gated[name]?.(conn, spec.narrow)).toThrow(
        "confirm it's you",
      );
      // Missing state reader -> state-dependent directional methods fail closed.
      if (spec.stateDependent) {
        expect(() => liveOldNoState.gated[name]?.(conn, spec.narrow)).toThrow(
          "confirm it's you",
        );
      }
      // Fresh re-auth allows widening.
      fresh.gated[name]?.(conn, spec.widen);
    } else {
      // Conditional (`approval.respond`): strict on always_device & ambiguous {},
      // everyday on screen_session, plain on once.
      expect(() => liveOld.gated[name]?.(conn, spec.strict)).toThrow(
        "confirm it's you",
      );
      expect(() => liveOld.gated[name]?.(conn, {})).toThrow("confirm it's you");
      liveOld.gated[name]?.(conn, spec.everyday);
      expect(() => dead.gated[name]?.(conn, spec.everyday)).toThrow(
        "confirm it's you",
      );
      liveOld.gated[name]?.(conn, spec.plain);
      fresh.gated[name]?.(conn, spec.strict);
    }
  }

  // Also check hub.settings.set directional helper + fail-closed unknown key.
  expect(widensHubSetting("runtimeSandbox", false)).toBe(true);
  expect(widensHubSetting("runtimeSandbox", true)).toBe(false);
  for (const key of ["sharing", "devices", "routines", "projects"]) {
    expect(widensHubSetting(key, true)).toBe(true);
    expect(widensHubSetting(key, false)).toBe(false);
  }
  expect(widensHubSetting("unknownKey", false)).toBe(true);
  expect(widensHubSetting("sharing", "yes")).toBe(true);
});

test("trustedSession enforces both 3-day idle timeout and 30-day absolute cap even before sweep (OB-94)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "h10su-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const logger = createLogger({ level: "error", sink: () => {} });
  const assembled = await assembleHub(testConfig({ dataDir: dir }), {
    logger,
  });
  cleanups.push(() => assembled.close());
  const clock = { t: Date.now() };
  const ownerId = newId("user");
  assembled.storage.users.create({
    id: ownerId,
    displayName: "Owner",
    role: "owner",
    createdAt: 1,
    disabled: false,
  });
  const revoked: string[] = [];
  const accounts = createAccounts({
    db: assembled.storage.db,
    vault: {
      put: () => {
        throw new Error("unused");
      },
      get: () => null,
      delete: () => false,
    },
    logger,
    ownerId,
    now: () => clock.t,
    onRevoke: (digests) => revoked.push(...digests),
  });

  // 1. Idle session expires at SESSION_IDLE_MS and fires onRevoke.
  const idleSession = accounts.digestOf(accounts.startSession(ownerId, null));
  clock.t += SESSION_IDLE_MS - 1000;
  expect(accounts.trustedSession(idleSession)).toBe(true);
  clock.t += 2000;
  expect(accounts.trustedSession(idleSession)).toBe(false);
  expect(revoked).toContain(idleSession);

  // 2. Active session kept refreshed stays trusted up to SESSION_TTL_MS - 1s, then fails & revokes.
  const activeSession = accounts.digestOf(accounts.startSession(ownerId, null));
  const startedAt = clock.t;
  while (clock.t - startedAt + 2 * DAY_MS < SESSION_TTL_MS - 1000) {
    clock.t += 2 * DAY_MS;
    expect(accounts.checkSession(activeSession, { touch: true })).toBe(true);
  }
  clock.t = startedAt + SESSION_TTL_MS - 1000;
  expect(accounts.trustedSession(activeSession)).toBe(true);
  clock.t = startedAt + SESSION_TTL_MS + 1000;
  expect(accounts.trustedSession(activeSession)).toBe(false);
  expect(revoked).toContain(activeSession);
  expect(accounts.trustedSession("not a session")).toBe(false);
});
