/**
 * H-31: a push endpoint is an SSRF channel (SEC-28, INV-19). A subscription's endpoint is
 * chosen by a member, and the Hub POSTs to it, so the sender must refuse anything but a
 * public `https` address, checked after DNS resolution and pinned for the connection.
 *
 * These cases assert the observable consequence: the internal host is never contacted,
 * whatever the endpoint says.
 */
import { describe, expect, test } from "bun:test";
import {
  type ClientConnection,
  createLogger,
  createPush,
  createPushSender,
  type Logger,
  type PinnedFetch,
  type PinnedInit,
  type PushRequest,
  silentLogger,
} from "@bokybot/hub";
import {
  decryptPushBody,
  memoryStorage,
  newPushTestSubscription,
  seedTenant,
  T0,
} from "@bokybot/hub/testing";
import {
  ClientToHub,
  DEFAULT_NOTIFICATION_PREFERENCES,
  ErrorCode,
  type Event,
  type MessageId,
  NotificationPreferencesPatch,
  newId,
  PushSubscribeParams,
  parseInbound,
  type UserId,
} from "@bokybot/protocol";

const KEYS = {
  p256dh:
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
};

const request = (endpoint: string): PushRequest => ({
  endpoint,
  ...KEYS,
  urgency: "normal",
  topic: "run",
});

interface Call {
  url: string;
  init: PinnedInit;
  addresses: readonly string[];
}

function makeSender(
  lookup: (hostname: string) => Promise<string[]>,
  status = 201,
) {
  const calls: Call[] = [];
  const fetchImpl: PinnedFetch = async (url, init, addresses) => {
    calls.push({ url, init, addresses });
    return new Response(null, { status });
  };
  const sender = createPushSender({
    authorization: () => "vapid t=stub, k=stub",
    subject: "mailto:admin@localhost",
    fetch: fetchImpl,
    lookup,
    now: () => 1_791_000_000_000,
  });
  return { sender, calls };
}

const publicLookup = async () => ["93.184.216.34"];

describe("a push endpoint is never allowed to reach an internal address (SEC-28)", () => {
  test("plain http is refused and nothing is contacted", async () => {
    const { sender, calls } = makeSender(publicLookup);
    expect(await sender(request("http://push.example/sub/abc"))).toBe(
      "blocked",
    );
    expect(calls).toHaveLength(0);
  });

  test("a URL with a user or password is refused", async () => {
    const { sender, calls } = makeSender(publicLookup);
    expect(
      await sender(request("https://user:pass@push.example/sub/abc")),
    ).toBe("blocked");
    expect(calls).toHaveLength(0);
  });

  test("loopback, metadata and private addresses are refused", async () => {
    for (const [host, addresses] of [
      ["127.0.0.1", ["127.0.0.1"]],
      ["169.254.169.254", ["169.254.169.254"]],
      ["10.0.0.5", ["10.0.0.5"]],
      ["[::1]", ["::1"]],
      ["[fd00::1]", ["fd00::1"]],
    ] as const) {
      const { sender, calls } = makeSender(async () => [...addresses]);
      expect(await sender(request(`https://${host}/sub/abc`))).toBe("blocked");
      expect(calls).toHaveLength(0);
    }
  });

  test("a friendly name that resolves privately is refused (DNS rebinding)", async () => {
    const { sender, calls } = makeSender(async () => ["10.0.0.5"]);
    expect(await sender(request("https://push.example/sub/abc"))).toBe(
      "blocked",
    );
    expect(calls).toHaveLength(0);
  });

  test("a name with one public and one private address is refused", async () => {
    const { sender, calls } = makeSender(async () => [
      "93.184.216.34",
      "10.0.0.5",
    ]);
    expect(await sender(request("https://push.example/sub/abc"))).toBe(
      "blocked",
    );
    expect(calls).toHaveLength(0);
  });

  test("a name that doesn't resolve is a temporary failure, so the row is kept", async () => {
    const { sender, calls } = makeSender(async () => {
      throw new Error("ENOTFOUND");
    });
    expect(await sender(request("https://push.example/sub/abc"))).toBe(
      "failed",
    );
    expect(calls).toHaveLength(0);
  });
});

describe("a public endpoint is contacted safely", () => {
  test("the connection is pinned to the checked addresses, with no redirects followed", async () => {
    const { sender, calls } = makeSender(publicLookup, 201);
    expect(await sender(request("https://push.example/sub/abc"))).toBe("sent");
    expect(calls).toHaveLength(1);
    const call = calls[0] as Call;
    expect(call.addresses).toEqual(["93.184.216.34"]);
    expect(call.init.method).toBe("POST");
    expect(call.init.redirect).toBe("manual");
    expect(call.init.headers["content-encoding"]).toBe("aes128gcm");
    expect(call.init.headers.authorization?.startsWith("vapid ")).toBe(true);
    // A binary ciphertext body, not the wake-up in the clear.
    expect(call.init.body).toBeInstanceOf(Uint8Array);
    expect(call.init.headers["content-length"]).toBe(
      String((call.init.body as Uint8Array).length),
    );
    expect(Buffer.from(call.init.body as Uint8Array).includes("wake")).toBe(
      false,
    );
  });

  test("a redirect is not followed: it is a failure", async () => {
    const { sender } = makeSender(publicLookup, 302);
    expect(await sender(request("https://push.example/sub/abc"))).toBe(
      "failed",
    );
  });

  test("404 and 410 mean the subscription is gone; 429 and 500 don't", async () => {
    for (const [status, outcome] of [
      [404, "gone"],
      [410, "gone"],
      [429, "throttled"],
      [500, "failed"],
      [201, "sent"],
    ] as const) {
      const { sender } = makeSender(publicLookup, status);
      expect(await sender(request("https://push.example/sub/abc"))).toBe(
        outcome,
      );
    }
  });

  test("malformed subscription keys fail before any connection", async () => {
    const { sender, calls } = makeSender(publicLookup);
    const bad = { ...request("https://push.example/sub/abc"), p256dh: "AAAA" };
    expect(await sender(bad)).toBe("failed");
    expect(calls).toHaveLength(0);
  });
});

describe("the wire shape keeps the SSRF guard meaningful", () => {
  test("push.subscribe refuses a non-https endpoint or oversized keys", () => {
    expect(
      PushSubscribeParams.safeParse({
        endpoint: "http://push.example/sub/abc",
        keys: KEYS,
      }).success,
    ).toBe(false);
    expect(
      PushSubscribeParams.safeParse({
        endpoint: "https://push.example/sub/abc",
        keys: { ...KEYS, auth: "short" },
      }).success,
    ).toBe(false);
    // The point must be exactly one base64url P-256 key (0x04 prefix): not any 40–88 chars.
    expect(
      PushSubscribeParams.safeParse({
        endpoint: "https://push.example/sub/abc",
        keys: { ...KEYS, p256dh: "A".repeat(87) },
      }).success,
    ).toBe(false);
    expect(
      PushSubscribeParams.safeParse({
        endpoint: "https://push.example/sub/abc",
        keys: { ...KEYS, p256dh: "B".repeat(44) },
      }).success,
    ).toBe(false);
    expect(
      PushSubscribeParams.safeParse({
        endpoint: "https://push.example/sub/abc",
        keys: KEYS,
      }).success,
    ).toBe(true);
  });

  test("push.subscribe accepts summary and preview and refuses an unknown content mode", () => {
    const base = {
      endpoint: "https://push.example/sub/abc",
      keys: KEYS,
    };
    expect(
      PushSubscribeParams.safeParse({ ...base, content: "summary" }).success,
    ).toBe(true);
    expect(
      PushSubscribeParams.safeParse({ ...base, content: "preview" }).success,
    ).toBe(true);
    expect(
      PushSubscribeParams.safeParse({ ...base, content: "none" }).success,
    ).toBe(true);
    expect(
      PushSubscribeParams.safeParse({ ...base, content: "everything" }).success,
    ).toBe(false);
  });
});

/**
 * AA-03: a preview is encrypted to one subscription, so these cases decrypt what the real
 * sender posted and assert on the plaintext the device would show.
 */
function previewWorld(logger: Logger = silentLogger) {
  const storage = memoryStorage(() => T0);
  const owner = seedTenant(storage, "Sarel", "owner");
  const member = seedTenant(storage, "Anna");
  const finish = (
    userId: UserId,
    run: typeof owner.run,
    text: string,
  ): MessageId => {
    storage.runs.update(userId, run.id, {
      status: "succeeded",
      finishedAt: T0 + 1,
    });
    const message = storage.messages.create(userId, {
      id: newId("message"),
      conversationId: run.conversationId,
      role: "assistant",
      text,
      final: true,
      runId: run.id,
      createdAt: T0 + 2,
    });
    return message.id;
  };
  const ownerAnswerId = finish(owner.user.id, owner.run, "the answer");
  finish(member.user.id, member.run, "member's private answer");
  const session = (digest: string, userId: UserId) =>
    storage.db
      .query(
        "INSERT INTO sessions (digest, user_id, created_at, last_seen_at, expires_at, user_agent) VALUES (?, ?, ?, ?, ?, NULL)",
      )
      .run(digest, userId, T0, T0, T0 + 1_000_000);
  session("s1", owner.user.id);
  session("s2", member.user.id);

  const subscription = newPushTestSubscription();
  const plaintexts: Uint8Array[] = [];
  // A real sender with only the network stubbed: it encrypts exactly as in production,
  // and the test decrypts the body with the subscription's private key.
  const fetchImpl: PinnedFetch = async (_url, init) => {
    if (!(init.body instanceof Uint8Array)) {
      throw new Error("a push body must be bytes");
    }
    plaintexts.push(decryptPushBody(init.body, subscription));
    return new Response(null, { status: 201 });
  };
  const push = createPush({
    db: storage.db,
    vapidPublicKey: "B".repeat(87),
    send: createPushSender({
      authorization: () => "vapid t=stub, k=stub",
      subject: "mailto:admin@localhost",
      fetch: fetchImpl,
      lookup: publicLookup,
      now: () => T0,
    }),
    logger,
    now: () => T0,
  });
  const subscribe = (
    userId: UserId,
    sessionDigest: string,
    content?: "none" | "summary" | "preview",
  ): void => {
    push.handler.client.methods?.["push.subscribe"]?.(
      {
        identity: { userId, session: sessionDigest },
      } as unknown as ClientConnection,
      {
        endpoint: "https://push.example/sub/abc",
        keys: { p256dh: subscription.p256dh, auth: subscription.auth },
        ...(content ? { content } : {}),
      },
    );
  };
  const runEvent = (run: typeof owner.run, seq = 1): Event =>
    ({ seq, ts: T0, type: "run.finished", data: { run } }) as unknown as Event;
  const approvalEvent = (approval: typeof owner.approval, seq = 1): Event =>
    ({
      seq,
      ts: T0,
      type: "approval.requested",
      data: { approval },
    }) as unknown as Event;
  const parse = (bytes: Uint8Array): Record<string, unknown> =>
    JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  return {
    storage,
    owner,
    member,
    push,
    plaintexts,
    ownerAnswerId,
    subscribe,
    runEvent,
    approvalEvent,
    parse,
  };
}

describe("a preview never leaks what the subscription isn't allowed to see (AA-03)", () => {
  test("an approval preview names the tool and device, never the call's arguments", async () => {
    const { storage, owner, push, plaintexts, subscribe, approvalEvent } =
      previewWorld();
    const secret = "SECRET-ARGUMENT-do-not-notify";
    const approval = storage.approvals.create(owner.user.id, {
      id: newId("approval"),
      runId: owner.run.id,
      conversationId: owner.conversation.id,
      callId: owner.approval.callId,
      deviceId: owner.device.id,
      tool: owner.approval.tool,
      risk: "write",
      summary: `Write ${secret}`,
      args: { path: secret },
      argsHash: owner.approval.argsHash,
      reason: "policy",
      status: "pending",
      createdAt: T0,
      expiresAt: T0 + 60_000,
    });
    subscribe(owner.user.id, "s1", "preview");
    push.notify(owner.user.id, [approvalEvent(approval)]);
    await push.close();

    expect(plaintexts).toHaveLength(1);
    const text = new TextDecoder().decode(plaintexts[0]);
    expect(text).not.toContain(secret);
    const body = String((JSON.parse(text) as { body: unknown }).body);
    expect(body).toContain(approval.tool);
    expect(body).toContain(owner.device.name);
  });

  test("a member's conversation never previews to the owner's device", async () => {
    const {
      storage,
      owner,
      member,
      push,
      plaintexts,
      subscribe,
      runEvent,
      approvalEvent,
    } = previewWorld();
    // The owner has a preview subscription and is woken for a member's run (a misrouted
    // event, or an approval the owner decides on a shared device): both fall back to the
    // content-free wake-up instead of leaking the member's text.
    const memberRun = storage.runs.get(member.user.id, member.run.id);
    if (!memberRun) throw new Error("member run vanished");
    const decided = storage.approvals.create(member.user.id, {
      id: newId("approval"),
      runId: member.run.id,
      conversationId: member.conversation.id,
      callId: member.approval.callId,
      deviceId: owner.device.id,
      tool: member.approval.tool,
      risk: "write",
      summary: "Write a file",
      args: { path: "hello.txt" },
      argsHash: member.approval.argsHash,
      reason: "policy",
      status: "pending",
      createdAt: T0,
      expiresAt: T0 + 60_000,
      deciderId: owner.user.id,
    });
    subscribe(owner.user.id, "s1", "preview");
    push.notify(owner.user.id, [
      runEvent(memberRun, 1),
      approvalEvent(decided, 2),
    ]);
    await push.close();

    expect(plaintexts).toHaveLength(2);
    for (const plaintext of plaintexts) {
      expect(new TextDecoder().decode(plaintext)).toBe('{"v":0,"t":"wake"}');
      expect(new TextDecoder().decode(plaintext)).not.toContain(
        "member's private answer",
      );
    }
  });

  test("an approval from a background task routes preview to target chat while cross-user OQ-01 task approval stays content-free", async () => {
    const {
      storage,
      owner,
      member,
      push,
      plaintexts,
      subscribe,
      approvalEvent,
    } = previewWorld();
    const { tasksRepo } = await import("@bokybot/hub");
    const tasks = tasksRepo(storage.db);
    const mainChat = storage.conversations.create(owner.user.id, {
      id: newId("conversation"),
      botId: owner.bot.id,
      title: owner.bot.name,
      createdAt: T0,
      updatedAt: T0,
      kind: "main",
    });
    const taskConv = storage.conversations.create(owner.user.id, {
      id: newId("conversation"),
      botId: owner.bot.id,
      title: "Secret task",
      createdAt: T0,
      updatedAt: T0,
      kind: "topic",
      expiryDays: null,
    });
    tasks.insert({
      id: newId("task"),
      userId: owner.user.id,
      botId: owner.bot.id,
      conversationId: taskConv.id,
      title: "Secret task",
      prompt: "Do work",
      state: "working",
      createdBy: { kind: "user" },
      createdAt: T0,
      updatedAt: T0,
    });
    const ownTaskRun = storage.runs.create(owner.user.id, {
      id: newId("run"),
      botId: owner.bot.id,
      conversationId: taskConv.id,
      trigger: "task",
      status: "running",
      startedAt: T0,
    });
    const ownTaskApproval = storage.approvals.create(owner.user.id, {
      id: newId("approval"),
      runId: ownTaskRun.id,
      conversationId: taskConv.id,
      callId: owner.approval.callId,
      deviceId: owner.device.id,
      tool: owner.approval.tool,
      risk: "write",
      summary: "Write secret",
      args: { path: "top-secret.txt" },
      argsHash: owner.approval.argsHash,
      reason: "policy",
      status: "pending",
      createdAt: T0,
      expiresAt: T0 + 60_000,
    });

    // OQ-01: member task running against owner's shared device
    const memberTaskConv = storage.conversations.create(member.user.id, {
      id: newId("conversation"),
      botId: member.bot.id,
      title: "Member private task",
      createdAt: T0,
      updatedAt: T0,
      kind: "topic",
      expiryDays: null,
    });
    const memberTaskRun = storage.runs.create(member.user.id, {
      id: newId("run"),
      botId: member.bot.id,
      conversationId: memberTaskConv.id,
      trigger: "task",
      status: "running",
      startedAt: T0,
    });
    const oq01TaskApproval = storage.approvals.create(member.user.id, {
      id: newId("approval"),
      runId: memberTaskRun.id,
      conversationId: memberTaskConv.id,
      callId: member.approval.callId,
      deviceId: owner.device.id,
      tool: member.approval.tool,
      risk: "write",
      summary: "Member private task call",
      args: { path: "member-secret.txt" },
      argsHash: member.approval.argsHash,
      reason: "policy",
      status: "pending",
      createdAt: T0,
      expiresAt: T0 + 60_000,
      deciderId: owner.user.id,
    });

    subscribe(owner.user.id, "s1", "preview");
    push.notify(owner.user.id, [approvalEvent(ownTaskApproval, 1)]);
    push.notify(owner.user.id, [approvalEvent(oq01TaskApproval, 2)]);
    await push.close();

    expect(plaintexts).toHaveLength(2);
    const ownPayload = JSON.parse(
      new TextDecoder().decode(plaintexts[0]),
    ) as Record<string, unknown>;
    expect(ownPayload.conversationId).toBe(mainChat.id);
    expect(ownPayload.botId).toBe(owner.bot.id);
    expect(JSON.stringify(ownPayload)).not.toContain("top-secret.txt");

    const oq01Text = new TextDecoder().decode(plaintexts[1]);
    expect(oq01Text).toBe('{"v":0,"t":"wake"}');
    expect(oq01Text).not.toContain("member-secret.txt");
    expect(oq01Text).not.toContain(memberTaskConv.id);
  });

  test("bidi, zero-width and control characters in a bot's reply never reach the payload", async () => {
    const {
      storage,
      owner,
      push,
      plaintexts,
      ownerAnswerId,
      subscribe,
      runEvent,
      parse,
    } = previewWorld();
    const spoofed = "pay\u202Epal\u200B\u0007\uFEFF\uFE00\u{E0100}\uFE0E\uFE0F";
    storage.messages.update(owner.user.id, ownerAnswerId, {
      text: spoofed,
    });
    subscribe(owner.user.id, "s1", "preview");
    push.notify(owner.user.id, [runEvent(owner.run)]);
    await push.close();

    const text = new TextDecoder().decode(plaintexts[0]);
    expect(text).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    for (const character of [
      "\u202E",
      "\u200B",
      "\u0007",
      "\uFEFF",
      "\uFE00",
      "\u{E0100}",
      "\uFE0E\uFE0F",
    ]) {
      expect(text).not.toContain(character);
    }
    expect(parse(plaintexts[0] as Uint8Array).body).toBe("paypal");
  });

  test("a registered secret split by zero-width characters is not put back together in a preview", async () => {
    // Sol's AA-03 review: the answer's scrubber can't see a secret with Cf characters inside
    // it; the preview's cleaning removes them, so the scrub has to run again after cleaning.
    const logger = createLogger({ level: "silent" });
    const canary = "sk-canary-0123456789abcdefCANARY";
    logger.addSecret(canary);
    const {
      storage,
      owner,
      push,
      plaintexts,
      ownerAnswerId,
      subscribe,
      runEvent,
    } = previewWorld(logger);
    const split = [...canary].join("\u200B");
    storage.messages.update(owner.user.id, ownerAnswerId, {
      text: `your key is ${split} keep it safe`,
    });
    subscribe(owner.user.id, "s1", "preview");
    push.notify(owner.user.id, [runEvent(owner.run)]);
    await push.close();

    const text = new TextDecoder().decode(plaintexts[0]);
    expect(text).toContain("your key is");
    expect(text).not.toContain(canary);
    expect(text).not.toContain("0123456789abcdef");
  });

  test("an enormous reply still yields a payload of at most 2 KiB", async () => {
    const {
      storage,
      owner,
      push,
      plaintexts,
      ownerAnswerId,
      subscribe,
      runEvent,
      parse,
    } = previewWorld();
    storage.messages.update(owner.user.id, ownerAnswerId, {
      text: "a".repeat(60_000),
    });
    subscribe(owner.user.id, "s1", "preview");
    push.notify(owner.user.id, [runEvent(owner.run)]);
    await push.close();

    expect(plaintexts[0]?.length ?? 0).toBeLessThanOrEqual(2048);
    const body = String(parse(plaintexts[0] as Uint8Array).body);
    expect(Array.from(body).length).toBeLessThanOrEqual(160);
  });
});

describe("summary mode privacy and OQ-01 tenant isolation", () => {
  test("summary never leaks raw message text, tool args, approval summary, raw run error, secret label/purpose/command, or help reason/host", async () => {
    const {
      storage,
      owner,
      push,
      plaintexts,
      ownerAnswerId,
      subscribe,
      runEvent,
      approvalEvent,
      parse,
    } = previewWorld();
    subscribe(owner.user.id, "s1", "summary");

    const msgLeak = "LEAK-raw-message-body-991";
    const argLeak = "LEAK-tool-arg-path-992";
    const summaryLeak = "LEAK-approval-summary-993";
    const errLeak = "LEAK-raw-provider-error-994";
    const secretLabelLeak = "LEAK-secret-label-995";
    const secretPurposeLeak = "LEAK-secret-purpose-996";
    const secretCmdLeak = "LEAK-sudo-cmd-997";
    const helpReasonLeak = "LEAK-help-reason-998";
    const helpHostLeak = "LEAK-help-host-999";

    storage.messages.update(owner.user.id, ownerAnswerId, { text: msgLeak });

    const failedRun = storage.runs.create(owner.user.id, {
      id: newId("run"),
      conversationId: owner.conversation.id,
      botId: owner.bot.id,
      status: "running",
      startedAt: T0 + 10,
    });
    storage.runs.update(owner.user.id, failedRun.id, {
      status: "failed",
      error: { code: "provider_error", message: errLeak },
      finishedAt: T0 + 11,
    });
    const endedFailed = storage.runs.get(owner.user.id, failedRun.id);
    if (!endedFailed) throw new Error("failed run missing");

    const approval = storage.approvals.create(owner.user.id, {
      id: newId("approval"),
      runId: owner.run.id,
      conversationId: owner.conversation.id,
      callId: owner.approval.callId,
      deviceId: owner.device.id,
      tool: "files_write",
      risk: "write",
      summary: summaryLeak,
      args: { path: argLeak },
      argsHash: owner.approval.argsHash,
      reason: "policy",
      status: "pending",
      createdAt: T0,
      expiresAt: T0 + 60_000,
    });

    const secretEvent: Event = {
      seq: 10,
      ts: T0,
      type: "secret.requested",
      data: {
        request: {
          id: newId("secretRequest"),
          userId: owner.user.id,
          botId: owner.bot.id,
          runId: owner.run.id,
          conversationId: owner.conversation.id,
          callId: newId("toolCall"),
          label: secretLabelLeak,
          purpose: secretPurposeLeak,
          use: {
            kind: "terminal",
            sessionId: "term_abc1234",
            deviceId: owner.device.id,
            command: secretCmdLeak,
          },
          tainted: false,
          status: "pending",
          createdAt: T0,
          expiresAt: T0 + 60_000,
        },
      },
    };
    const browserHelpEvent: Event = {
      seq: 11,
      ts: T0,
      type: "browser.help",
      data: {
        help: {
          id: newId("browserHelp"),
          userId: owner.user.id,
          runId: owner.run.id,
          conversationId: owner.conversation.id,
          botId: owner.bot.id,
          deviceId: owner.device.id,
          host: helpHostLeak,
          reason: helpReasonLeak,
          status: "waiting",
          createdAt: T0,
          expiresAt: T0 + 60_000,
        },
      },
    };

    push.notify(owner.user.id, [runEvent(owner.run, 1)]);
    push.notify(owner.user.id, [runEvent(endedFailed, 2)]);
    push.notify(owner.user.id, [approvalEvent(approval, 3)]);
    push.notify(owner.user.id, [secretEvent]);
    push.notify(owner.user.id, [browserHelpEvent]);
    await push.close();

    expect(plaintexts).toHaveLength(5);
    for (const raw of plaintexts) {
      const text = new TextDecoder().decode(raw);
      for (const forbidden of [
        msgLeak,
        argLeak,
        summaryLeak,
        errLeak,
        secretLabelLeak,
        secretPurposeLeak,
        secretCmdLeak,
        helpReasonLeak,
        helpHostLeak,
      ]) {
        expect(text).not.toContain(forbidden);
      }
      expect(raw.length).toBeLessThanOrEqual(2048);
    }
    expect(parse(plaintexts[0] as Uint8Array).body).toBe("New message");
    expect(parse(plaintexts[1] as Uint8Array).kind).toBe("error");
    expect(parse(plaintexts[2] as Uint8Array).body).toContain("files_write");
    expect(parse(plaintexts[3] as Uint8Array).body).toContain(
      "Secret requested",
    );
    expect(parse(plaintexts[4] as Uint8Array).body).toContain("Help needed");
  });

  test("a registered secret split by zero-width/bidi characters inside bot or chat metadata is scrubbed in summary", async () => {
    const logger = createLogger({ level: "silent" });
    const canary = "sk-canary-0123456789abcdefSUMMARY";
    logger.addSecret(canary);
    const { storage, owner, push, plaintexts, subscribe, runEvent } =
      previewWorld(logger);
    const split = [...canary].join("\u200B\u202E");
    storage.conversations.update(owner.user.id, owner.conversation.id, {
      title: `Topic ${split} chat`,
    });
    subscribe(owner.user.id, "s1", "summary");
    push.notify(owner.user.id, [runEvent(owner.run)]);
    await push.close();

    expect(plaintexts).toHaveLength(1);
    const text = new TextDecoder().decode(plaintexts[0]);
    expect(text).not.toContain(canary);
    expect(text).not.toContain("0123456789abcdef");
    expect(text).not.toMatch(/[\p{Cc}\p{Cf}]/u);
  });

  test("OQ-01: cross-user events sent to summary subscription fall back to content-free wake-up", async () => {
    const {
      storage,
      owner,
      member,
      push,
      plaintexts,
      subscribe,
      runEvent,
      approvalEvent,
    } = previewWorld();
    const memberRun = storage.runs.get(member.user.id, member.run.id);
    if (!memberRun) throw new Error("member run vanished");
    const decided = storage.approvals.create(member.user.id, {
      id: newId("approval"),
      runId: member.run.id,
      conversationId: member.conversation.id,
      callId: member.approval.callId,
      deviceId: owner.device.id,
      tool: member.approval.tool,
      risk: "write",
      summary: "Write file",
      args: { path: "secret.txt" },
      argsHash: member.approval.argsHash,
      reason: "policy",
      status: "pending",
      createdAt: T0,
      expiresAt: T0 + 60_000,
      deciderId: owner.user.id,
    });
    const memberSecret: Event = {
      seq: 3,
      ts: T0,
      type: "secret.requested",
      data: {
        request: {
          id: newId("secretRequest"),
          userId: member.user.id,
          botId: member.bot.id,
          runId: member.run.id,
          conversationId: member.conversation.id,
          callId: newId("toolCall"),
          label: "Member Key",
          purpose: "Member purpose",
          use: { kind: "http", host: "member.example" },
          tainted: false,
          status: "pending",
          createdAt: T0,
          expiresAt: T0 + 60_000,
        },
      },
    };
    const memberHelp: Event = {
      seq: 4,
      ts: T0,
      type: "browser.help",
      data: {
        help: {
          id: newId("browserHelp"),
          userId: member.user.id,
          runId: member.run.id,
          conversationId: member.conversation.id,
          botId: member.bot.id,
          deviceId: member.device.id,
          host: "member.example",
          reason: "Member help",
          status: "waiting",
          createdAt: T0,
          expiresAt: T0 + 60_000,
        },
      },
    };
    const memberRecipe: Event = {
      seq: 5,
      ts: T0,
      type: "recipe.changed",
      data: {
        recipe: {
          id: newId("recipe"),
          userId: member.user.id,
          name: "Member Private Recipe",
          service: "custom",
          slot: "search" as never,
          hosts: ["member.example"],
          version: 1,
          status: "broken",
          draft: false,
          createdAt: T0,
          updatedAt: T0,
        },
      },
    };

    subscribe(owner.user.id, "s1", "summary");
    for (const ev of [
      runEvent(memberRun, 1),
      approvalEvent(decided, 2),
      memberSecret,
      memberHelp,
      memberRecipe,
    ]) {
      push.notify(owner.user.id, [ev]);
    }
    await push.close();

    expect(plaintexts).toHaveLength(5);
    for (const plaintext of plaintexts) {
      const text = new TextDecoder().decode(plaintext);
      expect(text).toBe('{"v":0,"t":"wake"}');
      expect(text).not.toContain(member.bot.name);
      expect(text).not.toContain("Member Private Recipe");
    }
  });
});

describe("notification preferences isolation and strict validation", () => {
  test("cross-user preference isolation prevents one user from reading or mutating another user's preferences or delivery", async () => {
    const {
      storage,
      owner,
      member,
      push,
      plaintexts,
      subscribe,
      runEvent,
      parse,
    } = previewWorld();
    const methods = push.handler.client.methods;
    const ownerConn = {
      identity: { userId: owner.user.id, session: "s1" },
    } as unknown as ClientConnection;
    const memberConn = {
      identity: { userId: member.user.id, session: "s2" },
    } as unknown as ClientConnection;

    // Owner updates preferences; member remains unaffected.
    const ownerUpdated = methods?.["push.preferences.set"]?.(ownerConn, {
      messages: false,
      tasks: true,
    });
    expect(ownerUpdated).toEqual({
      preferences: {
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        messages: false,
        tasks: true,
      },
    });
    expect(methods?.["push.preferences.get"]?.(memberConn, {})).toEqual({
      preferences: { ...DEFAULT_NOTIFICATION_PREFERENCES },
    });

    // Member updates preferences; owner remains unaffected.
    const memberUpdated = methods?.["push.preferences.set"]?.(memberConn, {
      routines: false,
    });
    expect(memberUpdated).toEqual({
      preferences: {
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        routines: false,
      },
    });
    expect(methods?.["push.preferences.get"]?.(ownerConn, {})).toEqual({
      preferences: {
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        messages: false,
        tasks: true,
      },
    });

    // Delivery follows each user's own preferences independently.
    const memberRun = storage.runs.get(member.user.id, member.run.id);
    if (!memberRun) throw new Error("member run vanished");
    subscribe(owner.user.id, "s1", "summary");
    subscribe(member.user.id, "s2", "summary");
    push.notify(owner.user.id, [runEvent(owner.run, 1)]);
    push.notify(member.user.id, [runEvent(memberRun, 2)]);
    await push.close();
    expect(plaintexts).toHaveLength(1);
    expect(parse(plaintexts[0] as Uint8Array).kind).toBe("message");
    expect(parse(plaintexts[0] as Uint8Array).botId).toBe(member.bot.id);
  });

  test("fail-closed validation rejects smuggled userId, unknown keys, and non-boolean values", () => {
    for (const bad of [
      { userId: "usr_victim", tasks: true },
      { admin: true },
      { unknown: false },
      { tasks: "true" },
      { tasks: 1 },
      { messages: null },
    ]) {
      expect(NotificationPreferencesPatch.safeParse(bad).success).toBe(false);
      const parsed = parseInbound(ClientToHub, {
        kind: "request",
        id: 42,
        method: "push.preferences.set",
        params: bad,
      });
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error.code).toBe(ErrorCode.InvalidParams);
      }
    }
  });
});
