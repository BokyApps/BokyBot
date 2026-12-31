/**
 * H-11: invites, roles and per-user scoping against the real assembled Hub (INV-04, INV-17,
 * T1.02). An owner invites a member; the member gets their own account, bot and chat and sees
 * nothing of the owner's; owner-only actions refuse members; a disabled member is cut off.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleHub, createLogger, REAUTH_MS, startHub } from "@bokybot/hub";
import { enableAllFeatures, testConfig } from "@bokybot/hub/testing";
import { ClientToHub, newId, type UserId } from "@bokybot/protocol";
import { RawPeer } from "./harness/index.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const PASSWORD = "correct horse battery staple";

async function hub() {
  const dir = mkdtempSync(join(tmpdir(), "h11-"));
  const logger = createLogger({ level: "error", sink: () => {} });
  const clock = { t: Date.now() };
  const config = testConfig({ dataDir: dir });
  const assembled = await assembleHub(config, { logger, now: () => clock.t });
  // DF-65: this suite exercises areas a fresh Hub has turned off.
  enableAllFeatures(assembled.storage);
  const server = await startHub(config, {
    logger,
    handler: assembled.handler,
    authenticator: assembled.authenticator,
    routes: assembled.routes,
    pairing: assembled.pairing,
  });
  cleanups.push(async () => {
    await server.stop();
    await assembled.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const origin = server.url;
  const req = (method: string, path: string, body?: unknown, cookie?: string) =>
    fetch(`${origin}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        origin,
        ...(cookie ? { cookie } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const cookieOf = (r: Response) =>
    (r.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const owner = cookieOf(
    await req("POST", "/api/setup/admin", {
      username: "sarel",
      password: PASSWORD,
    }),
  );
  const invite = async (cookie = owner) => {
    const r = await req("POST", "/api/auth/invites", {}, cookie);
    return {
      r,
      body: (await r.json()) as { link?: string; inviteId?: string },
    };
  };
  const tokenOf = (link?: string) =>
    new URLSearchParams((link ?? "").split("#")[1] ?? "").get("token") ?? "";
  const accept = (token: string, loginName: string) =>
    req("POST", "/api/auth/invite/accept", {
      token,
      loginName,
      password: PASSWORD,
    });
  const socket = async (cookie: string) => {
    const peer = await RawPeer.open(
      `${origin.replace(/^http/, "ws")}/ws/client`,
      {
        headers: { cookie },
      },
    );
    cleanups.push(() => peer.close());
    await peer.clientHello();
    const auth = await peer.callRaw("client.auth", { method: "session" });
    return { peer, auth };
  };
  return {
    server,
    assembled,
    req,
    cookieOf,
    owner,
    invite,
    tokenOf,
    accept,
    socket,
    clock,
  };
}

test("an invite makes a member once; the link carries the token in the fragment only", async () => {
  const h = await hub();
  const { r, body } = await h.invite();
  expect(r.status).toBe(201);
  expect(body.link).toMatch(/\/invite#token=/);
  const token = h.tokenOf(body.link);
  const first = await h.accept(token, "anna");
  expect(first.status).toBe(201);
  expect(first.headers.get("set-cookie")).toContain("HttpOnly");
  const again = await h.accept(token, "mallory");
  expect(again.status).toBe(403);
  const members = (await (
    await h.req("GET", "/api/auth/members", undefined, h.owner)
  ).json()) as { members: { loginName: string; role: string }[] };
  expect(members.members.map((m) => [m.loginName, m.role])).toEqual([
    ["sarel", "owner"],
    ["anna", "member"],
  ]);
});

test("a taken name doesn't spend the invite; a revoked or expired one is dead", async () => {
  const h = await hub();
  const a = h.tokenOf((await h.invite()).body.link);
  expect((await h.accept(a, "sarel")).status).toBe(409);
  expect((await h.accept(a, "anna")).status).toBe(201);
  const b = await h.invite();
  await h.req(
    "POST",
    "/api/auth/invites/revoke",
    { inviteId: b.body.inviteId },
    h.owner,
  );
  expect((await h.accept(h.tokenOf(b.body.link), "bob")).status).toBe(403);
  const c = h.tokenOf((await h.invite()).body.link);
  h.clock.t += 8 * 24 * 3600_000;
  expect((await h.accept(c, "carol")).status).toBe(403);
});

test("guessing invite tokens locks that address out", async () => {
  const h = await hub();
  const real = h.tokenOf((await h.invite()).body.link);
  for (let i = 0; i < 10; i++) await h.accept(`guess-${i}`, "x");
  expect((await h.accept(real, "anna")).status).toBe(429);
});

test("owner-only: a member can't invite, list or disable anyone; the owner's active session invites without a recent sign-in", async () => {
  const h = await hub();
  const member = h.cookieOf(
    await h.accept(h.tokenOf((await h.invite()).body.link), "anna"),
  );
  expect((await h.invite(member)).r.status).toBe(403);
  expect(
    (await h.req("GET", "/api/auth/members", undefined, member)).status,
  ).toBe(403);
  expect(
    (
      await h.req(
        "POST",
        "/api/auth/members/disable",
        { userId: "usr_x", disabled: true },
        member,
      )
    ).status,
  ).toBe(403);
  // Past the old 10-minute window, the owner's active session still invites at once.
  h.clock.t += REAUTH_MS + 1000;
  const later = await h.invite();
  expect(later.r.status).toBe(201);
  // The member still can't, however active their own session is.
  expect((await h.invite(member)).r.status).toBe(403);
});

test("INV-04: a member gets a chat with the bot the owner shares, owns no bots, and sees none of the owner's chats", async () => {
  const h = await hub();
  const ownerId = h.assembled.accounts
    .listMembers()
    .find((x) => x.role === "owner")?.userId as UserId;
  // H-20: one admin manages bots; a member only uses what the owner shares.
  const finance = h.assembled.storage.bots.create(ownerId, {
    id: newId("bot"),
    name: "Finance",
    avatar: "preset:default",
    instructions: "",
    tools: [],
    skills: [],
    allowedDevices: [],
    createdAt: 1,
    updatedAt: 1,
  });
  const member = h.cookieOf(
    await h.accept(h.tokenOf((await h.invite()).body.link), "anna"),
  );
  const m = await h.socket(member);
  expect(m.auth.kind).toBe("result");
  const memberId = (m.auth as { result: { user: { id: string } } }).result.user
    .id;
  const owner = await h.socket(h.owner);
  const grant = await owner.peer.call(ClientToHub, "bot.update", {
    botId: finance.id,
    sharedWith: [memberId as UserId],
  });
  expect(grant.kind).toBe("result");
  const sub = await m.peer.call(ClientToHub, "client.subscribe", { cursor: 0 });
  expect(sub.kind).toBe("result");
  await Bun.sleep(100);
  const text = m.peer.received.map((f) => f.text).join("\n");
  // Their own seeded chat, and nothing that mentions anyone else.
  expect(text).toContain("conversation.created");
  const chats = h.assembled.storage.conversations.list(memberId as never);
  expect(chats.map((c) => c.botId)).toEqual([finance.id]);
  for (const c of chats) expect(text).toContain(c.id);
  expect(h.assembled.storage.bots.list(memberId as never)).toEqual([]);
  for (const c of h.assembled.storage.conversations.list(ownerId as never)) {
    expect(text).not.toContain(c.id);
  }
});

test("INV-17: disabling a member closes their live connection, kills their sessions, and stops sign-in", async () => {
  const h = await hub();
  const member = h.cookieOf(
    await h.accept(h.tokenOf((await h.invite()).body.link), "anna"),
  );
  const live = await h.socket(member);
  expect(live.auth.kind).toBe("result");
  const memberId = (live.auth as { result: { user: { id: string } } }).result
    .user.id;
  const off = await h.req(
    "POST",
    "/api/auth/members/disable",
    { userId: memberId, disabled: true },
    h.owner,
  );
  expect(off.status).toBe(200);
  expect((await live.peer.closed()).code).toBe(4001);
  expect((await h.socket(member)).auth.kind).toBe("error");
  const login = await h.req("POST", "/api/auth/login", {
    loginName: "anna",
    password: PASSWORD,
  });
  expect(login.status).toBe(401);
  // The owner can't be disabled (recovery is BOKY_RECOVER_OWNER).
  const ownerId = h.assembled.accounts
    .listMembers()
    .find((x) => x.role === "owner")?.userId;
  expect(
    (
      await h.req(
        "POST",
        "/api/auth/members/disable",
        { userId: ownerId, disabled: true },
        h.owner,
      )
    ).status,
  ).toBe(400);
});

test("review HIGH 1: a member can't publish a provider to everyone (it would capture others' prompts)", async () => {
  const h = await hub();
  const member = h.cookieOf(
    await h.accept(h.tokenOf((await h.invite()).body.link), "anna"),
  );
  const m = await h.socket(member);
  const own = await m.peer.callRaw("provider.add", {
    name: "OpenAI (Hub)",
    kind: "openai-compatible",
    // An address needs no lookup, so this doesn't depend on the test machine's DNS.
    baseUrl: "https://93.184.216.34/v1",
    shared: true,
    scope: "hub",
  });
  expect(own.kind).toBe("result");
  const added = own.kind === "result" ? own.result : undefined;
  expect(added).toMatchObject({ provider: { scope: "user", mine: true } });
  const { id } = (added as { provider: { id: string } }).provider;
  const owner = await h.socket(h.owner);
  for (const method of ["provider.list", "brain.list"] as const) {
    const seen = await owner.peer.call(ClientToHub, method, {});
    expect(JSON.stringify(seen)).not.toContain(id);
  }
  const lan = await m.peer.call(ClientToHub, "provider.add", {
    name: "router",
    kind: "openai-compatible",
    baseUrl: "http://127.0.0.1:9/v1",
    allowPrivateHost: true,
  });
  expect(lan.kind).toBe("error");
});

test("review MEDIUM 2: owner recovery still reopens the claim when members exist, and members keep their logins", async () => {
  const h = await hub();
  await h.accept(h.tokenOf((await h.invite()).body.link), "anna");
  h.assembled.accounts.resetOwner();
  expect(h.assembled.accounts.claimed()).toBe(false);
  expect(await (await h.req("GET", "/api/setup/state")).json()).toEqual({
    state: "open",
  });
  // A member's name can't be taken over by the new admin.
  const clash = await h.req("POST", "/api/setup/admin", {
    username: "anna",
    password: PASSWORD,
  });
  expect(clash.status).toBe(409);
  expect(h.assembled.accounts.claimed()).toBe(false);
  const claim = await h.req("POST", "/api/setup/admin", {
    username: "sarel2",
    password: PASSWORD,
  });
  expect(claim.status).toBe(201);
  const anna = await h.req("POST", "/api/auth/login", {
    loginName: "anna",
    password: PASSWORD,
  });
  expect(anna.status).toBe(200);
});

test("review LOW 2: probing names with an invite link counts toward the lock", async () => {
  const h = await hub();
  const token = h.tokenOf((await h.invite()).body.link);
  for (let i = 0; i < 10; i++) await h.accept(token, "sarel");
  expect((await h.accept(token, "anna")).status).toBe(429);
});
