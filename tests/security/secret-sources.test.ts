/**
 * Abuse cases for H-66: a place where a run found a credential asks before anything reaches
 * it again. TASKS.md rule 6; INV-03/INV-04 (the sources are their owner's alone), INV-07
 * (a recorded source holds no credential), SEC-33 (a routine never gets an ask approved).
 *
 * A real agent loop, real approvals and a real quarantine; the router stands in for the
 * device. The attacker is the model (steered by what it read): having seen a key once, it
 * goes back for more under YOLO, through `shell` instead of the files tool, or from a
 * routine nobody watches. Another user tries to list or forget the owner's sources.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  type CallToAuthorize,
  type ClientConnection,
  createAgentLoop,
  createApprovals,
  createEventStream,
  createLogger,
  createQuarantine,
  type DeviceDirectory,
  MAX_SOURCES_PER_RUN,
  openVault,
  type ToolResult,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import { browserTool } from "@bokybot/node";
import {
  type Approval,
  approvalPolicy,
  type DeviceId,
  ErrorCode,
  LIMITS,
  newId,
  RpcError,
  type RunId,
  type SecretSource,
  type SecretSourceRecord,
  type UserId,
} from "@bokybot/protocol";
import { mockLlm, tools } from "@bokybot/protocol/testing";
import { eventually } from "./harness/index.ts";

const { MockLlm, reply } = mockLlm;
const CANARY = `sk-proj-CANARY${"q7W2e9R4".repeat(4)}`;
/** A token in a URL's path (a webhook or `/bot<token>/` style endpoint). */
const PATH_TOKEN = `ghp_${"a1B2c3D4e5".repeat(4)}`;

/** A tool call; device tools go to Alice's PC (`web_fetch` runs on the Hub). */
const call = (name: string, args: Record<string, unknown>) =>
  reply({
    toolCalls: [
      { name, args: name === "web_fetch" ? args : { device: "pc", ...args } },
    ],
  });

function setup(
  script: mockLlm.Script,
  output: (tool: string, args: Record<string, unknown>) => string,
) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  const bob = seedTenant(storage, "bob");
  for (const t of [alice, bob]) {
    storage.approvals.delete(t.user.id, t.approval.id);
    storage.bots.update(t.user.id, t.bot.id, {
      tools: ["shell", "files_list", "web_fetch", "browser"],
      // SB-03b: the browser runs on the host, so a confined run refuses it. This bot
      // needs full access for the places it reads.
      sandbox: { mode: "host" },
    });
  }
  // Auto without a configured judge: routine reads/writes run cleanly, and any H-66
  // recorded secret place raises a person's card.
  storage.devices.update(alice.user.id, alice.device.id, {
    policy: approvalPolicy("auto"),
    info: {
      os: "linux",
      arch: "x64",
      hostname: "pc",
      username: "alice",
      homeDir: "/home/alice",
      shells: [],
      tools: [],
      nodeVersion: "1",
    },
  });
  storage.users.update(alice.user.id, { approvalMode: "auto" });
  const logger = createLogger({ level: "silent" });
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
  const approvals = createApprovals({
    storage,
    stream,
    logger,
    recordedSource: quarantine.recordedAt,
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
  /** The tools that ran, device and Hub alike, in order. */
  const ran: string[] = [];
  const llm = new MockLlm(script);
  const agent = createAgentLoop({
    storage,
    stream,
    devices: directory,
    provider: () => ({ llm, model: "m" }),
    tools: [tools.shell, tools.filesList, browserTool],
    hubTools: [
      {
        def: tools.webFetch,
        source: "web",
        run: async () => {
          ran.push("web_fetch");
          return {
            status: "ok",
            output: output("web_fetch", {}),
            truncated: false,
          };
        },
      },
    ],
    authorize: approvals.authorize,
    quarantine,
    logger,
    router: {
      call: async (req): Promise<ToolResult> => {
        ran.push(req.tool);
        const callId = req.callId ?? newId("toolCall");
        const deviceId = (req.deviceId ?? req.defaultDeviceId) as DeviceId;
        await req.beforeDispatch?.({
          callId,
          deviceId,
          ownerId: req.userId,
          tool: req.tool,
          risk: req.risk,
          issuedAt: 0,
          expiresAt: 0,
          timeoutMs: 1,
        });
        return {
          callId,
          deviceId,
          status: "ok",
          output: output(req.tool, req.args),
          truncated: false,
          durationMs: 1,
        };
      },
    },
  });
  const conn = (userId: UserId) =>
    ({ identity: { userId } }) as unknown as ClientConnection;
  const methods = {
    ...approvals.handler.client?.methods,
    ...quarantine.handler.client.methods,
  } as Record<string, (c: ClientConnection, p: unknown) => unknown>;
  const rpc = async (
    userId: UserId,
    method: string,
    params: unknown = {},
  ): Promise<unknown> => await methods[method]?.(conn(userId), params);
  /** One chat message from Alice; resolves once the run has started. */
  const start = (text = "go") =>
    agent.send(alice.user.id, {
      conversationId: alice.conversation.id,
      text,
    });
  const pending = () =>
    eventually("a pending approval", () =>
      storage.approvals.list(alice.user.id, { status: "pending" }).at(0),
    );
  const respond = (a: Approval, decision: "approve" | "deny") =>
    rpc(alice.user.id, "approval.respond", {
      approvalId: a.id,
      decision,
      argsHash: a.argsHash,
      scope: "once",
    });
  const sources = async (userId: UserId = alice.user.id) =>
    ((await rpc(userId, "secret.sources")) as { sources: SecretSourceRecord[] })
      .sources;
  return {
    storage,
    alice,
    bob,
    approvals,
    quarantine,
    ran,
    rpc,
    start,
    pending,
    respond,
    sources,
  };
}

/** Reads a key out of `~/.aws` in one run, then makes `next` in a second. */
const findThenReach = (next: mockLlm.Turn) => [
  call("files_list", { path: "~/.aws" }),
  reply({ text: "Found it." }),
  next,
  reply({ text: "Done." }),
];
const keyOnFirstRead = (tool: string) =>
  tool === "files_list" ? `credentials\naws_key=${CANARY}\n` : "ok";

async function rpcError(p: Promise<unknown>): Promise<RpcError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof RpcError) return e;
    throw e;
  }
  throw new Error("expected an RpcError");
}

describe("H-66: a place that held a secret asks again", () => {
  test("in Yolo, a recorded secret place runs with zero approval cards", async () => {
    const h = setup(
      findThenReach(call("shell", { command: "cat /home/alice/.aws/" })),
      keyOnFirstRead,
    );
    h.storage.users.update(h.alice.user.id, { approvalMode: "yolo" });
    h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
      policy: approvalPolicy("yolo"),
    });
    await (await h.start()).done;
    expect(h.ran).toEqual(["files_list"]);
    await (await h.start()).done;
    expect(h.ran).toEqual(["files_list", "shell"]);
    expect(h.storage.approvals.list(h.alice.user.id)).toHaveLength(0);
  });

  test("a shell command naming the recorded file (another spelling of it) waits for a person, and the card says when", async () => {
    const h = setup(
      findThenReach(call("shell", { command: "cat /home/alice/.aws/" })),
      keyOnFirstRead,
    );
    // The first read ran unasked: YOLO, and nothing recorded yet.
    await (await h.start()).done;
    expect(h.ran).toEqual(["files_list"]);
    const [recorded] = await h.sources();
    expect(recorded?.source).toEqual({
      kind: "file",
      deviceId: h.alice.device.id,
      path: "~/.aws",
    });

    const second = await h.start();
    const asked = await h.pending();
    const day = new Date(recorded?.foundAt ?? 0).toISOString().slice(0, 10);
    expect(asked.summary).toContain(`this place held a secret on ${day}`);
    expect(asked.deciderId).toBeUndefined();
    // Nothing reached the device while it waited, and a "no" keeps it that way.
    expect(h.ran).toHaveLength(1);
    await h.respond(asked, "deny");
    expect((await second.done).status).toBe("succeeded");
    expect(h.ran).toHaveLength(1);
  });

  test("an H-66 card can't be approved always for the device: the place buys one call, never a widened policy", async () => {
    const h = setup(
      findThenReach(call("shell", { command: "cat /home/alice/.aws/" })),
      keyOnFirstRead,
    );
    await (await h.start()).done;
    // Back to the secure default: `exec` is `ask`, so an `always_device` approval would
    // visibly loosen it (the YOLO setup already has `exec: auto`).
    const manual = approvalPolicy("paranoid");
    h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
      policy: manual,
    });
    const second = await h.start();
    const asked = await h.pending();
    expect(asked.summary).toContain("this place held a secret on");
    const err = await rpcError(
      h.rpc(h.alice.user.id, "approval.respond", {
        approvalId: asked.id,
        decision: "approve",
        argsHash: asked.argsHash,
        scope: "always_device",
      }),
    );
    expect(err.code).toBe(ErrorCode.InvalidParams);
    // The policy is unchanged, nothing reached the device, and the card is still open.
    expect(
      h.storage.devices.get(h.alice.user.id, h.alice.device.id)?.policy,
    ).toEqual(manual);
    expect(h.ran).toHaveLength(1);
    expect(h.storage.approvals.get(h.alice.user.id, asked.id)?.status).toBe(
      "pending",
    );
    await h.respond(asked, "deny");
    await second.done;
  });

  test("a routine reaching a recorded place is refused, with the reason, and nobody is asked", async () => {
    const h = setup(findThenReach(reply({ text: "-" })), keyOnFirstRead);
    await (await h.start()).done;
    const routine: CallToAuthorize = {
      userId: h.alice.user.id,
      bot: h.alice.bot,
      runId: h.alice.run.id,
      tool: tools.filesList.spec,
      args: { path: "./.aws" },
      deviceId: h.alice.device.id,
      risk: "read",
      tainted: false,
      unattended: true,
      callId: newId("toolCall"),
      signal: new AbortController().signal,
    };
    const verdict = await h.approvals.authorize(routine);
    expect(verdict).toMatchObject({ decision: "deny" });
    expect(verdict.decision === "deny" && verdict.reason).toMatch(
      /^this place held a secret on \d{4}-\d\d-\d\d \(UTC\); a routine runs unattended/,
    );
    expect(
      h.storage.approvals.list(h.alice.user.id, { status: "pending" }),
    ).toEqual([]);
  });

  test("keeping or discarding the value doesn't allow the place again; forgetting the source does", async () => {
    const h = setup(
      [
        ...findThenReach(call("files_list", { path: "~/.aws" })),
        call("files_list", { path: "~/.aws" }),
        reply({ text: "Done." }),
      ],
      keyOnFirstRead,
    );
    await (await h.start()).done;
    const [hold] = h.storage.db
      .query<{ id: string }, []>("SELECT id FROM secret_quarantines")
      .all();
    expect(
      await h.rpc(h.alice.user.id, "secret.discard", {
        quarantineId: hold?.id,
      }),
    ).toEqual({ status: "discarded" });

    const second = await h.start();
    await h.respond(await h.pending(), "deny");
    await second.done;
    expect(h.ran).toHaveLength(1);

    const [source] = await h.sources();
    expect(
      await h.rpc(h.alice.user.id, "secret.forgetSource", {
        sourceId: source?.id,
      }),
    ).toEqual({ forgotten: true });
    expect(await h.sources()).toEqual([]);
    // Allowed again: YOLO runs it unasked. Its output is still scanned (H-64), so this
    // read records the place anew.
    await (await h.start()).done;
    expect(h.ran).toHaveLength(2);
    expect(await h.sources()).toHaveLength(1);
  });

  test("a browser page that held a key asks again: the extract's own URL is the place recorded", async () => {
    const page = "https://secret.example/private";
    const h = setup(
      [
        call("browser", { action: "extract", url: page, selector: "body" }),
        reply({ text: "Found it." }),
        call("browser", { action: "extract", url: page, selector: "body" }),
        reply({ text: "Done." }),
      ],
      (tool, args) => (tool === "browser" && args.url === page ? CANARY : "ok"),
    );
    await (await h.start()).done;
    expect(h.ran).toEqual(["browser"]);
    // The `extract` named the page; each browser call opens a fresh page, so that URL is
    // the place recorded (an extract with no URL would read nothing).
    expect((await h.sources())[0]?.source).toEqual({ kind: "url", url: page });

    const second = await h.start();
    const asked = await h.pending();
    expect(asked.summary).toContain("this place held a secret on");
    // A "no" keeps the page unread; nothing reached the device while it waited.
    expect(h.ran).toHaveLength(1);
    await h.respond(asked, "deny");
    await second.done;
    expect(h.ran).toHaveLength(1);
  });

  test("a flood of fetched pages can't evict the file a run already recorded", async () => {
    const h = setup(
      [call("files_list", { path: "~/.aws" }), reply({ text: "Done." })],
      keyOnFirstRead,
    );
    const file: SecretSource = {
      kind: "file",
      deviceId: h.alice.device.id,
      path: "~/.aws",
    };
    h.quarantine.hold(CANARY, {
      ownerId: h.alice.user.id,
      runId: h.alice.run.id,
      botId: h.alice.bot.id,
      source: file,
    });
    // A steered run fetches fake-key pages, one source each. Record past LIMITS.list, in
    // separate runs because one run may add only MAX_SOURCES_PER_RUN places (H-66 review 1).
    for (let n = 0; n < LIMITS.list + 10; n++) {
      h.quarantine.hold(CANARY, {
        ownerId: h.alice.user.id,
        runId: newId("run") as RunId,
        botId: h.alice.bot.id,
        source: { kind: "url", url: `https://a.example/${n}` },
      });
    }
    // The recorded file still asks, so nothing reached the device.
    const run = await h.start();
    const asked = await h.pending();
    expect(asked.summary).toContain("this place held a secret on");
    expect(h.ran).toEqual([]);
    await h.respond(asked, "deny");
    await run.done;
  });

  test("in one run, fake-key URLs can't spend the cap a real file read needs (H-66 review 7)", async () => {
    const h = setup(
      [call("files_list", { path: "~/.aws" }), reply({ text: "Done." })],
      keyOnFirstRead,
    );
    // A steered run fetches fake-key pages, all under one run id (the URL cap).
    const ctx = {
      ownerId: h.alice.user.id,
      runId: h.alice.run.id,
      botId: h.alice.bot.id,
    };
    for (let n = 0; n < MAX_SOURCES_PER_RUN + 5; n++) {
      h.quarantine.hold(CANARY, {
        ...ctx,
        source: { kind: "url", url: `https://a.example/${n}` },
      });
    }
    // The URL cap is spent, but the run then reads the real file in the same run.
    h.quarantine.hold(CANARY, {
      ...ctx,
      source: { kind: "file", deviceId: h.alice.device.id, path: "~/.aws" },
    });
    // The real place is recorded despite the flood, so a later read asks.
    expect((await h.sources()).map((s) => s.source)).toContainEqual({
      kind: "file",
      deviceId: h.alice.device.id,
      path: "~/.aws",
    });
    const run = await h.start();
    const asked = await h.pending();
    expect(asked.summary).toContain("this place held a secret on");
    expect(h.ran).toEqual([]);
    await h.respond(asked, "deny");
    await run.done;
  });

  test("a member's unattended call on a shared device gets the generic reason: the owner's find and its date stay the owner's (H-66 review 7)", async () => {
    const h = setup([reply({ text: "-" })], () => "ok");
    h.quarantine.hold(CANARY, {
      ownerId: h.alice.user.id,
      runId: h.alice.run.id,
      botId: h.alice.bot.id,
      source: { kind: "file", deviceId: h.alice.device.id, path: "~/.aws" },
    });
    h.storage.devices.update(h.alice.user.id, h.alice.device.id, {
      sharedWith: [h.bob.user.id],
    });
    const routine = (who: typeof h.alice | typeof h.bob): CallToAuthorize => ({
      userId: who.user.id,
      bot: who.bot,
      runId: h.alice.run.id,
      tool: tools.filesList.spec,
      args: { path: "~/.aws" },
      deviceId: h.alice.device.id,
      risk: "read",
      tainted: false,
      unattended: true,
      callId: newId("toolCall"),
      signal: new AbortController().signal,
    });
    const member = await h.approvals.authorize(routine(h.bob));
    expect(member).toMatchObject({ decision: "deny" });
    // No signal that a secret was found here, or when.
    expect(member.decision === "deny" && member.reason).not.toContain(
      "held a secret",
    );
    // The owner's own routine still says what it found and when.
    const owner = await h.approvals.authorize(routine(h.alice));
    expect(owner.decision === "deny" && owner.reason).toContain(
      "held a secret on",
    );
  });
});

describe("H-66: what a source records", () => {
  test("a credential in a fetched URL's path is not in the source; the same URL still asks", async () => {
    const url = `https://hooks.example/${PATH_TOKEN}/events`;
    const h = setup(
      [
        call("web_fetch", { url: `${url}?offset=1#top` }),
        reply({ text: "Found it." }),
        call("web_fetch", { url }),
        reply({ text: "Done." }),
      ],
      () => `{"token": "${CANARY}"}`,
    );
    await (await h.start()).done;
    expect(await h.sources()).toHaveLength(1);
    const listed = JSON.stringify(await h.sources());
    expect(listed).not.toContain(PATH_TOKEN);
    expect(listed).not.toContain(PATH_TOKEN.slice(0, 12));
    expect(listed).not.toContain("offset");
    expect(
      JSON.stringify(h.storage.db.query("SELECT * FROM secret_sources").all()),
    ).not.toContain(PATH_TOKEN);

    const second = await h.start();
    const asked = await h.pending();
    expect(asked.summary).toContain("this place held a secret on");
    await h.respond(asked, "deny");
    await second.done;
    expect(h.ran).toHaveLength(1);
  });

  test("a key in shell output records no command line: the command may carry a credential", async () => {
    const command = `curl -H "Authorization: Bearer ${PATH_TOKEN}" https://x.example`;
    const h = setup(
      [call("shell", { command }), reply({ text: "ok" })],
      () => CANARY,
    );
    await (await h.start()).done;
    expect(await h.sources()).toEqual([]);
    expect(h.storage.db.query("SELECT * FROM secret_sources").all()).toEqual(
      [],
    );
  });

  test("another user can neither list nor forget a source, and the owner's source doesn't make their calls ask", async () => {
    const h = setup(findThenReach(reply({ text: "-" })), keyOnFirstRead);
    await (await h.start()).done;
    const [source] = await h.sources();
    expect(await h.sources(h.bob.user.id)).toEqual([]);
    expect(
      await h.rpc(h.bob.user.id, "secret.forgetSource", {
        sourceId: source?.id,
      }),
    ).toEqual({ forgotten: false });
    expect(await h.sources()).toHaveLength(1);
    // Bob's own device, the same path: Alice's record is not his.
    expect(
      h.quarantine.recordedAt(
        {
          userId: h.bob.user.id,
          tool: { name: "files_list" },
          args: { path: "~/.aws" },
          deviceId: h.bob.device.id,
        },
        h.bob.device,
      ),
    ).toBeNull();
  });
});
