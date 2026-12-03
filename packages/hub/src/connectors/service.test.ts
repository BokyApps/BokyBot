import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  type CalendarEvent,
  type CalendarReader,
  type Connectors,
  connectorTools,
  createConnectors,
  createEventStream,
  createLogger,
  createQuarantine,
  createVaultItems,
  type EmailTransport,
  EmailTransportError,
  type EmailTransportFactory,
  emailBodyText,
  openVault,
} from "@bokybot/hub";
import { memoryStorage, seedTenant, T0 } from "@bokybot/hub/testing";
import { type Bot, newId, type UserId } from "@bokybot/protocol";
import type { HubToolContext } from "../tools/types.ts";

const PASSWORD = "abcd efgh ijkl mnop";
const publicLookup = async (): Promise<string[]> => ["93.184.216.34"];

interface Calls {
  search: string[];
  read: string[];
  send: { to: string; subject: string }[];
  drafts: string[];
  marks: string[];
  closed: number;
}

function fakeTransport(
  options: {
    verify?: () => void;
    account?: string;
    snippet?: string;
    body?: string;
    attachments?: { bytes: Uint8Array; mediaType: string; name: string }[];
  } = {},
): { calls: Calls; factory: EmailTransportFactory } {
  const calls: Calls = {
    search: [],
    read: [],
    send: [],
    drafts: [],
    marks: [],
    closed: 0,
  };
  const factory: EmailTransportFactory = () =>
    ({
      async verify() {
        options.verify?.();
      },
      async search(query) {
        calls.search.push(query);
        return [
          {
            id: "42",
            from: "Acme <billing@acme.test>",
            subject: "Invoice",
            date: "2026-11-13T10:00:00.000Z",
            snippet: options.snippet ?? "Your invoice is ready",
            unread: true,
          },
        ];
      },
      async read(id) {
        calls.read.push(id);
        return {
          id,
          from: "Acme <billing@acme.test>",
          to: options.account ?? "alex@gmail.com",
          subject: "Invoice",
          date: "2026-11-13T10:00:00.000Z",
          messageId: "<m1@acme.test>",
          references: "<thread@acme.test>",
          text: options.body ?? "The invoice is attached.",
          attachments: (options.attachments ?? []).map((a, i) => ({
            index: i + 1,
            name: a.name,
            mediaType: a.mediaType,
            size: a.bytes.byteLength,
          })),
          truncated: false,
        };
      },
      async attachment() {
        const found = options.attachments?.[0];
        if (!found) throw new Error("none");
        return found;
      },
      async send(mail) {
        calls.send.push({ to: mail.to, subject: mail.subject });
      },
      async appendDraft(mail) {
        calls.drafts.push(mail.to);
      },
      async mark(id) {
        calls.marks.push(id);
      },
      async close() {
        calls.closed += 1;
      },
    }) satisfies EmailTransport;
  return { calls, factory };
}

function setup(factory: EmailTransportFactory, calendar?: CalendarReader) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  const logger = createLogger({ level: "silent" });
  const stream = createEventStream({
    storage,
    logger,
    now: () => T0,
    onEvents: () => {},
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
    now: () => T0,
  });
  const quarantine = createQuarantine({
    db: storage.db,
    vault,
    stream,
    logger,
    now: () => T0,
  });
  const items = createVaultItems({
    db: storage.db,
    vault,
    stream,
    audit: storage.audit,
    quarantine,
    logger,
    now: () => T0,
  });
  const connectors = createConnectors({
    db: storage.db,
    items,
    logger,
    now: () => T0,
    transport: factory,
    ...(calendar ? { calendar } : {}),
    lookup: publicLookup,
    mx: async () => [],
  });
  const context = (bot: Bot, userId: UserId = bot.userId): HubToolContext => ({
    userId,
    bot,
    tainted: false,
    signal: new AbortController().signal,
    callId: newId("toolCall"),
  });
  return { storage, alice, bob, logger, items, connectors, context };
}

async function connected(
  factory: EmailTransportFactory,
  calendar?: CalendarReader,
) {
  const h = setup(factory, calendar);
  const connector = await h.connectors.connect(h.alice.user.id, {
    kind: "email",
    email: "alex@gmail.com",
    appPassword: PASSWORD,
  });
  return { ...h, connector };
}

describe("CN-04a: connectors are the user's own", () => {
  test("connecting a Gmail address saves a login item and a connector, never the password in the view", async () => {
    const { connectors, items, alice, connector } = await connected(
      fakeTransport().factory,
    );
    expect(connector.kind).toBe("email");
    expect(connector.account).toBe("alex@gmail.com");
    expect(connector.detail).toBe("imap.gmail.com · smtp.gmail.com");
    expect(JSON.stringify(connector)).not.toContain(PASSWORD);
    expect(connectors.list(alice.user.id)).toHaveLength(1);
    const logins = items.list(alice.user.id).filter((i) => i.type === "login");
    expect(logins).toHaveLength(1);
    expect(logins[0]?.sites?.map((s) => s.host)).toEqual([
      "imap.gmail.com",
      "smtp.gmail.com",
    ]);
  });

  test("another user can't list, use or disconnect it", async () => {
    const { connectors, bob, alice, connector } = await connected(
      fakeTransport().factory,
    );
    expect(connectors.list(bob.user.id)).toEqual([]);
    expect(connectors.has(bob.user.id, "email")).toBe(false);
    expect(
      connectors.emailFor(bob.user.id, {
        id: bob.bot.id,
        userId: bob.user.id,
      }),
    ).toMatchObject({ error: expect.stringContaining("no email account") });
    expect(connectors.disconnect(bob.user.id, connector.id)).toBe(false);
    expect(connectors.list(alice.user.id)).toHaveLength(1);
  });

  test("a shared bot can't use the owner's mailbox, even when it is the owner's own bot", async () => {
    const { connectors, alice, bob } = await connected(fakeTransport().factory);
    expect(
      connectors.emailFor(bob.user.id, {
        id: alice.bot.id,
        userId: alice.user.id,
      }),
    ).toMatchObject({
      error: expect.stringContaining("belongs to someone else"),
    });
    expect(
      connectors.emailFor(alice.user.id, {
        id: alice.bot.id,
        userId: alice.user.id,
      }),
    ).toHaveProperty("password", PASSWORD);
  });

  test("the tools are off until a bot enables them and belong to the owner's own bots", async () => {
    const { connectors, alice, bob, context } = await connected(
      fakeTransport().factory,
    );
    const tools = connectorTools({
      connectors,
      calendar: {
        events: async () => [],
      } satisfies CalendarReader,
      logger: createLogger({ level: "silent" }),
      transport: fakeTransport().factory,
      now: () => T0,
    });
    const search = tools.find((t) => t.def.spec.name === "email_search");
    expect(search?.offeredTo?.(alice.user.id, alice.bot)).toBe(true);
    expect(search?.offeredTo?.(bob.user.id, alice.bot)).toBe(false);
    expect(search?.offeredTo?.(bob.user.id, bob.bot)).toBe(false);
    // A run by another user on the owner's bot is refused by the tool itself.
    const result = await search?.run(
      { query: "invoice" },
      context(alice.bot, bob.user.id),
    );
    expect(result?.status).toBe("error");
  });

  test("a failed login leaves no connector and no vault item behind", async () => {
    const factory = fakeTransport({
      verify: () => {
        throw new EmailTransportError("auth", `bad auth for ${PASSWORD}`);
      },
    }).factory;
    const { connectors, alice, items } = setup(factory);
    await expect(
      connectors.connect(alice.user.id, {
        kind: "email",
        email: "alex@gmail.com",
        appPassword: PASSWORD,
      }),
    ).rejects.toThrow(/refused the app password/);
    expect(connectors.list(alice.user.id)).toEqual([]);
    expect(items.list(alice.user.id).filter((i) => i.type === "login")).toEqual(
      [],
    );
  });

  test("disconnecting forgets the connector and deletes its vault item", async () => {
    const { connectors, alice, items, connector } = await connected(
      fakeTransport().factory,
    );
    expect(
      items.list(alice.user.id).filter((i) => i.type === "login"),
    ).toHaveLength(1);
    expect(connectors.disconnect(alice.user.id, connector.id)).toBe(true);
    expect(connectors.list(alice.user.id)).toEqual([]);
    expect(items.list(alice.user.id).filter((i) => i.type === "login")).toEqual(
      [],
    );
  });
});

describe("CN-04a: the email tools", () => {
  async function toolsWith(
    transportOptions: Parameters<typeof fakeTransport>[0] = {},
  ) {
    const fake = fakeTransport(transportOptions);
    const calendarEvents: CalendarEvent[] = [
      {
        title: "Dentist",
        start: "2026-11-14T09:00:00.000Z",
        end: "2026-11-14T10:00:00.000Z",
        allDay: false,
        description: "Bring the card",
      },
    ];
    const calendar: CalendarReader = {
      events: async () => calendarEvents,
    };
    const h = await connected(fake.factory, calendar);
    await h.connectors.connect(h.alice.user.id, {
      kind: "calendar",
      url: "https://calendar.example/secret.ics",
      name: "Family calendar",
    });
    const tools = connectorTools({
      connectors: h.connectors,
      calendar,
      logger: createLogger({ level: "silent" }),
      transport: fake.factory,
      now: () => T0,
    });
    const byName = (name: string) => {
      const tool = tools.find((t) => t.def.spec.name === name);
      if (!tool) throw new Error(`no tool ${name}`);
      return tool;
    };
    return { ...h, fake, byName, ctx: h.context(h.alice.bot) };
  }

  test("email_search returns untrusted summaries and taints the run", async () => {
    const { byName, ctx, fake } = await toolsWith();
    const tool = byName("email_search");
    expect(tool.taints).not.toBe(false);
    expect(tool.source).toBe("email");
    const result = await tool.run({ query: "invoice", limit: 5 }, ctx);
    expect(result.status).toBe("ok");
    expect(fake.calls.search).toEqual(["invoice"]);
    expect(result.output).toContain("billing@acme.test");
    expect(result.output).toContain("Invoice");
  });

  test("email_read turns a body into text and lists attachments, never rendering HTML", async () => {
    const { byName, ctx } = await toolsWith({
      body: "Plain text only.",
      attachments: [
        {
          bytes: new Uint8Array([137, 80, 78, 71]),
          mediaType: "image/png",
          name: "logo.png",
        },
      ],
    });
    const result = await byName("email_read").run({ id: "42" }, ctx);
    expect(result.status).toBe("ok");
    expect(result.output).toContain("Plain text only.");
    expect(result.output).toContain("logo.png");
    expect(result.output).not.toContain("<script");
    expect(result.output).not.toContain("<img");
  });

  test("an HTML-only body becomes text, so no document element reaches the UI", () => {
    const text = emailBodyText({
      html: '<p>Hello</p><script>alert(1)</script><img src="x" onerror="alert(2)">',
    });
    expect(text).toContain("Hello");
    expect(text).not.toContain("<script");
    expect(text).not.toContain("<img");
    expect(text).not.toContain("<p>");
  });

  test("the write tools are write risk, so they ask by default; reads are read risk", async () => {
    const { byName } = await toolsWith();
    for (const name of [
      "email_send",
      "email_reply",
      "email_draft",
      "email_mark",
    ]) {
      expect(byName(name).def.spec.risk).toBe("write");
    }
    for (const name of ["email_search", "email_read", "calendar_events"]) {
      expect(byName(name).def.spec.risk).toBe("read");
    }
  });

  test("email_send sends only what it was given and never echoes the body", async () => {
    const { byName, ctx, fake } = await toolsWith();
    const result = await byName("email_send").run(
      {
        to: "friend@example.com",
        subject: "Hello",
        body: "The secret plan",
      },
      ctx,
    );
    expect(result.status).toBe("ok");
    expect(fake.calls.send).toEqual([
      { to: "friend@example.com", subject: "Hello" },
    ]);
    expect(result.output).not.toContain("secret plan");
  });

  test("email_reply sets In-Reply-To and References from the message it reads", async () => {
    const sent: { to: string; subject: string }[] = [];
    let replyHeaders: { inReplyTo?: string; references?: string } = {};
    const factory: EmailTransportFactory = (settings, password) => {
      const base = fakeTransport().factory(settings, password);
      return {
        ...base,
        async send(mail) {
          sent.push({ to: mail.to, subject: mail.subject });
          replyHeaders = {
            ...(mail.inReplyTo ? { inReplyTo: mail.inReplyTo } : {}),
            ...(mail.references ? { references: mail.references } : {}),
          };
        },
      };
    };
    const h = await connected(factory);
    const tools = connectorTools({
      connectors: h.connectors,
      calendar: { events: async () => [] },
      logger: createLogger({ level: "silent" }),
      transport: factory,
      now: () => T0,
    });
    const tool = tools.find((t) => t.def.spec.name === "email_reply");
    const result = await tool?.run(
      { id: "42", body: "Thanks" },
      h.context(h.alice.bot),
    );
    expect(result?.status).toBe("ok");
    expect(sent).toEqual([
      { to: "Acme <billing@acme.test>", subject: "Re: Invoice" },
    ]);
    expect(replyHeaders.inReplyTo).toBe("<m1@acme.test>");
    expect(replyHeaders.references).toBe("<thread@acme.test> <m1@acme.test>");
  });

  test("calendar_events reads the feed and filters by text", async () => {
    const { byName, ctx } = await toolsWith();
    const result = await byName("calendar_events").run(
      {
        from: "2026-11-14",
        to: "2026-11-15",
        query: "dentist",
      },
      ctx,
    );
    expect(result.status).toBe("ok");
    expect(result.output).toContain("Dentist");
    expect(result.output).toContain("Bring the card");
  });
});

describe("CN-04a: an inference failure asks for servers", () => {
  test("the Hub says which fields it needs instead of guessing", async () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const logger = createLogger({ level: "silent" });
    const stream = createEventStream({
      storage,
      logger,
      now: () => T0,
      onEvents: () => {},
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
      now: () => T0,
    });
    const quarantine = createQuarantine({
      db: storage.db,
      vault,
      stream,
      logger,
      now: () => T0,
    });
    const items = createVaultItems({
      db: storage.db,
      vault,
      stream,
      audit: storage.audit,
      quarantine,
      logger,
      now: () => T0,
    });
    const connectors: Connectors = createConnectors({
      db: storage.db,
      items,
      logger,
      now: () => T0,
      transport: fakeTransport().factory,
      lookup: publicLookup,
      fetch: async () => new Response("", { status: 404 }),
      mx: async () => [],
    });
    await expect(
      connectors.connect(alice.user.id, {
        kind: "email",
        email: "sarel@unknown-made-up.test",
        appPassword: PASSWORD,
      }),
    ).rejects.toMatchObject({ data: { needsAdvanced: true } });
  });
});
