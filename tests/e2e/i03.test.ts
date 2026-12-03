/**
 * I-03, the M3 exit test (TASKS.md M3): "on your phone, you get notified, approve an
 * action, and see a routine's result. The desktop app is installed and its node is
 * paired automatically. SEC-G3 has passed."
 *
 * DRAFT by a free model — a smoke check of the phone journey against the real assembled
 * Hub. What is real here: the claim and passkey sign-in, the real client, the phone's
 * session and its push subscription, the paired desktop node with the real files tools,
 * the approval round trip, and the routine scheduler firing off its own clock. What is
 * stood in, and who owns the rest:
 *
 * - the model is the P-06 scripted mock, not a stored provider;
 * - the push *sender* is a capture stub (assembleHub's `pushSend` hook): the RFC 8291
 *   wire, VAPID signing and the endpoint's SSRF guard are H-31's own ground
 *   (`packages/hub/src/push/*` and `tests/security/push.test.ts`). This test checks the
 *   decisions that wake a phone — an approval at high urgency, a routine result — and
 *   that a wake-up carries no content: a PushRequest has nowhere to put one;
 * - the phone is a session plus a push subscription plus the chat, approval and routine
 *   methods — what the U-21 app is before its native shell (U-21's wiring is its own);
 * - "paired automatically" is the device-code flow the desktop shell drives; the shell
 *   reading its own sidecar's code is U-20's native work (abuse cases:
 *   `tests/security/desktop-autopair.test.ts`);
 * - SEC-G3 is not this test: it is its own gate (SEC-30–32, SEC-52), still open on the
 *   board.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubClient, selectPendingApprovals } from "@bokybot/client";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  ensureDefaultBot,
  type PushRequest,
  type PushSender,
  type ResolvedModel,
  silentLogger,
  startHub,
} from "@bokybot/hub";
import {
  enableAllFeatures,
  TestSocket,
  testConfig,
} from "@bokybot/hub/testing";
import type { DeviceIdentity } from "@bokybot/node";
import {
  joinHub,
  Node,
  silentLogger as nodeSilent,
  registerFilesTools,
} from "@bokybot/node";
import {
  ClientToHub,
  type DeviceId,
  defaultDevicePolicy,
  type Routine,
} from "@bokybot/protocol";
import { fixtures, mockLlm } from "@bokybot/protocol/testing";
import { SoftAuthenticator } from "../security/harness/webauthn.ts";

// Per-test cleanup, as in `i02.test.ts`.
let cleanups: (() => Promise<void> | void)[] = [];
beforeEach(() => {
  cleanups = [];
});
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const PASSWORD = "correct horse battery staple";
// The phone's push endpoint: with the sender stubbed, no network is touched. The
// `https`-only shape is the wire's own rule (SEC-28), kept honest here too.
const ENDPOINT = "https://push.example/phone/abc";
// A real-shaped Web Push key pair, as the push suites use (H-31).
const KEYS = {
  p256dh:
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
};

// The Hub's clock, so the routine scheduler can be walked to its first run. 2026-10-09,
// a Friday, 10:00 in Johannesburg (the routine's timezone below).
const START = Date.parse("2026-10-09T08:00:00Z");
let clock = START;
const now = () => clock;

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function eventually<T>(
  read: () => T | undefined,
  ms = 10000,
): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > until) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

type PasskeyOptions = { ceremony: string; options: { challenge: string } };
type WsInit = { headers: Record<string, string> };

const { MockLlm, reply } = mockLlm;

/**
 * A claimed Hub with a passkey session (as `i02.test.ts`'s helper), every bot on the
 * scripted model, no judge (an ask goes to a person, which is the phone), the captured
 * push sender and the controllable clock.
 */
async function freshHub(pushSend: PushSender, script: mockLlm.Script) {
  const dir = tempDir("i03-data-");
  const config = testConfig({ dataDir: dir });
  const llm = new MockLlm(script);
  const model: ResolvedModel = { llm, model: "scripted" };
  const assembled = await assembleHub(config, {
    logger: silentLogger,
    model,
    judge: null,
    now,
    pushSend,
  });
  // DF-65: this suite exercises areas a fresh Hub has turned off.
  enableAllFeatures(assembled.storage);
  ensureDefaultBot(assembled.storage, BOOTSTRAP_USER_ID);
  const server = await startHub(config, {
    logger: silentLogger,
    handler: assembled.handler,
    authenticator: assembled.authenticator,
    routes: assembled.routes,
    pairing: assembled.pairing,
  });
  cleanups.push(async () => {
    await server.stop();
    await assembled.close();
  });
  const port = new URL(server.url).port;
  const origin = `http://localhost:${port}`;
  const post = (
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) =>
    fetch(`${server.url}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: `localhost:${port}`,
        origin,
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const cookieOf = (r: Response) =>
    (r.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

  // Claim, add a passkey, sign in with only the passkey.
  const claimed = await post("/api/setup/admin", {
    username: "sarel",
    password: PASSWORD,
  });
  if (claimed.status !== 201) throw new Error("claim failed");
  const signedIn = cookieOf(claimed);
  const key = new SoftAuthenticator();
  const options = (await (
    await post("/api/auth/passkey/register/options", {}, { cookie: signedIn })
  ).json()) as PasskeyOptions;
  const registered = await post(
    "/api/auth/passkey/register/verify",
    {
      ceremony: options.ceremony,
      response: key.create(options.options.challenge, "localhost", origin),
    },
    { cookie: signedIn },
  );
  if (registered.status !== 201) throw new Error("passkey registration failed");
  const login = (await (
    await post("/api/auth/passkey/login/options", {})
  ).json()) as PasskeyOptions;
  const verified = await post("/api/auth/passkey/login/verify", {
    ceremony: login.ceremony,
    response: key.get(login.options.challenge, "localhost", origin),
  });
  const cookie = cookieOf(verified);
  if (!cookie) throw new Error("passkey sign-in failed");

  const client = new HubClient({
    url: `ws://localhost:${port}/ws/client`,
    session: true,
    cache: false,
    webSocket: (url: string) =>
      new WebSocket(url, {
        headers: { cookie, Origin: origin },
      } satisfies WsInit as never),
  });
  cleanups.push(() => client.close());
  await client.connect();
  return { dir, origin, client, assembled, port, cookie };
}

/**
 * A second connection of the same signed-in session, speaking the raw protocol: how the
 * phone registers its push endpoint and how its screens reach the routine API, which the
 * client library does not wrap yet.
 */
async function sessionSocket(m: Awaited<ReturnType<typeof freshHub>>) {
  const socket = await TestSocket.connect(
    `ws://localhost:${m.port}/ws/client`,
    {
      headers: { cookie: m.cookie, Origin: m.origin },
    },
  );
  cleanups.push(() => socket.close());
  const hello = await socket.call(ClientToHub, "client.hello", {
    protocolVersion: 0,
    client: { name: "test", version: "0" },
  });
  if (!("result" in hello)) throw new Error("hello failed");
  const auth = await socket.call(ClientToHub, "client.auth", {
    method: "session",
  });
  if (!("result" in auth)) throw new Error("session auth failed");
  return socket;
}

/** Pairs the desktop node through the device-code flow, as the desktop shell drives it. */
async function pairDesktop(
  m: Awaited<ReturnType<typeof freshHub>>,
): Promise<{ home: string; deviceId: DeviceId }> {
  const home = tempDir("i03-desktop-home-");
  let printed = "";
  const info = { ...fixtures.pcInfo, hostname: "desktop", homeDir: home };
  const joining = joinHub({
    hub: `http://localhost:${m.port}`,
    name: "desktop",
    deviceInfo: () => info,
    out: (t) => {
      printed += t;
    },
    sleep: () => Bun.sleep(20),
  });
  const userCode = await eventually(
    () => /code ([A-Z]{4}-[A-Z]{4})\./.exec(printed)?.[1],
  );
  const checkCode = await eventually(
    () =>
      /check code[^\n]*\n\n {2}([0-9A-Z]{4}-[0-9A-Z]{4})/.exec(printed)?.[1],
  );
  await m.client.deviceApprove({ userCode, checkCode });
  const joined = await joining;
  const identity: DeviceIdentity = {
    ...joined,
    deviceId: joined.certificate.deviceId,
    userId: joined.certificate.userId,
  };
  const node = new Node({
    hubUrl: `ws://localhost:${m.port}/ws/node`,
    device: identity,
    logger: nodeSilent,
    deviceInfo: () => info,
  });
  registerFilesTools(node, { home });
  node.start();
  cleanups.push(() => node.stop());
  await node.whenReady(5000);
  const devices = m.client.store.getState().devices;
  const paired = Object.values(devices).find((d) => d.name === "desktop");
  if (!paired) throw new Error("the desktop device row is missing");
  return { home, deviceId: paired.id };
}

describe("I-03: the M3 exit journey on the phone (draft)", () => {
  test("the phone is woken for an approval, approves it, and sees the routine's result", async () => {
    // Every wake-up the Hub decides on, in order, in place of the push service.
    const sends: PushRequest[] = [];
    const pushSend: PushSender = async (request) => {
      sends.push(request);
      return "sent";
    };

    const m = await freshHub(pushSend, [
      // The ask: a write on the desktop, which its policy sends to a person.
      {
        when: "hello.txt",
        turn: reply({
          toolCalls: [
            {
              name: "files_write",
              args: {
                path: "~/hello.txt",
                content: "hello\n",
                device: "desktop",
              },
            },
          ],
        }),
      },
      {
        when: "hello.txt",
        turn: reply({ text: "Created hello.txt on your desktop." }),
      },
      // The routine's unattended answer (no tools, so nothing asks a person who's away).
      {
        when: "disk",
        turn: reply({
          text: "Chores done: the desktop's disk has plenty of room.",
        }),
      },
    ]);

    // The phone registers its push endpoint (its session from the passkey, INV-17).
    const phone = await sessionSocket(m);
    const vapid = await phone.call(ClientToHub, "push.config", {});
    if (!("result" in vapid)) throw new Error("push.config failed");
    // The applicationServerKey a browser would pass to pushManager.subscribe.
    expect(vapid.result).toEqual({
      publicKey: expect.stringMatching(/^[A-Za-z0-9_-]{87}$/),
    });
    const subscribed = await phone.call(ClientToHub, "push.subscribe", {
      endpoint: ENDPOINT,
      keys: KEYS,
    });
    if (!("result" in subscribed)) throw new Error("push.subscribe failed");
    expect(subscribed.result).toEqual({
      subscriptionId: expect.stringMatching(/^psh_/),
    });

    // The desktop app's node pairs (this is the flow the shell drives) and comes online.
    const desktop = await pairDesktop(m);
    await eventually(() =>
      Object.values(m.client.store.getState().devices).some(
        (d) => d.name === "desktop" && d.status === "online",
      )
        ? true
        : undefined,
    );

    // The owner keeps the desktop on the secure default, where a write asks (H-13); the
    // phone is who it asks.
    await m.client.deviceSetPolicy({
      deviceId: desktop.deviceId,
      policy: defaultDevicePolicy(),
    });

    // Chat: the bot writes a file on the desktop and has to wait for the phone.
    const [bot] = m.assembled.storage.bots.list(BOOTSTRAP_USER_ID);
    if (!bot) throw new Error("no default bot");
    const sent = await m.client.chatSend({
      botId: bot.id,
      text: "create hello.txt on my desktop",
    });
    await eventually(() =>
      selectPendingApprovals(m.client.store.getState()).length === 1
        ? true
        : undefined,
    );
    // The card shows exactly the call that waits: one write of one file, heading for the
    // desktop it names (the device travels as `deviceId`, not in the arguments).
    const [approval] = selectPendingApprovals(m.client.store.getState());
    if (!approval) throw new Error("the approval vanished from the store");
    expect(approval.args).toEqual({ path: "~/hello.txt", content: "hello\n" });
    expect(approval.tool).toBe("files_write");
    expect(approval.risk).toBe("write");
    expect(approval.reason).toBe("policy");
    expect(approval.deviceId).toBe(desktop.deviceId);

    // The phone is woken at once, at high urgency, and told nothing but "look".
    const wake = await eventually(() =>
      sends.find((s) => s.topic === "approval"),
    );
    expect(wake.endpoint).toBe(ENDPOINT);
    expect(wake.urgency).toBe("high");

    // The phone approves, with the hash of the arguments the card showed (INV-13).
    const answered = await m.client.approvalRespond({
      approvalId: approval.id,
      decision: "approve",
      argsHash: approval.argsHash,
      scope: "once",
    });
    expect(answered.status).toBe("approved");

    // The run continues on the desktop and answers in the chat.
    const run = await eventually(() => {
      const r = m.client.store.getState().runs[sent.runId];
      return r && r.status === "succeeded" ? r : undefined;
    });
    expect(run.trigger).toBe("user");
    const chat =
      m.client.store.getState().messages[sent.conversationId]?.all ?? [];
    expect(chat.at(-1)?.role).toBe("assistant");
    expect(chat.at(-1)?.text).toBe("Created hello.txt on your desktop.");
    expect(
      readFileSync(
        join(desktop.home, "bokybot-scratch", bot.id, "hello.txt"),
        "utf8",
      ),
    ).toBe("hello\n");

    // The routine: the client asks the Hub to check the disk every day at 10.
    const created = await phone.call(ClientToHub, "routine.create", {
      botId: bot.id,
      title: "Morning chores",
      prompt: "What's the disk like on the desktop?",
      cron: "0 10 * * *",
      timezone: "Africa/Johannesburg",
    });
    if (!("result" in created)) throw new Error("routine.create failed");
    const routine = (created.result as { routine: Routine }).routine;
    const convId = routine.conversationId;
    if (convId === undefined)
      throw new Error("the routine got no conversation");

    // Walk the clock to just past the first run and tick the scheduler, as the Hub's
    // timer would.
    if (routine.nextRunAt === undefined)
      throw new Error("the enabled routine has no next run");
    clock = routine.nextRunAt + 1000;
    m.assembled.routines.tick();

    // The result posts to the routine's own conversation, which the phone is reading.
    await eventually(() => {
      const list = m.client.store.getState().messages[convId]?.all ?? [];
      return list.some(
        (x) =>
          x.role === "assistant" &&
          x.text === "Chores done: the desktop's disk has plenty of room.",
      )
        ? true
        : undefined;
    });
    const history = await m.client.routineRuns(routine.id);
    expect(history.runs[0]?.status).toBe("succeeded");
    expect(history.runs[0]?.trigger).toBe("routine");

    // And the phone is woken for it, at ordinary urgency.
    const routineWake = await eventually(() =>
      sends.find((s) => s.topic === "routine"),
    );
    expect(routineWake.endpoint).toBe(ENDPOINT);
    expect(routineWake.urgency).toBe("normal");

    // The wake-ups were and remain content-free: a PushRequest has nowhere to carry
    // anything but "an endpoint should look".
    expect(sends.map((s) => s.topic).sort()).toEqual([
      "approval",
      "routine",
      "run",
    ]);
    // The run's own end is an ordinary wake-up; only an approval is urgent.
    expect(sends.find((s) => s.topic === "run")?.urgency).toBe("normal");
    for (const s of sends) {
      expect(Object.keys(s).sort()).toEqual([
        "auth",
        "endpoint",
        "p256dh",
        "topic",
        "urgency",
      ]);
      expect(s.endpoint).toBe(ENDPOINT);
      expect(s.p256dh).toBe(KEYS.p256dh);
      expect(s.auth).toBe(KEYS.auth);
    }
  });
});
