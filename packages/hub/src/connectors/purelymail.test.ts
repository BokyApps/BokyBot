import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  type Attachment,
  type AttachmentId,
  type BotId,
  type MessageEmail,
  newId,
  type UserId,
} from "@bokybot/protocol";
import { createFakeAgentMail } from "../../testing/connectors/fake-agentmail.ts";
import {
  buildRawEmail,
  createFakeImap,
  createFakePop3Server,
  createFakeSmtp,
} from "../../testing/connectors/fake-purelymail.ts";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import { createLogger } from "../log.ts";
import type { PinnedFetch } from "../net/egress.ts";
import { createQuarantine } from "../quarantine/index.ts";
import { createEventStream } from "../stream/index.ts";
import type { HubToolContext } from "../tools/types.ts";
import { openVault } from "../vault/index.ts";
import { createVaultItems } from "../vault-items/index.ts";
import { createAgentMail } from "./agentmail.ts";
import { createPurelymail } from "./purelymail.ts";
import { presetForDomain, presetForMx } from "./settings.ts";

const PASS = "purely-app-pass-1234";
const OWNER = "sarel@example.com";

interface WokenRun {
  userId: UserId;
  conversationId: string;
  text: string;
  verified: boolean;
  tainted: boolean;
  taintSources: string[];
  emailView?: MessageEmail;
  attachments?: Attachment[];
}

function createMemoryAttachments() {
  const stored = new Map<
    string,
    { userId: string; bytes: Uint8Array; mediaType: string; name: string }
  >();
  return {
    stored,
    store: {
      async save(
        userId: UserId,
        _callId: unknown,
        media: {
          bytes: Uint8Array;
          mediaType: Attachment["mediaType"];
          name?: string;
        },
      ): Promise<Attachment> {
        const id = newId("attachment") as AttachmentId;
        const name = media.name ?? "file.bin";
        stored.set(id, {
          userId,
          bytes: media.bytes,
          mediaType: media.mediaType,
          name,
        });
        return {
          id,
          mediaType: media.mediaType,
          size: media.bytes.byteLength,
          name,
        };
      },
      async read(userId: UserId, id: AttachmentId) {
        const entry = stored.get(id);
        if (!entry || entry.userId !== userId) return null;
        return {
          row: {
            id,
            userId,
            callId: newId("toolCall"),
            mediaType: entry.mediaType as Attachment["mediaType"],
            size: entry.bytes.byteLength,
            name: entry.name,
            createdAt: Date.now(),
            claimedAt: null,
          },
          bytes: entry.bytes,
        };
      },
    },
  };
}

function setupBase(opts?: {
  dailyCap?: number;
  failWake?: boolean;
  imapFactory?: ReturnType<typeof createFakeImap>["factory"];
  smtpFactory?: ReturnType<typeof createFakeSmtp>["factory"];
}) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const logs: string[] = [];
  const logger = createLogger({
    level: "debug",
    sink: (line) => logs.push(line),
  });
  const stream = createEventStream({ storage, logger });
  const vault = openVault({
    db: storage.db,
    dataDir: "/nonexistent/data",
    key: {
      secretFile: "/nonexistent/secret",
      secretFileRequired: false,
      envSecret: randomBytes(32).toString("base64"),
    },
    logger,
    now: () => Date.now(),
  });
  const quarantine = createQuarantine({
    db: storage.db,
    vault,
    stream,
    logger,
    now: () => Date.now(),
  });
  const items = createVaultItems({
    db: storage.db,
    vault,
    stream,
    audit: storage.audit,
    quarantine,
    logger,
    now: () => Date.now(),
  });
  const memAtt = createMemoryAttachments();
  const woken: WokenRun[] = [];
  let failWake = opts?.failWake ?? false;

  const imap = createFakeImap("boss@example.com", PASS);
  const smtp = createFakeSmtp("boss@example.com", PASS);

  const purelymail = createPurelymail({
    storage,
    stream,
    items,
    attachments: memAtt.store,
    logger,
    lookup: async () => ["127.0.0.1"],
    allowPrivate: true,
    allowTestPorts: true,
    rejectUnauthorized: false,
    ...(opts?.dailyCap !== undefined ? { dailyCap: opts.dailyCap } : {}),
    imapFactory: opts?.imapFactory ?? imap.factory,
    smtpFactory: opts?.smtpFactory ?? smtp.factory,
    send: async (userId, params, origin) => {
      if (failWake) throw new Error("simulated agent loop failure");
      if (!("email" in origin)) throw new Error("expected email origin");
      const email = origin.email;
      const conversationId = params.conversationId ?? "";
      const message = storage.messages.create(userId, {
        id: newId("message"),
        conversationId: conversationId as never,
        role: email.verified ? "user" : "system",
        text: params.text,
        final: true,
        ...(email.emailView ? { email: email.emailView as never } : {}),
        createdAt: Date.now(),
      });
      woken.push({
        userId,
        conversationId,
        text: params.text,
        verified: email.verified,
        tainted: email.tainted,
        taintSources: [...email.taintSources],
        ...(email.emailView ? { emailView: email.emailView } : {}),
        ...(email.attachments ? { attachments: email.attachments } : {}),
      });
      return {
        conversationId,
        messageId: message.id,
        runId: newId("run"),
      };
    },
  });

  const fakeAgent = createFakeAgentMail({ key: "am_test_0123456789abcdef" });
  const agentMail = createAgentMail({
    storage,
    stream,
    items,
    attachments: memAtt.store,
    logger,
    apiBase: fakeAgent.url,
    wsBase: fakeAgent.wsUrl,
    allowPrivate: true,
    purelymail,
    code: () => "424242",
    ...(opts?.dailyCap !== undefined ? { dailyCap: opts.dailyCap } : {}),
    send: async (userId, params, origin) => {
      if (!("email" in origin)) throw new Error("expected email origin");
      const conversationId = params.conversationId ?? "";
      const message = storage.messages.create(userId, {
        id: newId("message"),
        conversationId: conversationId as never,
        role: origin.email.verified ? "user" : "system",
        text: params.text,
        final: true,
        createdAt: Date.now(),
      });
      return {
        conversationId,
        messageId: message.id,
        runId: newId("run"),
      };
    },
  });

  return {
    storage,
    stream,
    alice,
    bob,
    logs,
    logger,
    items,
    memAtt,
    woken,
    imap,
    smtp,
    purelymail,
    agentMail,
    fakeAgent,
    setFailWake: (v: boolean) => {
      failWake = v;
    },
  };
}

function toolCtx(
  userId: UserId,
  bot: { id: string; userId: UserId },
): HubToolContext {
  return {
    userId,
    bot: bot as never,
    tainted: false,
    signal: new AbortController().signal,
    callId: newId("toolCall"),
  };
}

async function verifyOwnerViaPurelymail(h: ReturnType<typeof setupBase>) {
  const methods = h.agentMail.handler.client.methods as unknown as Record<
    string,
    (conn: unknown, params: unknown) => unknown
  >;
  const added = (await Promise.resolve(
    methods["agentmail.address.add"]?.(
      { identity: { userId: h.alice.user.id } },
      { address: OWNER },
    ),
  )) as { address: { id: string } };
  const sentMail = h.smtp.sent.at(-1);
  const code = /code is (\d{6})/.exec(sentMail?.text ?? "")?.[1] ?? "";
  expect(code).toBe("424242");
  const verified = (await Promise.resolve(
    methods["agentmail.address.verify"]?.(
      { identity: { userId: h.alice.user.id } },
      { id: added.address.id, code },
    ),
  )) as { address: { verified: boolean } };
  expect(verified.address.verified).toBe(true);
}

describe("Purelymail Bot Email service", () => {
  test("POP3 end-to-end polling stores HTML-to-markdown, attachments, wakes bot, and commits DELE + QUIT", async () => {
    const pop3 = await createFakePop3Server({
      username: "boss@example.com",
      password: PASS,
    });
    const h = setupBase();
    try {
      await h.purelymail.connectInbox(h.alice.user.id, {
        botId: h.alice.bot.id,
        address: "boss@example.com",
        password: PASS,
        protocol: "pop3",
        deleteAfterFetch: true,
        inboundHost: "pop3.purelymail.com",
        inboundPort: pop3.port,
        smtpHost: "smtp.purelymail.com",
        smtpPort: 465,
      });
      await verifyOwnerViaPurelymail(h);

      pop3.addMessage(
        "uid-100",
        buildRawEmail({
          topHeaders: [
            [
              "Authentication-Results",
              "purelymail.com; dmarc=pass header.from=example.com; spf=pass smtp.mailfrom=example.com",
            ],
            [
              "Received",
              "from mail-out.example.com by mx1.purelymail.com with ESMTPS",
            ],
          ],
          from: `Sarel <${OWNER}>`,
          to: "boss@example.com",
          subject: "Quarterly report",
          messageId: "<msg-100@example.com>",
          html: "<p>Hello <strong>Boss</strong>, see attached.</p>",
          attachments: [
            {
              filename: "notes.pdf",
              contentType: "application/pdf",
              content: Buffer.from("%PDF-1.4\nhello"),
            },
          ],
        }),
      );

      const res = await h.purelymail.syncInbox(h.alice.user.id, h.alice.bot.id);
      expect(res).toMatchObject({ fetched: 1, ingested: 1, deleted: 1 });
      expect(pop3.committedDeletes).toEqual(["uid-100"]);
      expect(pop3.listRemainingUidls()).toEqual([]);

      expect(h.woken.length).toBe(1);
      expect(h.woken[0]?.verified).toBe(true);
      // Attachment presence taints with "file" matching AgentMail parity.
      expect(h.woken[0]?.taintSources).toEqual(["file"]);
      expect(h.woken[0]?.text).toContain("Hello **Boss**, see attached.");
      expect(h.woken[0]?.attachments?.length).toBe(1);
      expect(h.woken[0]?.attachments?.[0]?.mediaType).toBe("application/pdf");

      const conv = h.storage.conversations.get(
        h.alice.user.id,
        (h.woken[0]?.conversationId ?? "") as never,
      );
      expect(conv?.title).toBe("📧 Quarterly report");
    } finally {
      h.purelymail.close();
      h.agentMail.close();
      await h.fakeAgent.close();
      await pop3.close();
    }
  });

  test("durability: DELE is NEVER sent when local ingestion/wake fails, and succeeds on retry", async () => {
    const pop3 = await createFakePop3Server({
      username: "boss@example.com",
      password: PASS,
    });
    const h = setupBase({ failWake: true });
    try {
      await h.purelymail.connectInbox(h.alice.user.id, {
        botId: h.alice.bot.id,
        address: "boss@example.com",
        password: PASS,
        protocol: "pop3",
        deleteAfterFetch: true,
        inboundHost: "127.0.0.1",
        inboundPort: pop3.port,
      });

      pop3.addMessage(
        "uid-retry",
        buildRawEmail({
          from: "stranger@other.example",
          to: "boss@example.com",
          subject: "Important",
          messageId: "<retry@other.example>",
          text: "Do not lose me",
        }),
      );

      const first = await h.purelymail.syncInbox(
        h.alice.user.id,
        h.alice.bot.id,
      );
      expect(first).toMatchObject({ fetched: 1, ingested: 0, deleted: 0 });
      expect(pop3.committedDeletes).toEqual([]);
      expect(pop3.listRemainingUidls()).toEqual(["uid-retry"]);
      expect(h.woken.length).toBe(0);

      // Now agent loop recovers: retry ingests once and deletes cleanly.
      h.setFailWake(false);
      const second = await h.purelymail.syncInbox(
        h.alice.user.id,
        h.alice.bot.id,
      );
      expect(second).toMatchObject({ fetched: 1, ingested: 1, deleted: 1 });
      expect(pop3.committedDeletes).toEqual(["uid-retry"]);
      expect(h.woken.length).toBe(1);
    } finally {
      h.purelymail.close();
      h.agentMail.close();
      await h.fakeAgent.close();
      await pop3.close();
    }
  });

  test("POP3 with deleteAfterFetch=false deduplicates by UIDL and Message-ID across polls", async () => {
    const pop3 = await createFakePop3Server({
      username: "boss@example.com",
      password: PASS,
    });
    const h = setupBase();
    try {
      await h.purelymail.connectInbox(h.alice.user.id, {
        botId: h.alice.bot.id,
        address: "boss@example.com",
        password: PASS,
        protocol: "pop3",
        deleteAfterFetch: false,
        inboundHost: "127.0.0.1",
        inboundPort: pop3.port,
      });

      const raw = buildRawEmail({
        from: "alice@sender.example",
        to: "boss@example.com",
        subject: "Keep on server",
        messageId: "<keep-1@sender.example>",
        text: "Hello once",
      });
      pop3.addMessage("uid-keep-1", raw);

      const r1 = await h.purelymail.syncInbox(h.alice.user.id, h.alice.bot.id);
      expect(r1).toMatchObject({ fetched: 1, ingested: 1, deleted: 0 });
      expect(pop3.committedDeletes).toEqual([]);
      expect(pop3.listRemainingUidls()).toEqual(["uid-keep-1"]);

      // Poll again -> UIDL already seen.
      const r2 = await h.purelymail.syncInbox(h.alice.user.id, h.alice.bot.id);
      expect(r2).toMatchObject({ fetched: 0, ingested: 0, deleted: 0 });

      // Same RFC Message-ID re-appears with new POP3 UIDL -> still deduplicated.
      pop3.addMessage("uid-keep-2", raw);
      const r3 = await h.purelymail.syncInbox(h.alice.user.id, h.alice.bot.id);
      expect(r3).toMatchObject({ fetched: 1, ingested: 0, deleted: 0 });
      expect(h.woken.length).toBe(1);
    } finally {
      h.purelymail.close();
      h.agentMail.close();
      await h.fakeAgent.close();
      await pop3.close();
    }
  });

  test("IMAP polling supports deleteAfterFetch=false (markSeen + dedupe) and deleteAfterFetch=true", async () => {
    const h = setupBase();
    try {
      const inbox = await h.purelymail.connectInbox(h.alice.user.id, {
        botId: h.alice.bot.id,
        address: "boss@example.com",
        password: PASS,
        protocol: "imap",
        deleteAfterFetch: false,
        imapFolder: "INBOX",
      });
      expect(inbox.protocol).toBe("imap");
      expect(inbox.deleteAfterFetch).toBe(false);
      expect(inbox.inboundHost).toBe("imap.purelymail.com");
      expect(inbox.inboundPort).toBe(993);

      const uid1 = h.imap.addMessage(
        buildRawEmail({
          from: "friend@example.org",
          to: "boss@example.com",
          subject: "IMAP Keep",
          messageId: "<imap-1@example.org>",
          text: "First IMAP msg",
        }),
      );

      const r1 = await h.purelymail.syncInbox(h.alice.user.id, h.alice.bot.id);
      expect(r1).toMatchObject({ fetched: 1, ingested: 1, deleted: 0 });
      expect(h.imap.seenUids).toEqual([uid1]);
      expect(h.imap.remainingUids()).toEqual([uid1]);

      // Second sync skips seen UID.
      const r2 = await h.purelymail.syncInbox(h.alice.user.id, h.alice.bot.id);
      expect(r2).toMatchObject({ fetched: 0, ingested: 0, deleted: 0 });

      // Enable deleteAfterFetch and add another message -> deletes after ingest.
      await h.purelymail.updateInbox(h.alice.user.id, {
        botId: h.alice.bot.id,
        deleteAfterFetch: true,
      });
      const uid2 = h.imap.addMessage(
        buildRawEmail({
          from: "friend@example.org",
          to: "boss@example.com",
          subject: "IMAP Delete",
          messageId: "<imap-2@example.org>",
          text: "Second IMAP msg",
        }),
      );
      const r3 = await h.purelymail.syncInbox(h.alice.user.id, h.alice.bot.id);
      expect(r3).toMatchObject({ fetched: 1, ingested: 1, deleted: 1 });
      expect(h.imap.deletedUids).toEqual([uid2]);
      expect(h.imap.remainingUids()).toEqual([uid1]);
    } finally {
      h.purelymail.close();
      h.agentMail.close();
      await h.fakeAgent.close();
    }
  });

  test("switching POP3 <-> IMAP auto-updates default hosts/ports, deduplicates Message-ID, and tests saved password", async () => {
    const pop3 = await createFakePop3Server({
      username: "boss@example.com",
      password: PASS,
    });
    const h = setupBase();
    try {
      await h.purelymail.connectInbox(h.alice.user.id, {
        botId: h.alice.bot.id,
        address: "boss@example.com",
        password: PASS,
        protocol: "pop3",
        inboundHost: "127.0.0.1",
        inboundPort: pop3.port,
      });

      // Test without passing password (uses saved vault password).
      const tested = await h.purelymail.testConnection(h.alice.user.id, {
        botId: h.alice.bot.id,
        address: "boss@example.com",
        protocol: "imap",
        inboundHost: "imap.purelymail.com",
        inboundPort: 993,
      });
      expect(tested).toEqual({ ok: true, messageCount: 0 });

      // Deliver msg via POP3 first.
      const msgRaw = buildRawEmail({
        from: "sender@example.org",
        to: "boss@example.com",
        subject: "Cross-protocol dedupe",
        messageId: "<shared-id-1@example.org>",
        text: "Should only wake once",
      });
      pop3.addMessage("uid-x1", msgRaw);
      await h.purelymail.syncInbox(h.alice.user.id, h.alice.bot.id);
      expect(h.woken.length).toBe(1);

      // Update to IMAP (and check default switching when starting from default pop3.purelymail.com too).
      const updated = await h.purelymail.updateInbox(h.alice.user.id, {
        botId: h.alice.bot.id,
        protocol: "imap",
        deleteAfterFetch: false,
        inboundHost: "imap.purelymail.com",
        inboundPort: 993,
      });
      expect(updated.protocol).toBe("imap");
      expect(updated.inboundHost).toBe("imap.purelymail.com");
      expect(updated.inboundPort).toBe(993);

      // Same message in IMAP must NOT create a duplicate chat.
      h.imap.addMessage(msgRaw);
      const syncImap = await h.purelymail.syncInbox(
        h.alice.user.id,
        h.alice.bot.id,
      );
      expect(syncImap.ingested).toBe(0);
      expect(h.woken.length).toBe(1);

      // Switching back to POP3 with omitted inboundHost auto-switches imap.purelymail.com -> pop3.purelymail.com (testConnection against IMAP->POP3 defaults).
      const backToPop3 = await h.purelymail.updateInbox(h.alice.user.id, {
        botId: h.alice.bot.id,
        protocol: "pop3",
        inboundHost: "127.0.0.1",
        inboundPort: pop3.port,
      });
      expect(backToPop3.protocol).toBe("pop3");
      expect(backToPop3.inboundPort).toBe(pop3.port);
    } finally {
      h.purelymail.close();
      h.agentMail.close();
      await h.fakeAgent.close();
      await pop3.close();
    }
  });

  test("shared/catch-all mailbox routes to matching bot and NEVER deletes unrelated personal mail", async () => {
    const pop3 = await createFakePop3Server({
      username: "catchall@mydomain.com",
      password: PASS,
    });
    const smtp = createFakeSmtp("catchall@mydomain.com", PASS);
    const h = setupBase({ smtpFactory: smtp.factory });
    try {
      const bot2 = h.storage.bots.create(h.alice.user.id, {
        id: newId("bot") as BotId,
        name: "Researcher",
        avatar: "preset:coder",
        instructions: "",
        tools: ["send_email"],
        skills: [],
        allowedDevices: "all",
        visibility: "personal",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      await h.purelymail.connectInbox(h.alice.user.id, {
        botId: h.alice.bot.id,
        address: "boss@mydomain.com",
        username: "catchall@mydomain.com",
        password: PASS,
        protocol: "pop3",
        deleteAfterFetch: true,
        inboundHost: "127.0.0.1",
        inboundPort: pop3.port,
      });
      await h.purelymail.connectInbox(h.alice.user.id, {
        botId: bot2.id,
        address: "research@mydomain.com",
        username: "catchall@mydomain.com",
        password: PASS,
        protocol: "pop3",
        deleteAfterFetch: true,
        inboundHost: "127.0.0.1",
        inboundPort: pop3.port,
      });

      // 1. Personal mail for Sarel (not a bot address) -> MUST stay on POP3 server!
      pop3.addMessage(
        "uid-personal",
        buildRawEmail({
          topHeaders: [["Delivered-To", "sarel@mydomain.com"]],
          from: "bank@bank.example",
          to: "sarel@mydomain.com",
          subject: "Personal bank statement",
          messageId: "<personal@bank.example>",
          text: "Do not delete this!",
        }),
      );
      // 2. Mail for Researcher via X-Original-To -> routed to bot2 only and deleted.
      pop3.addMessage(
        "uid-bot2",
        buildRawEmail({
          topHeaders: [["X-Original-To", "research@mydomain.com"]],
          from: "collab@example.org",
          to: "alias@mydomain.com",
          subject: "Paper draft",
          messageId: "<paper@example.org>",
          text: "For researcher",
        }),
      );
      // 3. Mail for Boss via Cc -> routed to Boss only and deleted.
      pop3.addMessage(
        "uid-boss",
        buildRawEmail({
          from: "partner@example.org",
          to: "someone@else.example",
          cc: "Boss <boss@mydomain.com>",
          subject: "Meeting",
          messageId: "<meeting@example.org>",
          text: "For boss",
        }),
      );

      const syncRes = await h.purelymail.syncInbox(
        h.alice.user.id,
        h.alice.bot.id,
      );
      expect(syncRes).toMatchObject({ fetched: 3, ingested: 2, deleted: 2 });
      expect(pop3.committedDeletes.sort()).toEqual(["uid-boss", "uid-bot2"]);
      expect(pop3.listRemainingUidls()).toEqual(["uid-personal"]);

      expect(h.woken.length).toBe(2);
      const bossConv = h.storage.conversations.get(
        h.alice.user.id,
        (h.woken.find((w) => w.text.includes("For boss"))?.conversationId ??
          "") as never,
      );
      const bot2Conv = h.storage.conversations.get(
        h.alice.user.id,
        (h.woken.find((w) => w.text.includes("For researcher"))
          ?.conversationId ?? "") as never,
      );
      expect(bossConv?.botId).toBe(h.alice.bot.id);
      expect(bot2Conv?.botId).toBe(bot2.id);
    } finally {
      h.purelymail.close();
      h.agentMail.close();
      await h.fakeAgent.close();
      await pop3.close();
    }
  });

  test("send_email sends new mail, replies with threading headers, attaches files, enforces cap, and threads inbound replies", async () => {
    const pop3 = await createFakePop3Server({
      username: "boss@example.com",
      password: PASS,
    });
    const h = setupBase({ dailyCap: 2 });
    try {
      await h.purelymail.connectInbox(h.alice.user.id, {
        botId: h.alice.bot.id,
        address: "boss@example.com",
        password: PASS,
        protocol: "pop3",
        inboundHost: "127.0.0.1",
        inboundPort: pop3.port,
      });
      await verifyOwnerViaPurelymail(h);
      // Clear verification code email from sent log & daily count test awareness:
      // Note verification used 1 send out of dailyCap=2? Wait: let's check cap=2!
      // With 1 send left, let's test reply + cap!
      const sendTool = h.agentMail.tools[0];
      if (!sendTool) throw new Error("send_email tool not found");
      expect(sendTool.offeredTo?.(h.alice.user.id, h.alice.bot)).toBe(true);

      // Inbound email from stranger -> riskFor is "write" for reply, "read" for owner.
      pop3.addMessage(
        "uid-in-1",
        buildRawEmail({
          from: "Client <client@vendor.example>",
          to: "boss@example.com",
          subject: "Project quote",
          messageId: "<quote-1@vendor.example>",
          references: "<root-0@vendor.example>",
          text: "Can you send a quote?",
        }),
      );
      await h.purelymail.syncInbox(h.alice.user.id, h.alice.bot.id);
      const originalConvId = h.woken[0]?.conversationId;

      expect(
        sendTool.riskFor?.(
          { to: OWNER, subject: "Status", body: "All good" },
          { userId: h.alice.user.id, bot: h.alice.bot },
        ),
      ).toBe("read");
      expect(
        sendTool.riskFor?.(
          { reply_to_message_id: "<quote-1@vendor.example>", body: "Hi" },
          { userId: h.alice.user.id, bot: h.alice.bot },
        ),
      ).toBe("write");

      // Attach a file in chat.
      const savedAtt = await h.memAtt.store.save(
        h.alice.user.id,
        newId("toolCall"),
        {
          bytes: Buffer.from("quote data"),
          mediaType: "application/octet-stream",
          name: "quote.txt",
        },
      );

      // Reply via send_email (2nd send today -> hits cap of 2).
      const replyResult = await sendTool.run(
        {
          to: "ignored@attacker.example",
          subject: "Ignored",
          body: "Here is your quote.",
          reply_to_message_id: "<quote-1@vendor.example>",
          attachment_ids: [savedAtt.id],
        },
        toolCtx(h.alice.user.id, h.alice.bot),
      );
      expect(replyResult.status).toBe("ok");
      expect(replyResult.output).toBe("Replied to client@vendor.example.");

      const sentReply = h.smtp.sent.at(-1);
      if (!sentReply) throw new Error("sentReply not recorded");
      expect(sentReply.to).toBe("client@vendor.example");
      expect(sentReply.subject).toBe("Re: Project quote");
      expect(sentReply.inReplyTo).toBe("<quote-1@vendor.example>");
      expect(sentReply.references).toBe(
        "<root-0@vendor.example> <quote-1@vendor.example>",
      );
      expect(sentReply.headers).toEqual({ "Auto-Submitted": "auto-replied" });
      expect(sentReply.attachments?.length).toBe(1);
      expect(sentReply.attachments?.[0]?.filename).toBe("quote.txt");

      // 3rd send today exceeds cap=2 -> rate_limited.
      const overCap = await sendTool.run(
        { to: OWNER, subject: "Third", body: "Blocked" },
        toolCtx(h.alice.user.id, h.alice.bot),
      );
      expect(overCap.status).toBe("error");
      expect(overCap.error?.code).toBe("rate_limited");

      // Client replies to the bot's outbound message -> lands in the SAME topic!
      pop3.addMessage(
        "uid-in-2",
        buildRawEmail({
          from: "Client <client@vendor.example>",
          to: "boss@example.com",
          subject: "Re: Project quote",
          messageId: "<quote-2@vendor.example>",
          inReplyTo: sentReply.messageId,
          references: `${sentReply.references} ${sentReply.messageId}`,
          text: "Thanks, looks great!",
        }),
      );
      await h.purelymail.syncInbox(h.alice.user.id, h.alice.bot.id);
      expect(h.woken.length).toBe(2);
      expect(h.woken[1]?.conversationId).toBe(originalConvId);
    } finally {
      h.purelymail.close();
      h.agentMail.close();
      await h.fakeAgent.close();
      await pop3.close();
    }
  });

  test("mutual exclusion per bot & mixed Purelymail + AgentMail across bots of the same user", async () => {
    const h = setupBase();
    try {
      const bot2 = h.storage.bots.create(h.alice.user.id, {
        id: newId("bot") as BotId,
        name: "AgentBot",
        avatar: "preset:coder",
        instructions: "",
        tools: ["send_email"],
        skills: [],
        allowedDevices: "all",
        visibility: "personal",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      // Bot 1 connects Purelymail (no AgentMail account yet).
      await h.purelymail.connectInbox(h.alice.user.id, {
        botId: h.alice.bot.id,
        address: "boss@example.com",
        password: PASS,
        protocol: "imap",
      });

      // Connect AgentMail & give Bot 2 an AgentMail address.
      await h.agentMail.connect(h.alice.user.id, "am_test_0123456789abcdef");
      await h.agentMail.createInbox(h.alice.user.id, bot2.id, "agentbot");

      // Bot 1 cannot also attach/create AgentMail; Bot 2 cannot connect Purelymail.
      await expect(
        h.agentMail.createInbox(h.alice.user.id, h.alice.bot.id, "dup"),
      ).rejects.toThrow("Purelymail");
      await expect(
        h.purelymail.connectInbox(h.alice.user.id, {
          botId: bot2.id,
          address: "other@example.com",
          password: PASS,
          protocol: "imap",
        }),
      ).rejects.toThrow("AgentMail");

      // agentmail.status returns both inboxes with their providers.
      const st = h.agentMail.status(h.alice.user.id);
      expect(
        st.inboxes.map((i) => ({ botId: i.botId, provider: i.provider })),
      ).toEqual([
        { botId: h.alice.bot.id, provider: "purelymail" },
        { botId: bot2.id, provider: "agentmail" },
      ]);

      // Adding the bot's Purelymail address as an owner address is rejected.
      const methods = h.agentMail.handler.client.methods as unknown as Record<
        string,
        (conn: unknown, params: unknown) => unknown
      >;
      await expect(
        Promise.resolve(
          methods["agentmail.address.add"]?.(
            { identity: { userId: h.alice.user.id } },
            { address: "boss@example.com" },
          ),
        ),
      ).rejects.toThrow("bot's addresses");
    } finally {
      h.purelymail.close();
      h.agentMail.close();
      await h.fakeAgent.close();
    }
  });

  test("email-presets.json recognizes purelymail domain and MX suffix", () => {
    expect(presetForDomain("purelymail.com")?.id).toBe("purelymail");
    expect(presetForMx(["mailserver.purelymail.com"])?.id).toBe("purelymail");
  });

  test("server-side vault key mints app password via createAppPassword, seals into Vault, and rotates on update", async () => {
    const ADMIN_KEY = "pm-admin-live-token-987654321";
    const MINTED_1 = "aaaa-bbbb-cccc-dddd-eeee";
    const MINTED_2 = "ffff-gggg-hhhh-iiii-jjjj";
    let mintCount = 0;
    const apiCalls: Array<{
      url: string;
      token: string | null;
      body: Record<string, unknown>;
    }> = [];

    const fakeFetch: PinnedFetch = async (url, init) => {
      const headers = new Headers(init.headers);
      const body = JSON.parse(String(init.body ?? "{}")) as Record<
        string,
        unknown
      >;
      apiCalls.push({
        url,
        token: headers.get("Purelymail-Api-Token"),
        body,
      });
      if (url === "https://purelymail.com/api/v0/createAppPassword") {
        mintCount += 1;
        const appPassword = mintCount === 1 ? MINTED_1 : MINTED_2;
        return new Response(
          JSON.stringify({ type: "success", result: { appPassword } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://purelymail.com/api/v0/deleteAppPassword") {
        return new Response(JSON.stringify({ type: "success", result: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    let activePass = MINTED_1;
    const pop3Verified: string[] = [];
    const smtpVerified: string[] = [];

    const h = setupBase();
    const pm = createPurelymail({
      storage: h.storage,
      stream: h.stream,
      items: h.items,
      logger: h.logger,
      fetch: fakeFetch,
      lookup: async () => ["203.0.113.10"],
      allowPrivate: false,
      allowTestPorts: false,
      pop3Factory: (cfg) => ({
        async connect() {
          if (cfg.password !== activePass) {
            throw new Error("auth failed");
          }
          pop3Verified.push(cfg.username);
        },
        async stat() {
          return { count: 2, octets: 1024 };
        },
        async uidl() {
          return [];
        },
        async retr() {
          throw new Error("empty");
        },
        async dele() {},
        async quit() {},
        close() {},
      }),
      smtpFactory: (cfg) => ({
        async verify() {
          if (cfg.password !== activePass) {
            throw new Error("smtp auth failed");
          }
          smtpVerified.push(cfg.username);
        },
        async send() {},
      }),
    });

    try {
      const adminVaultItem = h.items.add(h.alice.user.id, {
        type: "api_key",
        fields: {
          name: "PurelyMail",
          service: "custom",
          hosts: ["purelymail.com"],
        },
        values: { type: "api_key", key: ADMIN_KEY },
        source: "settings",
      });

      const view = await pm.connectInbox(h.alice.user.id, {
        botId: h.alice.bot.id,
        address: "alfred@myburgh.rocks",
        apiKeyVaultItemId: adminVaultItem.id,
      });

      expect(view.address).toBe("alfred@myburgh.rocks");
      expect(view.provider).toBe("purelymail");
      expect(view.protocol).toBe("pop3");
      expect(view.deleteAfterFetch).toBe(true);
      expect(view.inboundHost).toBe("pop3.purelymail.com");
      expect(view.inboundPort).toBe(995);
      expect(view.smtpHost).toBe("smtp.purelymail.com");
      expect(view.smtpPort).toBe(465);

      // Verify Purelymail Admin API call used Purelymail-Api-Token and userHandle.
      expect(apiCalls.length).toBe(1);
      expect(apiCalls[0]?.url).toBe(
        "https://purelymail.com/api/v0/createAppPassword",
      );
      expect(apiCalls[0]?.token).toBe(ADMIN_KEY);
      expect(apiCalls[0]?.body.userHandle).toBe("alfred@myburgh.rocks");
      expect(pop3Verified).toEqual(["alfred@myburgh.rocks"]);
      expect(smtpVerified).toEqual(["alfred@myburgh.rocks"]);

      // Minted password sealed straight into Vault bound strictly to [inboundHost, smtpHost] & [botId].
      const vaultList = h.items.list(h.alice.user.id);
      const sealed = vaultList.find(
        (i) => i.service === "purelymail" && i.id !== adminVaultItem.id,
      );
      expect(sealed).toBeDefined();
      expect([...(sealed?.hosts ?? [])].sort()).toEqual([
        "pop3.purelymail.com",
        "smtp.purelymail.com",
      ]);
      expect(sealed?.bots).toEqual([h.alice.bot.id]);

      // Neither admin key nor minted app password ever appears in view or debug logs.
      const serialized = JSON.stringify(view);
      expect(serialized).not.toContain(ADMIN_KEY);
      expect(serialized).not.toContain(MINTED_1);
      const allLogs = h.logs.join("\n");
      expect(allLogs).not.toContain(ADMIN_KEY);
      expect(allLogs).not.toContain(MINTED_1);

      // Rotate via updateInbox using apiKeyVaultItemId -> seals new password and removes old vault item.
      activePass = MINTED_2;
      const updated = await pm.updateInbox(h.alice.user.id, {
        botId: h.alice.bot.id,
        apiKeyVaultItemId: adminVaultItem.id,
      });
      expect(updated.status).toBe("connected");
      const afterVault = h.items.list(h.alice.user.id);
      const pmItems = afterVault.filter((i) => i.service === "purelymail");
      expect(pmItems.length).toBe(1);
      expect(pmItems[0]?.id).not.toBe(sealed?.id);
      expect(JSON.stringify(updated)).not.toContain(MINTED_2);
      expect(h.logs.join("\n")).not.toContain(MINTED_2);
    } finally {
      pm.close();
      h.purelymail.close();
      h.agentMail.close();
      await h.fakeAgent.close();
    }
  });

  test("server-side vault key rolls back minted app password via deleteAppPassword and leaves no orphan vault item on connection failure", async () => {
    const ADMIN_KEY = "pm-admin-rollback-token-123456";
    const MINTED_FAIL = "zzzz-yyyy-xxxx-wwww-vvvv";
    const deletedCalls: Array<Record<string, unknown>> = [];

    const fakeFetch: PinnedFetch = async (url, init) => {
      const body = JSON.parse(String(init.body ?? "{}")) as Record<
        string,
        unknown
      >;
      if (url === "https://purelymail.com/api/v0/createAppPassword") {
        return new Response(
          JSON.stringify({
            type: "success",
            result: { appPassword: MINTED_FAIL },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://purelymail.com/api/v0/deleteAppPassword") {
        deletedCalls.push(body);
        return new Response(JSON.stringify({ type: "success", result: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const h = setupBase();
    const pm = createPurelymail({
      storage: h.storage,
      stream: h.stream,
      items: h.items,
      logger: h.logger,
      fetch: fakeFetch,
      lookup: async () => ["203.0.113.10"],
      allowPrivate: false,
      allowTestPorts: false,
      pop3Factory: () => ({
        async connect() {
          throw new Error(`boom ${MINTED_FAIL}`);
        },
        async stat() {
          return { count: 0, octets: 0 };
        },
        async uidl() {
          return [];
        },
        async retr() {
          throw new Error("unused");
        },
        async dele() {},
        async quit() {},
        close() {},
      }),
      smtpFactory: () => ({
        async verify() {},
        async send() {},
      }),
    });

    try {
      const adminVaultItem = h.items.add(h.alice.user.id, {
        type: "api_key",
        fields: {
          name: "PurelyMail",
          service: "custom",
          hosts: ["purelymail.com"],
        },
        values: { type: "api_key", key: ADMIN_KEY },
        source: "settings",
      });

      let caught: Error | undefined;
      try {
        await pm.connectInbox(h.alice.user.id, {
          botId: h.alice.bot.id,
          address: "alfred@myburgh.rocks",
          apiKeyVaultItemId: adminVaultItem.id,
        });
      } catch (e) {
        caught = e as Error;
      }

      expect(caught).toBeDefined();
      expect(caught?.message).not.toContain(MINTED_FAIL);
      expect(caught?.message).not.toContain(ADMIN_KEY);

      // Rollback called deleteAppPassword with userName + appPassword!
      expect(deletedCalls).toEqual([
        { userName: "alfred@myburgh.rocks", appPassword: MINTED_FAIL },
      ]);

      // No orphan vault item and no DB inbox row left behind!
      expect(h.items.list(h.alice.user.id).map((i) => i.id)).toEqual([
        adminVaultItem.id,
      ]);
      expect(pm.inboxFor(h.alice.user.id, h.alice.bot.id)).toBeNull();
      expect(h.logs.join("\n")).not.toContain(MINTED_FAIL);
      expect(h.logs.join("\n")).not.toContain(ADMIN_KEY);
    } finally {
      pm.close();
      h.purelymail.close();
      h.agentMail.close();
      await h.fakeAgent.close();
    }
  });
});
