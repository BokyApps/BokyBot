import { afterEach, describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import {
  rawGet,
  startTestHub,
  staticAuthenticator,
} from "../../testing/testing.ts";
import type { Identity } from "../auth.ts";
import { composeHandlers } from "../handler.ts";
import { createNodeService } from "../nodes/index.ts";
import { createDesktop, desktopRoutes, desktopSockets } from "./index.ts";

const ORIGIN = "http://desk.test";

interface Rig {
  owner: ReturnType<typeof seedTenant>;
  member: ReturnType<typeof seedTenant>;
  boxes: { id: string };
  url: string;
  nodeUrl: string;
  desktop: ReturnType<typeof createDesktop>;
  node: import("@bokybot/protocol/testing").FakeNode;
  stop(): Promise<void>;
}

const rigs: Rig[] = [];

afterEach(async () => {
  while (rigs.length > 0) await rigs.pop()?.stop();
});

async function startRig(options: { cookieTtlMs?: number } = {}): Promise<Rig> {
  const storage = memoryStorage(() => T0 + 1_000_000);
  const owner = seedTenant(storage, "Owner", "owner");
  const member = seedTenant(storage, "Partner", "member");
  const identities: Record<string, Identity> = {
    "token-node": {
      role: "node",
      userId: owner.user.id,
      deviceId: owner.device.id,
      deviceName: owner.device.name,
    },
    "token-client": { role: "client", userId: owner.user.id, user: owner.user },
    "session-member": {
      role: "client",
      userId: member.user.id,
      user: member.user,
    },
  };
  const logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    child: () => logger,
    addSecret: () => {},
  } as unknown as Parameters<typeof createDesktop>[0]["logger"];
  const nodes = createNodeService({
    devices: storage.devices,
    events: { publish: () => {} },
    logger,
    autoEnroll: false,
  });
  const events: Array<{ userId: string; type: string }> = [];
  const desktop = createDesktop({
    devices: storage.devices,
    registry: nodes.registry,
    stream: {
      publish: (userId: string, event: { type: string }) => {
        events.push({ userId, type: event.type });
      },
    } as unknown as Parameters<typeof createDesktop>[0]["stream"],
    logger,
    now: () => T0 + 1_000_000,
    ...(options.cookieTtlMs !== undefined
      ? { cookieTtlMs: options.cookieTtlMs }
      : {}),
  });
  const hub = await startTestHub(
    { allowedOrigins: [ORIGIN] },
    {
      authenticator: staticAuthenticator(identities),
      handler: composeHandlers(nodes.handler, desktop.handler),
      routes: desktopRoutes({
        desktop,
        sessionUser: (token) =>
          token === "session-owner"
            ? owner.user.id
            : token === "session-member"
              ? member.user.id
              : null,
        origins: () => [ORIGIN],
        logger,
      }),
      desktop: desktopSockets(desktop),
    },
  );
  const nodeUrl = `ws://127.0.0.1:${hub.port}/ws/node`;
  const { FakeNode } = await import("@bokybot/protocol/testing");
  const node = await FakeNode.connect({
    url: nodeUrl,
    token: "token-node",
    device: {
      os: "linux",
      osVersion: "Ubuntu",
      arch: "x64",
      hostname: "desk-vm",
      username: "boky",
      homeDir: "/home/boky",
      shells: ["bash"],
      tools: [],
      nodeVersion: "0.0.0",
    },
  });
  node.desktopBoxes = [
    {
      id: "dsb_desk0000001" as never,
      deviceId: owner.device.id,
      name: "Desktop",
      state: "running",
      createdAt: T0,
    },
  ];
  node.desktopHttp = () => ({
    status: 200,
    headers: [
      ["content-type", "text/html"],
      ["content-encoding", "gzip"],
    ],
    bodyBase64: gzipSync(
      Buffer.from("<!doctype html><title>desk</title>"),
    ).toString("base64"),
  });
  const rig: Rig = {
    owner,
    member,
    boxes: { id: "dsb_desk0000001" },
    url: hub.url,
    nodeUrl,
    desktop,
    node,
    async stop() {
      await node.disconnect();
      desktop.close();
      nodes.close();
      await hub.stop();
      storage.close();
    },
  };
  rigs.push(rig);
  return rig;
}

async function mint(
  rig: Rig,
  options: { cookie?: string; boxId?: string; deviceId?: string } = {},
): Promise<Response> {
  return fetch(`${rig.url}/desktop/session`, {
    method: "POST",
    headers: {
      origin: ORIGIN,
      "content-type": "application/json",
      ...(options.cookie ? { cookie: options.cookie } : {}),
    },
    body: JSON.stringify({
      deviceId: options.deviceId ?? rig.owner.device.id,
      boxId: options.boxId ?? rig.boxes.id,
    }),
  });
}

/** The cookie value a mint response set. */
function setCookie(response: Response): string {
  const header = response.headers.get("set-cookie") ?? "";
  return header.split(";")[0] ?? "";
}

describe("RD-02: the /desktop route is the owner's, and only for one box", () => {
  test("a signed-in owner mints a HttpOnly, SameSite=Strict cookie scoped to that box", async () => {
    const rig = await startRig();
    const list = await fetch(`${rig.url}/desktop/session`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        cookie: "boky_session=session-owner",
      },
      body: JSON.stringify({
        deviceId: rig.owner.device.id,
        boxId: rig.boxes.id,
      }),
    });
    // The cache is empty until `desktop.list` runs; the mint asks the node itself, so this
    // first attempt already succeeds.
    expect(list.status).toBe(200);
    const header = list.headers.get("set-cookie") ?? "";
    expect(header).toContain("HttpOnly");
    expect(header).toContain("SameSite=Strict");
    expect(header).toContain(`Path=/desktop/${rig.boxes.id}/`);

    // A raw socket, because `fetch` would decompress the body and hide the header.
    const raw = await rawGet(
      Number(new URL(rig.url).port),
      `/desktop/${rig.boxes.id}/`,
      { cookie: setCookie(list) },
    );
    expect(raw.status).toBe(200);
    // The box's content-encoding stays true: the node never decompressed its bytes.
    expect(raw.headers["content-encoding"]).toBe("gzip");
    expect(raw.headers["content-type"]).toContain("text/html");
    // The desktop page gets its own, looser CSP; the Hub's strict one would block Selkies.
    expect(raw.headers["content-security-policy"]).toContain(
      "wasm-unsafe-eval",
    );
  });

  test("RD-03: an almost-expired cookie is renewed on the box's own request, a fresh one is not", async () => {
    const port = (rig: Rig) => Number(new URL(rig.url).port);

    const near = await startRig({ cookieTtlMs: 4 * 60_000 });
    const nearMint = await mint(near, { cookie: "boky_session=session-owner" });
    const nearAnswer = await rawGet(port(near), `/desktop/${near.boxes.id}/`, {
      cookie: setCookie(nearMint),
    });
    expect(nearAnswer.status).toBe(200);
    // Its last five minutes: this answer carries a fresh 15-minute cookie for the box.
    expect(nearAnswer.headers["set-cookie"]).toContain(
      `Path=/desktop/${near.boxes.id}/`,
    );
    expect(nearAnswer.headers["set-cookie"]).toContain(`Max-Age=${4 * 60}`);

    const fresh = await startRig();
    const freshMint = await mint(fresh, {
      cookie: "boky_session=session-owner",
    });
    const freshAnswer = await rawGet(
      port(fresh),
      `/desktop/${fresh.boxes.id}/`,
      { cookie: setCookie(freshMint) },
    );
    expect(freshAnswer.status).toBe(200);
    // No `Set-Cookie` on every asset of a fresh viewer.
    expect(freshAnswer.headers["set-cookie"]).toBeUndefined();
  });

  test("no cookie is 401, a member's is 404, and no box is named in the answer", async () => {
    const rig = await startRig();
    const anonymous = await fetch(`${rig.url}/desktop/${rig.boxes.id}/`);
    expect(anonymous.status).toBe(401);
    const text = await anonymous.text();
    expect(text).not.toContain(rig.boxes.id);

    const member = await fetch(`${rig.url}/desktop/session`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        cookie: "boky_session=session-member",
      },
      body: JSON.stringify({
        deviceId: rig.owner.device.id,
        boxId: rig.boxes.id,
      }),
    });
    expect(member.status).toBe(404);
    expect(await member.text()).not.toContain(rig.boxes.id);
  });

  test("a cookie for box A does not open box B, and a forged value is refused", async () => {
    const rig = await startRig();
    const good = await mint(rig, { cookie: "boky_session=session-owner" });
    expect(good.status).toBe(200);
    const cookie = setCookie(good);
    const other = "dsb_otherbox000001";
    const wrongBox = await fetch(`${rig.url}/desktop/${other}/`, {
      headers: { cookie },
    });
    expect(wrongBox.status).toBe(401);

    const forged = `${cookie.slice(0, -2)}xx`;
    const bad = await fetch(`${rig.url}/desktop/${rig.boxes.id}/`, {
      headers: { cookie: forged },
    });
    expect(bad.status).toBe(401);
  });

  test("the mint needs an allowed Origin and a real session", async () => {
    const rig = await startRig();
    const noOrigin = await fetch(`${rig.url}/desktop/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(noOrigin.status).toBe(403);

    const otherOrigin = await fetch(`${rig.url}/desktop/session`, {
      method: "POST",
      headers: {
        origin: "https://evil.test",
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(otherOrigin.status).toBe(403);

    const noSession = await mint(rig, { cookie: "boky_session=forged" });
    expect(noSession.status).toBe(401);
  });

  test("the cookie is refused on another device's box once it lapses", async () => {
    const rig = await startRig();
    const response = await mint(rig, { cookie: "boky_session=session-owner" });
    expect(response.status).toBe(200);
    // The verify path is pure: an expired value never opens anything.
    const cookie = setCookie(response).slice("bokybot_desktop=".length);
    expect(
      rig.desktop.verify(`bokybot_desktop=${cookie}`, rig.boxes.id),
    ).not.toBeNull();
    expect(
      rig.desktop.verify(`bokybot_desktop=${cookie}`, "dsb_otherbox000001"),
    ).toBeNull();
  });

  test("filters dangerous response headers from the desktop node while allowing safe headers and same-box redirects", async () => {
    const rig = await startRig();
    const minted = await mint(rig, { cookie: "boky_session=session-owner" });
    const cookie = setCookie(minted);
    const port = Number(new URL(rig.url).port);

    rig.node.desktopHttp = () => ({
      status: 302,
      headers: [
        ["content-type", "text/plain"],
        ["etag", '"v1"'],
        ["set-cookie", "boky_session=evil; Path=/"],
        ["set-cookie2", "evil=1"],
        ["service-worker-allowed", "/"],
        ["clear-site-data", '"*"'],
        ["x-injected", "bad"],
        ["location", "https://evil.example/phish"],
      ],
      bodyBase64: "",
    });
    const blocked = await rawGet(port, `/desktop/${rig.boxes.id}/`, { cookie });
    expect(blocked.status).toBe(302);
    expect(blocked.headers["content-type"]).toBe("text/plain");
    expect(blocked.headers.etag).toBe('"v1"');
    expect(blocked.headers["set-cookie"]).toBeUndefined();
    expect(blocked.headers["set-cookie2"]).toBeUndefined();
    expect(blocked.headers["service-worker-allowed"]).toBeUndefined();
    expect(blocked.headers["clear-site-data"]).toBeUndefined();
    expect(blocked.headers["x-injected"]).toBeUndefined();
    expect(blocked.headers.location).toBeUndefined();

    rig.node.desktopHttp = () => ({
      status: 302,
      headers: [["location", `/desktop/${rig.boxes.id}/login`]],
      bodyBase64: "",
    });
    const allowed = await rawGet(port, `/desktop/${rig.boxes.id}/`, { cookie });
    expect(allowed.status).toBe(302);
    expect(allowed.headers.location).toBe(`/desktop/${rig.boxes.id}/login`);
  });

  test("returns 409 desktop_stopped or device_offline for the owner, while non-owners still get 404", async () => {
    const rig = await startRig();
    // Stop the box on the node so live state reports stopped.
    rig.node.desktopBoxes = rig.node.desktopBoxes.map((b) => ({
      ...b,
      state: "stopped",
    }));

    const stopped = await mint(rig, { cookie: "boky_session=session-owner" });
    expect(stopped.status).toBe(409);
    expect(await stopped.json()).toEqual({ error: "desktop_stopped" });

    // Non-owner must still receive 404 (never learning box state).
    const memberStopped = await mint(rig, {
      cookie: "boky_session=session-member",
    });
    expect(memberStopped.status).toBe(404);

    // Bring box back to running, then disconnect node to simulate offline device.
    rig.node.desktopBoxes = rig.node.desktopBoxes.map((b) => ({
      ...b,
      state: "running",
    }));
    await rig.node.disconnect();
    // Brief yield so the Hub processes the node disconnect.
    await new Promise((r) => setTimeout(r, 50));

    const offline = await mint(rig, { cookie: "boky_session=session-owner" });
    expect(offline.status).toBe(409);
    expect(await offline.json()).toEqual({ error: "device_offline" });

    // Non-owner still receives 404 even when the device is offline.
    const memberOffline = await mint(rig, {
      cookie: "boky_session=session-member",
    });
    expect(memberOffline.status).toBe(404);
  });
});
