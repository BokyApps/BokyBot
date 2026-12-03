/**
 * I-05, the M4 exit test: Project Mode end to end. "let's make a Todoist clone" goes
 * through Start, a plan, the owner's approval, cards in every column, a rejected review
 * and a retry, to all Complete — with the mock LLM (P-06) and the real assembled Hub.
 *
 * What is real: the claim and passkey sign-in, the client, the chat command that raises
 * the Start project card, `project.create` and its workspace call, H-74's planner and
 * approvePlan, H-78's tick and H-76's scheduler, H-67's card runs and their pinned
 * network-off sandbox calls, H-75's review, H-71's retry, H-72's merge, and the owner's
 * `card.answer` and `approval.respond`.
 *
 * What is stood in: the model is P-06's scripted MockLlm (there is no provider key in
 * this environment), and the node's `sandbox` tool is a fake that answers the git
 * commands the workspace asks about without Docker. The pins the call carries — cwd,
 * image, `network: false`, `pull: "never"`, `strictCwd` — are the real ones, and the
 * test records every call to check them. A real-model run is the manual follow-up noted
 * in TASKS.md; it needs a provider key this host does not have.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HubClient,
  selectConversationProjectProposals,
  selectProject,
  selectProjectCards,
} from "@bokybot/client";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  ensureDefaultBot,
  silentLogger,
  startHub,
} from "@bokybot/hub";
import { enableAllFeatures, testConfig } from "@bokybot/hub/testing";
import {
  type DeviceIdentity,
  joinHub,
  Node,
  silentLogger as nodeSilent,
  sandboxTool,
} from "@bokybot/node";
import {
  type DeviceId,
  defaultDevicePolicy,
  type ProjectProposal,
} from "@bokybot/protocol";
import { fixtures, mockLlm } from "@bokybot/protocol/testing";
import { SoftAuthenticator } from "../security/harness/webauthn.ts";

const { MockLlm, reply } = mockLlm;

let cleanups: (() => Promise<void> | void)[] = [];
beforeEach(() => {
  cleanups = [];
});
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const PASSWORD = "correct horse battery staple";
/** What the fake workspace's main.git starts at, and the commits a card's work lands. */
const MAIN_SHA = "1".repeat(40);
const WORK_SHA = "2".repeat(40);
const MERGED_SHA = "3".repeat(40);

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function eventually<T>(
  read: () => T | undefined,
  ms = 15000,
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

const PLAN = [
  "CARD",
  "TITLE: Add the task schema",
  "TIER: low",
  "TAGS: lane-h",
  "WHEN: tasks are stored in a table",
  "DESC: Create the tasks table.",
  "END",
  "CARD",
  "TITLE: Build the today view",
  "TIER: medium",
  "TAGS: lane-u",
  "DEPS: 1",
  "WHEN: the page lists today's tasks",
  "DESC: Show a to-do list.",
  "END",
].join("\n");

const hasSystem = (request: mockLlm.LlmRequest, marker: string): boolean =>
  request.messages.some(
    (message) => message.role === "system" && message.content.includes(marker),
  );

const lastUser = (request: mockLlm.LlmRequest): string => {
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const message = request.messages[i];
    if (message?.role === "user") return message.content;
  }
  return "";
};

/**
 * The scripted team. Each entry is repeated: the system prompt says which of the four
 * model calls this is, and the card's title (the card run's task, the reviewer's brief)
 * says which card. Card 1's first review rejects, so its second run is the retry.
 */
function teamScript(reviewed: string[]): mockLlm.Script {
  const runs: Record<string, number> = {};
  let schemaReviews = 0;
  const card = (request: mockLlm.LlmRequest, title: string) => {
    const assistants = request.messages.filter(
      (message) => message.role === "assistant",
    ).length;
    if (assistants === 0) runs[title] = (runs[title] ?? 0) + 1;
    return runs[title] ?? 1;
  };
  const write = reply({
    toolCalls: [
      {
        name: "card_write",
        args: { path: "index.ts", content: "export const tasks = [];\n" },
      },
    ],
  });
  const commit = reply({
    toolCalls: [
      {
        name: "card_git",
        args: { args: ["add", "-A"] },
      },
      {
        name: "card_git",
        args: { args: ["commit", "-m", "the card's work"] },
      },
    ],
  });
  const done = reply({ text: `The card's done-when holds.\nDONE ${WORK_SHA}` });

  return [
    {
      repeat: true,
      when: (_text, request) =>
        hasSystem(request, "You are the planner for one software project."),
      turn: () => reply({ text: PLAN }),
    },
    {
      repeat: true,
      when: (_text, request) =>
        hasSystem(request, "You route one card of a software project"),
      turn: () => reply({ text: "TIER: low\nWHY: small and local" }),
    },
    {
      repeat: true,
      when: (_text, request) =>
        hasSystem(request, "You are one member of a software team"),
      turn: (request) => {
        const schema = lastUser(request).includes("Add the task schema");
        const title = schema ? "Add the task schema" : "Build the today view";
        const run = card(request, title);
        const assistants = request.messages.filter(
          (message) => message.role === "assistant",
        ).length;
        if (schema && run === 1) {
          // First run: write, ask the owner a decision, commit, finish.
          if (assistants === 0) return write;
          if (assistants === 1)
            return reply({
              toolCalls: [
                {
                  name: "needs_you",
                  args: { question: "Which storage should tasks use?" },
                },
              ],
            });
          if (assistants === 2) return commit;
          return done;
        }
        if (schema) {
          // The retry, after the rejected review: it throws away the old file first, a
          // destructive call the owner approves, then writes, commits and finishes.
          if (assistants === 0)
            return reply({
              toolCalls: [
                { name: "card_git", args: { args: ["restore", "index.ts"] } },
              ],
            });
          if (assistants === 1) return write;
          if (assistants === 2) return commit;
          return done;
        }
        if (assistants === 0) return write;
        if (assistants === 1)
          return reply({
            toolCalls: [{ name: "card_exec", args: { command: "bun test" } }],
          });
        if (assistants === 2) return commit;
        return done;
      },
    },
    {
      repeat: true,
      when: (_text, request) =>
        hasSystem(request, "You review one finished card"),
      turn: (request) => {
        const schema = lastUser(request).includes("Add the task schema");
        reviewed.push(schema ? "Add the task schema" : "Build the today view");
        if (schema) {
          schemaReviews += 1;
          if (schemaReviews === 1)
            return reply({
              text: "VERDICT: reject\nNOTES: the table is missing",
            });
        }
        return reply({
          text: "VERDICT: pass\nDONE_WHEN: the done-when now holds",
        });
      },
    },
  ];
}

/**
 * The node's `sandbox`: real pins, fake Docker. It answers the workspace's own git
 * calls with the SHAs the Hub checks, and accepts the card tools' writes and commands.
 */
function fakeSandbox(args: { command: string }) {
  const command = args.command;
  const sha = (value: string) => ({
    status: "ok" as const,
    output: `SHA ${value}\n`,
  });
  const ok = (output = "") => ({ status: "ok" as const, output });
  if (command.includes("git --version")) return sha(MAIN_SHA);
  if (command.includes("'merge-base'") && command.includes("'--is-ancestor'"))
    return ok();
  if (command.includes("review.git")) return ok("+export const tasks = [];\n");
  if (
    command.includes("'rev-parse'") &&
    command.includes("refs/cards/") &&
    command.includes("'diff'") &&
    command.includes("'--no-color'")
  )
    return {
      status: "ok" as const,
      output: `SHA ${WORK_SHA}\n+export const tasks = [];\n`,
    };
  if (command.includes("'merge-tree'")) return sha(MERGED_SHA);
  if (command.includes("'rev-parse'") && command.includes("refs/heads/main"))
    return sha(MERGED_SHA);
  if (command.includes("'bundle'") && command.includes("'verify'"))
    return sha(WORK_SHA);
  if (command.includes("'checkout'") && command.includes("'-b'"))
    return sha(MAIN_SHA);
  if (command.includes("cat --")) return ok("export const tasks = [];\n");
  return ok("ok\n");
}

async function freshHub() {
  const dir = tempDir("i05-data-");
  const config = testConfig({ dataDir: dir });
  // Every review the team's reviewer gave, by card title.
  const reviewed: string[] = [];
  const llm = new MockLlm(teamScript(reviewed));
  const assembled = await assembleHub(config, {
    logger: silentLogger,
    model: { llm, model: "scripted" },
    judge: null,
    // A roomy, idle host: H-88's admission must not read this machine's swap.
    hostProbe: () => ({
      memAvailableMb: 8192,
      load: 0,
      cores: 8,
      swapUsedMb: 0,
      oom: false,
    }),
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
  const cookieOf = (response: Response) =>
    (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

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
  return { assembled, client, port, origin, cookie, reviewed };
}

/** What the node was told to run: the command and the Hub's pins. */
type SandboxCall = {
  command: string;
  cwd?: string | undefined;
  image?: string | undefined;
  network: boolean;
  pull: string;
  strictCwd: boolean;
};

/** Pairs a node whose `sandbox` tool is the fake above, and returns its device id. */
async function pairNode(m: Awaited<ReturnType<typeof freshHub>>): Promise<{
  deviceId: DeviceId;
  calls: SandboxCall[];
}> {
  const home = tempDir("i05-node-");
  let printed = "";
  const info = { ...fixtures.pcInfo, hostname: "project-host", homeDir: home };
  const joining = joinHub({
    hub: `http://localhost:${m.port}`,
    name: "project-host",
    deviceInfo: () => info,
    out: (text) => {
      printed += text;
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
  const calls: SandboxCall[] = [];
  const node = new Node({
    hubUrl: `ws://localhost:${m.port}/ws/node`,
    device: identity,
    logger: nodeSilent,
    deviceInfo: () => info,
  });
  node.registerTool(sandboxTool, (args) => {
    calls.push(args);
    return fakeSandbox(args);
  });
  node.start();
  cleanups.push(() => node.stop());
  await node.whenReady(5000);
  const paired = await eventually(() =>
    Object.values(m.client.store.getState().devices).find(
      (device) => device.id === identity.deviceId && device.status === "online",
    ),
  );
  return { deviceId: paired.id, calls };
}

describe("I-05: Project Mode end to end", () => {
  test("a Todoist clone goes from Start to all Complete, with a decision, an approval, a rejected review and a retry", async () => {
    const m = await freshHub();
    const { deviceId, calls } = await pairNode(m);
    m.assembled.storage.devTeams.set(
      BOOTSTRAP_USER_ID,
      fixtures.devTeam,
      Date.now(),
    );
    // The workspace's own git runs as the Hub, so the device must allow exec unasked
    // (H-72). Writes still ask on this device: the card's writes run unasked only because
    // they are the pinned sandbox call (H-67), and a destructive call asks whatever this
    // policy says.
    await m.client.deviceSetPolicy({
      deviceId,
      policy: { ...defaultDevicePolicy(), exec: "auto" },
    });

    // Start: the owner's chat proposes the project, and only project.create makes one.
    const [bot] = m.assembled.storage.bots.list(BOOTSTRAP_USER_ID);
    if (!bot) throw new Error("no default bot");
    const sent = await m.client.chatSend({
      botId: bot.id,
      text: "/project A Todoist clone",
    });
    const proposal = await eventually<ProjectProposal>(() => {
      const list = selectConversationProjectProposals(
        m.client.store.getState(),
        sent.conversationId,
      );
      return list[0];
    });
    expect(proposal.goal).toBe("A Todoist clone");
    expect(m.assembled.projects.repo.listProjects(BOOTSTRAP_USER_ID)).toEqual(
      [],
    );

    const { project } = await m.client.projectCreate({
      goal: proposal.goal,
      workspace: { deviceId },
    });
    expect(project.status).toBe("planning");

    // H-74's plan, held until the owner approves it. The screen reads the same store.
    await eventually(() => {
      const state = m.client.store.getState();
      const p = selectProject(state, project.id);
      return p?.status === "awaiting_approval" &&
        selectProjectCards(state, project.id).length === 2
        ? p
        : undefined;
    });
    const planned = [
      ...selectProjectCards(m.client.store.getState(), project.id),
    ].sort((a, b) => a.title.localeCompare(b.title));
    expect(planned.map((card) => card.title)).toEqual([
      "Add the task schema",
      "Build the today view",
    ]);
    expect(planned.map((card) => card.column)).toEqual(["blocked", "blocked"]);
    await m.client.projectApprovePlan({ projectId: project.id });

    // Card 1 runs: it writes in the pinned sandbox unasked, then asks the owner a decision.
    const decision = await eventually(() =>
      selectProjectCards(m.client.store.getState(), project.id).find(
        (c) => c.needsYou?.kind === "decision",
      ),
    );
    expect(decision.title).toBe("Add the task schema");
    expect(decision.column).toBe("blocked");
    expect(decision.needsYou).toEqual({
      kind: "decision",
      question: "Which storage should tasks use?",
    });
    await m.client.cardAnswer({ cardId: decision.id, answer: "SQLite" });

    // The review rejects card 1, and its retry throws the old file away: a destructive
    // call, which waits on the owner however the device is set.
    const pending = await eventually(() =>
      m.assembled.storage.approvals
        .list(BOOTSTRAP_USER_ID, { status: "pending" })
        .at(0),
    );
    expect(pending.risk).toBe("destructive");
    expect(pending.tool).toBe("sandbox");
    expect(pending.cardId).toBe(decision.id);
    expect(String(pending.args.command)).toContain("'restore'");
    const rejected = m.assembled.projects.repo.getCard(
      BOOTSTRAP_USER_ID,
      decision.id,
    );
    expect(rejected?.reviewNotes).toBe("the table is missing");
    expect(rejected?.attempts).toBe(2);
    await m.client.approvalRespond({
      approvalId: pending.id,
      decision: "approve",
      argsHash: pending.argsHash,
      scope: "once",
    });

    // Both cards reach Complete and the project closes, as the screen's store shows it.
    const done = await eventually(() => {
      const state = m.client.store.getState();
      const p = selectProject(state, project.id);
      const cards = selectProjectCards(state, project.id);
      return p?.status === "complete" &&
        cards.length === 2 &&
        cards.every((card) => card.column === "complete")
        ? cards
        : undefined;
    });
    expect(done.map((card) => card.reviewNotes ?? "")).not.toContain(
      "the table is missing",
    );
    // One reviewer per finished run (H-78's tick, not a second racing review), and each
    // pass merged its reviewed commit into `main` (H-72).
    expect([...m.reviewed].sort()).toEqual([
      "Add the task schema",
      "Add the task schema",
      "Build the today view",
    ]);
    expect(
      m.assembled.projects.repo.getMainSha(BOOTSTRAP_USER_ID, project.id),
    ).toBe(MERGED_SHA);

    // Cards in every column, from the events the screen applied.
    const columns = new Set(
      m.assembled.storage.events
        .list(BOOTSTRAP_USER_ID, { limit: 2000 })
        .flatMap((event) =>
          event.type === "card.updated" &&
          event.data.card.projectId === project.id
            ? [event.data.card.column]
            : [],
        ),
    );
    expect([...columns].sort()).toEqual([
      "blocked",
      "complete",
      "for_review",
      "in_progress",
      "ready",
    ]);

    // Every call of a card run went out pinned: its own card folder, the pinned image,
    // no network, never a pull, a strict cwd. The writes and commands among them never
    // asked: the destructive restore is the only approval there ever was.
    const cardCalls = calls.filter((call) => call.cwd?.includes(`/cards/`));
    const commands = cardCalls.map((call) => call.command).join("\n");
    expect(commands).toContain("index.ts");
    expect(commands).toContain("bun test");
    expect(commands).toContain("'commit'");
    for (const call of cardCalls) {
      expect(call.network).toBe(false);
      expect(call.pull).toBe("never");
      expect(call.strictCwd).toBe(true);
      expect(call.image).toMatch(/@sha256:[0-9a-f]{64}$/);
    }
    const approvals = m.assembled.storage.approvals.list(BOOTSTRAP_USER_ID, {});
    expect(approvals.map((a) => [a.id, a.status])).toEqual([
      [pending.id, "approved"],
    ]);
  }, 60_000);
});
