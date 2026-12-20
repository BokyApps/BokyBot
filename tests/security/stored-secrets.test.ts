/**
 * H-65's stored-secret abuse cases: what the redaction sweep does to credentials that were
 * stored before any detector ran, on the assembled Hub, over a real socket.
 *
 * The claims here are the ones a broken sweep would get away with: that a value already in a
 * message is replaced by a placeholder and sealed in the vault under the user whose row it
 * was; that only the Hub owner may run "scan again"; and that what comes back (the result,
 * the replayed events, the log lines) is counts and placeholders, never a value, a prefix
 * of one or a hash of one. `quarantine/sweep.test.ts` covers every store.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleHub, createLogger, startHub } from "@bokybot/hub";
import { testConfig } from "@bokybot/hub/testing";
import { ErrorCode, newId, type UserId } from "@bokybot/protocol";
import { RawPeer } from "./harness/index.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

// A GitHub-shaped token. A member's chat message already holds it: H-65 exists because a
// value like this one reached storage before anything was scanning for it.
const CANARY = `ghp_${"b7f3a9c0e5d12468ace".repeat(2).slice(0, 36)}`;

/** The assembled Hub with an owner who claimed it and a member they invited. */
async function hubWithAccounts() {
  const dir = mkdtempSync(join(tmpdir(), "sec65-"));
  const logLines: string[] = [];
  const logger = createLogger({
    level: "info",
    sink: (line) => logLines.push(line),
  });
  const config = testConfig({ dataDir: dir });
  const assembled = await assembleHub(config, {
    logger,
    now: () => Date.now(),
  });
  const server = await startHub(config, {
    logger,
    handler: assembled.handler,
    authenticator: assembled.authenticator,
    routes: assembled.routes,
    pairing: assembled.pairing,
  });
  cleanups.push(() => server.stop());
  const origin = server.url;
  const req = async (
    method: string,
    path: string,
    body?: unknown,
    cookie?: string,
  ): Promise<globalThis.Response> =>
    fetch(`${origin}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        origin,
        ...(cookie ? { cookie } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const cookieOf = (r: globalThis.Response) =>
    (r.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const PASSWORD = "correct horse battery staple";
  const owner = cookieOf(
    await req("POST", "/api/setup/admin", {
      username: "sarel",
      password: PASSWORD,
    }),
  );
  const inviteRes = await req("POST", "/api/auth/invites", {}, owner);
  if (!inviteRes.ok) {
    throw new Error(
      `invite failed: ${inviteRes.status} ${await inviteRes.text()}`,
    );
  }
  const invited = (await inviteRes.json()) as { link: string };
  const inviteToken =
    new URLSearchParams(invited.link.split("#")[1] ?? "").get("token") ?? "";
  const member = cookieOf(
    await req("POST", "/api/auth/invite/accept", {
      token: inviteToken,
      loginName: "anna",
      password: PASSWORD,
    }),
  );
  cleanups.push(async () => {
    await assembled.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { assembled, origin, owner, member, logLines };
}

/** A client socket signed in with `cookie`, subscribed from the current head. */
async function client(
  origin: string,
  cookie: string,
  headSeq: (userId: UserId) => number,
): Promise<{ peer: RawPeer; userId: UserId }> {
  const peer = await RawPeer.open(
    `${origin.replace(/^http/, "ws")}/ws/client`,
    {
      headers: { cookie },
    },
  );
  cleanups.push(() => peer.close());
  await peer.clientHello();
  const auth = await peer.callRaw("client.auth", { method: "session" });
  if (auth.kind !== "result") throw new Error("sign-in failed");
  const userId = (auth.result as { user: { id: UserId } }).user.id;
  const sub = await peer.callRaw("client.subscribe", {
    cursor: headSeq(userId),
  });
  if (sub.kind !== "result") throw new Error("subscribe failed");
  return { peer, userId };
}

describe("H-65 abuse cases: the sweep redacts what is already stored", () => {
  test("a member is refused before anything is scanned, and their stored value is left alone", async () => {
    const h = await hubWithAccounts();
    const member = await client(h.origin, h.member, (id) =>
      h.assembled.storage.events.headSeq(id),
    );
    await bootSweepDone(h.assembled.storage);
    const stored = seedStoredCanary(h.assembled.storage, member.userId);

    const refused = await member.peer.callRaw("secret.scan", {
      restart: true,
    });
    expect(refused.kind).toBe("error");
    if (refused.kind === "error")
      expect(refused.error.code).toBe(ErrorCode.Forbidden);

    // Nothing ran: the member's own message still holds the value, and no hold was made.
    expect(stored.read()).toContain(CANARY);
    expect(
      h.assembled.storage.db
        .query("SELECT COUNT(*) AS n FROM secret_quarantines")
        .get(),
    ).toEqual({
      n: 0,
    });
  });

  test("the owner's sweep replaces a stored value with a placeholder, holds it, and reports counts only", async () => {
    const h = await hubWithAccounts();
    const owner = await client(h.origin, h.owner, (id) =>
      h.assembled.storage.events.headSeq(id),
    );
    const member = await client(h.origin, h.member, (id) =>
      h.assembled.storage.events.headSeq(id),
    );
    await bootSweepDone(h.assembled.storage);
    const stored = seedStoredCanary(h.assembled.storage, member.userId);

    // Its event too: the log a client replays from the start holds the same text.
    h.assembled.storage.events.append(member.userId, {
      type: "message.created",
      ts: 1_791_000_000_000,
      data: { message: stored.message },
    });

    // The boot sweep is done, so the new rows are only found by "scan again".
    const first = await owner.peer.callRaw("secret.scan", { restart: true });
    expect(first.kind).toBe("result");
    if (first.kind !== "result") return;
    // Counts and nothing else: no user id, no placeholder, no text of anyone's.
    const result = first.result as {
      stores: Array<Record<string, unknown>>;
      done: boolean;
    };
    expect(Object.keys(result).sort()).toEqual(["done", "stores"]);
    expect(
      result.stores
        .map((st) => Object.keys(st).sort())
        .every(
          (keys) => keys.join(",") === "done,failed,redacted,scanned,store",
        ),
    ).toBe(true);
    expect(JSON.stringify(result)).not.toContain(CANARY);
    expect(JSON.stringify(result)).not.toContain(member.userId);

    // The sweep runs in the background; poll until it says it is done.
    for (let i = 0; i < 100; i++) {
      const poll = await owner.peer.callRaw("secret.scan", { restart: false });
      if (poll.kind === "result" && (poll.result as { done: boolean }).done)
        break;
      await Bun.sleep(50);
    }

    // The member's message now carries a placeholder, and the value is in nobody's text.
    const after = stored.read();
    expect(after).toContain("[secret held: GitHub token (ghp_••••), q_");
    expect(after).not.toContain(CANARY);

    // The hold belongs to the member whose row held it, and it opened for nobody else.
    const holds = h.assembled.storage.db
      .query<
        { user_id: string; kind: string; exposed: number; vault_ref: string },
        []
      >("SELECT user_id, kind, exposed, vault_ref FROM secret_quarantines")
      .all();
    expect(holds.length).toBe(1);
    expect(holds[0]?.user_id).toBe(member.userId);
    expect(holds[0]?.kind).toBe("token");
    expect(holds[0]?.exposed).toBe(1);

    // A replay of the member's whole event log carries the card, never the value.
    const replay = await RawPeer.open(
      `${h.origin.replace(/^http/, "ws")}/ws/client`,
      { headers: { cookie: h.member } },
    );
    cleanups.push(() => replay.close());
    await replay.clientHello();
    await replay.callRaw("client.auth", { method: "session" });
    await replay.callRaw("client.subscribe", { cursor: 0 });
    for (let i = 0; i < 50; i++) {
      if (replay.received.some((f) => f.text.includes("secret.quarantined")))
        break;
      await Bun.sleep(20);
    }
    const frames = replay.received.map((f) => f.text).join("\n");
    expect(frames).toContain("secret.quarantined");
    expect(frames).not.toContain(CANARY);
    expect(frames).not.toContain(CANARY.slice(0, 12));

    // The sweep's own log lines carry counts: no value, no prefix of one, no user id
    // (account events naming the member are the Hub's, not the sweep's).
    const swept = h.logLines.filter(
      (l) => l.includes("sweep") || l.includes("credentials found"),
    );
    expect(swept.length).toBeGreaterThan(0);
    for (const line of swept) {
      expect(line).not.toContain(CANARY);
      expect(line).not.toContain(CANARY.slice(0, 8));
      expect(line).not.toContain(member.userId);
    }
    // And no log line at all carries the value, however the sweep left it.
    for (const line of h.logLines) {
      expect(line).not.toContain(CANARY);
      expect(line).not.toContain(CANARY.slice(0, 8));
    }
  });
});

/** Waits for the sweep the Hub starts at boot to finish its (nearly empty) stores. */
async function bootSweepDone(
  storage: Awaited<ReturnType<typeof assembleHub>>["storage"],
): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const row = storage.db
      .query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM secret_sweep WHERE done = 1",
      )
      .get();
    if (row?.n === 6) return;
    await Bun.sleep(25);
  }
  throw new Error("the boot sweep never finished");
}

/** One message of `userId`'s that already holds a credential, and a reader for its text. */
function seedStoredCanary(
  storage: Awaited<ReturnType<typeof assembleHub>>["storage"],
  userId: UserId,
) {
  // The member's own bot and chat, made through the repositories the way a run would.
  const bot = storage.bots.create(userId, {
    id: newId("bot"),
    name: "their bot",
    avatar: "preset:boss",
    instructions: "",
    allowedDevices: "all",
    createdAt: 1_791_000_000_000,
    updatedAt: 1_791_000_000_000,
  });
  const conversation = storage.conversations.create(userId, {
    id: newId("conversation"),
    botId: bot.id,
    title: "a chat",
    createdAt: 1_791_000_000_000,
    updatedAt: 1_791_000_000_000,
  });
  const message = storage.messages.create(userId, {
    id: newId("message"),
    conversationId: conversation.id,
    role: "assistant",
    text: `use this token: ${CANARY}`,
    final: true,
    createdAt: 1_791_000_000_000,
  });
  return {
    message,
    read: () => storage.messages.get(userId, message.id)?.text ?? "",
  };
}
