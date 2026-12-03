/**
 * RD-05 abuse cases: handing a desktop box to its owner from the chat. TASKS.md rule 6.
 *
 * - Only the run's user — who must own both the bot and the device — may answer a
 *   hand-off: a member cannot press Done, and another user's hand-off is NotFound,
 *   never an existence oracle (INV-03, INV-04).
 * - `ask_person` asks no approval of its own (RD-01's exemption, extended by RD-05): the
 *   person is already being asked on the card.
 * - The run pauses on the hand-off and resumes with one fixed sentence; nothing the
 *   person did inside the box is ever part of the trace, a log line or the model's next
 *   context.
 * - An oversized or control-character reason is refused before any card exists: the
 *   model-facing schema caps it (`MAX_DESKTOP_REASON_CHARS`), and the wire schema
 *   (`untrustedText(MAX_BROWSER_HELP_REASON)`) refuses it again on the node link.
 * - A hand-off that already ended is refused; the ten-minute expiry is covered in
 *   `packages/hub/src/desktop/help.test.ts` with an injected short window, as RD-01's
 *   was (`packages/hub/src/browser/help.test.ts`).
 *
 * The Hub is the real assembled one, the node is real with a scripted box manager, and
 * the model is the scripted mock.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  createLogger,
  DEFAULT_TOOL_TIMEOUT_MS,
  ensureDefaultBot,
  startHub,
} from "@bokybot/hub";
import {
  enableAllFeatures,
  TEST_TOKEN,
  testConfig,
} from "@bokybot/hub/testing";
import {
  DEFAULT_START_WAIT_MS,
  type DesktopManager,
  Node,
  registerDesktopTool,
} from "@bokybot/node";
import {
  DESKTOP_HELP_DONE,
  type DesktopBoxId,
  type DesktopBoxView,
  type DesktopHelp,
  NodeToHub,
  newId,
  type Run,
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

const BOX = "dsb_desk0000001" as DesktopBoxId;

/** The box manager a real node would run, with one running box and no runtime behind it. */
function scriptedManager(): DesktopManager {
  const box: DesktopBoxView = {
    id: BOX,
    deviceId: fixtures.ids.pc,
    name: "Desktop",
    state: "running",
    createdAt: 1,
  };
  return {
    runtimeKind: "podman",
    runtime: async () => "podman",
    setDevice: () => {},
    reconcile: async () => {},
    views: () => [box],
    target: () => ({ id: BOX, port: 13_300 }),
    start: async () => box,
    stop: async () => box,
    remove: async () => true,
    touch: () => {},
    exec: async () => ({ code: 0, stdout: new Uint8Array(0), stderr: "" }),
    sweep: () => {},
    onStopped: () => {},
    dispose: () => {},
  } as unknown as DesktopManager;
}

type Handler = (conn: unknown, params: unknown) => Promise<unknown>;

async function setup(
  script: "ask" | "oversized",
  options: { toolTimeoutMs?: number } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "rd05-hub-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const hubLines: string[] = [];
  const hubLogger = createLogger({
    level: "debug",
    sink: (line: string) => hubLines.push(line),
  });
  const reason =
    script === "oversized" ? "x".repeat(300) : "the site wants a 2FA code";
  const llm = new mockLlm.MockLlm([
    {
      when: (t: string) => t === "order the candy",
      turn: mockLlm.reply({
        toolCalls: [
          {
            name: "desktop",
            args: { action: "ask_person", reason, device: "pc" },
          },
        ],
      }),
    },
    {
      when: (t: string) => t === "order the candy",
      turn: mockLlm.reply({ text: "All done." }),
    },
  ]);
  const config = testConfig({ dataDir: join(dir, "data") });
  const assembled = await assembleHub(config, {
    logger: hubLogger,
    model: { llm, model: "scripted" },
    // PR #524 round 1: an ordinary call's deadline, shrunk so a live hand-off can be
    // shown to outlive it without waiting a real minute.
    ...(options.toolTimeoutMs !== undefined
      ? { toolTimeoutMs: options.toolTimeoutMs }
      : {}),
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
  const node = new Node({
    hubUrl: hub.url.replace(/^http/, "ws"),
    token: TEST_TOKEN,
    deviceInfo: () => ({ ...fixtures.pcInfo, hostname: "pc" }),
  });
  registerDesktopTool(node, { manager: scriptedManager() });
  node.start();
  cleanups.push(() => node.stop());
  await eventually(() => assembled.nodes.registry.list()[0]);

  const [bot] = assembled.storage.bots.list(owner);
  if (!bot) throw new Error("no default bot");
  assembled.storage.bots.update(owner, bot.id, {
    tools: [...bot.tools, "desktop"],
    sandbox: { mode: "host" },
  });

  const ask = async (text: string): Promise<Run> =>
    (await assembled.agent.send(owner, { botId: bot.id, text })).done;

  const call = async (userId: string, method: string, params: unknown) => {
    const methods = assembled.handler.client?.methods as unknown as Record<
      string,
      Handler
    >;
    const handler = methods[method];
    if (!handler) throw new Error(`no method ${method}`);
    const conn = { identity: { role: "client", userId } };
    try {
      return await handler(conn, params);
    } catch (e) {
      return e;
    }
  };

  const helpEvent = () =>
    assembled.storage.events
      .latest(owner, { limit: 200 })
      .find((e) => e.type === "desktop.help");

  /** The id of the newest run the owner started (the one the harness asked). */
  const runId = () => {
    const started = assembled.storage.events
      .latest(owner, { limit: 200 })
      .find((e) => e.type === "run.started");
    return started?.type === "run.started" ? started.data.run.id : undefined;
  };

  return {
    assembled,
    owner,
    bot,
    llm,
    ask,
    call,
    helpEvent,
    runId,
    hubLines,
  };
}

async function openHelp(
  h: Awaited<ReturnType<typeof setup>>,
): Promise<DesktopHelp> {
  return eventually(() => {
    const e = h.helpEvent();
    return e?.type === "desktop.help" ? e.data.help : undefined;
  });
}

test("the run pauses on the hand-off, and only its owner's Done resumes it with the fixed sentence", async () => {
  const h = await setup("ask");
  const done = h.ask("order the candy");
  const help = await openHelp(h);
  expect(help).toMatchObject({
    status: "waiting",
    userId: h.owner,
    boxId: BOX,
    reason: "the site wants a 2FA code",
  });
  // `ask_person` asks no approval of its own (RD-01's exemption, RD-05's card): the
  // person is already being asked.
  expect(
    h.assembled.storage.approvals.list(h.owner, { status: "pending" }),
  ).toEqual([]);

  // A member cannot answer, and learns nothing: NotFound, never an oracle (INV-04).
  const member = h.assembled.storage.users.create({
    id: newId("user"),
    displayName: "bob",
    role: "member",
    createdAt: 1_791_000_000_000,
  });
  const refused = await h.call(member.id, "desktophelp.finish", {
    helpId: help.id,
    outcome: "done",
  });
  expect(refused).toMatchObject({ code: -32002 }); // NotFound
  // The card is still waiting; nothing reached the node twice.
  const afterRefusal = h.helpEvent();
  expect(
    afterRefusal?.type === "desktop.help" && afterRefusal.data.help.status,
  ).toBe("waiting");

  const answered = await h.call(h.owner, "desktophelp.finish", {
    helpId: help.id,
    outcome: "done",
  });
  expect(answered).toEqual({ ok: true });
  const run = await done;
  expect(run.status).toBe("succeeded");
  // The bot sees one fixed sentence, never what the person did in the box.
  const result = h.assembled.storage.traceSteps
    .listForRun(h.owner, run.id)
    .find((s) => s.kind === "tool_result");
  expect(result?.kind === "tool_result" ? result.output : "").toBe(
    "The person is done with the desktop. Take a screenshot or read the page before you continue.",
  );
  const last = h.llm.requests.at(-1);
  expect(JSON.stringify(last)).toContain("The person is done");
  // The hand-off ended: a second Done (another tab) is refused alike.
  const again = await h.call(h.owner, "desktophelp.finish", {
    helpId: help.id,
    outcome: "done",
  });
  expect(again).toMatchObject({ code: -32002 });
}, 30_000);

test("an oversized reason is refused before any card exists", async () => {
  const h = await setup("oversized");
  const run = await h.ask("order the candy");
  // The model-facing schema caps the reason (MAX_DESKTOP_REASON_CHARS), so the call is
  // denied and no hand-off, card or node message ever exists.
  expect(h.helpEvent()).toBeUndefined();
  const denied = h.assembled.storage.traceSteps
    .listForRun(h.owner, run.id)
    .find((s) => s.kind === "tool_call");
  expect(denied).toBeUndefined();
  // The wire schema refuses both an oversized and a control-character reason again, so a
  // hostile node cannot put either on a card.
  const params = NodeToHub["desktophelp.open"].params;
  expect(
    params.safeParse({
      callId: "call_call0001",
      boxId: BOX,
      reason: "x".repeat(300),
    }).success,
  ).toBe(false);
  expect(
    params.safeParse({
      callId: "call_call0001",
      boxId: BOX,
      reason: "a CAPTCHA\r\n<script>",
    }).success,
  ).toBe(false);
}, 30_000);

test("a live hand-off outlives the ordinary tool deadline and still accepts Done (PR #524 round 1)", async () => {
  // Sol's finding 1: the ten-minute hand-off used to travel on the router's 60 s
  // default deadline, so the node timed the call out after a minute while the person
  // was still in the box. Here the ordinary deadline is 400 ms: with the fix the
  // hand-off carries its own window-covering deadline and the run stays paused on it —
  // without the fix the call was cancelled at 400 ms and the run resumed on a
  // cancelled result, so the card's Done found nothing to answer.
  const h = await setup("ask", { toolTimeoutMs: 400 });
  const done = h.ask("order the candy");
  const help = await openHelp(h);
  await Bun.sleep(900);
  const id = h.runId();
  expect(id).toBeDefined();
  const mid =
    id !== undefined ? h.assembled.storage.runs.get(h.owner, id) : null;
  // Past the ordinary deadline the run is still waiting on the person.
  expect(mid?.status).toBe("running");
  const answered = await h.call(h.owner, "desktophelp.finish", {
    helpId: help.id,
    outcome: "done",
  });
  expect(answered).toEqual({ ok: true });
  const run = await done;
  expect(run.status).toBe("succeeded");
  const result = h.assembled.storage.traceSteps
    .listForRun(h.owner, run.id)
    .find((s) => s.kind === "tool_result");
  expect(result?.kind === "tool_result" ? result.output : "").toBe(
    DESKTOP_HELP_DONE,
  );
}, 30_000);

test("cancelling the run mid-hand-off ends the call and closes the card", async () => {
  // The longer hand-off deadline must not change the run's own cancellation: the signal
  // still aborts the call wherever it is waiting.
  const h = await setup("ask");
  const done = h.ask("order the candy");
  const help = await openHelp(h);
  const id = h.runId();
  expect(id).toBeDefined();
  const cancelled = await h.call(h.owner, "run.cancel", { runId: id });
  expect(cancelled).toEqual({ cancelled: true });
  const run = await done;
  expect(run.status).toBe("cancelled");
  // The card went with the run, whichever of the two closers landed first — the node's
  // own `desktophelp.closed` (expired) or the loop's `endCall` (cancelled) — so no chat
  // shows an Open desktop button for a run that no longer waits.
  const after = h.helpEvent();
  const status = after?.type === "desktop.help" ? after.data.help.status : "";
  expect(["cancelled", "expired"]).toContain(status);
}, 30_000);

test("the start progress wait sits safely inside the ordinary transport deadline", () => {
  // Sol's finding 2, pinned across the two packages: the deadline starts counting at
  // dispatch, before the handler even probes the runtime, so a wait that equals or
  // exceeds it can never answer — a slow first start returned a timeout instead of
  // "still downloading". At half the deadline the whole probe-and-reconcile prefix
  // fits inside it. The mechanism itself (a hanging start answering inside the
  // deadline) is tested through the call manager in
  // packages/node/src/desktop-box/tools.test.ts.
  expect(DEFAULT_START_WAIT_MS).toBeLessThanOrEqual(
    DEFAULT_TOOL_TIMEOUT_MS / 2,
  );
});
