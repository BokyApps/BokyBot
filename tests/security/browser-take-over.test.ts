/**
 * RD-01 abuse cases: handing the bot's browser to its owner. TASKS.md rule 6.
 *
 * - Only the owner of the bot (and of the run) may take over: a member cannot start, drive,
 *   finish or even see another user's help (INV-04, no existence oracle).
 * - What the person types never appears in the trace, the Hub's log, the node's log, the
 *   audit log or the model's next context; only the page comes back.
 * - Frames stop when the viewer leaves, and the card stays for another watch.
 * - The input schema refuses out-of-range coordinates, unknown keys and oversized text
 *   before any CDP session sees them. The node refuses them too
 *   (`packages/node/src/browser/ask-person.test.ts`), and the bot's own calls on the page
 *   are paused while a person drives it (`packages/node/src/browser/driving.test.ts`).
 *
 * The Hub is the real assembled one, the node is real with a fake browser launcher, and the
 * model is the scripted mock. Expiry is covered in `packages/hub/src/browser/help.test.ts`
 * with an injected ten-second window; it cannot wait ten real minutes here.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  createLogger,
  ensureDefaultBot,
  startHub,
} from "@bokybot/hub";
import {
  enableAllFeatures,
  TEST_TOKEN,
  testConfig,
} from "@bokybot/hub/testing";
import {
  type BrowserContext,
  type BrowserLauncher,
  type BrowserPage,
  Node,
  registerBrowserTool,
  type TakeoverDriver,
} from "@bokybot/node";
import {
  type BrowserHelp,
  newId,
  type Run,
  TakeoverInput,
} from "@bokybot/protocol";
import { fixtures, mockLlm } from "@bokybot/protocol/testing";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function eventually<T>(read: () => T | undefined, ms = 8000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > until) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const CANARY = "hunter2-SECRET-rd01";

/** A page whose driver records what reached it and sends one frame when watched. */
class FakePage implements BrowserPage {
  readonly sent: unknown[] = [];
  starts = 0;
  stops = 0;
  readonly driver: TakeoverDriver;
  constructor() {
    this.driver = {
      start: async (_viewport, onFrame) => {
        this.starts++;
        onFrame({ data: PNG.toString("base64"), width: 390, height: 844 });
      },
      stop: async () => {
        this.stops++;
      },
      dispatch: async (event) => {
        this.sent.push(event);
      },
      close: async () => {},
    };
  }
  goto(): Promise<void> {
    return Promise.resolve();
  }
  click(): Promise<void> {
    return Promise.resolve();
  }
  fill(): Promise<void> {
    return Promise.resolve();
  }
  press(): Promise<void> {
    return Promise.resolve();
  }
  innerText(): Promise<string> {
    return Promise.resolve("Signed in as alice");
  }
  title(): Promise<string> {
    return Promise.resolve("Example");
  }
  url(): string {
    return "https://example.test/login";
  }
  screenshot(options: { path: string }): Promise<void> {
    writeFileSync(options.path, PNG);
    return Promise.resolve();
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
  takeover(): Promise<TakeoverDriver> {
    return Promise.resolve(this.driver);
  }
}

type Handler = (conn: unknown, params: unknown) => Promise<unknown>;

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "rd01-hub-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const hubLines: string[] = [];
  const hubLogger = createLogger({
    level: "debug",
    sink: (line: string) => hubLines.push(line),
  });
  const nodeLines: string[] = [];
  const nodeLogger = {
    debug: (m: string, f?: object) =>
      nodeLines.push(`${m} ${JSON.stringify(f ?? {})}`),
    info: (m: string, f?: object) =>
      nodeLines.push(`${m} ${JSON.stringify(f ?? {})}`),
    warn: (m: string, f?: object) =>
      nodeLines.push(`${m} ${JSON.stringify(f ?? {})}`),
    error: (m: string, f?: object) =>
      nodeLines.push(`${m} ${JSON.stringify(f ?? {})}`),
  };
  const llm = new mockLlm.MockLlm([
    {
      when: (t: string) => t === "log me in",
      turn: mockLlm.reply({
        toolCalls: [
          {
            name: "browser",
            args: {
              action: "ask_person",
              reason: "a CAPTCHA is in the way",
              url: "https://example.test/login",
              device: "pc",
            },
          },
        ],
      }),
    },
    {
      when: (t: string) => t === "log me in",
      turn: mockLlm.reply({ text: "All done." }),
    },
  ]);
  const config = testConfig({ dataDir: join(dir, "data") });
  const assembled = await assembleHub(config, {
    logger: hubLogger,
    model: { llm, model: "scripted" },
  });
  enableAllFeatures(assembled.storage);
  ensureDefaultBot(assembled.storage, BOOTSTRAP_USER_ID);
  const hub = await startHub(config, {
    logger: hubLogger,
    handler: assembled.handler,
  });
  cleanups.push(async () => {
    await hub.stop();
    await assembled.close();
  });
  const owner = BOOTSTRAP_USER_ID;
  const page = new FakePage();
  const context: BrowserContext = {
    newPage: async () => page,
    close: async () => {},
  };
  const launch: BrowserLauncher = async () => context;
  const node = new Node({
    hubUrl: hub.url.replace(/^http/, "ws"),
    token: TEST_TOKEN,
    logger: nodeLogger,
    deviceInfo: () => ({ ...fixtures.pcInfo, hostname: "pc" }),
  });
  registerBrowserTool(node, {
    launch,
    home: join(dir, "home"),
    profilesDir: join(dir, "profiles"),
  });
  node.start();
  cleanups.push(() => node.stop());
  await eventually(() => assembled.nodes.registry.list()[0]);

  const [bot] = assembled.storage.bots.list(owner);
  if (!bot) throw new Error("no default bot");
  assembled.storage.bots.update(owner, bot.id, {
    tools: [...bot.tools, "browser"],
    sandbox: { mode: "host" },
  });

  const ask = async (text: string): Promise<Run> =>
    (await assembled.agent.send(owner, { botId: bot.id, text })).done;

  /** One client connection, kept for a whole session: the Hub ties the viewer to it. */
  const connFor = (
    userId: string,
    notify?: { frames: unknown[]; ends: unknown[] },
  ) => ({
    identity: { role: "client", userId },
    notify: (m: string, p: unknown) => {
      if (m === "takeover.frame") notify?.frames.push(p);
      if (m === "takeover.ended") notify?.ends.push(p);
      return true;
    },
  });

  const call = async (
    userId: string,
    method: string,
    params: unknown,
    notify?: { frames: unknown[]; ends: unknown[] },
    existing?: ReturnType<typeof connFor>,
  ) => {
    const methods = assembled.handler.client?.methods as unknown as Record<
      string,
      Handler
    >;
    const handler = methods[method];
    if (!handler) throw new Error(`no method ${method}`);
    const conn = existing ?? connFor(userId, notify);
    try {
      return await handler(conn, params);
    } catch (e) {
      return e;
    }
  };

  const helpEvent = () =>
    assembled.storage.events
      .latest(owner, { limit: 200 })
      .find((e) => e.type === "browser.help");

  return {
    assembled,
    owner,
    bot,
    llm,
    page,
    ask,
    call,
    connFor,
    helpEvent,
    hubLines,
    nodeLines,
  };
}

async function openHelp(
  h: Awaited<ReturnType<typeof setup>>,
): Promise<BrowserHelp> {
  return eventually(() => {
    const e = h.helpEvent();
    return e?.type === "browser.help" ? e.data.help : undefined;
  });
}

test("only the bot's owner may take over, and frames follow one viewer at a time", async () => {
  const h = await setup();
  const done = h.ask("log me in");
  const help = await openHelp(h);
  expect(help).toMatchObject({
    status: "waiting",
    host: "example.test",
    reason: "a CAPTCHA is in the way",
    userId: h.owner,
  });
  // `ask_person` asks no approval of its own: the person is already being asked.
  expect(
    h.assembled.storage.approvals.list(h.owner, { status: "pending" }),
  ).toEqual([]);

  const member = h.assembled.storage.users.create({
    id: newId("user"),
    displayName: "bob",
    role: "member",
    createdAt: 1_791_000_000_000,
  });
  const stranger = await h.call(member.id, "takeover.start", {
    helpId: help.id,
    viewport: { width: 390, height: 844 },
  });
  expect(stranger).toMatchObject({ code: -32002 }); // NotFound, never an oracle

  const viewer = { frames: [] as unknown[], ends: [] as unknown[] };
  const ownerConn = h.connFor(h.owner, viewer);
  const started = await h.call(
    h.owner,
    "takeover.start",
    { helpId: help.id, viewport: { width: 390, height: 844 } },
    viewer,
    ownerConn,
  );
  expect((started as { help: BrowserHelp }).help.status).toBe("watching");
  await eventually(() => (viewer.frames.length > 0 ? true : undefined));

  // The page is driven: the node records exactly what the person sent, and nothing else.
  await h.call(
    h.owner,
    "takeover.input",
    { helpId: help.id, event: { kind: "text", text: CANARY } },
    viewer,
    ownerConn,
  );
  await eventually(() =>
    h.page.sent.some(
      (e) => (e as { kind?: string; text?: string }).text === CANARY,
    )
      ? true
      : undefined,
  );

  // Leaving stops the screencast; the card stays for the owner to come back.
  await h.call(
    h.owner,
    "takeover.leave",
    { helpId: help.id },
    viewer,
    ownerConn,
  );
  await eventually(() => (h.page.stops > 0 ? true : undefined));
  const afterLeave = h.assembled.storage.events
    .latest(h.owner, { limit: 200 })
    .find((e) => e.type === "browser.help");
  expect(
    afterLeave?.type === "browser.help" && afterLeave.data.help.status,
  ).toBe("waiting");

  const restarted = await h.call(
    h.owner,
    "takeover.start",
    { helpId: help.id, viewport: { width: 390, height: 844 } },
    viewer,
    ownerConn,
  );
  expect((restarted as { help: BrowserHelp }).help.status).toBe("watching");
  await h.call(
    h.owner,
    "takeover.finish",
    { helpId: help.id, outcome: "done" },
    viewer,
    ownerConn,
  );
  const run = await done;
  expect(run.status).toBe("succeeded");
  const result = h.assembled.storage.traceSteps
    .listForRun(h.owner, run.id)
    .find((s) => s.kind === "tool_result");
  expect(result?.kind === "tool_result" ? result.output : "").toContain(
    "The person finished; here is the page now:",
  );
  expect(result?.kind === "tool_result" ? result.output : "").toContain(
    "Signed in as alice",
  );
}, 30_000);

test("what the person types is in no trace, log, audit row or the model's next context", async () => {
  const h = await setup();
  const done = h.ask("log me in");
  const help = await openHelp(h);
  const viewer = { frames: [] as unknown[], ends: [] as unknown[] };
  const ownerConn = h.connFor(h.owner, viewer);
  await h.call(
    h.owner,
    "takeover.start",
    { helpId: help.id, viewport: { width: 390, height: 844 } },
    viewer,
    ownerConn,
  );
  await eventually(() => (viewer.frames.length > 0 ? true : undefined));
  for (const event of [
    { kind: "pointer", action: "click", x: 5_000, y: 5_000, button: "left" },
    { kind: "text", text: CANARY },
    { kind: "key", key: "Enter", modifiers: [] },
  ]) {
    await h.call(
      h.owner,
      "takeover.input",
      { helpId: help.id, event },
      viewer,
      ownerConn,
    );
  }
  await eventually(() =>
    h.page.sent.some(
      (e) => (e as { kind?: string; text?: string }).text === CANARY,
    )
      ? true
      : undefined,
  );
  await h.call(
    h.owner,
    "takeover.finish",
    { helpId: help.id, outcome: "done" },
    viewer,
    ownerConn,
  );
  const run = await done;

  expect(
    JSON.stringify(h.assembled.storage.traceSteps.listForRun(h.owner, run.id)),
  ).not.toContain(CANARY);
  expect(JSON.stringify(h.assembled.storage.audit.list(h.owner))).not.toContain(
    CANARY,
  );
  expect(h.hubLines.join("\n")).not.toContain(CANARY);
  expect(h.nodeLines.join("\n")).not.toContain(CANARY);
  // The model's next request is the one after the tool result.
  const last = h.llm.requests.at(-1);
  expect(JSON.stringify(last)).not.toContain(CANARY);
  expect(JSON.stringify(last)).toContain("The person finished");
}, 30_000);

test("the input schema refuses coordinates outside the page, unknown keys and huge text", () => {
  for (const event of [
    { kind: "pointer", action: "click", x: 20_000, y: 0, button: "left" },
    { kind: "pointer", action: "click", x: 0, y: -1, button: "left" },
    { kind: "pointer", action: "teleport", x: 0, y: 0, button: "left" },
    { kind: "key", key: "F12", modifiers: [] },
    { kind: "text", text: "x".repeat(5_000) },
    { kind: "wheel", x: 0, y: 0, deltaX: 0, deltaY: 9_999 },
  ]) {
    expect(TakeoverInput.safeParse(event).success).toBe(false);
  }
});
