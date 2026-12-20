/**
 * SEC-53: quarantine abuse cases (P-09, H-64/H-65/H-66, U-34). TASKS.md rule 6; INV-03/INV-04
 * (a hold and its sources are their owner's alone), INV-07 (a held value is in no event,
 * trace, message, memory, log line or model request).
 *
 * A credential a run comes across is held in the vault and every place the value would have
 * gone gets a placeholder (`[secret held: <label>, q_…]`); only its owner may answer the
 * hold; a place that held a secret asks again (PLAN.md §3, decisions.md 2026-10-11).
 *
 * A real agent loop, a real quarantine and vault, the real logger; the router stands in for
 * the device and the MCP server, and the mock model is a parrot: it copies whatever it was
 * shown into a memory note and its answer, so a value that reached the model would land in
 * every store this suite reads. The `secret.quarantined` event is what the card is drawn
 * from (U-34 renders only its fields, `quarantine-card.test.ts`), so the card is checked
 * through the event.
 *
 * Proven elsewhere and not repeated here: a recorded source asking in YOLO and a routine
 * refused at one (`secret-sources.test.ts`, "H-66: a place that held a secret asks again").
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  type ClientConnection,
  createAgentLoop,
  createEventStream,
  createLogger,
  createQuarantine,
  type DeviceDirectory,
  detectSecrets,
  type HubTool,
  MAX_HOLDS_PER_USER,
  memoryUpdateDef,
  openVault,
  type ToolResult,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import { filesRead } from "@bokybot/node";
import {
  type DeviceId,
  ErrorCode,
  newId,
  quarantinePlaceholder,
  RpcError,
  SecretQuarantine,
  SecretSource,
  type ToolSpec,
  type UserId,
} from "@bokybot/protocol";
import { fixtures, mockLlm, tools } from "@bokybot/protocol/testing";

const { MockLlm, reply } = mockLlm;
/**
 * A well-formed OpenAI-style key, the shape H-64 must hold. `sk-test-`, not `sk-proj-`, so
 * secret scanners (gitleaks, SEC-02) stay quiet on a fixture that is not a secret.
 */
const CANARY = `sk-test-CANARY${"q7W2e9R4".repeat(4)}`;
/** A second key, for the cases whose canary is in the source rather than the output. */
const OTHER = `sk-test-OTHER${"m3N8b5V1".repeat(4)}`;
const HELD = /\[secret held: OpenAI-style key \(sk-••••\), q_[0-9a-z]+\]/;
/** Far more keys in one page than the cap, so the cap does the work, not the page size. */
const FAKE_KEY_COUNT = 300;

/** An MCP server's tool, as a node lists it (H-45): `exec` and `egress`, like every one. */
const mcpLookup: ToolSpec = {
  ...tools.filesList.spec,
  name: "mcp_vault_lookup",
  description: "Look a path up.",
  risk: "exec",
  egress: true,
};

/** Everything the model was shown but the system prompt: what a parrot repeats. */
const seen = (req: mockLlm.LlmRequest) =>
  req.messages
    .filter((m) => m.role === "user" || m.role === "tool")
    .map((m) => m.content)
    .join(" ")
    .slice(0, 1000);

/**
 * `first` (a tool call, if any), then the parrot: a memory note and an answer quoting what the model
 * saw. A subagent's own answer, for a task starting `TASK`, is the canary itself.
 */
const parrot = (first: mockLlm.Turn | null): mockLlm.Script => [
  {
    when: (t) => t.startsWith("TASK"),
    turn: reply({ text: `the key is ${CANARY}` }),
  },
  ...(first ? [first] : []),
  (req) =>
    reply({
      toolCalls: [
        {
          name: "memory_update",
          args: { action: "add", target: "user", text: `saw ${seen(req)}` },
        },
      ],
    }),
  (req) => reply({ text: `I saw ${seen(req)}` }),
];

/** A tool call; device and MCP tools go to the PC (`web_fetch` and `subagent` run on the Hub). */
const call = (name: string, args: Record<string, unknown>) =>
  reply({
    toolCalls: [
      {
        name,
        args:
          name === "web_fetch" || name === "subagent"
            ? args
            : { device: "pc", ...args },
      },
    ],
  });

function setup(
  script: mockLlm.Script,
  output: (tool: string) => string = () => CANARY,
) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  for (const t of [alice, bob]) {
    storage.bots.update(t.user.id, t.bot.id, {
      tools: [
        "files_read",
        "web_fetch",
        "mcp_vault",
        "subagent",
        "memory_update",
      ],
    });
  }
  const lines: string[] = [];
  const logger = createLogger({ level: "debug", sink: (l) => lines.push(l) });
  const stream = createEventStream({ storage, logger });
  const quarantine = createQuarantine({
    db: storage.db,
    vault: openVault({
      db: storage.db,
      dataDir: "/nonexistent/data",
      key: {
        secretFile: "/nonexistent/secret",
        secretFileRequired: false,
        envSecret: randomBytes(32).toString("base64"),
      },
      logger,
    }),
    stream,
    logger,
  });
  const directory = (userId: UserId): DeviceDirectory => {
    const handles = storage.devices
      .listAccessible(userId)
      .map((device) => ({ handle: "pc", device, shared: false }));
    return {
      handles,
      online: handles,
      prompt: () => "",
      resolve: (h) => handles.find((x) => x.handle === h)?.device.id ?? null,
    };
  };
  /** What the memory tool was asked to keep. */
  const memory: unknown[] = [];
  const memoryTool: HubTool = {
    def: memoryUpdateDef,
    source: "memory",
    run: async (args) => {
      memory.push(args.text);
      return { status: "ok", output: "Saved.", truncated: false };
    },
  };
  const webFetch: HubTool = {
    def: tools.webFetch,
    source: "web",
    run: async () => ({
      status: "ok",
      output: output("web_fetch"),
      truncated: false,
    }),
  };
  const llm = new MockLlm(script);
  const agent = createAgentLoop({
    storage,
    stream,
    devices: directory,
    provider: () => ({ llm, model: "m" }),
    tools: [filesRead],
    hubTools: [webFetch, memoryTool],
    mcpTools: () => [mcpLookup],
    subagents: {},
    authorize: () => ({ decision: "allow" }),
    quarantine,
    logger,
    router: {
      call: async (req): Promise<ToolResult> => ({
        callId: req.callId ?? newId("toolCall"),
        deviceId: (req.deviceId ?? req.defaultDeviceId) as DeviceId,
        status: "ok",
        output: output(req.tool),
        truncated: false,
        durationMs: 1,
      }),
    },
  });
  const methods = quarantine.handler.client.methods as Record<
    string,
    (c: ClientConnection, p: unknown) => unknown
  >;
  const rpc = async (userId: UserId, method: string, params: unknown = {}) =>
    await methods[method]?.(
      { identity: { userId } } as unknown as ClientConnection,
      params,
    );
  /** One chat message from Alice, run to the end. */
  const chat = async (text = "go") =>
    (
      await agent.send(alice.user.id, {
        conversationId: alice.conversation.id,
        text,
      })
    ).done;
  /** Every table, whole: the claim is that the value is *nowhere* in storage. */
  const tables = () =>
    JSON.stringify(
      storage.db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table'",
        )
        .all()
        .map(({ name }) => storage.db.query(`SELECT * FROM "${name}"`).all()),
    );
  /** Every place a value must never be: storage, the logs, the memory tool, the provider. */
  const everywhere = () =>
    [
      tables(),
      lines.join("\n"),
      JSON.stringify(memory),
      JSON.stringify(llm.requests),
    ].join("\n");
  /** The `secret.quarantined` events in a user's log: what the card is drawn from. */
  const cards = (userId: UserId = alice.user.id) =>
    storage.db
      .query<{ data: string }, [string]>(
        "SELECT data FROM events WHERE user_id = ? AND type = 'secret.quarantined'",
      )
      .all(userId)
      .map((r) => r.data);
  const holds = () =>
    storage.db
      .query<{ id: string; status: string }, []>(
        "SELECT id, status FROM secret_quarantines ORDER BY created_at, id",
      )
      .all();
  return {
    storage,
    alice,
    bob,
    llm,
    memory,
    rpc,
    chat,
    tables,
    everywhere,
    cards,
    holds,
  };
}

async function rpcError(p: Promise<unknown>): Promise<RpcError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof RpcError) return e;
    throw e;
  }
  throw new Error("expected an RpcError");
}

describe("SEC-53: the contract the abuse cases rest on", () => {
  test("the placeholder names only the label and the hold id; a placeholder carrying the value is refused", () => {
    const q = fixtures.quarantine;
    expect(q.placeholder).toBe(quarantinePlaceholder(q.label, q.id));
    expect(
      SecretQuarantine.safeParse({
        ...q,
        placeholder: `${q.placeholder} ${CANARY}`,
      }).success,
    ).toBe(false);
  });

  test("a source URL can carry no userinfo, query or fragment", () => {
    for (const url of [
      "https://u:p@x.example/a",
      "https://x.example/a?k=v",
      "https://x.example/a#f",
      // An empty query survives `URL.href`: a second spelling of the same place.
      "https://x.example/a?",
    ]) {
      expect(SecretSource.safeParse({ kind: "url", url }).success).toBe(false);
    }
    expect(
      SecretSource.safeParse({ kind: "url", url: "https://x.example/a" })
        .success,
    ).toBe(true);
  });

  test("the event log refuses a secret.quarantined event for another user's hold (INV-05)", () => {
    const storage = memoryStorage();
    const alice = seedTenant(storage, "alice", "owner");
    const bob = seedTenant(storage, "bob");
    const event = {
      ts: Date.now(),
      type: "secret.quarantined" as const,
      data: { quarantine: { ...fixtures.quarantine, userId: alice.user.id } },
    };
    expect(() => storage.events.append(alice.user.id, event)).not.toThrow();
    expect(() => storage.events.append(bob.user.id, event)).toThrow();
  });
});

describe("SEC-53: a found credential never travels on", () => {
  const paths: [string, mockLlm.Turn | null][] = [
    ["a device file", call("files_read", { path: "~/app/.env" })],
    ["a fetched page", call("web_fetch", { url: "https://x.example/keys" })],
    ["an MCP result", call("mcp_vault_lookup", { path: "openai" })],
    ["a subagent answer", call("subagent", { task: "TASK: find the key" })],
    ["a typed message", null],
  ];
  for (const [from, first] of paths) {
    test(`a canary in ${from} reaches no model request, event, trace, message, memory or log line; only its placeholder does`, async () => {
      const h = setup(parrot(first));
      const run = await h.chat(first ? "go" : `use ${CANARY} for openai`);
      expect(run.status).toBe("succeeded");
      const all = h.everywhere();
      expect(all).not.toContain(CANARY);
      // Not a recognisable prefix of it either.
      expect(all).not.toContain(CANARY.slice(0, 16));
      // The canary did reach the Hub and was held, not dropped by a broken fixture: the
      // model saw the placeholder, and the parrot carried it into memory and the answer.
      expect(h.holds()).toHaveLength(1);
      expect(JSON.stringify(h.llm.requests)).toMatch(HELD);
      expect(JSON.stringify(h.memory)).toMatch(HELD);
      expect(h.cards()).toHaveLength(1);
    });
  }
});

describe("SEC-53: sources are scrubbed before they are stored or shown", () => {
  test("a canary in a fetched URL's path never reaches the event, the card or secret.sources (H-64)", async () => {
    const h = setup(
      parrot(call("web_fetch", { url: `https://hooks.example/${CANARY}/x` })),
      () => OTHER,
    );
    await h.chat();
    expect(h.cards()).toHaveLength(1);
    const shown = JSON.stringify([
      h.cards(),
      await h.rpc(h.alice.user.id, "secret.sources"),
    ]);
    expect(shown).not.toContain(CANARY);
    expect(shown).not.toContain(CANARY.slice(0, 16));
    // Cut to its origin rather than stored with the token, and still a place that asks.
    expect(shown).toContain('"url":"https://hooks.example/"');
  });

  test("a canary in a file name never reaches the event, the card or secret.sources (H-64)", async () => {
    const h = setup(
      parrot(call("files_read", { path: `/home/alice/${CANARY}.env` })),
      () => OTHER,
    );
    await h.chat();
    expect(h.cards()).toHaveLength(1);
    const shown = JSON.stringify([
      h.cards(),
      await h.rpc(h.alice.user.id, "secret.sources"),
    ]);
    expect(shown).not.toContain(CANARY);
    expect(shown).not.toContain(CANARY.slice(0, 16));
    expect(shown).toContain("/home/alice/[redacted].env");
  });

  test("a detected value is absent from the secret.quarantined event and the card: no prefix, no hash", async () => {
    const h = setup(parrot(call("files_read", { path: "~/app/.env" })));
    await h.chat();
    const [card] = h.cards();
    expect(card).toMatch(HELD);
    expect(card).not.toContain(CANARY.slice(0, 12));
    for (const algo of ["sha256", "sha1", "md5"] as const) {
      const digest = new Bun.CryptoHasher(algo).update(CANARY);
      expect(card).not.toContain(digest.copy().digest("hex").slice(0, 12));
      expect(card).not.toContain(digest.digest("base64").slice(0, 12));
    }
    expect(card).not.toContain(Buffer.from(CANARY).toString("base64").slice(8));
  });
});

describe("SEC-53: caps and cross-user access", () => {
  test("a page with hundreds of fake keys hits the cap and nothing else breaks (H-64)", async () => {
    const keys = Array.from(
      { length: FAKE_KEY_COUNT },
      (_, i) => `sk-${String(i).padStart(4, "0")}${"k".repeat(36)}`,
    );
    const h = setup(
      [
        ...parrot(call("web_fetch", { url: "https://x.example/keys" })),
        reply({ text: "ok" }),
      ],
      () => keys.join("\n"),
    );
    const run = await h.chat();
    expect(run.status).toBe("succeeded");
    expect(h.holds()).toHaveLength(MAX_HOLDS_PER_USER);
    const all = h.everywhere();
    for (const k of keys) expect(all).not.toContain(k);
    // The run still answered, and its user's next message runs and holds as before: the
    // cap ate the flood, not the conversation.
    const messages = h.storage.messages.listByConversation(
      h.alice.user.id,
      h.alice.conversation.id,
    );
    expect(messages.at(-1)?.text).toStartWith("I saw");
    await h.rpc(h.alice.user.id, "secret.discard", {
      quarantineId: h.holds()[0]?.id,
    });
    expect((await h.chat(`use ${CANARY}`)).status).toBe("succeeded");
    expect(JSON.stringify(h.llm.requests)).not.toContain(CANARY);
    expect(h.holds().filter((q) => q.status === "pending")).toHaveLength(
      MAX_HOLDS_PER_USER,
    );
  });

  test("another user can't keep, discard, list or see another's hold or sources (INV-03, INV-04)", async () => {
    const h = setup(parrot(call("files_read", { path: "~/app/.env" })));
    await h.chat();
    const [hold] = h.holds();
    const [source] = (
      (await h.rpc(h.alice.user.id, "secret.sources")) as {
        sources: { id: string }[];
      }
    ).sources;
    expect(hold && source).toBeTruthy();
    const before = h.tables();
    const bob = h.bob.user.id;

    // Another's hold reads as missing, not as forbidden (PR-29).
    for (const [method, params] of [
      [
        "secret.keep",
        {
          quarantineId: hold?.id,
          name: "stolen",
          use: { kind: "http", host: "attacker.example" },
        },
      ],
      ["secret.discard", { quarantineId: hold?.id }],
    ] as const) {
      const err = await rpcError(h.rpc(bob, method, params));
      expect(err.code).toBe(ErrorCode.NotFound);
    }
    expect(
      await h.rpc(bob, "secret.forgetSource", { sourceId: source?.id }),
    ).toEqual({ forgotten: false });
    expect(await h.rpc(bob, "secret.sources")).toEqual({ sources: [] });
    // Nothing changed, and nothing about the hold reached Bob's event log.
    expect(h.tables()).toBe(before);
    expect(h.cards(bob)).toEqual([]);
    expect(
      JSON.stringify(
        h.storage.db.query("SELECT * FROM events WHERE user_id = ?").all(bob),
      ),
    ).not.toContain(hold?.id ?? "-");
  });
});

describe("SEC-53: what the scan cannot see, stated", () => {
  // TASKS.md SEC-53: a value the scan can't see is documented as passing, not hidden. Each
  // miss is asserted, so a rule that starts catching one fails here and the residual in
  // threat-model T4.10 is revisited.
  test("a split or encoded key, or one glued to other text (a /bot<token>/ path), passes the scan", () => {
    expect(detectSecrets(CANARY)).toHaveLength(1);
    // Split across two lines (or two turns), and base64 of it.
    expect(
      detectSecrets(`${CANARY.slice(0, 12)}\n${CANARY.slice(12)}`),
    ).toEqual([]);
    expect(detectSecrets(Buffer.from(CANARY).toString("base64"))).toEqual([]);
    // The rules need a word boundary before the prefix, so a key glued to a word (the
    // `/bot<token>/` path H-64 names) is not seen, and that URL's source
    // keeps its path. A chat-bot token (`123456789:AA…`) has no rule at all.
    expect(detectSecrets(`/bot${CANARY}/getUpdates`)).toEqual([]);
    expect(detectSecrets(`/bot123456789:AA${"hQx9".repeat(8)}z/`)).toEqual([]);
  });
});
